# HTTPS deployment

The Nginx configuration serves
`cloudexecbox.polandcentral.cloudapp.azure.com` and proxies requests to the
Express app on `127.0.0.1:3000`. Express serves `frontend/index.html`; port
3000 must remain private and must not be opened in the Azure network security
group.

## 1. Prepare the VM

Verify the Azure DNS hostname resolves to the VM's current public IP before
requesting a certificate:

```bash
getent ahostsv4 cloudexecbox.polandcentral.cloudapp.azure.com
```

Allow inbound TCP 443 in the Azure network security group, in addition to TCP
80 (needed for the ACME HTTP challenge and HTTP-to-HTTPS redirect). For the VM
documented in `azure-vm-infrastructure-provisioning-specification.md`:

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
cd "$HOME/PROJ_CloudExecBox/CloudExecBox/excution_worker&deterministic_grader"
npm ci
```

Build the runner images required by the worker:

```bash
docker build -t runner-c:latest \
  -f "$HOME/CloudExecBox/Runners/Dockerfile.c" \
  "$HOME/CloudExecBox/Runners"
docker build -t runner-python:latest \
  -f "$HOME/CloudExecBox/Runners/Dockerfile.python" \
  "$HOME/CloudExecBox/Runners"
```

The `azureuser` account must be able to access Docker. The Express service
binds only to loopback; do not expose port 3000 publicly.

## 2. Start the app and issue the certificate

Install and start the systemd service. Adjust its `WorkingDirectory` if the
repository is not at `$HOME/PROJ_CloudExecBox/CloudExecBox`:

```bash
sudo install -m 0644 "$HOME/CloudExecBox/deploy/systemd/cloudexecbox.service" \
  /etc/systemd/system/cloudexecbox.service
sudo systemctl daemon-reload
sudo systemctl enable --now cloudexecbox
sudo systemctl status cloudexecbox
```

Install the temporary HTTP-only Nginx configuration, create the ACME webroot,
and reload Nginx:

```bash
sudo mkdir -p /var/www/letsencrypt
sudo install -m 0644 "$HOME/CloudExecBox/deploy/nginx/cloudexecbox-bootstrap.conf" \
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

## 3. Enable HTTPS

Replace the bootstrap configuration with the TLS configuration and reload:

```bash
sudo install -m 0644 "$HOME/CloudExecBox/deploy/nginx/cloudexecbox.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo nginx -t
sudo systemctl reload nginx
sudo certbot renew --dry-run
```

Then open **https://cloudexecbox.polandcentral.cloudapp.azure.com** in a browser. Nginx redirects
HTTP to HTTPS, serves the ACME renewal challenge over HTTP, and proxies the
frontend and `/api/*` requests to Express. The frontend submits code through
Express; Express runs the grader, persists the report in SQLite, and the
frontend retrieves the saved report through `GET /api/submissions/:id`.
