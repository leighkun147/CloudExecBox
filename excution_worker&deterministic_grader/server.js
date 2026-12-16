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
import { gradeSubmission } from "./grader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "../frontend");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));
app.use(express.static(frontendDir));

const db = openGraderDb();
seedProblems(db);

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

    submissionId = createSubmission(db, {
      problemId: data.problem.id,
      language,
      sourceCode,
    });

    const mappedCases = data.testCases.map((tc) => ({
      name: tc.name,
      points: tc.points,
      stdin: tc.stdin,
      expectedOutput: tc.expected_output,
      timeoutMs: tc.timeout_ms ?? data.problem.default_timeout_ms,
    }));

    await gradeSubmission({
      language,
      sourceCode,
      testCases: mappedCases,
      testCaseRows: data.testCases,
      submissionId,
      db,
      timeoutMs: data.problem.default_timeout_ms,
      maxOutputBytes: data.problem.max_output_bytes,
    });

    res.status(201).json({ submissionId });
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
app.listen(PORT, HOST, () => {
  console.log(`CloudExecBox UI running at http://${HOST}:${PORT}`);
});
