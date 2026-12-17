import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  openGraderDb,
  seedProblems,
  listProblems,
  getProblemWithCases,
  createSubmission,
  getSubmissionRecord,
  markSubmissionRunning,
} from "./db.js";
import { gradeSubmission } from "./grader.js";

async function readCodeAndSubmit(rl) {
  console.log(
    "\nWrite or paste your code below, then type SUBMIT on a new line and press Enter:"
  );
  const lines = [];
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed === "SUBMIT" || trimmed === "EOF") {
      break;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

async function main() {
  const db = openGraderDb();
  seedProblems(db);

  const rl = readline.createInterface({ input, output });

  try {
    const problems = listProblems(db);
    console.log("\nAvailable Problems in grader.db:");
    for (const p of problems) {
      console.log(`  - [${p.slug}] ${p.title} (${p.test_case_count} cases)`);
    }

    const chosenSlug =
      (
        await rl.question(`\nChoose problem slug (default: "${problems[0].slug}"): `)
      ).trim() || problems[0].slug;

    const data = getProblemWithCases(db, chosenSlug);
    if (!data) {
      console.error(`Problem "${chosenSlug}" not found in grader.db.`);
      process.exitCode = 1;
      return;
    }

    const { problem, testCases } = data;
    console.log(`\nProblem: ${problem.title} (${problem.slug})`);
    console.log(`Statement: ${problem.statement}`);

    const rawLang = (
      await rl.question("Choose programming language (c or python): ")
    )
      .trim()
      .toLowerCase();
    const language = rawLang === "py" ? "python" : rawLang;

    if (language !== "c" && language !== "python") {
      console.error('Invalid language. Choose "c" or "python".');
      process.exitCode = 1;
      return;
    }

    const sourceCode = await readCodeAndSubmit(rl);
    if (!sourceCode.trim()) {
      console.error("Submission cancelled: empty code.");
      process.exitCode = 1;
      return;
    }

    // Store submitted code in SQLite immediately before running containers
    const submissionId = createSubmission(db, {
      problemId: problem.id,
      language,
      sourceCode,
    });
    markSubmissionRunning(db, submissionId);
    console.log(`\nSubmitted & backed up to SQLite (id=${submissionId}). Running grader...`);

    const mappedCases = testCases.map((tc) => ({
      name: tc.name,
      points: tc.points,
      stdin: tc.stdin,
      expectedOutput: tc.expected_output,
      timeoutMs: tc.timeout_ms ?? problem.default_timeout_ms,
    }));

    const report = await gradeSubmission({
      language,
      sourceCode,
      testCases: mappedCases,
      testCaseRows: testCases,
      submissionId,
      db,
      timeoutMs: problem.default_timeout_ms,
      maxOutputBytes: problem.max_output_bytes,
    });

    console.log(
      `\nVerdict: ${report.verdict} | Score: ${report.score}/${report.maxScore} | Passed: ${report.passedCount}/${report.totalCases} | Time: ${report.elapsedMs}ms`
    );
    for (const c of report.cases) {
      console.log(
        `  - Case ${c.index + 1} (${c.name}): ${c.verdict} (${c.pointsEarned}/${c.maxPoints} pts, ${c.elapsedMs}ms)`
      );
    }
    if (report.compileStderr) {
      console.log("\nCompiler stderr:\n" + report.compileStderr);
    }

    const stored = getSubmissionRecord(db, submissionId);
    console.log(
      `\nPersisted in grader.db -> status=${stored.submission.status}, verdict=${stored.submission.verdict}, score=${stored.submission.score}`
    );
  } finally {
    rl.close();
    db.close();
  }
}

main();
