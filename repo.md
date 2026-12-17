# CloudExecBox Repository Guide

## 1. Purpose and scope

CloudExecBox is a small online judge for C and Python submissions. The browser
and Express API accept submissions, Redis/BullMQ buffers grading jobs, a
separate worker grades them with Docker runner images, and SQLite stores
problems, status, and results.

This guide describes the files that are in the repository and distinguishes
the **implemented application** from architecture described as a goal in older
planning documents. The implementation is the source of truth for runtime
behavior.

## 2. Current implementation at a glance

```text
Browser
  ├─ GET  /api/problems?q=...       list/filter problems
  ├─ GET  /api/problems/:slug       statement and public samples
  ├─ POST /api/submit               persist pending job, return 202 + ID
  └─ GET  /api/submissions/:id      poll status and read final case results
           │
           ▼
Express (Node.js)
  ├─ SQLite: catalog, test cases, submissions, results
  └─ BullMQ Queue ────────────────┐
                                  ▼
                         Redis (127.0.0.1:6379)
                                  │
                                  ▼
                         BullMQ Worker (concurrency 2)
                           └─ Grader → Docker executor
                                ├─ temporary per-run directory
                                ├─ Docker C compiler image (for C)
                                └─ Docker Python or C runner image
```

In the deployed layout, Nginx can proxy browser/API traffic to Express on
`127.0.0.1:3000`. Separate systemd units run the API and grading worker.
Redis is bound to loopback and should not be exposed publicly.

### Important implementation facts

- **Redis/BullMQ handles job buffering.** The API enqueues `grade` jobs in the
  `cloudexec-submissions` queue. The worker consumes them with concurrency 2 by
  default (`WORKER_CONCURRENCY` can override it).
- **Submission grading is asynchronous relative to HTTP.** The API records a
  `pending` submission, enqueues the job, and returns HTTP `202`. The worker
  changes it to `running` and stores a final `completed` or `failed` status.
- **The frontend polls** `GET /api/submissions/:id` every 400 ms until a
  terminal status is returned.
- **SQLite stores application records.** The default database path is
  `excution_worker&deterministic_grader/grader.db`; API and worker processes
  share it. The database and its WAL files are runtime state ignored by Git.
- **Redis stores queue state.** The application expects Redis at
  `REDIS_HOST`/`REDIS_PORT`, defaulting to `127.0.0.1:6379`.
- **The active API supports `AC`, `WA`, `CE`, `RE`, `TLE`, and `MLE`.** Some
  documentation also discusses `OLE`, but there is no `OLE` verdict in the
  database constraints or active grader verdict logic.
- **The runner limits are implemented in `excution_worker.js`.** They include
  CPU, memory, process count, read-only root filesystem, a bounded `/tmp`,
  network isolation, and captured-output byte limits. Output truncation is not
  currently a separate verdict.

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
├── c&python-test-codes.md
├── deploy/
│   ├── nginx/
│   │   ├── README.md
│   │   ├── cloudexecbox-bootstrap.conf
│   │   └── cloudexecbox.conf
│   └── systemd/
│       ├── cloudexec-api.service
│       └── cloudexec-worker.service
├── excution_worker&deterministic_grader/
│   ├── cli_runner.js
│   ├── db.js
│   ├── db.test.js
│   ├── excution_worker.js
│   ├── grader.js
│   ├── outcome-codes.md
│   ├── package-lock.json
│   ├── package.json
│   ├── phase2_note.md
│   ├── queue.js
│   ├── server.js
│   ├── testrunner.js
│   └── worker.js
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
   a `64 KB` request-body limit. `queue.js` configures BullMQ/Redis.
2. It serves the `frontend/` directory as static content.
3. It opens SQLite, creates the schema if needed, and upserts the built-in
   problem/test-case catalog with `seedProblems`.
4. It listens on `HOST` and `PORT`, defaulting to `127.0.0.1:3000`.
5. `worker.js` independently opens/seeds the same SQLite database and creates a
   BullMQ consumer with concurrency 2 by default.

### 4.2 Submission path

1. The browser sends `slug`, `language`, and `sourceCode` to `POST /api/submit`.
2. The API validates the types, accepted languages (`c` or `python`), and
   non-empty source. It creates a SQLite submission row with status `pending`.
3. The API adds a BullMQ `grade` job containing the submission ID, problem slug,
   language, and source code. It returns HTTP `202` once enqueueing succeeds.
   If enqueueing fails, it marks the record failed and returns HTTP `503`.
4. The worker takes jobs from Redis, changes the SQLite status to `running`, and
   loads the problem/test cases from the shared SQLite database.
5. The grader runs cases sequentially. For each case it invokes
   `runSubmission`; each invocation creates a separate temporary directory.
6. Results are saved transactionally in SQLite. BullMQ retries thrown
   infrastructure/processing errors up to three attempts with exponential
   backoff; after the final failure, the worker marks the submission `failed`.
7. The browser polls `GET /api/submissions/:id` every 400 ms and renders the
   report after status becomes `completed` or `failed`.

### 4.3 API endpoints

| Method and path | Behavior |
| --- | --- |
| `GET /api/problems?q=<text>` | Returns catalog entries; the optional query filters title or slug case-insensitively. |
| `GET /api/problems/:slug` | Returns the problem statement and up to two non-hidden sample cases. |
| `GET /api/health` | Returns `status: ok` and Redis queue counts (`waiting`, `active`, `delayed`, `failed`, `completed`); returns 503 if queue health cannot be read. |
| `POST /api/submit` | Validates, creates a pending record, enqueues a job, and returns HTTP 202 with its ID. |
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
submissions, `202` after successful enqueueing, `503` when enqueueing fails,
and `500` for other request failures.

## 5. Application code files

### `excution_worker&deterministic_grader/server.js`

Express HTTP entry point and frontend static-file host.

- **Startup:** resolves the frontend path, creates the Express app, installs
  JSON/static middleware, opens/seeds the database, imports the BullMQ queue,
  and starts the listener. `SIGINT`/`SIGTERM` closes HTTP intake and the queue
  before closing SQLite.
- **`GET /api/health`:** reads queue counts from BullMQ and returns HTTP 503 if
  Redis/queue inspection fails.
- **`GET /api/problems`:** parses `q`, calls `listProblems`, and filters the
  catalog by title/slug.
- **`GET /api/problems/:slug`:** calls `getProblemWithCases`; returns a 404 for
  an unknown slug and returns only public samples to the browser.
- **`GET /api/submissions/:id`:** loads the submission and case rows, maps
  database field names to the API response shape, and hides private test names.
- **`POST /api/submit`:** validates request values and waits up to three
  seconds for Redis before creating a pending submission. If Redis is
  unavailable at that point, it returns HTTP 503 without creating a row. Once
  the row exists, it adds a `grade` job and returns HTTP 202; an enqueue error
  attempts to mark the row failed and returns HTTP 503.
- **Configuration:** `HOST` and `PORT` environment variables override the
  loopback/3000 defaults. Redis settings are provided by `queue.js`.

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
  with initial status `pending`.
- **`markSubmissionRunning(db, submissionId)`:** changes a pending submission
  to running when the worker begins processing it.
- **`getSubmissionRecord(db, submissionId)`:** retrieves a submission and its
  ordered case rows, joining hidden/public metadata.
- **`markSubmissionFailed(db, submissionId, errorMessage)`:** sets failed
  status, error, and completion time.
- **`saveGradingReport(db, submissionId, testCaseRows, report)`:** transactionally
  saves summary verdict/score/metrics, clears old case rows, and inserts the
  new case results.

### `excution_worker&deterministic_grader/queue.js`

BullMQ producer and Redis connection configuration shared by the API and worker.

- **Redis connection:** reads `REDIS_HOST` and `REDIS_PORT`, defaulting to
  `127.0.0.1:6379`; optionally reads `REDIS_PASSWORD`.
- **`submissionQueueName`:** reads `CLOUDEXEC_QUEUE_NAME`, defaulting to
  `cloudexec-submissions`.
- **`createSubmissionQueue()`:** creates the API's BullMQ queue with three
  attempts, exponential retry backoff, bounded completed-job retention, and
  seven-day failed-job retention.
- The API producer connection limits Redis command retries so an unavailable
  Redis instance can return an HTTP error rather than holding request commands
  indefinitely. The worker connection sets `maxRetriesPerRequest: null` for
  BullMQ worker behavior.

### `excution_worker&deterministic_grader/worker.js`

Standalone BullMQ consumer process. Run it separately from `server.js`.

- Opens and seeds the shared SQLite database so it can start independently.
- **Job processor:** validates job payload values, resolves the problem/test
  cases, marks the submission running, calls `gradeSubmission`, and returns a
  compact verdict/score result to BullMQ.
- **Concurrency:** defaults to 2; `WORKER_CONCURRENCY` can override it with a
  positive integer.
- **Failure handling:** BullMQ retries thrown processing errors. After the
  configured final attempt, the worker marks the SQLite submission failed.
  Grading verdicts such as `CE`, `WA`, `TLE`, and `MLE` are saved as completed
  grading reports, not queue failures.
- **Events:** logs completed/failed jobs, worker errors, and stalled-job
  recovery.
- **Shutdown:** on `SIGTERM`/`SIGINT`, stops taking new jobs, waits for active
  jobs through `Worker.close()`, then closes SQLite. The systemd unit allows
  180 seconds for graceful shutdown.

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

### `excution_worker&deterministic_grader/db.test.js`

Node's built-in test runner checks the new persisted lifecycle: submission
creation begins in `pending`, the worker transition changes it to `running`,
grading can save it as `completed`, and queue/worker failures can mark it
`failed`.

### `excution_worker&deterministic_grader/package.json`

Defines the Node package as ES modules and lists the runtime dependencies:
`better-sqlite3`, `bullmq`, `express`, and `ioredis` (the Redis client required
by BullMQ in this setup). The `test` script runs `node --test`.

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
- `waitForSubmission(submissionId, summary)`: polls the submission endpoint
  every 400 ms and reports queued/running states until a terminal status arrives.
- Search input reloads the problem list. Language changes replace the editor
  content with a minimal starter program.
- Submit handler disables the button, posts code, then delegates to
  `waitForSubmission` and displays the saved summary/case results. Failed
  submissions display the worker error.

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

### `deploy/systemd/cloudexec-api.service`

Runs `node server.js` as `azureuser` from the worker directory. It waits for and
requires Docker, verifies the `cloudexec-redis` container before startup, binds
Express to loopback port 3000, supplies Redis host/port, restarts on failure,
and allows 30 seconds for shutdown. Its absolute working directory may need
adjustment for another installation.

### `deploy/systemd/cloudexec-worker.service`

Runs `node worker.js` as `azureuser`, with Docker group access, Redis host/port,
and worker concurrency set to 2. It waits for the API unit, verifies Redis
before startup, restarts on failure, and permits up to 180 seconds for graceful
worker shutdown.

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
installing runtime packages, building runner images, running persistent
localhost-only Redis, installing/starting the API and worker systemd units,
checking queue health, using the bootstrap Nginx site for Certbot HTTP
validation, switching to the final TLS config, and checking certificate
renewal.

### Local Azure infrastructure specification (ignored)

`azure-vm-infrastructure-provisioning-specification.md` may remain in a
developer's local working directory, but is intentionally excluded from Git
because environment-specific infrastructure details can be sensitive. It is
not part of the tracked repository file tree. Do not copy its sensitive values
into other tracked documentation. The general deployment workflow is covered
in `deploy/nginx/README.md`.

## 9. Project documentation and repository metadata

### `README.md`

Project overview, architecture diagram, technology choices, grading/security
descriptions, current repository layout, local quick-start directions, and
planned deliverables. It documents Redis/BullMQ and the split API/worker
architecture now present in the source.

### `step_by_step_implementation_plan.md`

Chronological KVM-to-Azure project plan: host setup, runner images, executor
and grader, SQLite/Redis/BullMQ queue and API, frontend/Nginx, security/load
tests, and Azure deployment. It remains a plan/history document; check the
source and deployment guide for the implemented interfaces.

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
local notes. It also excludes the local-only Azure infrastructure
specification. In particular, `grader.db`, `grader.db-wal`, and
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
`failed`. The API creates records as `pending`; the worker changes them to
`running`; a persisted grading report sets `completed`. Queue enqueue errors
and exhausted worker retries set `failed`.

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

# Start Redis bound to localhost (use a persistent volume)
docker volume create cloudexec-redis-data
docker run -d --name cloudexec-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 -v cloudexec-redis-data:/data \
  redis:7-alpine --appendonly yes --appendfsync everysec \
  --maxmemory 256mb --maxmemory-policy noeviction

# Install locked Node dependencies
cd 'excution_worker&deterministic_grader'
npm ci

# Run the grading regression harness (requires Docker and both runner images)
node testrunner.js

# Start the API in one terminal
node server.js

# Start the grading worker in a second terminal
node worker.js
```

The package has no npm `test` or `start` script; invoke the JavaScript entry
files directly. The harness includes an intentional infinite loop and memory
overuse case. Run it only on a host where Docker execution is acceptable.

For manual security probes, see `test codes/` and `c&python-test-codes.md`.
Those files are focused container experiments; they are not automatically run
by `testrunner.js`.

## 12. Known gaps and interpretation notes

These are useful distinctions when extending or presenting the project:

1. **Redis must be running for submissions.** The API can serve database-backed
   read routes independently, but enqueueing and `/api/health` require a
   reachable Redis instance.
2. **Redis durability depends on deployment configuration.** Use AOF and a
   persistent volume; `noeviction` prevents silent eviction but a full Redis
   instance rejects new writes.
3. **Concurrency is per worker process.** The default worker consumes two jobs
   at a time; launching additional worker processes increases total concurrency.
   The setting is not a host-wide CPU/RAM reservation.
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
