import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = process.env.DB_PATH || path.join(__dirname, "grader.db");

export function openGraderDb(dbPath = DEFAULT_DB_PATH) {
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS problems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      statement TEXT NOT NULL DEFAULT '',
      default_timeout_ms INTEGER NOT NULL DEFAULT 3000,
      max_output_bytes INTEGER NOT NULL DEFAULT 1048576,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS test_cases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
      case_order INTEGER NOT NULL,
      name TEXT NOT NULL,
      stdin TEXT NOT NULL DEFAULT '',
      expected_output TEXT NOT NULL DEFAULT '',
      points REAL NOT NULL DEFAULT 20,
      timeout_ms INTEGER,
      is_hidden INTEGER NOT NULL DEFAULT 1,
      UNIQUE(problem_id, case_order)
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      problem_id INTEGER NOT NULL REFERENCES problems(id),
      language TEXT NOT NULL CHECK (language IN ('c', 'python')),
      source_code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
      verdict TEXT CHECK (verdict IN ('AC', 'WA', 'CE', 'RE', 'TLE', 'MLE')),
      score REAL NOT NULL DEFAULT 0,
      max_score REAL NOT NULL DEFAULT 100,
      passed_count INTEGER NOT NULL DEFAULT 0,
      total_cases INTEGER NOT NULL DEFAULT 0,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      compile_stderr TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS submission_cases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
      test_case_id INTEGER REFERENCES test_cases(id),
      case_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('AC', 'WA', 'CE', 'RE', 'TLE', 'MLE')),
      points_earned REAL NOT NULL DEFAULT 0,
      max_points REAL NOT NULL DEFAULT 0,
      exit_code INTEGER,
      oom_killed INTEGER NOT NULL DEFAULT 0,
      stdout_truncated INTEGER NOT NULL DEFAULT 0,
      stderr_truncated INTEGER NOT NULL DEFAULT 0,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      stdout TEXT,
      stderr TEXT
    );
  `);

  return db;
}

const CATALOG = [
  {
    slug: "two-sum",
    title: "1. Two Sum",
    statement:
      "Given N (2 <= N <= 50000), a target integer T, and N distinct integers on the next line, print the two 0-based indices i and j (i < j) separated by a space such that nums[i] + nums[j] == T. Exactly one valid pair exists.",
    default_timeout_ms: 3000,
    max_output_bytes: 1048576,
    cases: [
      [1, "Sample 1: Basic ascending", "4 9\n2 7 11 15\n", "0 1", 15, 3000, 0],
      [2, "Sample 2: Unsorted pair", "3 6\n3 2 4\n", "1 2", 15, 3000, 0],
      [3, "Hidden: Negative numbers", "5 -8\n-1 -2 -3 -4 -5\n", "2 4", 20, 3000, 1],
      [4, "Hidden: Zero target with negatives", "4 0\n-10 4 10 7\n", "0 2", 25, 3000, 1],
      [5, "Hidden: Boundary first and last", "5 100\n40 12 33 7 60\n", "0 4", 25, 3000, 1],
    ],
  },
  {
    slug: "valid-parentheses",
    title: "2. Valid Parentheses",
    statement:
      "Given a single line containing a string S of characters '(', ')', '{', '}', '[' and ']' (1 <= |S| <= 100000), print YES if the brackets are properly nested and balanced, or NO otherwise.",
    default_timeout_ms: 3000,
    max_output_bytes: 1048576,
    cases: [
      [1, "Sample 1: Sequential pairs", "()[]{}\n", "YES", 15, 3000, 0],
      [2, "Sample 2: Crossed brackets", "([)]\n", "NO", 15, 3000, 0],
      [3, "Hidden: Deeply nested valid", "{[()()]}\n", "YES", 20, 3000, 1],
      [4, "Hidden: Unclosed opening brackets", "((({{\n", "NO", 25, 3000, 1],
      [5, "Hidden: Leading closing bracket", "][()\n", "NO", 25, 3000, 1],
    ],
  },
  {
    slug: "max-subarray",
    title: "3. Maximum Subarray Sum",
    statement:
      "Given N (1 <= N <= 100000) followed by N integers (-10^9 <= A[i] <= 10^9), find the contiguous non-empty subarray with the largest sum and print that sum. (Use 64-bit integers in C.)",
    default_timeout_ms: 3000,
    max_output_bytes: 1048576,
    cases: [
      [1, "Sample 1: Classic mixed array", "9\n-2 1 -3 4 -1 2 1 -5 4\n", "6", 15, 3000, 0],
      [2, "Sample 2: Single element", "1\n-5\n", "-5", 15, 3000, 0],
      [3, "Hidden: All negative integers", "5\n-8 -3 -6 -2 -5\n", "-2", 20, 3000, 1],
      [4, "Hidden: 64-bit overflow check", "3\n2000000000 2000000000 2000000000\n", "6000000000", 25, 3000, 1],
      [5, "Hidden: Alternating spikes", "6\n5 -4 6 -3 4 -1\n", "8", 25, 3000, 1],
    ],
  },
  {
    slug: "longest-unique-substring",
    title: "4. Longest Substring Without Repeating Characters",
    statement:
      "Given a single line string S of lowercase English letters (1 <= |S| <= 100000), print the length of the longest contiguous substring without duplicate characters.",
    default_timeout_ms: 3000,
    max_output_bytes: 1048576,
    cases: [
      [1, "Sample 1: Repeating cycle", "abcabcbb\n", "3", 15, 3000, 0],
      [2, "Sample 2: Identical chars", "bbbbb\n", "1", 15, 3000, 0],
      [3, "Hidden: Substring vs subsequence trap", "pwwkew\n", "3", 20, 3000, 1],
      [4, "Hidden: Full 26-letter alphabet", "abcdefghijklmnopqrstuvwxyz\n", "26", 25, 3000, 1],
      [5, "Hidden: Single character", "z\n", "1", 25, 3000, 1],
    ],
  },
];

export function seedProblems(db) {
  const insertProblem = db.prepare(
    `INSERT INTO problems
       (slug, title, statement, default_timeout_ms, max_output_bytes)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET
       title = excluded.title,
       statement = excluded.statement,
       default_timeout_ms = excluded.default_timeout_ms,
       max_output_bytes = excluded.max_output_bytes`
  );
  const selectProblem = db.prepare("SELECT id FROM problems WHERE slug = ?");
  const insertCase = db.prepare(
    `INSERT INTO test_cases
       (problem_id, case_order, name, stdin, expected_output, points, timeout_ms, is_hidden)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(problem_id, case_order) DO UPDATE SET
       name = excluded.name,
       stdin = excluded.stdin,
       expected_output = excluded.expected_output,
       points = excluded.points,
       timeout_ms = excluded.timeout_ms,
       is_hidden = excluded.is_hidden`
  );

  const txn = db.transaction(() => {
    for (const prob of CATALOG) {
      insertProblem.run(
        prob.slug,
        prob.title,
        prob.statement,
        prob.default_timeout_ms,
        prob.max_output_bytes
      );
      const row = selectProblem.get(prob.slug);
      if (!row) continue;

      for (const tc of prob.cases) {
        insertCase.run(row.id, ...tc);
      }
    }
  });

  txn();
  return listProblems(db);
}

export function listProblems(db) {
  const slugs = CATALOG.map((problem) => problem.slug);
  return db
    .prepare(
      `SELECT p.id, p.slug, p.title, p.statement, p.default_timeout_ms,
              COUNT(tc.id) AS test_case_count
       FROM problems p
       LEFT JOIN test_cases tc ON tc.problem_id = p.id
       WHERE p.slug IN (${slugs.map(() => "?").join(", ")})
       GROUP BY p.id
       ORDER BY p.id ASC`
    )
    .all(...slugs);
}

export function getProblemWithCases(db, slug) {
  if (!CATALOG.some((problem) => problem.slug === slug)) return null;

  const problem = db
    .prepare("SELECT * FROM problems WHERE slug = ?")
    .get(slug);
  if (!problem) return null;

  const testCases = db
    .prepare(
      `SELECT id, case_order, name, stdin, expected_output, points, timeout_ms, is_hidden
       FROM test_cases
       WHERE problem_id = ?
       ORDER BY case_order ASC`
    )
    .all(problem.id);

  return { problem, testCases };
}

export function createSubmission(db, { problemId, language, sourceCode }) {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO submissions (id, problem_id, language, source_code, status)
     VALUES (?, ?, ?, ?, 'pending')`
  ).run(id, problemId, language, sourceCode);
  return id;
}

export function getSubmissionRecord(db, submissionId) {
  const submission = db
    .prepare("SELECT * FROM submissions WHERE id = ?")
    .get(submissionId);
  if (!submission) return null;

  const cases = db
    .prepare(
      `SELECT sc.*, COALESCE(tc.is_hidden, 1) AS is_hidden
       FROM submission_cases sc
       LEFT JOIN test_cases tc ON tc.id = sc.test_case_id
      WHERE sc.submission_id = ?
       ORDER BY sc.case_index ASC`
    )
    .all(submissionId);

  return { submission, cases };
}

export function markSubmissionRunning(db, submissionId) {
  db.prepare(
    `UPDATE submissions
     SET status = 'running',
         error_message = NULL,
         finished_at = NULL
     WHERE id = ? AND status = 'pending'`
  ).run(submissionId);
}

export function markSubmissionFailed(db, submissionId, errorMessage) {
  db.prepare(
    `UPDATE submissions
     SET status = 'failed',
         error_message = ?,
         finished_at = datetime('now')
     WHERE id = ?`
  ).run(errorMessage, submissionId);
}

export function saveGradingReport(db, submissionId, testCaseRows, report) {
  const saveTxn = db.transaction(() => {
    db.prepare(
      `UPDATE submissions
       SET status = 'completed',
           verdict = ?,
           score = ?,
           max_score = ?,
           passed_count = ?,
           total_cases = ?,
           elapsed_ms = ?,
           compile_stderr = ?,
           finished_at = datetime('now')
       WHERE id = ?`
    ).run(
      report.verdict,
      report.score,
      report.maxScore ?? 100,
      report.passedCount,
      report.totalCases,
      report.elapsedMs ?? 0,
      report.compileStderr ?? null,
      submissionId
    );

    db.prepare("DELETE FROM submission_cases WHERE submission_id = ?").run(
      submissionId
    );

    const insertCaseResult = db.prepare(
      `INSERT INTO submission_cases
         (submission_id, test_case_id, case_index, name, verdict,
          points_earned, max_points, exit_code, oom_killed,
          stdout_truncated, stderr_truncated, elapsed_ms, stdout, stderr)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const c of report.cases ?? []) {
      const matchedDbCase = testCaseRows?.[c.index] ?? null;
      insertCaseResult.run(
        submissionId,
        matchedDbCase?.id ?? null,
        c.index,
        c.name,
        c.verdict,
        c.pointsEarned,
        c.maxPoints,
        c.exitCode ?? null,
        c.oomKilled ? 1 : 0,
        c.stdoutTruncated ? 1 : 0,
        c.stderrTruncated ? 1 : 0,
        c.elapsedMs ?? 0,
        c.stdout ?? null,
        c.stderr ?? null
      );
    }
  });

  saveTxn();
}
