# CloudExecBox — Cloud-Based Online Code Execution Platform

**Bulut Bilişim Dönem Projesi #35**

[![Node.js 22](https://img.shields.io/badge/Node.js-22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Redis 7](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)](https://redis.io/)
[![Docker](https://img.shields.io/badge/Docker-sandbox-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![Live site](https://img.shields.io/website?url=https%3A%2F%2Fcloudexecbox.polandcentral.cloudapp.azure.com)](https://cloudexecbox.polandcentral.cloudapp.azure.com/)

**Live demo:** [https://cloudexecbox.polandcentral.cloudapp.azure.com](https://cloudexecbox.polandcentral.cloudapp.azure.com/) · [HTTP fallback](http://74.248.39.174)

**Source code:** [github.com/leighkun147/CloudExecBox](https://github.com/leighkun147/CloudExecBox)

CloudExecBox is an online judge for C and Python 3. It queues submissions with Redis/BullMQ, grades them against deterministic test cases, and stores problems and results in SQLite. Execution takes place in short-lived Docker containers with resource and network limits.

## English

### 1. Goal and problem statement

Running user-submitted programs is risky: an infinite loop can occupy a worker, excessive allocations can exhaust memory, fork bombs can create too many processes, and network or filesystem access can expose the host. CloudExecBox demonstrates an asynchronous web-to-worker pipeline and uses Docker isolation controls to reduce these risks.

The platform supports C (compiled with GCC `-O2`) and Python 3. Verdicts are deterministic: `AC`, `WA`, `CE`, `RE`, `TLE`, and `MLE`. The judge does not use AI or machine learning to evaluate submissions.

### 2. System architecture

```mermaid
flowchart LR
    Browser["Browser<br/>HTML, CSS, JavaScript"]
    Nginx["Nginx<br/>TLS :443 / HTTP :80"]
    API["Express API<br/>serves frontend + REST"]
    SQLite[("SQLite<br/>problems, tests, submissions")]
    Redis[("Redis 7 + BullMQ<br/>cloudexec-submissions")]
    Worker["BullMQ worker<br/>concurrency = 2"]
    Docker["Docker runners<br/>C / Python"]

    Browser -->|"POST /api/submit"| Nginx
    Nginx --> API
    API -->|"create pending row / read data"| SQLite
    API -->|"enqueue grade job; return 202"| Redis
    Redis -->|"worker consumes job"| Worker
    Worker -->|"load tests / save verdict"| SQLite
    Worker -->|"compile and execute"| Docker
    Browser -->|"poll GET /api/submissions/:id"| Nginx
    Nginx --> API
    API -->|"status and case results"| Browser
```

Nginx terminates HTTPS and reverse-proxies traffic to Express on `127.0.0.1:3000`. Express serves `frontend/index.html` and the API. Redis/BullMQ keeps execution out of the HTTP request path: the API saves a pending submission, enqueues a job, and responds with `202 Accepted`; a separate worker processes jobs with concurrency limited to two. BullMQ retries failed jobs (three attempts with exponential backoff), while Redis AOF persistence improves queue durability across a Redis restart (with `appendfsync everysec`, a sudden failure may lose the most recent second of writes).

**Submission lifecycle**

1. The browser sends `POST /api/submit` with a problem slug, language, and source code.
2. Express validates the request, saves a `pending` record in SQLite, adds the grading job to Redis, and returns a submission ID.
3. The worker changes the record to `running`, reads the problem's tests from SQLite, and grades that submission's cases sequentially.
4. The worker saves the final verdict, score, elapsed time, and case results in SQLite.
5. The browser polls `GET /api/submissions/:id` every 400 ms and displays the persisted result. The public problem endpoints return sample cases only; hidden test inputs are not sent to the browser.

### 3. Technology and cloud infrastructure

| Area | Project configuration |
| :--- | :--- |
| Frontend | HTML5, CSS3, vanilla JavaScript; problem selection, code editor, submit and poll UI |
| API | Node.js 22 and Express |
| Queue | Redis 7 and BullMQ; default queue `cloudexec-submissions` |
| Database | SQLite via `better-sqlite3` |
| Execution | Docker Engine; custom C/GCC and Python 3.12 Alpine runner images |
| Reverse proxy / TLS | Nginx and Certbot/Let's Encrypt |
| Cloud host | Azure VM `vm-cloudexecbox`, `Standard_B2als_v2`, Poland Central, Ubuntu 24.04 |
| Public access | Azure DNS hostname `cloudexecbox.polandcentral.cloudapp.azure.com`; public IP `74.248.39.174` |
| Services | `cloudexec-api.service`, `cloudexec-worker.service`; Redis bound to `127.0.0.1:6379` |
| Network exposure | Public inbound ports 22 (administration), 80 (HTTP/ACME), and 443 (HTTPS); keep 3000 and 6379 private |

### 4. Deterministic grading

Each problem has visible and hidden `(stdin, expected output)` test cases with point weights. Output comparison normalizes CRLF and trims surrounding whitespace.

| Verdict | Meaning |
| :--- | :--- |
| `AC` | Program exits successfully and output matches the expected result. |
| `WA` | Program exits successfully but output does not match. |
| `CE` | C compilation fails. |
| `RE` | Program exits abnormally or with a non-zero status. |
| `TLE` | Execution exceeds its wall-clock timeout. |
| `MLE` | Docker reports that the execution container was killed for exceeding its memory limit. |

The score is the sum of the points earned on accepted cases, normalized to 100. A fully accepted submission receives `100/100`.

### 5. Sandbox controls and verification

The execution container currently uses the following controls:

| Probe | Configured control or recorded result |
| :--- | :--- |
| 1. Filesystem (`test_01`) | Read-only container root and `/work:ro`; `/tmp` is a 16 MiB `tmpfs` mounted `noexec,nosuid`. The notes record writes blocked in `/work` and allowed in `/tmp`. |
| 2. Memory (`test_02`) | `--memory=128m --memory-swap=128m`; the 256 MiB probe was OOM-killed with exit code 137. |
| 3. Process limit (`test_03`) | `--pids-limit 32`; the probe recorded the next `fork()` failing with `EAGAIN` after the limit. |
| 4. Network (`test_04`) | `--network none`; the connection probe to `1.1.1.1:80` failed with `Network unreachable`. |
| 5. CPU quota (`test_05`) | `--cpus=0.5`; the lab notes record the same CPU loop taking 19.01 s at 0.5 CPU versus 4.52 s at 2 CPUs on the test host. |
| 6. Timeout (`test_06`) | Default 3000 ms execution timeout; the worker distinguishes a timeout (`TLE`) from a Docker OOM kill (`MLE`). |
| 7. Python runner (`test_07`) | Runner images use UID/GID `65534:65534`; the Python probe checks identity, `/tmp`, and network behavior. |

These are defense-in-depth measures, not a guarantee against every container escape. Two important limitations are documented: the worker does **not** currently set `--cap-drop=ALL` or `--security-opt=no-new-privileges`, and C compilation runs in a separate Docker container without the execution container's complete resource-flag set. The compiler still runs as the non-root user configured in the image. Stronger isolation (for example, a microVM) would be appropriate for a higher-risk public service.

Separately, captured stdout and stderr are each capped at 1 MiB. Excess output is truncated; it does not currently have a separate `OLE` verdict or immediately stop the container.

The repository includes seven manual probe files under [`test codes/`](test%20codes/) and records observed outcomes in [`Runners/note.md`](Runners/note.md). The automated grading harness covers the six verdict classes:

![Automated verdict regression test output](<excution_worker&deterministic_grader/out-put_all-tests-passed.png>)

The image above is the regression-harness output, not a live-UI screenshot. The repository does not currently contain separate live-UI screenshots for `AC 100/100`, partial `WA`, `TLE`, and `MLE`, or Azure Portal screenshots; add those image files here after capturing them rather than presenting unverified screenshots as evidence.

### 6. Setup and deployment

#### Local run (Ubuntu)

Prerequisites: Node.js 22, Docker Engine, and access to ports 3000 and 6379 on localhost.

```bash
# Clone the repository and build the runner images
git clone https://github.com/leighkun147/CloudExecBox.git
cd CloudExecBox
docker build -t runner-c:latest -f Runners/Dockerfile.c Runners
docker build -t runner-python:latest -f Runners/Dockerfile.python Runners

# Install application dependencies
cd "excution_worker&deterministic_grader"
npm ci

# Start Redis with persistence; keep it bound to loopback
docker volume create cloudexec-redis-data
docker run -d --name cloudexec-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v cloudexec-redis-data:/data \
  redis:7-alpine --appendonly yes --appendfsync everysec \
  --maxmemory 256mb --maxmemory-policy noeviction

# Terminal 1
node server.js

# Terminal 2 (same application directory)
node worker.js
```

Check `GET http://127.0.0.1:3000/api/health`. It reports queue counts and connected workers; it returns HTTP 503 with a degraded status when no worker is connected. Run the tests from the application directory with `npm test`. The default worker concurrency is 2 (`WORKER_CONCURRENCY`); Redis defaults to `127.0.0.1:6379`.

#### Azure VM deployment

The checked-in systemd units expect the repository at `/home/azureuser/PROJ_CloudExecBox/CloudExecBox`; adjust their `WorkingDirectory` values if using a different path. Install [Node.js 22](https://nodejs.org/en/download), Docker Engine, Nginx, and Certbot. On Ubuntu, Nginx and Certbot can be installed with `sudo apt-get update && sudo apt-get install -y nginx certbot`. For a fresh install, clone into the expected path; then build both runner images and install the application dependencies. Keep the API and Redis ports private.

On the VM, the following commands start Redis with AOF persistence, install the API and worker services, configure the HTTP bootstrap site, and request HTTPS. Review the existing Redis container/volume before replacing anything.

```bash
# Fresh install. For an existing clone, use its current path instead.
git clone https://github.com/leighkun147/CloudExecBox.git \
  "$HOME/PROJ_CloudExecBox/CloudExecBox"
REPO_DIR="$HOME/PROJ_CloudExecBox/CloudExecBox"
APP_DIR="$REPO_DIR/excution_worker&deterministic_grader"

docker build -t runner-c:latest -f "$REPO_DIR/Runners/Dockerfile.c" \
  "$REPO_DIR/Runners"
docker build -t runner-python:latest \
  -f "$REPO_DIR/Runners/Dockerfile.python" "$REPO_DIR/Runners"
cd "$APP_DIR" && npm ci
docker volume create cloudexec-redis-data
docker run -d --name cloudexec-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v cloudexec-redis-data:/data \
  redis:7-alpine --appendonly yes --appendfsync everysec \
  --maxmemory 256mb --maxmemory-policy noeviction

sudo install -m 0644 "$REPO_DIR/deploy/systemd/cloudexec-api.service" \
  /etc/systemd/system/cloudexec-api.service
sudo install -m 0644 "$REPO_DIR/deploy/systemd/cloudexec-worker.service" \
  /etc/systemd/system/cloudexec-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now cloudexec-api cloudexec-worker

sudo mkdir -p /var/www/letsencrypt
sudo install -m 0644 "$REPO_DIR/deploy/nginx/cloudexecbox-bootstrap.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo ln -sfn /etc/nginx/sites-available/cloudexecbox \
  /etc/nginx/sites-enabled/cloudexecbox
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt \
  -d cloudexecbox.polandcentral.cloudapp.azure.com \
  --non-interactive --agree-tos --register-unsafely-without-email

sudo install -m 0644 "$REPO_DIR/deploy/nginx/cloudexecbox.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --dry-run
```

Before requesting the certificate, confirm the Azure DNS name resolves to the VM and allow inbound TCP 80 and 443 in the Azure NSG. The full deployment instructions, including service health checks and safe Redis handling, are in [`deploy/nginx/README.md`](deploy/nginx/README.md).

### 7. Cost estimate

An indicative [third-party price listing](https://cld2day.com/tools/azure-vm/standard_b2als_v2) reports approximately **US$0.0432 per VM compute hour** for `Standard_B2als_v2` in Poland Central. That is about **US$1.04 for 24 hours** or **US$31.54 for 730 hours** of continuous compute. This is a planning estimate, not the actual subscription bill.

The estimate excludes managed disks, public IP, bandwidth/egress, taxes, discounts, and student-credit adjustments. Confirm current pricing with the [Azure Pricing Calculator](https://azure.microsoft.com/pricing/calculator/) and actual spend in Azure Cost Management. Deallocate the VM when it is not needed to avoid ongoing compute charges; storage may still incur charges.

### 8. Demo and evidence

- **Live application:** [cloudexecbox.polandcentral.cloudapp.azure.com](https://cloudexecbox.polandcentral.cloudapp.azure.com/)
- **8–10 minute demo video:** Not uploaded yet; add a YouTube Unlisted or Google Drive link above.
- **Existing repository screenshot:** The test-harness image is embedded in the sandbox section.
- **Still to capture:** Live UI states for `AC 100/100`, partial `WA`, `TLE`, and `MLE`; Azure VM overview, NSG rules, and Cost Management summary. Do not include account IDs, keys, or other credentials in screenshots.

### 9. AI usage declaration

GitHub Copilot (using the OpenAI GPT-5.6 Luna model in VS Code) assisted with repetitive JavaScript boilerplate, parts of the Express/Node.js backend and Redis/BullMQ queue wiring, deployment troubleshooting, and documentation. The project author reviewed the implementation and is responsible for the final architecture and security decisions, deployment configuration, and acceptance of the verification results.

### Repository map

| Path | Purpose |
| :--- | :--- |
| [`excution_worker&deterministic_grader/server.js`](excution_worker%26deterministic_grader/server.js) | Express API and frontend static-file host |
| [`excution_worker&deterministic_grader/queue.js`](excution_worker%26deterministic_grader/queue.js) | Redis/BullMQ queue configuration |
| [`excution_worker&deterministic_grader/worker.js`](excution_worker%26deterministic_grader/worker.js) | Separate grading consumer |
| [`excution_worker&deterministic_grader/db.js`](excution_worker%26deterministic_grader/db.js) | SQLite schema, problem data, and persistence |
| [`excution_worker&deterministic_grader/grader.js`](excution_worker%26deterministic_grader/grader.js) | Test-case grading and weighted scoring |
| [`excution_worker&deterministic_grader/excution_worker.js`](excution_worker%26deterministic_grader/excution_worker.js) | Docker compilation and execution |
| [`frontend/index.html`](frontend/index.html) | Browser UI, submission, polling, and results |
| [`Runners/`](Runners/) | C and Python runner Dockerfiles |
| [`deploy/`](deploy/) | Nginx and systemd deployment files |
| [`test codes/`](test%20codes/) | Manual sandbox probes |

## Türkçe

### 1. Projenin amacı ve problem tanımı

Kullanıcı tarafından gönderilen programları çalıştırmak risklidir: sonsuz döngüler işçi yuvalarını meşgul edebilir, aşırı bellek tahsisi sistemi zorlayabilir, fork bomb süreç sayısını artırabilir ve ağ/dosya sistemi erişimi ana makineyi tehlikeye atabilir. CloudExecBox, asenkron bir web-işçi akışını ve bu riskleri azaltmak için Docker yalıtım kontrollerini gösterir.

Platform C (GCC `-O2` ile derlenir) ve Python 3 dillerini destekler. Sonuçlar deterministiktir: `AC`, `WA`, `CE`, `RE`, `TLE` ve `MLE`. Gönderileri değerlendirmek için yapay zekâ veya makine öğrenmesi kullanılmaz.

### 2. Sistem mimarisi

Yukarıdaki Mermaid diyagramı tarayıcıdan Nginx'e, Express API'ye, SQLite/Redis'e, işçiye ve Docker çalıştırıcılarına kadar akışı gösterir.

Nginx HTTPS bağlantısını sonlandırır ve trafiği `127.0.0.1:3000` adresindeki Express'e aktarır. Express hem `frontend/index.html` dosyasını hem de API'yi sunar. Redis/BullMQ, kod çalıştırmayı HTTP isteğinden ayırır: API gönderiyi SQLite'a `pending` olarak kaydeder, işi kuyruğa ekler ve `202 Accepted` yanıtını döndürür; ayrı işçi varsayılan olarak aynı anda en fazla iki işi işler. BullMQ başarısız işleri üstel gecikmeyle üç kez yeniden dener; Redis AOF kalıcılığı yeniden başlatmalarda kuyruk verisini korur.

**Gönderi yaşam döngüsü**

1. Tarayıcı `POST /api/submit` isteğiyle problem slug'ı, dili ve kaynak kodunu gönderir.
2. Express isteği doğrular, SQLite'ta `pending` kaydı oluşturur, Redis'e işi ekler ve gönderi kimliğini döndürür.
3. İşçi kaydı `running` durumuna geçirir, testleri SQLite'tan okur ve ilgili gönderinin testlerini sırayla çalıştırır.
4. İşçi son sonucu, puanı, süreyi ve test ayrıntılarını SQLite'a kaydeder.
5. Tarayıcı her 400 ms'de bir `GET /api/submissions/:id` isteğiyle sonucu sorgular. Herkese açık problem uç noktaları yalnızca örnek testleri döndürür; gizli test girdileri tarayıcıya gönderilmez.

### 3. Teknoloji ve bulut altyapısı

| Alan | Proje yapılandırması |
| :--- | :--- |
| Ön yüz | HTML5, CSS3, vanilla JavaScript; problem seçimi, kod editörü, gönderme ve sonuç sorgulama |
| API | Node.js 22 ve Express |
| Kuyruk | Redis 7 ve BullMQ; varsayılan kuyruk `cloudexec-submissions` |
| Veritabanı | `better-sqlite3` ile SQLite |
| Çalıştırma | Docker Engine; özel C/GCC ve Python 3.12 Alpine imajları |
| Ters proxy / TLS | Nginx ve Certbot/Let's Encrypt |
| Bulut sunucusu | Azure VM `vm-cloudexecbox`, `Standard_B2als_v2`, Poland Central, Ubuntu 24.04 |
| Genel erişim | Azure DNS adı `cloudexecbox.polandcentral.cloudapp.azure.com`; genel IP `74.248.39.174` |
| Servisler | `cloudexec-api.service`, `cloudexec-worker.service`; Redis yalnızca `127.0.0.1:6379` üzerinde |
| Ağ erişimi | Dışarıya açık TCP 22 (yönetim), 80 (HTTP/ACME) ve 443 (HTTPS); 3000 ve 6379 dışarıya açılmamalıdır |

### 4. Deterministik değerlendirme

Her problem, puan ağırlıkları olan görünür ve gizli `(stdin, beklenen çıktı)` testlerine sahiptir. Çıktı karşılaştırmasında CRLF normalize edilir ve baştaki/sondaki boşluklar temizlenir.

| Sonuç | Anlamı |
| :--- | :--- |
| `AC` | Program hatasız çıkar ve çıktısı beklenen sonuçla eşleşir. |
| `WA` | Program başarıyla çalışır ancak çıktısı eşleşmez. |
| `CE` | C kodunun derlenmesi başarısız olur. |
| `RE` | Program anormal veya sıfır olmayan çıkış koduyla sonlanır. |
| `TLE` | Çalıştırma duvar saati zaman aşımını aşar. |
| `MLE` | Docker, bellek sınırını aştığı için çalıştırma konteynerinin öldürüldüğünü bildirir. |

Puan, kabul edilen testlerden kazanılan puanların 100 üzerinden normalleştirilmiş toplamıdır. Tüm testleri geçen bir gönderi `100/100` alır.

### 5. Sandbox kontrolleri ve doğrulama

Çalıştırma konteynerinde mevcut kontroller:

| Test | Yapılandırılan kontrol veya kaydedilen sonuç |
| :--- | :--- |
| 1. Dosya sistemi (`test_01`) | Salt okunur konteyner kökü ve `/work:ro`; `/tmp`, `noexec,nosuid` seçenekli 16 MiB `tmpfs` olarak bağlanır. Notlarda `/work` yazmalarının engellendiği, `/tmp` yazmalarının çalıştığı kaydedilmiştir. |
| 2. Bellek (`test_02`) | `--memory=128m --memory-swap=128m`; 256 MiB testi OOM ile öldürülmüş ve 137 çıkış kodu vermiştir. |
| 3. Süreç sınırı (`test_03`) | `--pids-limit 32`; sınırdan sonraki `fork()` çağrısı `EAGAIN` ile başarısız olmuştur. |
| 4. Ağ (`test_04`) | `--network none`; `1.1.1.1:80` bağlantı testi `Network unreachable` ile başarısız olmuştur. |
| 5. CPU kotası (`test_05`) | `--cpus=0.5`; laboratuvar notlarında aynı CPU döngüsünün test makinesinde 0.5 CPU ile 19.01 sn, 2 CPU ile 4.52 sn sürdüğü kaydedilmiştir. |
| 6. Zaman aşımı (`test_06`) | Varsayılan çalıştırma zaman aşımı 3000 ms'dir; işçi zaman aşımını (`TLE`) Docker OOM öldürmesinden (`MLE`) ayırır. |
| 7. Python runner (`test_07`) | Runner imajları UID/GID `65534:65534` kullanır; Python testi kimliği, `/tmp` ve ağ davranışını kontrol eder. |

Bunlar savunma katmanlarıdır; her konteyner kaçışını önleme garantisi değildir. İki önemli sınırlama belgelenmiştir: işçi şu anda `--cap-drop=ALL` veya `--security-opt=no-new-privileges` seçeneklerini **kullanmıyor**; C derlemesi ayrı bir Docker konteynerinde, çalıştırma konteynerinin tüm kaynak sınırlamaları olmadan yapılır. Derleyici yine de imajda tanımlı ayrıcalıksız kullanıcı olarak çalışır. Daha yüksek riskli herkese açık servislerde microVM gibi daha güçlü yalıtım tercih edilmelidir.

Ayrıca stdout ve stderr yakalaması ayrı ayrı 1 MiB ile sınırlıdır. Fazla çıktı kırpılır; ayrı bir `OLE` sonucu yoktur ve konteyner hemen durdurulmaz.

Depoda [`test codes/`](test%20codes/) altında yedi manuel test dosyası bulunur; gözlemlenen sonuçlar [`Runners/note.md`](Runners/note.md) dosyasında kayıtlıdır. Otomatik değerlendirme testi altı sonuç sınıfını kapsar:

![Otomatik sonuç regresyon testleri](<excution_worker&deterministic_grader/out-put_all-tests-passed.png>)

Yukarıdaki görsel canlı arayüz ekran görüntüsü değil, regresyon testi çıktısıdır. Depoda şu anda `AC 100/100`, kısmi `WA`, `TLE` ve `MLE` durumlarını gösteren ayrı canlı arayüz görüntüleri veya Azure Portal ekran görüntüleri bulunmamaktadır. Doğrulanmamış görselleri kanıt gibi sunmak yerine, çekildikten sonra ilgili görselleri ekleyin.

### 6. Kurulum ve dağıtım

#### Yerel çalıştırma (Ubuntu)

Gereksinimler: Node.js 22, Docker Engine ve localhost üzerindeki 3000 ile 6379 portlarına erişim.

```bash
# Depoyu klonlayın ve runner imajlarını oluşturun
git clone https://github.com/leighkun147/CloudExecBox.git
cd CloudExecBox
docker build -t runner-c:latest -f Runners/Dockerfile.c Runners
docker build -t runner-python:latest -f Runners/Dockerfile.python Runners

# Uygulama bağımlılıklarını kurun
cd "excution_worker&deterministic_grader"
npm ci

# Kalıcılık etkin, yalnızca localhost'a bağlı Redis'i başlatın
docker volume create cloudexec-redis-data
docker run -d --name cloudexec-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v cloudexec-redis-data:/data \
  redis:7-alpine --appendonly yes --appendfsync everysec \
  --maxmemory 256mb --maxmemory-policy noeviction

# Terminal 1
node server.js

# Terminal 2 (aynı uygulama dizininde)
node worker.js
```

`GET http://127.0.0.1:3000/api/health` adresini kontrol edin. Bu uç nokta kuyruk sayılarını ve bağlı işçi sayısını bildirir; bağlı işçi yoksa HTTP 503 ve `degraded` durumu döndürür. Testleri uygulama dizininden `npm test` komutuyla çalıştırın. Varsayılan işçi eşzamanlılığı 2'dir (`WORKER_CONCURRENCY`); Redis varsayılanı `127.0.0.1:6379` şeklindedir.

#### Azure VM dağıtımı

Depodaki systemd birimleri deponun `/home/azureuser/PROJ_CloudExecBox/CloudExecBox` yolunda olmasını bekler; farklı dizin kullanıyorsanız `WorkingDirectory` değerlerini düzenleyin. [Node.js 22](https://nodejs.org/en/download), Docker Engine, Nginx ve Certbot'u kurun. Ubuntu'da Nginx ve Certbot şu komutla kurulabilir: `sudo apt-get update && sudo apt-get install -y nginx certbot`. Yeni kurulumda depoyu beklenen yola klonlayın; ardından runner imajlarını oluşturup uygulama bağımlılıklarını yükleyin. API ve Redis portlarını dış ağa açmayın.

VM üzerinde aşağıdaki komutlar AOF kalıcılı Redis'i başlatır, API/işçi servislerini yükler, HTTP başlangıç sitesini yapılandırır ve HTTPS sertifikasını alır. Mevcut Redis konteynerini veya volume'ünü değiştirmeden önce inceleyin.

```bash
# Yeni kurulum. Depo zaten klonlandıysa mevcut yolunu kullanın.
git clone https://github.com/leighkun147/CloudExecBox.git \
  "$HOME/PROJ_CloudExecBox/CloudExecBox"
REPO_DIR="$HOME/PROJ_CloudExecBox/CloudExecBox"
APP_DIR="$REPO_DIR/excution_worker&deterministic_grader"

docker build -t runner-c:latest -f "$REPO_DIR/Runners/Dockerfile.c" \
  "$REPO_DIR/Runners"
docker build -t runner-python:latest \
  -f "$REPO_DIR/Runners/Dockerfile.python" "$REPO_DIR/Runners"
cd "$APP_DIR" && npm ci
docker volume create cloudexec-redis-data
docker run -d --name cloudexec-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v cloudexec-redis-data:/data \
  redis:7-alpine --appendonly yes --appendfsync everysec \
  --maxmemory 256mb --maxmemory-policy noeviction

sudo install -m 0644 "$REPO_DIR/deploy/systemd/cloudexec-api.service" \
  /etc/systemd/system/cloudexec-api.service
sudo install -m 0644 "$REPO_DIR/deploy/systemd/cloudexec-worker.service" \
  /etc/systemd/system/cloudexec-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now cloudexec-api cloudexec-worker

sudo mkdir -p /var/www/letsencrypt
sudo install -m 0644 "$REPO_DIR/deploy/nginx/cloudexecbox-bootstrap.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo ln -sfn /etc/nginx/sites-available/cloudexecbox \
  /etc/nginx/sites-enabled/cloudexecbox
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt \
  -d cloudexecbox.polandcentral.cloudapp.azure.com \
  --non-interactive --agree-tos --register-unsafely-without-email

sudo install -m 0644 "$REPO_DIR/deploy/nginx/cloudexecbox.conf" \
  /etc/nginx/sites-available/cloudexecbox
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --dry-run
```

Sertifika almadan önce Azure DNS adının VM'e çözümlendiğini doğrulayın ve Azure NSG'de TCP 80 ile 443'e izin verin. Servis sağlık kontrolleri ve Redis verilerini güvenli şekilde ele alma adımları dahil ayrıntılı dağıtım kılavuzu: [`deploy/nginx/README.md`](deploy/nginx/README.md).

### 7. Maliyet tahmini

[Üçüncü taraf bir fiyat listesi](https://cld2day.com/tools/azure-vm/standard_b2als_v2), Poland Central bölgesindeki `Standard_B2als_v2` için yaklaşık **saatte 0,0432 ABD doları VM işlem ücreti** bildiriyor. Bu, **24 saat için yaklaşık 1,04 ABD doları** veya aralıksız **730 saat için yaklaşık 31,54 ABD dolarıdır**. Bu yalnızca planlama tahminidir; aboneliğin gerçek faturası değildir.

Tahmine yönetilen diskler, genel IP, bant genişliği/çıkış trafiği, vergiler, indirimler ve öğrenci kredisi ayarlamaları dahil değildir. Güncel fiyat için [Azure Pricing Calculator](https://azure.microsoft.com/pricing/calculator/), gerçek harcama için Azure Cost Management kullanılmalıdır. İşlem ücretlerinden kaçınmak için VM kullanılmadığında deallocate edin; depolama ücretleri devam edebilir.

### 8. Demo ve kanıtlar

- **Canlı uygulama:** [cloudexecbox.polandcentral.cloudapp.azure.com](https://cloudexecbox.polandcentral.cloudapp.azure.com/)
- **8–10 dakikalık demo videosu:** Henüz yüklenmedi; yukarıya YouTube Unlisted veya Google Drive bağlantısı ekleyin.
- **Depodaki mevcut ekran görüntüsü:** Sandbox bölümündeki test-harness görseli.
- **Henüz çekilmesi gerekenler:** `AC 100/100`, kısmi `WA`, `TLE` ve `MLE` canlı arayüz durumları; Azure VM genel bakışı, NSG kuralları ve Cost Management özeti. Görüntülerde hesap kimliklerini, anahtarları veya diğer kimlik bilgilerini göstermeyin.

### 9. Yapay zekâ kullanım beyanı

GitHub Copilot (VS Code'da OpenAI GPT-5.6 Luna modeli kullanılarak) tekrarlayan JavaScript boilerplate kodlarında, Express/Node.js arka ucunun ve Redis/BullMQ kuyruk bağlantısının bazı bölümlerinde, dağıtım sorunlarının giderilmesinde ve dokümantasyonda yardımcı oldu. Proje yazarı uygulamayı gözden geçirdi; nihai mimari ve güvenlik kararlarından, dağıtım yapılandırmasından ve doğrulama sonuçlarının kabulünden sorumludur.

### Depo yapısı

| Yol | Amaç |
| :--- | :--- |
| [`excution_worker&deterministic_grader/server.js`](excution_worker%26deterministic_grader/server.js) | Express API ve ön yüz dosya sunucusu |
| [`excution_worker&deterministic_grader/queue.js`](excution_worker%26deterministic_grader/queue.js) | Redis/BullMQ kuyruk yapılandırması |
| [`excution_worker&deterministic_grader/worker.js`](excution_worker%26deterministic_grader/worker.js) | Ayrı değerlendirme işçisi |
| [`excution_worker&deterministic_grader/db.js`](excution_worker%26deterministic_grader/db.js) | SQLite şeması, problem verileri ve kalıcılık |
| [`excution_worker&deterministic_grader/grader.js`](excution_worker%26deterministic_grader/grader.js) | Test değerlendirme ve ağırlıklı puanlama |
| [`excution_worker&deterministic_grader/excution_worker.js`](excution_worker%26deterministic_grader/excution_worker.js) | Docker derleme ve çalıştırma |
| [`frontend/index.html`](frontend/index.html) | Tarayıcı arayüzü, gönderim, sorgulama ve sonuçlar |
| [`Runners/`](Runners/) | C ve Python runner Dockerfile'ları |
| [`deploy/`](deploy/) | Nginx ve systemd dağıtım dosyaları |
| [`test codes/`](test%20codes/) | Manuel sandbox testleri |