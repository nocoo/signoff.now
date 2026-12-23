# 24 — Local Development, Runtime Operations, and Quality Boundaries

Operational reference offloaded from root [AGENTS.md](../AGENTS.md). Architecture and contracts live in [Collector architecture](14-collector-architecture.md), [Scheduler state machine](16-scheduler-state-machine.md), [Query cadence](17-query-cadence.md), [PR state machines](19-pr-state-machines.md), [Contribution reports](22-contribution-reports.md), and [Remote connectors & tenants](23-remote-connector-and-tenants.md).

## Local Stack Modes and Upstreams

- Browser access must always use the Caddy HTTPS URL `https://signoff.dev.hexly.ai`, never direct `localhost` or `127.0.0.1` URLs. If the Caddy URL is unavailable, diagnose the proxy rather than switching to a direct URL.
- Single-process local runtime: Caddy forwards HTTPS traffic directly to `scripts/serve.ts` (`Bun.serve` on `127.0.0.1:7042`), which serves `apps/web/dist` (built by `apps/web/build.ts` using Bun 1.5 + Tailwind v4 oxide), mounts `packages/worker/src/index.ts` over `packages/db/src/bun-d1.ts` (`.data/signoff.sqlite`), and optionally runs the embedded local collector loop via an explicit loopback transport.
- Standalone commands: `bun run dev` (local server + `fs.watch` short-lived rebuilds + SSE `/__dev/reload`, no collector), `bun run start:web` (production web build + local server, no collector), `bun run dev:collector` (standalone CLI `daemon --local`), and `bun run db:adopt-local` (one-time WAL-safe migration from legacy `.cloudflare/state` to `.data/signoff.sqlite`).
- DEV watch boundary: `scripts/serve.ts --dev` watches `apps/web/{src,public,index.html}` and triggers short-lived `apps/web/build.ts` rebuilds; edits to `packages/worker` or `packages/domain` require restarting the local server process.
- Cutover order from legacy Miniflare D1: stop running legacy servers → run `bun run db:adopt-local` → run `bun run start:all` (or `dev:all`). Writers refuse to create a blank `.data/signoff.sqlite` while an unadopted legacy D1 database exists unless `SIGNOFF_ALLOW_FRESH_DB=1` is set.
- Grouped single-process commands:
  - `bun run dev:all` runs `scripts/serve.ts --dev --collector` (single process with SSE rebuilds and embedded local collector).
  - `bun run start:all` builds the frontend first (`build:web`), then runs `scripts/serve.ts --prod --collector`.
  - Both modes use the Caddy URL and `.data/signoff.sqlite` only; neither deploys nor connects to production D1. Stop the existing stack before switching modes because both bind `127.0.0.1:7042`. `Ctrl+C` drains the collector and closes SQLite cleanly.
- Demo seeding: `bun run db:seed:local` resets only named demo projects in local SQLite and is never a production workflow. Pass `bun run db:seed:local --directory-only` to initialize the Sample member directory without resetting existing PR or project settings.

## Connector Polling, Scheduling, and Watch Retirement

- `watchCollections` (`apps/collect/src/workbench/run.ts`) runs five concurrent worker loops: two `checks` (watched PR refresh) workers, one `discover` (project/repository discovery) worker, one `ai` (Jev readiness) worker, and one `avatars` worker. The older separate 30-second status lane was removed (see [17-query-cadence.md](17-query-cadence.md)).
- Global heartbeat and per-lane scheduling (`checks`, `discover`) coalesce with a `15s` cooldown after success.
- Empty claim loops back off exponentially (`3s → 6s → 12s → max 15s`). Processed work resets the idle delay to `3s` and drains queued tasks immediately. Transport errors wait `10s`.
- AI ticks run every `10s`; avatar batches sleep `1s` after processing work and `60s` when idle.
- Task lease renewal (`120s` lease, `20s` running-task heartbeat) remains independent of polling and scheduling cooldowns. Idle manual commands may wait up to `15s` plus request time before being claimed.
- Per-project concurrency allows up to two running refresh tasks and one discovery task; queued discovery cannot be starved by newer checks. Manual full checks do not disable automatic lifecycle checks, and empty watch lists generate zero periodic provider work.
- Watch retirement and membership:
  - Confirmed terminal summaries (`completed` / `abandoned`) skip enrichment and atomically publish the final snapshot, stop collection, and cancel sibling work for that generation.
  - Watch membership survives terminal retirement: `active` is the collection flag, not the membership flag, so lifecycle and Watched filters compose independently. Manual Unwatch clears membership including retired watches.
  - Validated open discovery publication resumes retained terminal watches under a new generation with an immediate check; manually removed or scope-invalidated watches never resume automatically.
  - Status receipts expire after 24 hours without deleting snapshots or stopped observations. Collector queries report actual oldest fact ages; cooldowns are minimum post-completion waits, not a maximum-latency guarantee.

## Grouped Runtime Logs

- `apps/collect/src/runtime-log.ts` formats grouped runtime logs with timestamped, colored categories (`HEARTBEAT`, `HEALTH`, `CLAIM`, `SCHEDULE`, `CACHE`, `WRITE`, `AI`, `AVATAR`, `NETWORK`, `TASK`, `CHECKS`, `DISCOVER`, `COLLECTOR`, `API`).
- Slow HTTP responses (`>= 1s`) and `4xx` responses log as warnings; `5xx` responses log as errors.
- Collector task logs include lane, target (`org/project[/repo #pr]`), 8-char short job ID, and completion duration.
- Set `NO_COLOR=1` for plain uncolored logs. Preserve unknown Wrangler diagnostics and `stderr` routing whenever changing the formatter.

## Web Cache Cadence and Forward Migrations

- Web cache queries run in independent blocks: Collector polls every `3s` and signals source `dataRevision` changes through coalesced `revalidate`, preserving coherent in-flight reads. PR/detail/pending (`15s`) and catalog (`30s`) timers remain fallbacks.
- Explicit reloads and command receipts fence older in-flight reads. Hidden pages pause browser query timers only; the daemon keeps running. Displayed timestamps represent successful observation facts, never query time or a latency SLA (details in [docs 14–18](14-collector-architecture.md)).
- Forward D1 migrations preserve existing watches, snapshots, and cooldown settings without creating work:
  - `0019` preserves cached PRs, cancels legacy work, and creates zero watches.
  - `0020` resolves Unicode project/repository scope via stable IDs; `0021` adds explicit-discovery metadata/cursors.
  - `0022` adds bounded clock-aware publication; `0023` gives shared repository names independent fact time.
  - `0024` adds versioned state machines and bounded observation history; `0025` permits two concurrent claims per project/lane.

## Coverage Boundaries, Local Hooks, and E2E Isolation

- **L1 unit coverage gate** (`bun run test:coverage` via `scripts/test-coverage.ts` + CI `lcov_gate.ts`):
  - Enforces aggregate `>=90%` lines and `>=90%` functions across `packages/domain`, `packages/db`, `packages/worker`, `apps/collect`, and `apps/web/src/{models,viewmodels,lib}`, plus unimported-file enforcement (`source-globs` in `.github/workflows/quality-slots.yml`).
  - `apps/web/build.test.ts` runs explicitly in `apps/web` tests and CI `L1` to verify Tailwind v4 oxide output, single deduplicated CSS ordering, and clean-directory safety.
  - `bun test --coverage` emits no `BRF/BRH` branch records; `apps/web` tests preload `happy-dom` (`apps/web/src/test/happy-dom-setup.ts`) and run with `--isolate`.
- **Local Git hooks vs CI (`quality-slots.yml`)**:
  - `.githooks/pre-commit` (`git config core.hooksPath .githooks`) runs `bun fmt --staged --no-script`, `bun lint --staged --no-script --max-warnings=0`, staged-index `bun run typecheck`, and `gitleaks git --staged --no-banner --redact`.
  - `.githooks/pre-push` runs `bun run security` (`osv-scanner` on `bun.lock` + `gitleaks`).
- **E2E isolation**:
  - `bun run test:e2e` (`scripts/test-e2e.ts`) supports both `--runtime=bun` (in-process `scripts/serve.ts --test` + temp SQLite) and `--runtime=workerd` (default; isolated `cf dev --mode test` + `SIGNOFF_CF_PERSIST_PATH` + random ports + process-group cleanup), running real CLI subprocesses with an injected provider. Pass `bun run test:e2e -- --runtime=bun <spec>` or `--shard=1/2` to target specs.

## Modal Picker Contract

- Set `modal` on Basalt `MultiSelect` inside dialogs so its portaled popover participates in the active dialog scroll and focus lock.
- The Bun patch (`patches/@nocoo%2Fbasalt@3.7.0.patch`) exposes Radix Popover's `modal` option and caps height to available viewport space; retain this behavior when upgrading `@nocoo/basalt`.
- Always verify overflowing dialog pickers with real browser wheel and touch input (`tests/e2e/directory-scroll.spec.ts`); DOM-only selection tests do not exercise modal scroll locks.
