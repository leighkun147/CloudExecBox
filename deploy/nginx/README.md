# Azure VM deployment

The Nginx configuration serves
`cloudexecbox.polandcentral.cloudapp.azure.com` and proxies requests to the
Express API on `127.0.0.1:3000`. Express serves `frontend/index.html`; port 3000
and Redis port 6379 must remain private and must not be opened in the Azure
network security group.

## 1. Prepare the VM

Set paths for the cloned repository:

```bash
REPO_DIR="$HOME/PROJ_CloudExecBox/CloudExecBox"
APP_DIR="$REPO_DIR/excution_worker&deterministic_grader"
```

Verify the Azure DNS hostname resolves to the VM's current public IP before
requesting a certificate:

```bash
getent ahostsv4 cloudexecbox.polandcentral.cloudapp.azure.com
```

Allow inbound TCP 443 in the Azure network security group, in addition to TCP
80 (needed for the ACME HTTP challenge and HTTP-to-HTTPS redirect). For the VM
named `vm-cloudexecbox`:

```bash
az vm open-port \
  --resource-group rg-cloudexecbox \
  --name vm-cloudexecbox \
  --port 443 \
  --priority 1020
```

Install the runtime packages and project dependencies:

```bash
sudo apt-get update
sudo apt-get install -y nginx certbot nodejs npm
cd "$APP_DIR"
npm ci
```

Build the runner images required by the worker:

```bash
docker build -t runner-c:latest \
  -f "$REPO_DIR/Runners/Dockerfile.c" \
  "$REPO_DIR/Runners"
docker build -t runner-python:latest \
  -f "$REPO_DIR/Runners/Dockerfile.python" \
  "$REPO_DIR/Runners"
```

The `azureuser` account must be able to access Docker. Both systemd services
use that account and the `docker` group. The API binds only to loopback; do not
expose ports 3000 or 6379 publicly.

## 2. Start Redis and the application services

Run Redis in a localhost-bound container with persistent storage and a policy
that rejects writes rather than evicting queue data when Redis reaches its
memory limit:

```bash
docker volume create cloudexec-redis-data
docker run -d \
  --name cloudexec-redis \
  --restart unless-stopped \
  --publish 127.0.0.1:6379:6379 \
  --mount source=cloudexec-redis-data,target=/data \
  redis:7-alpine \
  --appendonly yes \
  --appendfsync everysec \
  --maxmemory 256mb \
  --maxmemory-policy noeviction
docker exec cloudexec-redis redis-cli ping
```

The Redis command should return `PONG`. If `cloudexec-redis` already exists,
inspect its status and configuration before starting or replacing it; do not
remove an existing Redis container or volume without backing up queue data.
The application reads `REDIS_HOST` and `REDIS_PORT`, defaulting to
`127.0.0.1:6379`. Its queue name defaults to `cloudexec-submissions` and can be
overridden with `CLOUDEXEC_QUEUE_NAME`.

Install the API and worker systemd units. If the old `cloudexecbox.service` is
installed, disable it first so it does not contend for port 3000:

```bash
if systemctl is-enabled --quiet cloudexecbox.service || systemctl is-active --quiet cloudexecbox.service; then
  sudo systemctl disable --now cloudexecbox.service
fi
sudo install -m 0644 "$REPO_DIR/deploy/systemd/cloudexec-api.service" \
  /etc/systemd/system/cloudexec-api.service
sudo install -m 0644 "$REPO_DIR/deploy/systemd/cloudexec-worker.service" \
  /etc/systemd/system/cloudexec-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now cloudexec-api cloudexec-worker
sudo systemctl status cloudexec-api cloudexec-worker --no-pager -l
curl -fsS http://127.0.0.1:3000/api/health
```

The health endpoint returns Redis queue counts for `waiting`, `active`,
`delayed`, `failed`, and `completed` jobs plus the number of connected workers.
It returns HTTP `503` with `status: degraded` if Redis is reachable but no
grading worker is connected. The worker runs with concurrency 2 by default. It
handles `SIGTERM` by stopping intake and waiting for active jobs to finish
before closing its database connection. Its systemd stop timeout is set to 180
seconds to allow bounded grading work to complete.

The API persists a submission as `pending`, adds a BullMQ `grade` job, and
returns HTTP `202`. The worker changes the database status to `running`, grades
the submission, and stores the final report. The browser polls the API until
the submission becomes `completed` or `failed`. Before creating the pending
row, the API waits up to three seconds for Redis and returns HTTP `503` if the
queue is unavailable.

## 3. Issue the certificate

Install the temporary HTTP-only Nginx configuration, create the ACME webroot,
and reload Nginx:

```bash
sudo mkdir -p /var/www/letsencrypt
sudo install -m 0644 "$REPO_DIR/deploy/nginx/cloudexecbox-bootstrap.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo ln -sfn /etc/nginx/sites-available/cloudexecbox \
  /etc/nginx/sites-enabled/cloudexecbox
sudo nginx -t
sudo systemctl reload nginx
```

Request a trusted Let's Encrypt certificate. This non-interactive command
accepts the Let's Encrypt terms but registers without a contact email:

```bash
sudo certbot certonly --webroot \
  -w /var/www/letsencrypt \
  -d cloudexecbox.polandcentral.cloudapp.azure.com \
  --non-interactive --agree-tos --register-unsafely-without-email
```

## 4. Enable HTTPS

Replace the bootstrap configuration with the TLS configuration and reload:

```bash
sudo install -m 0644 "$REPO_DIR/deploy/nginx/cloudexecbox.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo nginx -t
sudo systemctl reload nginx
sudo certbot renew --dry-run
```

Then open **https://cloudexecbox.polandcentral.cloudapp.azure.com** in a browser.
Nginx redirects HTTP to HTTPS, serves the ACME renewal challenge over HTTP, and
proxies the frontend and `/api/*` requests to Express. The frontend submits
code through Express; Express enqueues the job, the separate worker grades it
and persists the report in SQLite, and the frontend polls
`GET /api/submissions/:id` for the final result.
