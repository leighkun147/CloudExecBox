# CloudExecBox Repository Guide

## 1. Purpose and scope

CloudExecBox is a small online judge for C and Python submissions. The current
application serves a browser interface and Express API, stores problems and
grading reports in SQLite, and uses Docker runner images to compile/run user
programs with resource and network restrictions.

This guide describes the files that are in the repository and, importantly,
distinguishes the **implemented application** from architecture described as a
goal in older planning documents. The implementation is the source of truth
for runtime behavior.

## 2. Current implementation at a glance

```text
Browser
  ├─ GET  /api/problems?q=...       list/filter problems
  ├─ GET  /api/problems/:slug       statement and public samples
  ├─ POST /api/submit               create record, grade synchronously, return ID
  └─ GET  /api/submissions/:id      read saved verdict and case results
           │
           ▼
Express (Node.js)
  ├─ SQLite (better-sqlite3): catalog, test cases, submissions, results
  └─ Grader
       └─ Execution worker
            ├─ temporary per-run directory
            ├─ Docker C compiler image (for C)
            └─ Docker Python or C runner image
```

In the deployed layout, Nginx can proxy browser/API traffic to Express on
`127.0.0.1:3000`, while systemd runs the Express process. Nginx, systemd, and
Azure configuration files are deployment artifacts; they do not add a queue to
the application.

### Important implementation facts

- **Redis/BullMQ is not integrated into the current app.** Redis is mentioned in
  the README, implementation plan, and VM bootstrap instructions, but the
  current Node dependencies and API code do not connect to Redis or enqueue jobs.
- **Submissions are graded synchronously.** `POST /api/submit` awaits the full
  grading operation before responding with HTTP `201`; it is not the documented
  asynchronous `202` flow.
- **The frontend does not poll.** It waits for the submit request, then fetches
  the saved submission once.
- **SQLite is the only application database.** The default database path is
  `excution_worker&deterministic_grader/grader.db`. The database and its WAL
  files are runtime state and are ignored by Git.
- **The active API supports `AC`, `WA`, `CE`, `RE`, `TLE`, and `MLE`.** Some
  documentation also discusses `OLE`, but there is no `OLE` verdict in the
  database constraints or active grader verdict logic.
- **The runner limits are implemented in `excution_worker.js`.** They include
  CPU, memory, process count, read-only root filesystem, a bounded `/tmp`,
  network isolation, and captured-output byte limits. See the security notes
  below for the difference between bounded capture and forcibly stopping a
  program that emits too much output.

## 3. Repository layout

```text
.
├── .github/
│   └── ISSUE_TEMPLATE/
│       └── bug_report.md
├── .gitignore
├── CONTRIBUTING.md
├── LICENSE
├── README.md
├── Runners/
│   ├── Dockerfile.c
│   ├── Dockerfile.python
│   └── note.md
├── azure-vm-infrastructure-provisioning-specification.md
├── c&python-test-codes.md
├── deploy/
│   ├── nginx/
│   │   ├── README.md
│   │   ├── cloudexecbox-bootstrap.conf
│   │   └── cloudexecbox.conf
│   └── systemd/
│       └── cloudexecbox.service
├── excution_worker&deterministic_grader/
│   ├── cli_runner.js
│   ├── db.js
│   ├── excution_worker.js
│   ├── grader.js
│   ├── outcome-codes.md
│   ├── package-lock.json
│   ├── package.json
│   ├── phase2_note.md
│   ├── server.js
│   └── testrunner.js
├── frontend/
│   └── index.html
├── repo.md
├── step_by_step_implementation_plan.md
├── test codes/
│   ├── test_01_fs_tmpfs.c
│   ├── test_02_memory_oom.c
│   ├── test_03_pids_limit.c
│   ├── test_04_network_none.c
│   ├── test_05_cpu_quota.c
│   ├── test_06_timeout_loop.c
│   └── test_07_python_probe.py
└── test.md
```

The misspelling in `excution_worker&deterministic_grader` is the directory's
actual name and is used in imports, scripts, and deployment paths. Preserve it
unless performing a coordinated rename.

## 4. Runtime request and grading flow

### 4.1 Application startup

1. `server.js` creates the Express application and configures JSON parsing with
   a `64 KB` request-body limit.
2. It serves the `frontend/` directory as static content.
3. It opens SQLite, creates the schema if needed, and upserts the built-in
   problem/test-case catalog with `seedProblems`.
4. It listens on `HOST` and `PORT`, defaulting to `127.0.0.1:3000`.

### 4.2 Submission path

1. The browser sends `slug`, `language`, and `sourceCode` to `POST /api/submit`.
2. The API validates the types, accepted languages (`c` or `python`), and
   non-empty source. It resolves the problem and creates a SQLite submission row
   with status `running`.
3. The server maps the database test cases into the grader's input format and
   **awaits** `gradeSubmission`.
4. The grader runs the cases sequentially. For each case, it invokes
   `runSubmission`; each invocation creates a separate temporary directory.
5. For C, the worker compiles `main.c` in a Docker compiler container, then
   starts an execution container. For Python, it writes `main.py` and starts
   the Python execution container.
6. Results are saved in one SQLite transaction: the submission row is updated
   and its case rows are replaced.
7. The API returns HTTP `201` with `{ "submissionId": "..." }`. The UI then
   requests `GET /api/submissions/:id` and renders the stored report.

Because grading is awaited in step 3, the request remains open for the duration
of grading. There is no durable job queue, background worker service, or
concurrency control in the current request path.

### 4.3 API endpoints

| Method and path | Behavior |
| --- | --- |
| `GET /api/problems?q=<text>` | Returns catalog entries; the optional query filters title or slug case-insensitively. |
| `GET /api/problems/:slug` | Returns the problem statement and up to two non-hidden sample cases. |
| `POST /api/submit` | Validates and grades a submission synchronously; returns its ID after grading completes. |
| `GET /api/submissions/:id` | Returns submission status/verdict/score/metrics and saved case summaries. Hidden case names are replaced with generic names. |

Submission request shape:

```json
{
  "slug": "two-sum",
  "language": "python",
  "sourceCode": "..."
}
```

The API uses HTTP `400` for invalid payloads, `404` for unknown problems or
submissions, `201` for a completed grading request, and `500` for grading
failures.

## 5. Application code files

### `excution_worker&deterministic_grader/server.js`

Express HTTP entry point and frontend static-file host.

- **Startup:** resolves the frontend path, creates the Express app, installs
  JSON/static middleware, opens/seeds the database, and starts the listener.
- **`GET /api/problems`:** parses `q`, calls `listProblems`, and filters the
  catalog by title/slug.
- **`GET /api/problems/:slug`:** calls `getProblemWithCases`; returns a 404 for
  an unknown slug and returns only public samples to the browser.
- **`GET /api/submissions/:id`:** loads the submission and case rows, maps
  database field names to the API response shape, and hides private test names.
- **`POST /api/submit`:** validates request values, looks up the problem,
  inserts the submission, constructs grader cases, awaits grading, and returns
  the submission ID. Its error path attempts to mark an already-created
  submission failed, logs the underlying error, and returns a generic 500
  response.
- **Configuration:** `HOST` and `PORT` environment variables override the
  loopback/3000 defaults.

### `excution_worker&deterministic_grader/db.js`

SQLite schema, built-in catalog, and data-access functions.

- **`openGraderDb(dbPath)`:** opens a `better-sqlite3` database, enables foreign
  keys, WAL journaling, and a 5-second busy timeout; creates tables if absent.
  The default file is `grader.db` beside this module.
- **Schema tables:**
  - `problems`: slug, title, statement, default timeout, output-byte setting,
    and creation time.
  - `test_cases`: problem relation, ordered input/expected output, points,
    optional timeout, and public/hidden flag.
  - `submissions`: source, language, status, verdict, score, summary metrics,
    errors, and timestamps.
  - `submission_cases`: per-case verdict, scoring, process/OOM/output metadata,
    execution time, stdout, and stderr.
- **`CATALOG`:** defines four seeded problems—Two Sum, Valid Parentheses,
  Maximum Subarray Sum, and Longest Substring Without Repeating Characters—with
  five tests each. The first two cases per problem are public; the others are
  hidden.
- **`seedProblems(db)`:** transactionally upserts problem and test-case values,
  then returns the catalog listing. Re-running startup refreshes these seeded
  values.
- **`listProblems(db)`:** returns only known catalog slugs with a test-case
  count.
- **`getProblemWithCases(db, slug)`:** rejects slugs outside the built-in
  catalog and returns the problem plus all ordered test cases for internal use.
- **`createSubmission(db, ...)`:** creates a UUID and stores source/language
  with initial status `running`.
- **`getSubmissionRecord(db, submissionId)`:** retrieves a submission and its
  ordered case rows, joining hidden/public metadata.
- **`markSubmissionFailed(db, submissionId, errorMessage)`:** sets failed
  status, error, and completion time.
- **`saveGradingReport(db, submissionId, testCaseRows, report)`:** transactionally
  saves summary verdict/score/metrics, clears old case rows, and inserts the
  new case results.

### `excution_worker&deterministic_grader/grader.js`

Deterministic test-case execution and score aggregation.

- **`normalizeOutput(str)`:** changes CRLF to LF and trims trailing whitespace;
  leading whitespace is retained.
- **`classifyCaseResult(execResult, expectedOutput)`:** preserves execution
  verdicts `CE`, `TLE`, `MLE`, and `RE`; otherwise compares normalized stdout
  against expected output and returns `AC` or `WA`.
- **`resolveOverallVerdict(caseResults, totalCases)`:** returns `RE` for no
  cases, prioritizes any `CE`, returns `AC` if every case passes, then
  prioritizes `MLE`, `TLE`, and `RE`; otherwise returns `WA`.
- **`gradeSubmission(options)`:** executes cases sequentially, applies each
  case's optional timeout, normalizes positive case weights to a 100-point
  maximum, collects case metrics, stops at the first compile error, computes
  the final verdict and score, and optionally persists the report.
- If no test cases are provided, it creates and optionally persists an empty
  report with verdict `RE` and score `0`.
- Per-case points are awarded only for `AC`. A fully accepted submission is
  assigned exactly 100 points; otherwise the accumulated weighted points are
  rounded to two decimals.

### `excution_worker&deterministic_grader/excution_worker.js`

Docker-backed compiler/executor for one language/test-case run. The exported
`runSubmission` function is the boundary between the grader and sandbox.

- **Runner image selection:** `runner-c:latest` for C and
  `runner-python:latest` for Python.
- **`createBoundedCollector(maxBytes)`:** buffers up to a byte ceiling for one
  output stream and records whether bytes were truncated.
- **`cleanupChildProcess(...)`:** removes listeners and destroys child-process
  streams after command completion.
- **`runCommand(cmd, args, options)`:** invokes a child process with
  `shell: false`, captures bounded stdout/stderr, writes stdin, enforces an
  optional wall-clock timeout, and resolves with exit/timeout/output details.
- **`detectOomKilled(containerName)`:** uses `docker inspect` to check the
  container's OOM-killed state after exit code 137.
- **`forceRemoveContainer(containerName)`:** attempts forced Docker container
  removal.
- **`normalizeOutput(text)`:** normalizes line endings and trims both leading
  and trailing whitespace. The production grader performs its own comparison
  using the stricter `grader.js` normalization.
- **`runSubmission(options)`:** validates the language, generates a unique job
  and container name, creates a temporary work directory, writes source,
  compiles C where needed, runs the program, classifies execution outcome,
  returns output/metrics, and cleans up the container and temporary directory
  in `finally`.
- C compilation uses `gcc -O2` in a separate container with the job directory
  mounted read-write. Program execution mounts that directory read-only.

Current execution container flags:

| Flag | Effect |
| --- | --- |
| `-i` | Keeps stdin open so the submission receives its test input. |
| `--cpus=0.5` | Limits CPU bandwidth to half a CPU. |
| `--network none` | Removes normal external network connectivity. |
| `--pids-limit 32` | Caps processes in the container. |
| `--memory=128m --memory-swap=128m` | Caps memory and disables additional swap allowance. |
| `--read-only` | Makes the container root filesystem read-only. |
| `--tmpfs /tmp:rw,noexec,nosuid,size=16m` | Provides bounded temporary scratch space without execution or set-ID behavior. |
| `-v <jobDir>:/work:ro` | Makes submitted source and compiled binary read-only during execution. |

The runner images also specify the unprivileged UID/GID `65534:65534`.

### `excution_worker&deterministic_grader/cli_runner.js`

Interactive terminal interface to the same SQLite catalog and grader.

- **`readCodeAndSubmit(rl)`:** reads multiline source until a line containing
  `SUBMIT` or `EOF`.
- **`main()`:** opens/seeds SQLite, lists problems, prompts for a problem and
  language, reads code, creates a submission, grades it, prints case/report
  output, verifies the saved record, and closes readline/database resources in
  `finally`.
- Accepts `py` as an alias for `python`. Empty source, invalid language, and
  unknown slugs are rejected.

### `excution_worker&deterministic_grader/testrunner.js`

Standalone regression harness for the execution/grading layer.

- Defines five algorithm test cases for a maximum-element problem.
- Defines six submissions with expected outcomes: accepted C, partially
  correct Python, C compilation error, Python runtime error, Python infinite
  loop, and C memory overuse.
- **`main()`:** runs every scenario with `gradeSubmission`, prints verdict,
  score, per-case details, and sets a failing process exit code if any expected
  result differs.
- The timeout-specific cases use shorter per-case timeouts so the TLE test
  finishes without waiting for the normal limit.

### `excution_worker&deterministic_grader/package.json`

Defines the Node package as ES modules and lists the runtime dependencies:
`better-sqlite3` and `express`. It does not declare Redis/BullMQ or npm scripts.

### `excution_worker&deterministic_grader/package-lock.json`

Pins the exact npm dependency tree and integrity metadata for reproducible
`npm ci` installs. Update it together with `package.json` when dependencies
change.

## 6. Browser interface

### `frontend/index.html`

Single-file UI containing markup, CSS, and browser-side JavaScript; there is no
separate frontend build system.

**Interface capabilities**

- Dark responsive-style layout with problem search/list, statement/sample
  display, language selector, source textarea, submit control, and results.
- Uses the same-origin `/api` endpoints, so the Express app or Nginx proxy
  serves both UI and API.
- Displays supported verdict badges and per-case points/time.
- Uses `textContent`/DOM node construction for problem and result content rather
  than interpolating API values into HTML markup.

**Browser functions**

- `requestJson(url, options)`: performs `fetch`, parses JSON when available, and
  throws an error for non-success HTTP responses.
- `createVerdictBadge(verdict)`: creates a styled badge for known active
  verdicts.
- `loadProblems(query)`: fetches and renders filtered problem results; a
  sequence counter prevents stale search responses from replacing newer ones.
- `renderProblemList()`: builds the selectable problem list with mouse and
  keyboard activation.
- `selectProblem(slug)`: fetches the statement and public samples, ignores
  stale selection results, updates the page, and supplies starter code when
  the editor is empty.
- Search input reloads the problem list. Language changes replace the editor
  content with a minimal starter program.
- Submit handler disables the button, posts code, waits for the response,
  fetches the saved submission once, and displays summary and case results.
  There is no polling loop in the current UI.

## 7. Runner images and sandbox experiment files

### `Runners/Dockerfile.c`

Builds the C compiler/runtime image from Alpine 3.20.

- Installs `gcc` and `musl-dev`.
- Uses `/code` as the working directory and assigns it to UID/GID 65534.
- Runs the default process as UID/GID 65534.
- Adds the OCI source-repository label.

### `Runners/Dockerfile.python`

Builds the Python runtime image from `python:3.12-alpine`.

- Uses `/code` as the working directory and assigns it to UID/GID 65534.
- Runs as UID/GID 65534.
- Sets `PYTHONDONTWRITEBYTECODE=1` and `PYTHONUNBUFFERED=1`.
- Adds the OCI source-repository label.

### `Runners/note.md`

Lab notes recording manual runner-image checks and experiments involving
read-only mounts/root filesystems, `/tmp` tmpfs, memory limits, PID limits,
network isolation, CPU throttling, timeouts, and Python startup. It is
experimental documentation, not executable automation.

### `test codes/test_01_fs_tmpfs.c`

Checks that writing to read-only `/work` is blocked while a small file can be
written to the bounded `/tmp` tmpfs. The comments give Docker compile/run
commands.

### `test codes/test_02_memory_oom.c`

Allocates and touches 256 MiB in page-sized steps to exercise the 128 MiB
container memory cap. Its comments give compile/run commands and expected
OOM-kill behavior.

### `test codes/test_03_pids_limit.c`

Calls `fork()` repeatedly and reaps children to demonstrate that
`--pids-limit 32` blocks further process creation.

### `test codes/test_04_network_none.c`

Attempts an IPv4 TCP connection to `1.1.1.1:80` to demonstrate the effect of
`--network none`.

### `test codes/test_05_cpu_quota.c`

Runs a deliberately long volatile arithmetic loop and measures elapsed
monotonic-clock time to compare Docker CPU quotas.

### `test codes/test_06_timeout_loop.c`

Prints a marker, flushes stdout, and loops forever so an external timeout can
demonstrate process termination.

### `test codes/test_07_python_probe.py`

Mode-driven Python probe:

- `basic`: reports the process UID.
- `tmpfs`: attempts a `/tmp` write.
- `net`: attempts an external connection and reports the socket error.
- Any other mode reports an unknown mode.

### `c&python-test-codes.md`

Documentation copy of the seven C/Python sandbox probes above, with Docker
compile/run examples and the security property each test is intended to
exercise. Use the actual scripts under `test codes/` as the executable source.

## 8. Deployment and infrastructure

### `deploy/systemd/cloudexecbox.service`

Runs `node server.js` as `azureuser` from the worker directory. It waits for and
requires Docker, binds Express to loopback port 3000 through environment
variables, restarts on failure, and is installable/enablable as a systemd
service. The working directory is an absolute VM path and may need adjustment
for another installation.

### `deploy/nginx/cloudexecbox-bootstrap.conf`

Temporary HTTP-only Nginx site configuration used before a TLS certificate
exists. Serves the ACME HTTP challenge from `/var/www/letsencrypt`; other paths
proxy to Express on loopback. It sets proxy headers, a 64 KB body limit, and a
180-second proxy read timeout.

### `deploy/nginx/cloudexecbox.conf`

Final Nginx configuration:

- Port 80 serves the ACME challenge and redirects other requests to HTTPS.
- Port 443 serves the configured Let's Encrypt certificate.
- Enables TLS 1.2/1.3, HSTS, `nosniff`, and a referrer policy.
- Proxies frontend and API requests to the loopback Express listener.
- Keeps the Node port behind the proxy rather than serving it directly to the
  public network.

### `deploy/nginx/README.md`

Operational guide for DNS verification, allowing HTTPS in the Azure NSG,
installing runtime packages, building runner images, installing/starting
systemd, using the bootstrap Nginx site for Certbot HTTP validation, switching
to the final TLS config, and checking certificate renewal.

### `azure-vm-infrastructure-provisioning-specification.md`

Azure reference document covering the intended VM/network setup, Azure CLI
provisioning commands, budget alert example, guest bootstrap commands, Redis
container setup, and HTTPS deployment pointer. Treat its provisioning status,
resource values, and bootstrap assumptions as time-sensitive documentation;
verify them against the live Azure environment before relying on them. Redis
installation in this document is not evidence that the application uses Redis.

## 9. Project documentation and repository metadata

### `README.md`

Project overview, design goals, architecture diagram, technology choices,
grading/security descriptions, intended repository layout, quick-start
directions, and planned deliverables. Some sections describe desired
asynchronous Redis/BullMQ behavior and files that are not present in the
repository. For the actual API and queue status, use Sections 2–4 of this guide
and inspect the current code.

### `step_by_step_implementation_plan.md`

Chronological KVM-to-Azure project plan: host setup, runner images, executor
and grader, a proposed SQLite/Redis/BullMQ queue and API, frontend/Nginx,
security/load tests, and Azure deployment. It is a plan, not a guarantee that
all listed phases or files were implemented.

### `excution_worker&deterministic_grader/phase2_note.md`

Historical notes for the earlier execution-worker phase: ESM setup, worker
design, sandbox flags, output handling, exit-code interpretation, cleanup, and
test harness. Some statements refer to an earlier project layout and
pre-database phase.

### `excution_worker&deterministic_grader/outcome-codes.md`

Short glossary for `AC`, `WA`, `CE`, `TLE`, `MLE`, and `RE`. It does not include
`OLE`; the active implementation likewise does not implement a separate OLE
verdict.

### `CONTRIBUTING.md`

Minimal contribution workflow: fork, create a feature branch, make clear
commits, and open a pull request against `main`.

### `LICENSE`

MIT License terms for reuse, modification, distribution, and warranty/liability
disclaimers.

### `.gitignore`

Excludes installed Node dependencies, npm/yarn logs, SQLite database and
journal files, local execution artifacts, common OS/editor files, and named
local notes. In particular, `grader.db`, `grader.db-wal`, and
`grader.db-shm` are runtime state rather than tracked source.

### `.github/ISSUE_TEMPLATE/bug_report.md`

GitHub issue template prompting a reporter for a bug description and
reproduction steps; it applies the `bug` label.

### `test.md`

One-line placeholder noting test scripts; the actual test documentation is in
`c&python-test-codes.md` and the executable files under `test codes/`.

### `repo.md`

This repository guide: source-of-truth architecture, per-file inventory,
function summaries, runtime behavior, test/deployment locations, and known
documentation/implementation differences.

## 10. Database model and result semantics

### Relationships

```text
problems 1 ─── * test_cases
problems 1 ─── * submissions
submissions 1 ─── * submission_cases
test_cases 1 ─── * submission_cases (optional reference)
```

### Status and verdict meanings

Submission status is constrained to `pending`, `running`, `completed`, or
`failed`. In the current API path, a newly inserted record starts as `running`;
a persisted grading report sets it to `completed`. Infrastructure/application
exceptions can set it to `failed`.

| Verdict | Meaning in the current grader |
| --- | --- |
| `AC` | All test cases passed. |
| `WA` | Execution completed but one or more outputs did not match. |
| `CE` | C compilation failed. |
| `RE` | Runtime failed or there were no test cases. |
| `TLE` | Worker timeout fired during execution. |
| `MLE` | Docker reported that the execution container was OOM-killed. |

The schema's verdict constraints do not accept `OLE`. Output streams are
bounded in memory and truncation metadata is recorded, but truncation is not
currently converted to a dedicated verdict or used to stop the container
immediately.

## 11. Running and validating locally

Run commands from the repository root unless noted:

```bash
# Build the runner images using the Dockerfiles in Runners/
docker build -t runner-c:latest -f Runners/Dockerfile.c Runners
docker build -t runner-python:latest -f Runners/Dockerfile.python Runners

# Install locked Node dependencies
cd 'excution_worker&deterministic_grader'
npm ci

# Run the grading regression harness (requires Docker and both runner images)
node testrunner.js

# Start the API and frontend (requires Docker and both runner images for grading)
node server.js
```

The package has no npm `test` or `start` script; invoke the JavaScript entry
files directly. The harness includes an intentional infinite loop and memory
overuse case. Run it only on a host where Docker execution is acceptable.

For manual security probes, see `test codes/` and `c&python-test-codes.md`.
Those files are focused container experiments; they are not automatically run
by `testrunner.js`.

## 12. Known gaps and interpretation notes

These are useful distinctions when extending or presenting the project:

1. **Queue architecture is planned, not implemented.** There is no Redis
   client, BullMQ dependency, producer, consumer, or queue configuration in the
   runtime package.
2. **The API is synchronous.** The README/plan describe immediate `202`
   acceptance and later polling; the current server awaits grading and returns
   `201`, and the frontend fetches results once after that.
3. **No dedicated worker process exists.** The API process invokes grading
   directly.
4. **C compilation is invoked within each `runSubmission` call.** Since the
   grader calls that once per test case, a C solution is recompiled for each
   case rather than once per submission.
5. **Output truncation is metadata, not an OLE result.** The collectors stop
   retaining additional bytes after their cap, but they do not themselves kill
   the producing process.
6. **Compile diagnostics are not consistently propagated to the top-level
   field.** The worker returns compile stderr as `stderr`, while the grader
   checks for `compileStderr`; the CE verdict is preserved, but the
   `compileStderr` report field may remain empty.
7. **Security flags differ from some documentation examples.** The active
   `HARDENED_RUN_FLAGS` list does not set every flag mentioned in the README or
   historical notes (for example `--cap-drop=ALL`, `--security-opt
   no-new-privileges`, or `--log-driver=none`). Do not claim those are applied
   by the current worker.
8. **Database catalog is code-seeded.** The four available problems and their
   test cases are in `db.js`; there is no separate migrations or admin/catalog
   management system in the tracked tree.
9. **Deployment instructions contain environment-specific paths and
   assumptions.** Adjust paths, hostname, certificate, and VM/network details
   for the target environment.

Use the implementation files for current behavior and treat planning,
historical, and lab-note files as context unless the behavior is verified in
code.
