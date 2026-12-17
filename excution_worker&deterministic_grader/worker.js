import { Worker } from "bullmq";
import {
  getProblemWithCases,
  markSubmissionFailed,
  markSubmissionRunning,
  openGraderDb,
  seedProblems,
} from "./db.js";
import { gradeSubmission } from "./grader.js";
import { redisConnection, submissionQueueName } from "./queue.js";

const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 2);
if (!Number.isInteger(CONCURRENCY) || CONCURRENCY < 1) {
  throw new Error("WORKER_CONCURRENCY must be a positive integer.");
}

const db = openGraderDb();
seedProblems(db);

const worker = new Worker(
  submissionQueueName,
  async (job) => {
    const { submissionId, slug, language, sourceCode } = job.data ?? {};
    if (
      typeof submissionId !== "string" ||
      typeof slug !== "string" ||
      !["c", "python"].includes(language) ||
      typeof sourceCode !== "string"
    ) {
      throw new Error("Invalid grading job payload.");
    }

    const data = getProblemWithCases(db, slug);
    if (!data) throw new Error(`Unknown problem slug: ${slug}`);

    markSubmissionRunning(db, submissionId);
    const testCases = data.testCases.map((testCase) => ({
      name: testCase.name,
      points: testCase.points,
      stdin: testCase.stdin,
      expectedOutput: testCase.expected_output,
      timeoutMs: testCase.timeout_ms ?? data.problem.default_timeout_ms,
    }));

    const report = await gradeSubmission({
      language,
      sourceCode,
      testCases,
      testCaseRows: data.testCases,
      submissionId,
      db,
      timeoutMs: data.problem.default_timeout_ms,
      maxOutputBytes: data.problem.max_output_bytes,
    });

    return {
      submissionId,
      verdict: report.verdict,
      score: report.score,
    };
  },
  {
    connection: redisConnection,
    concurrency: CONCURRENCY,
  }
);

worker.on("completed", (job, result) => {
  console.log(
    `Submission ${result.submissionId} completed with ${result.verdict} (${result.score}/100).`
  );
});

worker.on("failed", (job, error) => {
  if (!job) {
    console.error("A grading job failed before its payload could be loaded:", error);
    return;
  }

  console.error(`Grading job ${job.id} attempt failed:`, error);
  const maxAttempts = job.opts.attempts ?? 1;
  if (job.attemptsMade < maxAttempts) return;

  const submissionId = job.data?.submissionId;
  if (typeof submissionId !== "string") return;
  try {
    markSubmissionFailed(db, submissionId, error.message);
  } catch (dbError) {
    console.error(`Could not mark submission ${submissionId} as failed:`, dbError);
  }
});

worker.on("error", (error) => {
  console.error("BullMQ worker error:", error);
});

worker.on("stalled", (jobId) => {
  console.error(`Grading job ${jobId} stalled and will be recovered by BullMQ.`);
});

let shutdownPromise;
function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;

  console.log(`Received ${signal}; waiting for active grading jobs to finish.`);
  shutdownPromise = worker
    .close()
    .then(() => {
      db.close();
      console.log("Grading worker stopped cleanly.");
    })
    .catch((error) => {
      console.error("Could not stop grading worker cleanly:", error);
      process.exitCode = 1;
      if (db.open) db.close();
    });
  return shutdownPromise;
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
