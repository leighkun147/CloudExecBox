import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  openGraderDb,
  seedProblems,
  listProblems,
  getProblemWithCases,
  createSubmission,
  getSubmissionRecord,
  markSubmissionFailed,
} from "./db.js";
import { createSubmissionQueue } from "./queue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "../frontend");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));
app.use(express.static(frontendDir));

const db = openGraderDb();
seedProblems(db);
const submissionQueue = createSubmissionQueue();
submissionQueue.on("error", (err) => {
  console.error("BullMQ queue error:", err);
});

function waitForQueueReady() {
  let timeout;
  return Promise.race([
    submissionQueue.waitUntilReady(),
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error("Timed out connecting to the submission queue.")),
        3000
      );
    }),
  ]).finally(() => clearTimeout(timeout));
}

app.get("/api/health", async (_req, res) => {
  try {
    await waitForQueueReady();
    const counts = await submissionQueue.getJobCounts(
      "wait",
      "active",
      "delayed",
      "failed",
      "completed"
    );
    const workers = await submissionQueue.getWorkers();
    const { wait, ...remainingCounts } = counts;
    const queue = { waiting: wait, ...remainingCounts };
    const status = workers.length > 0 ? "ok" : "degraded";
    res.status(workers.length > 0 ? 200 : 503).json({
      status,
      queue,
      workers: workers.length,
    });
  } catch (err) {
    console.error("Queue health check failed:", err);
    res.status(503).json({ status: "error", error: "Submission queue unavailable." });
  }
});

app.get("/api/problems", (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const problems = listProblems(db).filter(
    (p) => !q || p.title.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q)
  );
  res.json(problems);
});

app.get("/api/problems/:slug", (req, res) => {
  const data = getProblemWithCases(db, req.params.slug);
  if (!data) return res.status(404).json({ error: "Problem not found" });
  const sampleCases = data.testCases.filter((tc) => !tc.is_hidden).slice(0, 2);
  res.json({ problem: data.problem, sampleCases });
});

app.get("/api/submissions/:id", (req, res) => {
  const record = getSubmissionRecord(db, req.params.id);
  if (!record) return res.status(404).json({ error: "Submission not found" });

  const { submission } = record;
  res.json({
    submission: {
      id: submission.id,
      status: submission.status,
      verdict: submission.verdict,
      score: submission.score,
      maxScore: submission.max_score,
      passedCount: submission.passed_count,
      totalCases: submission.total_cases,
      elapsedMs: submission.elapsed_ms,
      compileStderr: submission.compile_stderr,
      error: submission.error_message,
    },
    cases: record.cases.map((testCase) => ({
      index: testCase.case_index,
      name: testCase.is_hidden ? `Test case ${testCase.case_index + 1}` : testCase.name,
      verdict: testCase.verdict,
      pointsEarned: testCase.points_earned,
      maxPoints: testCase.max_points,
      elapsedMs: testCase.elapsed_ms,
    })),
  });
});

app.post("/api/submit", async (req, res) => {
  let submissionId;
  try {
    const { slug, language, sourceCode } = req.body || {};
    if (
      typeof slug !== "string" ||
      !["c", "python"].includes(language) ||
      typeof sourceCode !== "string" ||
      !sourceCode.trim()
    ) {
      return res.status(400).json({ error: "Provide slug, language (c|python), and non-empty sourceCode." });
    }

    const data = getProblemWithCases(db, slug);
    if (!data) return res.status(404).json({ error: "Problem not found" });

    try {
      await waitForQueueReady();
    } catch (queueError) {
      console.error("Submission queue is unavailable:", queueError);
      return res.status(503).json({ error: "Submission queue unavailable. Please try again later." });
    }

    submissionId = createSubmission(db, {
      problemId: data.problem.id,
      language,
      sourceCode,
    });

    try {
      await submissionQueue.add(
        "grade",
        { submissionId, slug, language, sourceCode },
        { jobId: submissionId }
      );
    } catch (queueError) {
      try {
        markSubmissionFailed(
          db,
          submissionId,
          queueError instanceof Error ? queueError.message : "Queue submission failed"
        );
      } catch (dbError) {
        console.error("Could not mark queued submission as failed:", dbError);
      }
      console.error("Could not enqueue submission:", queueError);
      return res.status(503).json({ error: "Submission queue unavailable. Please try again later." });
    }

    res.status(202).json({ submissionId, status: "pending" });
  } catch (err) {
    if (submissionId) {
      try {
        markSubmissionFailed(
          db,
          submissionId,
          err instanceof Error ? err.message : "Unknown grading failure"
        );
      } catch (dbError) {
        console.error("Could not mark submission as failed:", dbError);
      }
    }
    console.error("Submission failed:", err);
    res.status(500).json({ error: "Submission failed. Please try again later." });
  }
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const server = app.listen(PORT, HOST, () => {
  console.log(`CloudExecBox UI running at http://${HOST}:${PORT}`);
});

let shutdownPromise;
function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;

  console.log(`Received ${signal}; shutting down API.`);
  shutdownPromise = new Promise((resolve) => {
    server.close(async (serverError) => {
      try {
        await submissionQueue.close();
      } catch (queueError) {
        console.error("Could not close submission queue:", queueError);
        process.exitCode = 1;
      } finally {
        db.close();
      }

      if (serverError) {
        console.error("Could not close HTTP server:", serverError);
        process.exitCode = 1;
      }
      resolve();
    });
  });
  return shutdownPromise;
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
