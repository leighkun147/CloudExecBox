# CloudExecBox — Cloud-Based Online Code Execution Platform

**CloudExecBox** is a cloud-based online code execution platform (mini online judge) designed to compile, execute, and grade C and Python submissions in isolated Docker containers. It uses Redis/BullMQ to queue submissions, SQLite to persist problems and results, and deterministic test-case grading without AI or machine learning models.

---

## 1. Project Goal

The objective of this project is to engineer a secure, scalable, and reproducible remote code execution (RCE) system that supports multiple programming languages (starting with **Python 3** and **C**). The platform is designed to:

1. Accept user-submitted source code through a lightweight web interface.
2. Decouple request intake from code execution using an asynchronous message queue so traffic spikes never crash the server.
3. Execute untrusted code inside ephemeral, hardened Docker containers with strict CPU, memory, process, filesystem, and network isolation.
4. Grade submissions deterministically by comparing captured `stdout` against predefined test cases and measuring execution time and resource usage to return a score out of 100.
5. Demonstrate full parity between a local **Ubuntu KVM virtual server** (development & security testing) and a **Microsoft Azure Linux VM** (production cloud deployment).

---

## 2. System Architecture

~~~text
+-------------------------------------------------------+
|   Web Browser (HTML5 / CSS3 / Vanilla JavaScript)    |
+---------------------------+---------------------------+
                            |
                            | 1. POST /api/submit (202 Accepted)
                            | 6. GET  /api/submissions/:id (Polling)
                            v
+-------------------------------------------------------+
|         Nginx Reverse Proxy & Static File Server      |
+---------------------------+---------------------------+
                            |
                            v
+-------------------------------------------------------+
|          REST API Server (Node.js + Express)          |
+-------------+---------------------------+-------------+
              |                           ^
              | 2. Enqueue Job            | 5. Read Status, Score & Metrics
              v                           |
+---------------------------+   +---------+-------------+
| Message Queue (Redis +    |   | SQLite Database       |
| BullMQ)                   |   | (Problems, Test Cases,|
+-------------+-------------+   |  Submissions)         |
              |                 +---------^-------------+
              | 3. Pull Job               |
              | (Bounded Concurrency)     | 4b. Save Verdict & Metrics
              v                           |
+-----------------------------------------+-------------+
|            Execution Worker Service (Node.js)         |
+---------------------------+---------------------------+
                            |
                            | 4a. Spawn Ephemeral Container
                            |     (--network none, cgroups, read-only)
                            v
+-------------------------------------------------------+
|   Docker Engine (Minimal Python & C Runner Images)    |
+-------------------------------------------------------+
~~~

### Request Lifecycle
1. **Submission:** The user selects a problem, writes Python or C code in the browser editor, and clicks **Submit**.
2. **Async Intake:** The Express API validates the payload, creates a `pending` SQLite record, enqueues a `grade` job in Redis/BullMQ, and returns `HTTP 202 Accepted` with a `submissionId`.
3. **Bounded Processing:** The separate BullMQ worker processes at most two grading jobs concurrently by default, marks each submission `running`, and invokes the grader.
4. **Sandboxed Execution:** The worker writes source to a per-run temporary directory and starts Docker containers for compilation (C) and execution. Cases for one submission are graded sequentially.
5. **Polling and Results:** The browser polls `GET /api/submissions/:id` every `400 ms` while the status is `pending` or `running`. The worker stores the final verdict, score, and case details in SQLite; the browser stops polling at `completed` or `failed`.

---

## 3. Technology Stack

Every component is chosen for **1-to-1 parity** between the local Ubuntu KVM virtual machine and the Microsoft Azure Ubuntu VM:

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Frontend** | HTML5, CSS3, Vanilla JavaScript | Single-file web editor with problem search, submission, polling, and verdict display. |
| **Web Server / Proxy** | Nginx | Serves static frontend files and reverse-proxies `/api/*` requests to Node.js. |
| **Backend API** | Node.js + Express | Handles problem listing, submission validation/enqueue, status reads, and queue health. |
| **Message Queue** | Redis + BullMQ | Buffers incoming execution jobs and enforces bounded worker concurrency. |
| **Grading Worker** | Node.js + BullMQ Worker | Consumes jobs separately from HTTP intake; concurrency defaults to 2. |
| **Database** | SQLite (`better-sqlite3`) | Lightweight, zero-daemon relational store for problems, test cases, and submission history. |
| **Sandbox Engine** | Docker Engine + Linux `cgroups` | Isolates untrusted code execution with strict kernel-level resource caps. |
| **Runner Images** | Custom Alpine Linux (`python:3.12-alpine`, `gcc`) | Minimal attack surface and fast container startup times. |
| **Stage 1 Host (Dev)** | Local Ubuntu 24.04 LTS KVM Virtual Machine | Hardware-virtualized sandbox for safe local development and exploit testing. |
| **Stage 2 Host (Cloud)** | Microsoft Azure Linux VM (Ubuntu 24.04 LTS) | Cloud deployment with NSG firewall rules, budget alerts, and optional HTTPS via Cloudflare Tunnel / Certbot. |

---

## 4. Deterministic Grading & Scoring

No AI or machine learning models are used for evaluation. Grading is 100% deterministic:

* Each problem defines weighted hidden and visible `(stdin, expected_stdout)` test cases.
* Each test case produces one of the following verdicts:
  * `AC` (**Accepted**): Exit code `0` and normalized `stdout` matches `expected_stdout`.
  * `WA` (**Wrong Answer**): Exited cleanly, but `stdout` does not match `expected_stdout`.
  * `TLE` (**Time Limit Exceeded**): Exceeded the worker-enforced wall-clock timeout.
  * `MLE` (**Memory Limit Exceeded**): Docker reported that the execution container was OOM-killed.
  * `RE` (**Runtime Error**): Non-zero exit code (e.g., segmentation fault, division by zero).
  * `CE` (**Compilation Error**): `gcc` failed to compile the C source file.

Positive test-case points are normalized to a total of 100. A passing case earns
its normalized weight; a fully accepted submission receives exactly 100:

$$\text{Score} = \sum_{\text{accepted cases}} \frac{\text{case points}}{\text{total positive points}} \times 100$$

---

## 5. Security & Sandbox Hardening

Untrusted code is never executed on the host OS. Every runner container is launched with defense-in-depth flags to neutralize system-level exploits:

| Threat / Attack Vector | Impact Without Protection | Mitigation Implemented |
| :--- | :--- | :--- |
| **Infinite Loop** (`while(1){}`) | Permanently hangs a worker slot and pegs CPU. | `--cpus="0.5"` + external worker wall-clock timeout (`docker kill` $\rightarrow$ `TLE`). |
| **Fork Bomb** (`while(1) fork();`) | Exhausts the shared host kernel's global PID table and freezes the VM. | `--pids-limit=32` (Linux `pids` cgroup blocks process creation inside each container). |
| **Memory Bomb** (`a = [1] * 10**9`) | Triggers host OOM killer and crashes the API/Redis. | `--memory="128m" --memory-swap="128m"` (hard RAM cap, swap disabled $\rightarrow$ `MLE`). |
| **Excessive Output** | Produces a large stream of output. | Worker retains at most 1 MiB per stdout/stderr stream. Excess bytes are truncated in captured output; this is not currently a separate `OLE` verdict and does not immediately terminate the container. |
| **Cloud Metadata / SSRF** (`169.254.169.254`) | Attempts to reach host or external network services. | `--network none` removes normal container network access. |
| **Filesystem writes** | Modifies runner files or host-mounted source. | `--read-only`, `/work` mounted read-only while executing, and a bounded `/tmp` tmpfs. |
| **Unprivileged execution** | Limits process privileges within the runner. | Runner images set UID/GID `65534:65534`. |

These are defense-in-depth measures, not a guarantee against every container
escape. The current worker does not set every flag mentioned in the historical
implementation plan (for example `--cap-drop=ALL` or
`--security-opt=no-new-privileges`). C compilation also runs in a separate
container without the execution container's complete resource-flag set.

---

## 6. Repository Structure

~~~text
CloudExecBox/
├── excution_worker&deterministic_grader/
│   ├── server.js              # Express API and static frontend host
│   ├── queue.js               # Redis/BullMQ producer configuration
│   ├── worker.js              # Separate BullMQ grading consumer
│   ├── db.js                  # SQLite schema, seed catalog, data access
│   ├── grader.js              # Sequential test grading and weighted scoring
│   ├── excution_worker.js     # Docker compile/run executor
│   ├── cli_runner.js          # Interactive terminal grader
│   └── testrunner.js          # AC/WA/CE/RE/TLE/MLE regression harness
├── frontend/
│   └── index.html             # Single-file UI, styles, submit and polling logic
├── Runners/
│   ├── Dockerfile.c           # Minimal non-root C/GCC image
│   └── Dockerfile.python      # Minimal non-root Python image
├── deploy/
│   ├── nginx/                  # Bootstrap and HTTPS reverse-proxy configs
│   └── systemd/                # Separate API and worker services
├── test codes/                 # Manual Docker sandbox probes
├── README.md
├── repo.md                     # Detailed file and function guide
└── .gitignore
~~~

---

## 7. Quick Start (Ubuntu KVM / Azure VM)

~~~bash
# 1. Clone the repository
git clone https://github.com/leighkun147/CloudExecBox.git
cd CloudExecBox

# 2. Build runner images
docker build -t runner-c:latest -f Runners/Dockerfile.c Runners
docker build -t runner-python:latest -f Runners/Dockerfile.python Runners

# 3. Install Node.js dependencies
cd "excution_worker&deterministic_grader"
npm ci

# 4. Start Redis locally with persistence and no-eviction queue behavior
docker volume create cloudexec-redis-data
docker run -d --name cloudexec-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v cloudexec-redis-data:/data \
  redis:7-alpine --appendonly yes --appendfsync everysec \
  --maxmemory 256mb --maxmemory-policy noeviction

# Terminal 1: start the API
node server.js

# Terminal 2: start the worker
node worker.js
~~~

The API health endpoint is `GET /api/health`; it reports Redis queue counts and
the number of connected workers. It returns HTTP `503` with `status: degraded`
when Redis is reachable but no worker is connected. Submissions use `pending`
→ `running` → `completed`/`failed` status. The API defaults to
`REDIS_HOST=127.0.0.1` and `REDIS_PORT=6379`; the queue name defaults to
`cloudexec-submissions` and can be set with `CLOUDEXEC_QUEUE_NAME`. Worker
concurrency defaults to 2 and can be set with `WORKER_CONCURRENCY`.

The runner images run as UID `65534`, but are not a complete sandbox by
themselves; use the worker's resource and isolation limits when running
untrusted code. For Azure installation, Redis persistence, systemd setup, and
HTTPS steps, see [`deploy/nginx/README.md`](deploy/nginx/README.md).

---

## 8. Deliverables & Evaluation Sections *(To Be Completed During Phases 5–6)*

* **Security Test Results:** Output logs proving clean containment of infinite loops, fork bombs, memory bombs, `printf` floods, and `169.254.169.254` SSRF probes.
* **Azure Cloud Deployment & Cost Analysis:** Azure VM specifications, NSG rules, budget alert configuration, and actual spending summary.
* **Demo Video (8–10 min):** *(Link to be added upon completion)*
* **AI Usage Statement:** *(To be filled out at project submission per course guidelines)*