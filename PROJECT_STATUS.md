# Tomato Live Backend — Project Status

**Last Updated**: 2026-12-26  
**Current Phase**: Phase 12 — Swagger, README and Deployment (Completed)

---

## Resource Baseline & Measurements

| Phase | Total RAM | Reclaimable + Free | Swap Used | Project Dir (`du -sh .`) | `node_modules` | Docker Containers Mem | Docker Disk (`docker system df`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Phase 1 (Baseline) | 8,192 MiB | ~5,488 MiB (67% free) | 0.00 MB | 0 B (empty) | N/A | Daemon stopped | Pre-existing: 1.481GB imgs, 317.3MB vols, 1.739GB cache |
| Phase 2 (Docker Stack Up) | 8,192 MiB | 1,361 MiB (34% free) | 509.56 MB | 408 MB | 407 MB | 65.2 MiB total (`api` 19.2, `worker` 14.4, `postgres` 21.7, `redis` 9.9 MiB) | +1.124GB imgs, +48.03MB vol, +1.967GB build cache (~3.55GB project total) |
| Phase 3 (Schema + Auth) | 8,192 MiB | 1,339 MiB (34% free) | 522.62 MB | 409 MB | 408 MB | 37.1 MiB total (`postgres` 27.0, `redis` 10.1 MiB) | +49.32MB PG vol (~3.55GB project total) |
| Phase 4 (Orders + Idempotency) | 8,192 MiB | 1,377 MiB (35% free) | 546.12 MB | 409 MB | 408 MB | 37.5 MiB total (`postgres` 27.1, `redis` 10.4 MiB) | +49.54MB PG vol (~3.55GB project total) |
| Phase 5 (Payment Webhook) | 8,192 MiB | 1,435 MiB (35% free) | 568.06 MB | 409 MB | 408 MB | 37.6 MiB total (`postgres` 27.5, `redis` 10.1 MiB) | +49.58MB PG vol (~3.55GB project total) |
| Phase 6 (Rider Location GEO) | 8,192 MiB | 1,501 MiB (36% free) | 576.00 MB | 409 MB | 408 MB | 37.2 MiB total (`postgres` 27.0, `redis` 10.3 MiB) | +49.59MB PG vol (~3.55GB project total) |
| Phase 7 (Async Dispatch) | 8,192 MiB | 1,364 MiB (36% free) | 1200.56 MB | 409 MB | 408 MB | 39.5 MiB total (`postgres` 27.8, `redis` 11.7 MiB) | +49.64MB PG vol (~3.55GB project total) |
| Phase 8 (Concurrency Tests) | 8,192 MiB | 1,741 MiB (46% free) | 1152.44 MB | 409 MB | 408 MB | 39.7 MiB total (`postgres` 27.9, `redis` 11.8 MiB) | +49.65MB PG vol (~3.55GB project total) |
| Phase 9 (SSE Tracking) | 8,192 MiB | 1,861 MiB (45% free) | 1144.44 MB | 409 MB | 408 MB | 39.7 MiB total (`postgres` 27.6, `redis` 12.1 MiB) | +49.78MB PG vol (~3.55GB project total) |
| Phase 10 (AI Support) | 8,192 MiB | 1,797 MiB (44% free) | 1128.44 MB | 409 MB | 408 MB | 39.9 MiB total (`postgres` 27.6, `redis` 12.4 MiB) | +49.82MB PG vol (~3.55GB project total) |
| Phase 11–12 (Full Docker + 200-Order Sim + Docs) | 8,192 MiB | 1,756 MiB (45% free) | 920.38 MB | 409 MB | 408 MB | 208.1 MiB total (`api` 40.5, `worker` 42.5, `postgres` 99.5, `redis` 25.5 MiB) | +1.125GB imgs, +67.35MB PG vol, +2.605GB build cache (~4.21GB project total with cache / ~1.60GB without) |

**Resource Budgets**:
- Project Workload RAM Ceiling: **4,096 MB** (Preferred normal: **2–3 GB**) — Observed peak container RSS: **208.1 MiB** (+ simulator RSS **153 MB**)
- Project Total Disk Ceiling: **10 GB** (Preferred: **< 8 GB**) — Observed project footprint: **~4.21 GB** (incl. BuildKit cache) / **~1.60 GB** (runtime + workspace)

---

## Phase Progress

| Phase | Description | Status | Notes |
| --- | --- | --- | --- |
| Phase 1 | Environment inspection and architecture | Completed | Audited M1 Mac, disk, Docker config; approved `implementation_plan.md` |
| Phase 2 | Project setup and Docker infrastructure | Completed | `tsc` clean, multi-stage Alpine image, 4 containers healthy |
| Phase 3 | PostgreSQL schema and authentication | Completed | Prisma migration applied with CHECK + partial unique indexes |
| Phase 4 | Order management and idempotency | Completed | Server pricing, state machine, unpaid guard, cancellation, Idempotency-Key |
| Phase 5 | Payment webhook | Completed | Raw-body HMAC verification, timestamp window, replay idempotency, amount validation |
| Phase 6 | Rider location ingestion | Completed | Redis GEO pings, 0 steady-state DB writes, 60s offline detection |
| Phase 7 | Asynchronous dispatch engine | Completed | Outbox, BullMQ worker, 30s expiry redispatch, late accept rejection, exact `/offers` contract |
| Phase 8 | Concurrency protection and testing | Completed | Concurrent idempotency, capacity contention, multi-worker dispatch, accept-vs-expiry, webhook races |
| Phase 9 | SSE tracking and ETA | Completed | Live SSE tracking stream, Haversine ETA, ownership checks, 0-leak cleanup |
| Phase 10 | AI support | Completed | DB-grounded tools, delay classifier, external LLM + safe fallback |
| Phase 11 | Integration tests and simulator | Completed | `POST /api/eval/actors` (310 actors) + 200-order simulator (0 failures, 189 delivered in 36s drain) |
| Phase 12 | Swagger, README and deployment | Completed | OpenAPI `/api/docs`, `README.md`, 15/15 test files (41/41 tests) passing |

---

## Mandatory Requirements Checklist

- [x] **M1**: Authentication (JWT, bcrypt, RBAC, Zod, ownership)
- [x] **M2**: Order management (`POST /api/orders`, `POST /api/orders/:id/status`, `GET /api/orders/:id`, Idempotency-Key, state machine, totals)
- [x] **M3**: Rider locations (`POST /api/riders/:id/location`, Redis GEO, 60s offline detection, no per-ping PG writes)
- [x] **M4**: Dispatch (BullMQ worker, radius, 30s offers, capacity reservation, locking, `GET /api/riders/:id/offers`, accept)
- [x] **M5**: Realtime tracking (`GET /api/orders/:id/track` SSE, Haversine ETA, ownership, cleanup)
- [x] **M6**: Payment webhook (`POST /api/payments/webhook`, raw HMAC-SHA256, timingSafeEqual, timestamp, replay, idempotency, amount check)
- [x] **M7**: AI support (`POST /api/support/ask`, real DB tools, delay classification, external LLM + fallback)
- [x] **Eval Hooks**: `POST /api/eval/actors` (env flag gated)
- [x] **Docs & Ops**: Swagger `/api/docs`, `README.md`, `scripts/resource-monitor.sh`, `scripts/simulator.ts`
