import { runSubmission } from "./excution_worker.js";
import { openGraderDb, saveGradingReport } from "./db.js";

function normalizeOutput(str) {
  return String(str ?? "")
    .replace(/\r\n/g, "\n")
    .trimEnd();
}

function classifyCaseResult(execResult, expectedOutput) {
  if (execResult.verdict === "CE") return "CE";
  if (execResult.verdict === "TLE") return "TLE";
  if (execResult.verdict === "MLE") return "MLE";
  if (execResult.verdict === "RE") return "RE";

  const actual = normalizeOutput(execResult.stdout);
  const expected = normalizeOutput(expectedOutput);
  return actual === expected ? "AC" : "WA";
}

function resolveOverallVerdict(caseResults, totalCases) {
  if (caseResults.length === 0) return "RE";
  if (caseResults.some((c) => c.verdict === "CE")) return "CE";

  const passedCount = caseResults.filter((c) => c.verdict === "AC").length;
  if (passedCount === totalCases) return "AC";

  if (caseResults.some((c) => c.verdict === "MLE")) return "MLE";
  if (caseResults.some((c) => c.verdict === "TLE")) return "TLE";
  if (caseResults.some((c) => c.verdict === "RE")) return "RE";
  return "WA";
}

export async function gradeSubmission({
  language,
  sourceCode,
  testCases = [],
  testCaseRows = null,
  submissionId = null,
  db = null,
  timeoutMs = 3000,
  maxOutputBytes = 1048576,
}) {
  const startTime = Date.now();
  const maxScore = 100;

  if (!Array.isArray(testCases) || testCases.length === 0) {
    const emptyReport = {
      verdict: "RE",
      score: 0,
      maxScore,
      passedCount: 0,
      totalCases: 0,
      elapsedMs: Date.now() - startTime,
      compileStderr: null,
      cases: [],
    };

    if (submissionId) {
      const ownDb = !db;
      const targetDb = db ?? openGraderDb();
      try {
        saveGradingReport(targetDb, submissionId, testCaseRows ?? [], emptyReport);
      } finally {
        if (ownDb) targetDb.close();
      }
    }

    return emptyReport;
  }

  const rawWeights = testCases.map((tc) =>
    typeof tc.points === "number" && tc.points > 0 ? tc.points : 1
  );
  const weightSum = rawWeights.reduce((acc, w) => acc + w, 0);

  const cases = [];
  let compileStderr = null;
  let totalScore = 0;

  for (let i = 0; i < testCases.length; i++) {
    const tc = testCases[i];
    const caseWeight = (rawWeights[i] / weightSum) * maxScore;
    const caseMaxPoints = Number(caseWeight.toFixed(2));
    const caseTimeout = tc.timeoutMs ?? timeoutMs;

    const execResult = await runSubmission({
      language,
      sourceCode,
      stdin: tc.stdin ?? "",
      timeoutMs: caseTimeout,
      maxOutputBytes,
    });

    if (execResult.compileStderr && !compileStderr) {
      compileStderr = execResult.compileStderr;
    }

    const verdict = classifyCaseResult(execResult, tc.expectedOutput);
    const pointsEarned =
      verdict === "AC" ? Number(caseWeight.toFixed(2)) : 0;

    if (verdict === "AC") {
      totalScore += caseWeight;
    }

    cases.push({
      index: i,
      name: tc.name ?? `Case ${i + 1}`,
      verdict,
      pointsEarned,
      maxPoints: caseMaxPoints,
      exitCode: execResult.exitCode ?? null,
      oomKilled: Boolean(execResult.oomKilled),
      stdoutTruncated: Boolean(execResult.stdoutTruncated),
      stderrTruncated: Boolean(execResult.stderrTruncated),
      elapsedMs: execResult.elapsedMs ?? 0,
      stdout: execResult.stdout ?? "",
      stderr: execResult.stderr ?? "",
    });

    // Short-circuit immediately on Compile Error
    if (verdict === "CE") {
      break;
    }
  }

  const verdict = resolveOverallVerdict(cases, testCases.length);
  const score =
    verdict === "AC"
      ? maxScore
      : Number(Math.min(maxScore, Math.max(0, totalScore)).toFixed(2));
  const passedCount = cases.filter((c) => c.verdict === "AC").length;

  const report = {
    verdict,
    score,
    maxScore,
    passedCount,
    totalCases: testCases.length,
    elapsedMs: Date.now() - startTime,
    compileStderr,
    cases,
  };

  if (submissionId) {
    const ownDb = !db;
    const targetDb = db ?? openGraderDb();
    try {
      saveGradingReport(targetDb, submissionId, testCaseRows ?? testCases, report);
    } finally {
      if (ownDb) targetDb.close();
    }
  }

  return report;
}
