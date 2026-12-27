# Tomato Live — Food Delivery Backend

A production-oriented, resource-constrained food delivery backend built as a **Modular Monolith** with **Node.js**, **TypeScript**, **Express.js**, **PostgreSQL (Prisma)**, **Redis GEO**, **BullMQ**, **Server-Sent Events (SSE)**, and **DB-grounded AI Support**, tuned to operate comfortably inside a **< 4 GB RAM** / **< 10 GB disk** local development footprint.

---

## 1. Architecture

Tomato Live splits HTTP/SSE serving (`api`) and asynchronous job execution (`worker`) into two independent processes built from a single multi-stage Alpine Docker image.

```mermaid
flowchart LR
    Clients["Clients (Customer / Restaurant / Rider / Admin / Eval)"] -->|"REST + SSE (/api/orders/:id/track)"| API["API Container (Express.js + SSE Multiplexer)"]

    API -->|"ACID Tx + Row Locks + Outbox"| PG[("PostgreSQL 16 (512MB)")]
    API -->|"GEOADD / 60s Online TTL / PubSub Sub"| Redis[("Redis 7 (256MB)")]
    API -->|"Grounded Context + Timeout"| LLM["External LLM API (Optional Fallback)"]

    Worker["Worker Container (BullMQ + Outbox Relay)"] -->|"FOR UPDATE SKIP LOCKED / Dispatch Offers"| PG
    Worker -->|"GEOSEARCH / BullMQ Jobs / PubSub Pub"| Redis
    Redis -->|"Pub/Sub Order & Location Events"| API
```

### Layering Convention
Every domain module in `src/modules/` follows strict separation:
`Controller (HTTP/Zod) → Service (Business Rules & Transactions) → Repository (Prisma/SQL) → Database`

---

## 2. Database Schema & Invariants

Core tables defined in `prisma/schema.prisma` and `prisma/migrations/20261226163500_init/migration.sql`:

| Table | Purpose | Key Invariants & Indexes |
| --- | --- | --- |
| `users` | Auth accounts & roles (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`) | `UNIQUE(email)`, bcrypt hashes |
| `customers`, `restaurants`, `riders` | Role-specific actor profiles | `CHECK (capacity >= 1)`, `CHECK (reserved_load >= 0 AND reserved_load <= capacity)` |
| `menu_items` | Restaurant catalog & minor-unit integer prices | `INDEX(restaurant_id, is_available)` |
| `orders`, `order_items` | Order totals, status lifecycle, payment status, timestamps | `CHECK (total >= 0 AND subtotal >= 0 ...)`, `CHECK (quantity >= 1)` |
| `dispatch_offers` | Rider assignment offers with 30s expiration | Partial `UNIQUE(order_id) WHERE status = 'PENDING'`, Partial `UNIQUE(order_id) WHERE status = 'ACCEPTED'`, `UNIQUE(order_id, rider_id)` |
| `payments`, `payment_events` | Payment state and webhook replay/idempotency audit log | `UNIQUE(order_id)` on `payments`, `UNIQUE(event_id)` on `payment_events` |
| `idempotency_keys` | Request deduplication for `POST /api/orders` & `/status` | `UNIQUE(actor_id, method, path, idempotency_key)` |
| `outbox_events` | Transactional outbox for reliable BullMQ dispatch publishing | `INDEX(status, available_at)` |

> **Monetary Convention**: All prices, fees, taxes, order totals, and payment amounts are stored and returned as **integer minor units** (e.g. paise/cents) to avoid floating-point rounding drift.

---

## 3. API Documentation

Interactive Swagger UI & OpenAPI JSON are served by the running API:
- **Swagger UI**: `http://localhost:3000/api/docs`
- **OpenAPI Spec JSON**: `http://localhost:3000/api/docs.json`

### Key Endpoints

| Feature | Method & Path | Auth / Contract Notes |
| --- | --- | --- |
| **Health** | `GET /health` | Service liveness JSON |
| **M1 Auth** | `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` | JWT Bearer, bcrypt, RBAC |
| **Restaurants** | `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `POST /api/restaurants/:id/menu` | Restaurant/Admin creates menu items |
| **M2 Orders** | `POST /api/orders`, `POST /api/orders/:id/status`, `GET /api/orders/:id` | Mutating routes require `Idempotency-Key`; returns `{ id, status, total, ... }`; unpaid `ACCEPTED` blocked |
| **M3 Rider GEO** | `POST /api/riders/:id/location`, `GET /api/riders/:id/status` | Redis GEO + 60s TTL; zero steady-state PG writes |
| **M4 Dispatch** | `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` | Returns exact `{ offers: [{ offer_id, order_id }] }` |
| **M5 Tracking** | `GET /api/orders/:id/track` | Authenticated ownership check + SSE `tracking_snapshot` / `tracking_update` with Haversine ETA |
| **M6 Webhook** | `POST /api/payments/webhook` | Raw body HMAC-SHA256 (`X-Signature: t=<unix>,v1=<hex>` over `<t>.<raw_body>`), 300s tolerance, replay & amount checks |
| **M7 AI Support** | `POST /api/support/ask` | Grounded DB/Redis tools + delay classification + external LLM API with deterministic fallback |
| **Eval Hooks** | `POST /api/eval/actors` | Gated by `ENABLE_EVAL_HOOKS=true`; creates DB records, JWTs, and Redis GEO locations |

### Order State Machine & Cancellation Rules
- **Forward transitions**: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`
  - `PLACED → ACCEPTED` requires `paymentStatus === 'PAID'` (owning Restaurant or Admin).
  - `ACCEPTED → READY` (owning Restaurant or Admin).
  - `READY → PICKED_UP → DELIVERED` (assigned Rider or Admin; `DELIVERED` decrements rider `reserved_load`).
- **Cancellation (`→ CANCELLED`)**:
  - **Customer**: allowed in `PLACED` or `ACCEPTED` only (blocked once `READY`/`PICKED_UP`).
  - **Restaurant**: allowed in `PLACED`, `ACCEPTED`, or `READY` (blocked once `PICKED_UP`).
  - **Admin**: allowed in any non-terminal status.
  - Cancelling releases any active pending offer / rider assignment capacity atomically and marks paid orders `REFUNDED`.

---

## 4. Setup & Running

### Prerequisites
- Docker Desktop (recommended VM memory cap: **3.5–4.0 GB**)
- Node.js >= 22, npm >= 10 (for local CLI, tests, and simulator)

### Quick Start with Docker Compose
```bash
cp .env.example .env
docker compose up -d --build
```
Verify services:
```bash
docker compose ps
curl http://localhost:3000/health
```

### Local Development (Postgres + Redis in Docker)
```bash
npm install
cp .env.example .env
docker compose up -d postgres redis
npx prisma migrate deploy
npx prisma generate
npm run dev          # API server
npm run dev:worker   # Dispatch worker (separate terminal)
```

---

## 5. Environment Configuration

See `.env.example` for all variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP API port |
| `DATABASE_URL` | `postgresql://tomato:tomato@localhost:5432/tomato_live?schema=public` | PostgreSQL connection URI |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URI |
| `JWT_SECRET` | *(dev secret)* | HS256 JWT signing secret |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Raw HMAC-SHA256 webhook verification secret |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Signature timestamp freshness window |
| `DISPATCH_RADIUS_KM` | `5` | Redis `GEOSEARCH` search radius |
| `OFFER_TIMEOUT_MS` | `30000` | Dispatch offer timeout before next-rider redispatch |
| `RIDER_OFFLINE_SECONDS` | `60` | Redis online key TTL & offline detection window |
| `AVERAGE_RIDER_SPEED_KMH` | `25` | Speed used for Haversine ETA estimation |
| `WORKER_CONCURRENCY` | `1` | BullMQ dispatch worker concurrency |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `/api/eval/actors` |
| `LLM_PROVIDER` | `openai_compatible` | `openai_compatible` or `gemini` |
| `LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL` | *(empty key)* | Optional external LLM API; falls back safely when empty/unavailable |

---

## 6. Testing & Simulation

### Run Automated Test Suites
```bash
npm run typecheck         # tsc --noEmit
npm test                  # All unit, integration & concurrency tests (Vitest, sequential fork)
npm run test:unit
npm run test:integration
npm run test:concurrency
```

### Run Bounded Load Simulator
Ensure `api` and `worker` (plus `postgres` and `redis`) are running, then run:
```bash
# 100 riders, 200 orders (bounded concurrency = 10), auto-cleanup eval batch afterward:
npx tsx scripts/simulator.ts --riders 100 --restaurants 10 --customers 200 --orders 200 --concurrency 10 --cleanup true

# 300 orders spread over 2 minutes (120,000 ms) with moving rider locations:
npx tsx scripts/simulator.ts --riders 100 --restaurants 10 --customers 200 --orders 300 --duration-ms 120000 --concurrency 10 --cleanup true
```

### Resource Monitoring
```bash
./scripts/resource-monitor.sh
# Manual equivalents:
docker stats --no-stream
du -sh .
du -sh node_modules
docker system df
```

---

## 7. Concurrency & Reliability Design

1. **Deadlock-Free Canonical Lock Ordering**:
   All multi-table write transactions (`acceptOfferInTx`, `expireOfferInTx`, `updateOrderStatus` cancellation) lock PostgreSQL rows in strict ascending order: **`orders` → `riders` → `dispatch_offers`**.
2. **Capacity Reservation + Database Constraints**:
   Creating a `PENDING` offer locks the `riders` row (`FOR UPDATE`), verifies `active_orders + pending_offers < capacity`, increments `reserved_load`, and relies on `CHECK (reserved_load >= 0 AND reserved_load <= capacity)`. Pending offers consume rider capacity until accepted, expired, or cancelled.
3. **Partial Unique Indexes**:
   PostgreSQL enforces at most one `PENDING` offer per order (`uq_dispatch_offers_one_pending_per_order`), at most one `ACCEPTED` offer per order (`uq_dispatch_offers_one_accepted_per_order`), and at most one offer per `(order_id, rider_id)`.
4. **Offer Expiration vs. Late Acceptance Race**:
   `acceptOfferInTx` checks DB server `NOW() < expires_at` under row locks. Expired offers return `409 OFFER_EXPIRED`, release `reserved_load`, and emit an outbox event for the next eligible rider while the expiry worker idempotently no-ops if `status !== 'PENDING'`.
5. **Transactional Outbox + BullMQ**:
   Order acceptance, expiration, and cancellation write `outbox_events` in the same ACID transaction. An immediate post-commit notifier triggers BullMQ right away, backed by a `FOR UPDATE SKIP LOCKED` poller in the worker.
6. **Raw-Body HMAC & Replay Protection**:
   `express.raw` captures untouched bytes on `/api/payments/webhook` before JSON parsing; `crypto.timingSafeEqual` verifies `HMAC-SHA256(secret, "<t>.<raw_body>")` within a 300s window; `UNIQUE(event_id)` prevents replay/duplicate processing.

---

## 8. Deployment & Resource Tuning

### Render Blueprint Deployment (Cloud)
This repository includes [render.yaml](file:///Users/vishwajeetsingh/Desktop/hackothon/render.yaml) and `.node-version` (`22`) for 1-click deployment on Render:
1. Open the Render Dashboard → **New + → Blueprint**.
2. Connect `vishwajeetsingh29/tomato-live-backend` (`main` branch).
3. Render automatically reads `render.yaml` and provisions:
   - `tomato-live-db`: Managed PostgreSQL (`tomato_live`)
   - `tomato-live-redis`: Managed Key Value / Redis (`maxmemoryPolicy: noeviction`, internal private network only)
   - `tomato-live-api`: Web Service (`npx prisma migrate deploy && npm run start`, health check `/health`)
   - `tomato-live-worker`: Background Worker (`npm run start:worker`, `plan: starter`)
4. Optionally add `LLM_API_KEY` if using an external OpenAI/Gemini endpoint for `/api/support/ask` (otherwise deterministic fallback runs automatically).
5. **Free-Tier Option**: Render background workers (`type: worker`) require a paid Starter plan. If deploying strictly on Render's free tier (`web` + `keyvalue` + `postgres`), deploy without the worker service and set `ENABLE_IN_PROCESS_WORKER=true` on `tomato-live-api`.

### Docker Compose Deployment (Local / VPS)
- **Single Multi-Stage Image**: `Dockerfile` builds TypeScript and production `node_modules` without dev tools/compilers in the final `node:22-alpine` runner image (`api` and `worker` share `tomato-live:latest`).
- **Conservative Container Caps** (`docker-compose.yml`):
  - `postgres`: `512m` (`shared_buffers=128MB`, `max_connections=50`)
  - `redis`: `256m` (`--maxmemory 192mb --maxmemory-policy noeviction` for BullMQ safety)
  - `api`: `512m` (`--max-old-space-size=384`)
  - `worker`: `512m` (`--max-old-space-size=384`, `WORKER_CONCURRENCY=1`)
- **Log Rotation**: Every Compose container uses `json-file` capped at `max-size: "10m"`, `max-file: "3"`.

---

## 9. Known Limitations

- **Straight-Line Haversine ETA**: Initial ETA uses Haversine great-circle distance divided by `AVERAGE_RIDER_SPEED_KMH` rather than road-network turn-by-turn routing or live traffic telemetry.
- **Single-Node Redis & PostgreSQL**: Tuned for a local/single-host modular monolith within 4 GB RAM; horizontal scaling would add managed PostgreSQL read replicas / PgBouncer and Redis persistence/Sentinel.
- **Single-Attempt Per Rider Per Order**: `UNIQUE(order_id, rider_id)` prevents spamming the same rider repeatedly after timeout/rejection on an order.
- **External LLM Optional**: When `LLM_API_KEY` is unset or external calls fail, `/api/support/ask` serves a deterministic DB-grounded response (`source: "fallback"`).

---

## 10. Technical Walkthrough Preparation

Key verification points during review:
1. Show `src/app.ts` raw-body webhook mount order before `express.json()`.
2. Walk through `prisma/migrations/20261226163500_init/migration.sql` `CHECK` constraints and partial unique indexes alongside `src/modules/dispatch/dispatch.repository.ts` canonical locking (`orders -> riders -> dispatch_offers`).
3. Demonstrate `POST /api/riders/:id/location` writing only to Redis GEO/TTL (zero per-ping PG writes) and 60s expiry exclusion.
4. Run `npx vitest run tests/concurrency/dispatch-concurrency.test.ts` and `./scripts/resource-monitor.sh` to show real locking & memory bounds.
