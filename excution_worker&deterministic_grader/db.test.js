import assert from "node:assert/strict";
import test from "node:test";
import {
  createSubmission,
  getProblemWithCases,
  getSubmissionRecord,
  markSubmissionFailed,
  markSubmissionRunning,
  openGraderDb,
  saveGradingReport,
  seedProblems,
} from "./db.js";

test("submission status moves from pending to running and completed", () => {
  const db = openGraderDb(":memory:");
  try {
    seedProblems(db);
    const problem = getProblemWithCases(db, "two-sum");
    assert.ok(problem);
    const submissionId = createSubmission(db, {
      problemId: problem.problem.id,
      language: "python",
      sourceCode: "print('0 1')",
    });

    assert.equal(getSubmissionRecord(db, submissionId).submission.status, "pending");
    markSubmissionRunning(db, submissionId);
    assert.equal(getSubmissionRecord(db, submissionId).submission.status, "running");

    saveGradingReport(db, submissionId, problem.testCases, {
      verdict: "AC",
      score: 100,
      maxScore: 100,
      passedCount: 1,
      totalCases: 1,
      elapsedMs: 10,
      compileStderr: null,
      cases: [
        {
          index: 0,
          name: "Sample",
          verdict: "AC",
          pointsEarned: 100,
          maxPoints: 100,
          exitCode: 0,
          oomKilled: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          elapsedMs: 10,
          stdout: "0 1",
          stderr: "",
        },
      ],
    });
    assert.equal(getSubmissionRecord(db, submissionId).submission.status, "completed");
  } finally {
    db.close();
  }
});

test("submission can be marked failed when it cannot be queued or graded", () => {
  const db = openGraderDb(":memory:");
  try {
    seedProblems(db);
    const problem = getProblemWithCases(db, "two-sum");
    assert.ok(problem);
    const submissionId = createSubmission(db, {
      problemId: problem.problem.id,
      language: "c",
      sourceCode: "int main(void) { return 0; }",
    });

    markSubmissionFailed(db, submissionId, "queue unavailable");
    const { submission } = getSubmissionRecord(db, submissionId);
    assert.equal(submission.status, "failed");
    assert.equal(submission.error_message, "queue unavailable");
    assert.ok(submission.finished_at);
  } finally {
    db.close();
  }
});
