# SignOff

PR workbench with local ADO collection and Activity/Score analytics (Vite/Basalt, Hono Worker, D1, connector, CLIs).
Docs: [README](README.md) · [Index](docs/README.md) · [Collector](docs/14-collector-architecture.md) · [Ops](docs/24-local-dev-and-runtime-ops.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- `bun run dev:all` / `start:all`: stop one first; `.env` (`0600`) holds secrets; live ADO needs `az` login.
- Cloudflare CLI (`cf@1.0.0`, config in `packages/worker/cloudflare.config.ts`): `bun run cf:typegen` (`cf workers types`), `bun run build:worker` (`build:web` + `cf build` → `packages/worker/.cloudflare/output`), `bun run deploy:check` (`cf deploy --prebuilt --dry-run`), `bun run dev:worker` (`cf dev` on `127.0.0.1:37042`).
- D1 (`a94a2bfd-e1e9-4795-a282-eaf2beb9352b`): `bun run db:migrate:local` / `db:migrate:remote` (`cf d1 migrations apply <UUID> --dir ../db/migrations`), `bun run db:seed:local --directory-only` (Sample directory only). CLIs: `signoff`, `gitinfo`, `pulse`.

## Invariants

- ADO is live locally; GitHub is `planned`. Keep Live/Sample separate and demo writes local-only.
- Separate PR snapshots/jobs from Activity/Score ingest; collect via `SIGNOFF_LOCAL_TRUST=1` or `sfc_`, never pipeline token.
- Default-deny routes (`packages/worker/src/route-policy.ts`); connectors claim tenant-owner projects ([docs/23](docs/23-remote-connector-and-tenants.md)).
- Access needs tenant membership (`SIGNOFF_ADMIN_EMAILS`/`admins`); pipeline tokens stay disjoint from Access/CRUD.
- Service CRUD needs Access service token + Service Auth; match `common_name` (`service: true`), not `email`/`sub` ([docs/12](docs/12-agent-access.md)).
- `/api/live`: public, `no-store`, D1-aware (503 on error), version-aligned (root/`worker`/`web`); sole Access bypass.
- Watches start empty; reads/idle daemon never call providers. Discovery scans all states over 90d (no early-stop, no PR ID order).
- Reopened retained watches resume (new generation); removed/invalidated stay stopped. Reconcile by observation/metadata clock.
- Key by `(source, provider, org, project, repositoryId, prNumber)`; guard writes via revisions, leases, versions, generations.
- D1 only (no Electron/`better-sqlite3`/Drizzle); batches roll back on error — guard writes via `EXISTS`, not `changes()`.
- PATCH present fields only; Activity artifacts bind env/config (idempotent chunks, serial ingest).
- Link directory by `(source, provider, org, actor)`; source-scoped hiding; D1 avatars (7d refresh, [docs/22](docs/22-contribution-reports.md)).
- Domain state machines own readiness ([docs/19](docs/19-pr-state-machines.md)); keep Basalt `MultiSelect` `modal` patch + scroll E2E.
- Work on `main` unless branched; normal merge (no squash). Local-only service (no CD); deploys need authorization.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); hooks via `bun run prepare`.

- `L2`, `L3`: `N/A` (`L1`/`L4` cover Worker); `P1`: `cf deploy --prebuilt --dry-run` reusing `B1` (`packages/worker/.cloudflare/output`).
- `L1` 80% x4 repo-wide and local `G1`/`S3` pre-commit / `B1`/`L4` pre-push are `planned` ([Ops](docs/24-local-dev-and-runtime-ops.md)).

## Skills

- `signoff-cli` ([SKILL.md](skills/signoff-cli/SKILL.md)): PR/watch CLI skill (`~/.codex/skills/signoff-cli`); sync on CLI edits.

## Resources & Isolation

| Lane | Endpoint / State | Boundary |
| --- | --- | --- |
| Dev | `https://signoff.dev.hexly.ai` (`7042`→`37042`), local D1 (`packages/worker/.cloudflare/state`) | Reuse stack; stop before switching |
| Tests | `cf dev --mode test` + `SIGNOFF_CF_PERSIST_PATH`, temp SQLite (`test-e2e.ts`) | Isolated; run E2E sequentially |

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
