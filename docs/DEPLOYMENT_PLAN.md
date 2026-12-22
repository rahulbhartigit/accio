# Deployment Plan — Tomato Live

**Target:** Single **AWS Free Tier EC2** instance (`t3.micro` or `t2.micro`, Ubuntu 24.04 LTS, 20–30 GiB gp3 EBS, **2 GiB swap file** to guard against 1 GiB RAM spikes) running **Docker Compose** with:
- `caddy` (automatic HTTPS via Let's Encrypt, SSE `flush_interval -1`)
- `api` (Fastify API process, `node dist/src/server.js`)
- `worker` (BullMQ dispatch worker + 5s sweeper + history flusher, `node dist/src/worker.js`)
- Neon PostgreSQL on a managed endpoint in the same region as the application where possible
- `redis` (`redis:7-alpine`, `appendonly yes`, `maxmemory 128mb`, `maxmemory-policy noeviction`!)

*(Critical Redis note: **`noeviction`** is mandatory for BullMQ! Never use `allkeys-lru` on a Redis instance hosting queues, or Redis could evict active jobs under memory pressure.)*

## 1. Public HTTPS Without Buying a Domain

1. Allocate an AWS **Elastic IP** attached to the EC2 instance (free while attached to a running instance).
2. Point Caddy at `<elastic-ip-dashed>.sslip.io` (e.g. `13-233-10-20.sslip.io`) — zero DNS setup, free automatic Let's Encrypt TLS certificate! (If Rahul already owns a domain, swap in `api.yourdomain.com`.)
3. Security Group inbound rules:
   - `22/tcp` — Rahul's IP only (SSH)
   - `80/tcp` — `0.0.0.0/0` (Let's Encrypt HTTP-01 + HTTP->HTTPS redirect)
   - `443/tcp` — `0.0.0.0/0` (HTTPS API + SSE + `/docs`)
   - **Close** `3000`, `5432`, `6379` to the public internet!

## 2. Caddyfile (SSE-Safe Reverse Proxy)

```caddyfile
{$PUBLIC_DOMAIN} {
    encode gzip zstd

    # SSE endpoint: disable proxy buffering & compression
    handle /api/orders/*/track {
        reverse_proxy api:3000 {
            flush_interval -1
            transport http {
                read_timeout 0
                write_timeout 0
            }
        }
    }

    handle {
        reverse_proxy api:3000
    }
}
```
*(Disabling gzip specifically on `/track` prevents chunks from buffering inside Caddy's compressor!)*

## 3. AWS Free Tier Memory Tuning (1 GiB RAM Safety)

| Component | Setting | Why |
|---|---|---|
| OS Swap | 2 GiB swapfile (`/swapfile`, `swappiness=10`) | Prevents OOM kill during `docker build` or burst load |
| Docker builds | Prefer building image on GitHub Actions or laptop (or `NODE_OPTIONS=--max-old-space-size=512` if building on EC2) | `tsc` + `npm ci` spikes RAM |
| Neon PostgreSQL | Pooled application URL | No PostgreSQL container required on the application host |
| Redis 7 | `--maxmemory 128mb --maxmemory-policy noeviction --appendonly yes` | Protects BullMQ keys & bounds RAM |
| Node `api` | `NODE_OPTIONS=--max-old-space-size=256`, container mem limit `320m` | Keeps heap predictable |
| Node `worker` | `NODE_OPTIONS=--max-old-space-size=192`, container mem limit `256m` | Keeps heap predictable |
| Caddy | container mem limit `64m` | Tiny Go binary |

*(If Rahul has AWS Free Tier credits covering `t3.small` (2 GiB RAM), prefer `t3.small` for comfortable headroom — still very cheap for 5 days.)*

## 4. Migrations & Startup Order

Use a recent Docker Compose release supporting `!reset`. On the deployment host, create a private `.env.deployment` with the settings below. Verify the intended Neon branch and choose production secrets. Keep this file outside Git.

```sh
docker compose --env-file .env.deployment -p tomato-deploy -f docker-compose.yml -f compose.neon.yml up -d --build --wait
```

1. The override disables local PostgreSQL, removes the Redis host port and maps `NEON_DATABASE_URL` to `DATABASE_URL` for all three Node services.
2. Migrations derive the direct endpoint for the same branch, apply outstanding SQL files and record them in `schema_migrations`. The API and worker use the pooled endpoint with verified TLS.
3. The API and worker wait for successful migration and healthy Redis. Use a reverse proxy on the same network or the loopback API port on the deployment host.

## 5. Health & Readiness Endpoints

- `GET /health` -> `200 { "status": "ok" }` (process alive).
- `GET /ready` -> checks `SELECT 1` on Postgres + `PING` on Redis; returns `200` or `503`.
- Docker healthcheck on `api` polls `http://localhost:3000/ready`.

## 6. Production `.env` Checklist (Never Committed)

```env
NODE_ENV=production
PORT=3000
HOST=0.0.0.0
PUBLIC_DOMAIN=<your-elastic-ip-dashed>.sslip.io
LOG_LEVEL=info

NEON_DATABASE_URL=<pooled-Neon-connection-string>
REDIS_URL=redis://redis:6379/1

JWT_SECRET=<random-64-hex-chars>
JWT_EXPIRES_IN=24h

# Use the evaluation secret only in an isolated evaluation environment.
PAYMENT_WEBHOOK_SECRET=<private-webhook-secret>
WEBHOOK_TOLERANCE_SECONDS=300
ENABLE_EVAL_ENDPOINTS=false

RUN_WORKER_IN_PROCESS=false
OFFER_TTL_SECONDS=30
DISPATCH_INITIAL_RADIUS_KM=3
DISPATCH_RADIUS_STEPS_KM=3,6,10,15
DISPATCH_MAX_ATTEMPTS=8
DISPATCH_RETRY_BASE_MS=2000
RIDER_OFFLINE_THRESHOLD_SECONDS=60
RIDER_AVG_SPEED_KMH=25
RIDER_DEFAULT_CAPACITY=2
RESTAURANT_PREP_ETA_MIN=10
SWEEPER_INTERVAL_MS=5000
LOCATION_HISTORY_SAMPLE_SECONDS=30

# Use none for deterministic offline support
LLM_PROVIDER=gemini
GEMINI_API_KEY=<key>
GEMINI_MODEL=gemini-3.5-flash-lite
LLM_TIMEOUT_MS=8000

# Bonus: Rate Limiting
RATE_LIMIT_ENABLED=true
RATE_LIMIT_DEFAULT_PER_MIN=120
RATE_LIMIT_LOCATION_PER_MIN=30
RATE_LIMIT_SUPPORT_PER_MIN=20
CORS_ORIGIN=*
```

## 7. Provider configuration

Gemini selects the relevant support tool. The application constructs factual answers locally. The Bedrock adapter remains optional and unimplemented.

## 8. Compute usage

The five-second worker sweep and API readiness checks keep Neon active. Monitor compute use on long-running deployments. The default development stack queries Docker PostgreSQL exclusively. See [Neon plans and idle suspension](https://neon.com/docs/introduction/plans).

## 9. Repository & README Deliverables

- **Public GitHub repo** created **after** the brief unlocked (verify creation timestamp!).
- **OpenAPI docs** live at `https://<domain>/docs` (spec at `/docs/json`).
- **Required `README.md` sections:**
  1. Live base URL, `/docs` URL, architecture summary (1 diagram).
  2. Quick local setup (`docker compose up` + `.env.example`).
  3. Exact realtime SSE contract (`GET /api/orders/:id/track`, event names, payloads, `Last-Event-ID`, heartbeat).
  4. Exact test hooks documentation (`eval/actors`, `riders/:id/offers`, `payments/webhook` + `X-Signature` example).
  5. How to run unit/integration tests and the G2 simulator (`scripts/simulator.ts`).
  6. Key design invariants (double-assignment prevention, late accept, location scaling) + links to `docs/`.
