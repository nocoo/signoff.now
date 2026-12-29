# SignOff

PR workbench with local ADO collection and AI readiness (Bun 1.5/Basalt, Hono Worker, D1, connector, `signoff` CLI).
Docs: [README](README.md) · [Index](docs/README.md) · [Collector](docs/14-collector-architecture.md) · [Ops](docs/24-local-dev-and-runtime-ops.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Bun 1.5.0 native toolchain (configured in `bunfig.toml`): `bun run check` (`bun fmt --check --no-script && bun lint --no-script --max-warnings=0 && bun run typecheck`), `bun run test`, `bun run test:coverage` (merges workspace LCOV into `coverage/lcov.info` via `scripts/test-coverage.ts`).
- Local Bun 1.5 runtime (`scripts/serve.ts`, single process on `127.0.0.1:7042` behind Caddy `https://signoff.dev.hexly.ai`): `bun run dev` / `dev:all` (Bun `build.ts` + `fs.watch` + SSE), `bun run start:web` / `start:all`, `bun run db:adopt-local` (safe WAL snapshot from `.cloudflare/state` to `.data/signoff.sqlite`).
- Cloudflare CLI (`cf@1.1.0`, config in `packages/worker/cloudflare.config.ts`): `bun run cf:typegen` (`cf workers types`), `bun run build:worker` (`build:web` + `cf build` → `packages/worker/.cloudflare/output`), `bun run deploy:check` (`cf deploy --prebuilt --dry-run`).
- Database (`a94a2bfd-e1e9-4795-a282-eaf2beb9352b`): local uses `bun:sqlite` D1 adapter (`packages/db/src/bun-d1.ts`, `.data/signoff.sqlite`) via `bun run db:migrate:local` and `bun run db:seed:local --directory-only`; remote D1 uses `bun run db:migrate:remote` (`cf d1 migrations apply <UUID> --dir ../db/migrations`). CLI: `signoff`.
- Local Git hooks live in `.githooks/` (`git config core.hooksPath .githooks`): `pre-commit` runs `bun fmt --staged --no-script`, `bun lint --staged --no-script --max-warnings=0`, index-snapshot `bun run typecheck`, and `gitleaks git --staged --no-banner --redact`; `pre-push` runs `bun run security`.

## Invariants

- ADO is live locally; GitHub is `planned`. Keep Live/Sample separate and demo writes local-only.
- Collect PR snapshots/jobs via `SIGNOFF_LOCAL_TRUST=1` or `sfc_` connector tokens; never accept anonymous or browser-origin writes.
- Default-deny routes (`packages/worker/src/route-policy.ts`); connectors claim tenant-owner projects ([docs/23](docs/23-remote-connector-and-tenants.md)).
- Access needs tenant membership (`SIGNOFF_ADMIN_EMAILS`/`admins`).
- Service CRUD needs Access service token + Service Auth; match `common_name` (`service: true`), not `email`/`sub` ([docs/12](docs/12-agent-access.md)).
- `/api/live`: public, `no-store`, D1-aware (503 on error), version-aligned (root/`worker`/`web`); sole Access bypass. For `/api/live` and monitoring setup, use `system1-live`.
- Watches start empty; reads/idle daemon never call providers. Discovery scans all states over 90d (no early-stop, no PR ID order).
- Reopened retained watches resume (new generation); removed/invalidated stay stopped. Reconcile by observation/metadata clock.
- Key by `(source, provider, org, project, repositoryId, prNumber)`; guard writes via revisions, leases, versions, generations.
- D1-compatible SQLite only (`bun:sqlite` D1 adapter locally, Cloudflare D1 in cloud; no Electron/`better-sqlite3`/Drizzle); batches roll back on error — guard writes via `EXISTS`, not `changes()`.
- PATCH present fields only; never auto-create a fresh `.data/signoff.sqlite` while legacy `.cloudflare/state` D1 exists (`db:adopt-local` first).
- Link directory by `(source, provider, org, actor)`; source-scoped hiding; D1 avatars (7d refresh, [docs/22](docs/22-contribution-reports.md)).
- Domain state machines own readiness ([docs/19](docs/19-pr-state-machines.md)); keep Basalt `MultiSelect` `modal` patch + scroll E2E.
- Work on `main` unless branched; normal merge (no squash). Local-only service (no CD); deploys need authorization.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)) with `nocoo/base-ci` `v2026.29` (`bun-check`, `bun-lint-fmt`, `bun-test`).

- `L2`, `L3`: `N/A` (`L1`/`L4` cover Worker); `P1`: `cf deploy --prebuilt --dry-run` reusing `B1` (`packages/worker/.cloudflare/output`).
- `bun lint` / `bun fmt` gaps vs former Biome config (S2 runs with `install-deps: "false"`, no `--type-aware`): no `css/*` or `html/*` rules, no `noSecrets` (covered by G1 `gitleaks` + pre-commit), no `performance/noDelete`, no cognitive-complexity equivalent (`eslint/complexity` counts cyclomatic), no type-aware lint rules (`no-floating-promises`, `await-thenable`, `require-array-sort-compare`, `prefer-regexp-exec`), and `sortImports` is off in `[fmt]` to match existing import grouping.
- `bun test --coverage` emits no `BRF/BRH` branch records in `lcov.info` and ignores `/* v8 ignore */`; `L1` enforces aggregate `>=90%` lines and functions plus `source-globs` unimported-file checks via `lcov_gate.ts`.
- `apps/web` tests preload `happy-dom` (`apps/web/src/test/happy-dom-setup.ts`) and run with `--isolate` for `vi.mock` module isolation.

## Skills

- `signoff-cli` ([SKILL.md](skills/signoff-cli/SKILL.md)): PR/watch CLI skill (`~/.codex/skills/signoff-cli`); sync on CLI edits.

## Resources & Isolation

| Lane | Endpoint / State | Boundary |
| --- | --- | --- |
| Dev | `https://signoff.dev.hexly.ai` (`127.0.0.1:7042`), local SQLite (`.data/signoff.sqlite`) | Reuse stack; stop before switching |
| Tests | `cf dev --mode test` + `SIGNOFF_CF_PERSIST_PATH` or `--runtime=bun`, temp SQLite (`test-e2e.ts`) | Isolated; run E2E sequentially |
