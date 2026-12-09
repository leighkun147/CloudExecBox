import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  openGraderDb,
  seedProblems,
  listProblems,
  getProblemWithCases,
  createSubmission,
} from "./db.js";
import { gradeSubmission } from "./grader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "../frontend");

const app = express();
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
  const sampleCases = data.testCases.slice(0, 2);
  res.json({ problem: data.problem, sampleCases });
});

app.post("/api/submit", async (req, res) => {
  try {
    const { slug, language, sourceCode } = req.body || {};
    if (!slug || !["c", "python"].includes(language) || !sourceCode?.trim()) {
      return res.status(400).json({ error: "Provide slug, language (c|python), and non-empty sourceCode." });
    }

    const data = getProblemWithCases(db, slug);
    if (!data) return res.status(404).json({ error: "Problem not found" });

    const submissionId = createSubmission(db, {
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

    const report = await gradeSubmission({
      language,
      sourceCode,
      testCases: mappedCases,
      testCaseRows: data.testCases,
      submissionId,
      db,
      timeoutMs: data.problem.default_timeout_ms,
      maxOutputBytes: data.problem.max_output_bytes,
    });

    res.json({ submissionId, ...report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`CloudExecBox UI running at http://localhost:${PORT}`);
});
