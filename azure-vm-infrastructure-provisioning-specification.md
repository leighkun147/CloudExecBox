# CloudExecBox — Azure VM Infrastructure & Provisioning Specification

## 1. Current Installation Status on `vm-cloudexecbox`

* **Installed & Configured via Azure Provisioning:** Base **Ubuntu Server 24.04 LTS (`x64` Gen2)** OS image, SSH public key authentication (`azureuser`), Standard Public IP (`74.248.39.174`), Virtual Network (`10.0.0.0/24`), and Network Security Group (`vm-cloudexecboxNSG` allowing inbound `TCP 22` and `TCP 80`). Open inbound `TCP 443` before enabling HTTPS.
* **Not Yet Installed (Pending First SSH Bootstrap):** Unless you have already executed the SSH bootstrap script, **Docker Engine**, **Node.js v22 LTS**, **Redis (`redis:7-alpine`)**, **Nginx**, and the **CloudExecBox** repository have not yet been installed inside the guest OS.

---

## 2. Azure VM Properties & Configuration Details

| Property | Configured Value |
| :--- | :--- |
| **Subscription** | Azure for Students (`b123d3b0-b6c8-41c3-b53a-0c6041c7156e`) |
| **Resource Group** | `rg-cloudexecbox` |
| **Region / Location** | `polandcentral` (Poland Central) |
| **Virtual Machine Name** | `vm-cloudexecbox` |
| **VM Size / SKU** | `Standard_B2als_v2` (2 vCPUs, 4 GiB RAM — AMD EPYC burstable) |
| **Operating System** | Ubuntu Server `24.04 LTS` (`Ubuntu2404`, x64 Gen2) |
| **Admin Username** | `azureuser` (SSH key-based authentication; password login disabled) |
| **Public IP Address** | `74.248.39.174` (Standard SKU, Static) |
| **Private IP Address** | `10.0.0.4` |
| **MAC Address** | `7C-ED-8D-8B-8D-23` |
| **Network Security Group** | `vm-cloudexecboxNSG` |
| **NSG Inbound Rules** | Priority `1000`: Allow `TCP 22` (SSH)<br>Priority `1010`: Allow `TCP 80` (HTTP / ACME challenge)<br>Required for HTTPS: allow `TCP 443` (Nginx TLS)<br>Priority `65500`: `DenyAllInBound` (Node API `3000` & Redis `6379` remain blocked publicly) |
| **NSG Outbound Rules** | Default Azure VNet & Internet outbound allowed (container network isolated via Docker `--network none`) |

---

## 3. Exact Commands Used to Create & Configure the Infrastructure

### A. Resource Group & VM Provisioning (Azure CLI)

```bash
# 1. Create dedicated Resource Group in Poland Central
az group create \
  --name rg-cloudexecbox \
  --location polandcentral

# 2. Provision Ubuntu 24.04 LTS VM (Standard_B2als_v2: 2 vCPU, 4 GB RAM)
az vm create \
  --resource-group rg-cloudexecbox \
  --name vm-cloudexecbox \
  --image Ubuntu2404 \
  --size Standard_B2als_v2 \
  --admin-username azureuser \
  --generate-ssh-keys \
  --public-ip-sku Standard \
  --nsg-rule SSH

# 3. Open HTTP (port 80) for Nginx reverse proxy
az vm open-port \
  --resource-group rg-cloudexecbox \
  --name vm-cloudexecbox \
  --port 80 \
  --priority 1010

# 4. Open HTTPS for Nginx after configuring the DuckDNS hostname
az vm open-port \
  --resource-group rg-cloudexecbox \
  --name vm-cloudexecbox \
  --port 443 \
  --priority 1020
```

### B. Cost Management Budget Alert (Azure ARM REST API)

```bash
SUB_ID=$(az account show --query id -o tsv)
az rest --method put \
  --url "https://management.azure.com/subscriptions/${SUB_ID}/providers/Microsoft.Consumption/budgets/budget-cloudexecbox?api-version=2023-11-01" \
  --body '{
    "properties": {
      "category": "Cost",
      "amount": 20,
      "timeGrain": "Monthly",
      "timePeriod": {
        "startDate": "2026-12-01T00:00:00Z",
        "endDate": "2027-02-01T00:00:00Z"
      },
      "notifications": {
        "Actual_50": {
          "enabled": true,
          "operator": "GreaterThan",
          "threshold": 50,
          "contactEmails": ["leighkun147@gmail.com"]
        }
      }
    }
  }'
```

---

## 4. Guest OS Runtime Bootstrap (To Run Inside `ssh azureuser@74.248.39.174`)

Once connected via `ssh azureuser@74.248.39.174`, run the following commands to install the application runtime stack:

```bash
# 1. Install system packages, Docker Engine, Node.js 22 LTS, and Nginx
sudo apt-get update && sudo apt-get install -y git curl nginx ca-certificates gnupg
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. Start Redis bound strictly to localhost (127.0.0.1:6379)
sudo docker run -d \
  --name cloudexec-redis \
  --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  redis:7-alpine

# 3. Apply docker group membership and verify runtime
newgrp docker
node -v && docker --version && docker exec cloudexec-redis redis-cli ping
```

---

## 5. Post-Grading Cleanup Command

To avoid consuming Azure credits after grading is complete, delete the entire Resource Group (VM, disk, NIC, NSG, and Public IP) in one command:

```bash
az group delete --name rg-cloudexecbox --yes --no-wait
```

## 6. Nginx HTTPS Deployment

The Nginx reverse-proxy configuration, systemd service, and DuckDNS/Certbot
setup steps are documented in [`deploy/nginx/README.md`](deploy/nginx/README.md).
The Express API listens on loopback port `3000`; only Nginx ports `80` and `443`
should be publicly reachable.