# Architecture

This covers the patterns that repeat across the codebase and should be followed by any new
feature, not a feature-by-feature history (that's [`AGENTS.md`](./AGENTS.md)).

## Data model shape

`prisma/schema.prisma` is the single source of truth — 50+ models, all in one file. A few
shapes repeat throughout it:

- **`Client` is the hub.** Almost everything (`Task`, `Campaign`, `WorkflowInstance`,
  `ClientNote`, `Asset`, `ClientOrder`, ...) has a `clientId`. Most of those are nullable —
  `null` means "internal/agency work, not tied to any client," a deliberate first-class case,
  not an edge case to special-case around.
- **Snapshot-at-creation, not live references.** When a template spawns something real (a
  Workflow Template → a running `WorkflowInstance`, an Order Template → a `ClientOrder`), the
  template's shape is copied into a `Json` snapshot column on the instance at creation time.
  Editing the template later never retroactively changes anything already spawned. Look for
  `stagesSnapshot`, `customFieldValues`, `TemplateSnapshot` for examples.
- **Denormalized labels on archived/historical rows.** `ArchivedTask.clientName`,
  `ActivityLog.actorName`, `ArchivedCampaign.clientName` — plain string copies alongside (or
  instead of) a foreign key, so a historical record still reads correctly even after the
  Client/TeamMember it referenced is renamed or deleted.

## Auth & permissions

Two identity types, in separate tables: **`TeamMember`** (agency staff, full app) and
**`ClientUser`** (a client's own login, portal-only — `src/app/portal/**`). Auth.js v5
Credentials provider checks both; JWT session carries which one you are.

Access control is **capability-based, not role-based**, defined in
`src/lib/permission-catalog.ts` (`PERMISSION_GROUPS`) — a flat list of boolean flags like
`canDeleteTasks`, `canViewCredentials`, `canManageWorkflows`, each a real column on
`TeamMember`. `isAdmin` bypasses every check. Client-level access is a separate axis:
`allClientsAccess` (see everything) or a `ClientAccess` join table (see specific clients).

**The critical detail:** permissions are loaded fresh from the database on every request
(`src/lib/permissions.ts`, wrapped in React `cache()` to dedupe within one request) — never
baked into the JWT. This is deliberate: revoking someone's access takes effect on their very
next click, not "next time they log in." Every mutating route calls one of
`requireCapability()` / `requireClientAccess()` / `requireAdmin()` before touching the
database; every list query is scoped through `accessibleClientFilter()`. If you add a new
mutating route, gate it the same way — there is no middleware-level enforcement to fall back
on, each route is independently responsible.

## Soft-delete / archive pattern

Nothing user-deletable is ever a plain hard delete. `src/lib/archive.ts` holds one
`archiveX()` / `restoreArchivedX()` pair per archivable model (`Task`, `Campaign`,
`WorkflowInstance`, `ClientNote`, `MeetingNote`). Each `archiveX()`:

1. Reads the live row (and any child data worth preserving — comments, links, subtasks).
2. Writes a denormalized snapshot into a matching `ArchivedX` table, inside the same
   transaction as the delete.
3. Deletes the live row.

`restoreArchivedX()` reverses it — recreates a live row from the snapshot, then removes the
archive record. Archived rows show up on `/archive`, grouped into tabs, each with a
"Restore" button hitting a `POST /api/archived-x/[id]/restore` route.

`ArchivedTask` additionally mirrors to Vercel Blob as plain JSON (`src/lib/archive.ts`'s
`archiveTask()`) — a second, independent failure domain from Postgres, so task history
survives even a database-level incident. Other archived models don't need this; Task was the
first and highest-volume case when the pattern was designed.

**Access follows the live rules.** Archived rows are staff only, need `canViewArchive` to
read (`canRestoreArchive` to restore) and `requireClientAccess(clientId)` when there is a
client; internal (no-client) rows are open to everyone with archive rights, as live internal
work is to all staff. The `/archive` tabs apply the same scope to their queries, so every
listed row opens. A private task stays visible only to its creator: `ArchivedTask` has no
`isPrivate`/`createdById` columns, so `archiveTask()` stores `{ list, isPrivate, createdById }`
in the `assignees` JSON column, read through `src/lib/archived-task-snapshot.ts`
(`canSeeArchivedTask`, `archivedTaskPrivacy`). Snapshots taken before that (a plain assignee
array, or null) have no privacy record and are treated as public, as they always were: anyone
with archive rights and access to that client sees and restores them, and they restore public
with no creator (owner's decision, 2026-11-07). The Tasks tab asks the database for the same
rule (`archivedTaskVisibleTo` in the page, a JSON-path filter whose "no `isPrivate`" branch is
`IS NULL`, so old snapshots are not lost to SQL's NULL rules), so other people's private
tasks never use up its 100 rows.

**Adding a new deletable model:** add an `ArchivedX` model to the schema (denormalized
fields, `deletedAt`, `deletedById`), write `archiveX()`/`restoreArchivedX()` in `archive.ts`,
call `archiveX()` from the delete route instead of `prisma.x.delete()`, add a restore route
with the same capability and client checks as the others, and add a tab to
`src/app/(app)/archive/page.tsx` scoped with `archivedClientScope`.

## Notifications

`src/lib/notify.ts`'s `notify()` is the one function every feature calls when something
happens that a specific person should know about (assigned a task, mentioned, a status
changed, etc.). It always writes an in-app `Notification` row, and — unless `slack: false` —
also DMs that person on Slack (`src/lib/slack.ts`), resolved by matching their email to a
Slack account (or a manually-set override on their Team profile). Every call site should pass
a `linkPath` (an app-relative path) when it has enough context to build one — that becomes
the "Open in app" link in the Slack message and the click target on the in-app row.

Separately, `notifyChannel()` posts **one** team-facing summary of a headline event (a
workflow stage completing, a task going overdue, an asset getting approved) to a shared Slack
channel — the client's own private channel if one exists, or a general internal channel
otherwise. Always call `notifyChannel()` once per event, outside the per-recipient `notify()`
loop — never inside it, or the channel gets spammed once per recipient instead of once per
event.

## Optional integrations degrade silently

Every integration that depends on a third-party credential (Slack, Sentry, Vercel Blob,
HighLevel, Google Calendar) checks whether its env var is set before doing
anything, and if it's not, logs a warning and skips — it never throws and never blocks the
request that triggered it. This is why the app runs fine locally with a near-empty `.env`.
Follow this convention for any new external integration rather than making it a hard
dependency.

## Background jobs

Six Vercel Cron jobs (`vercel.json`, all under `src/app/api/cron/`), each authenticated by
checking `Authorization: Bearer <CRON_SECRET>` — no session, fail-closed if the header is
wrong or missing, or if `CRON_SECRET` is unset. The check is
`checkBearer(request, process.env.CRON_SECRET)` from `src/lib/secret-compare.ts` (constant
time); the agent API and MCP route use the same helper, and
`tests/lib/secret-compare-guard.test.ts` fails if any secret env value is compared with `===`:

| Route | Schedule | Job |
|---|---|---|
| `backup` | daily 3am | full database snapshot to Vercel Blob |
| `highlevel-prune` | daily 4am | trim cached HighLevel conversation/call data to the retention window |
| `asset-due-soon` | daily 1pm | notify on assets approaching their due date |
| `task-due-soon` | daily 2pm | notify on tasks due soon or newly overdue |
| `storage-check` | monthly | check Neon/Blob usage, Slack-alert if it's getting close to a plan limit |
| `calendar-sync` | daily 6am | refresh everyone's connected Google Calendar free/busy cache |

## Drive backup vault

Every night the database and every Blob file are copied, locked on our side (AES-256-GCM, master
key `BACKUP_ENCRYPTION_KEY`, never in Drive), into a Google Shared Drive, with an optional second
vault in another Google account. The app must be rebuildable from the vault alone. Setup, the
emergency restore and the drills: [`docs/backup-restore-runbook.md`](./docs/backup-restore-runbook.md).
It lives in `src/lib/drive/`, the cron route `src/app/api/cron/backup-to-drive/` (03:30 and 09:30
UTC), the Backups page `src/app/(app)/ops/backups/` (drawn by `src/components/ops/backups/`), the CLI `scripts/restore-from-drive-backup.ts`,
and `docs/backup-guardian.gs`, which runs in the Google account that owns a vault (one copy per vault
account; its header says one Manager account over both vaults would remove the protection of two
separate accounts), outside the app, and does the deleting (to
Drive's trash only) plus the "no backup for 2 days" email. It copies the retention rules, so change
it and `planRetention` together (`tests/lib/drive/guardian-script.test.ts`).

Rules that must not be broken:

- The app's service account stays add-only (Contributor). No code may rely on deleting in the vault.
- `manifest.json` is written LAST. A run folder without one is unfinished, never a backup.
- Never trash a run folder that holds a `manifest.json` file as "unfinished", even an unreadable one (retention trashes only old complete runs, old monthly copies, unfinished folders with no `manifest.json` older than 3 days, and unused pool files, within the guard limits).
- Retention never runs before a finished tick, and always inside the tick lease.
- No secret, key, Blob pathname, Drive file name or raw error text in an alert, the Backups page or an API answer. Fixed sentences and counts only.
- The only URLs the Backups page data carries are Drive folder links built by `driveFolderUrl` in `dashboard.ts`: the id must match a strict pattern (letters, digits, `_` and `-`, 10 to 128 long) or no link is made. The links are for admins and hold a folder address only.
- Fail closed on key problems: once a vault has a `vault-key.json`, a missing or wrong key fails the run; nothing is written unlocked into a locked vault.
- The restore CLI writes only to `RESTORE_DATABASE_URL` and refuses the live database, or a target with team members unless `--allow-wipe`, and then also unless the operator names the target's host (`--confirm-host`, or typed at a real terminal). It refuses a night that is not encrypted while a key is given (`--allow-unencrypted`) and a night dated in the future (`--allow-future`, never for `latest`), and a manifest whose table list does not fit its snapshot version (`restore.ts`).

How a run is paced and kept honest (module names only):

- `tick-lease.ts`: a tick takes a per-run lock, waits 4 s (`LEASE_SETTLE_MS`), reads it back by id and looks for a second lock file, so two ticks cannot both run.
- `backup-run.ts`: the finalize (pool refs, blob index, manifest) may only START within 45 s of function time (`FINALIZE_START_BY_MS`), otherwise the tick stays in progress and writes nothing. `db-half.ts` boxes the database half at 35 s.
- `chain.ts` and the cron route: a tick that is not finished starts the next link by itself, up to 20. The 20th link runs with `finish`, which finalizes a PARTIAL run (database restorable, files not yet copied listed as skipped), plus ONE extra tidy-only link (21) if that last link finished the run but had no time to tidy up.
- Run folders dated in the future (`isFutureRunId` in `runs.ts`, the guardian has the same rule) are ignored and reported: never counted as a backup, mirrored, restored from or trashed, and the health check fails while one exists.
- `retention.ts`: age floors. A complete daily run is trashed only when it is past the keep count AND at least that many days old, so a planted folder can only make real runs live longer. A run whose manifest names another run is not complete. A manifest that cannot be downloaded or parsed counts as unreadable and is kept. `promoteMonthly` copies a monthly only from a COMPLETE run, never from a partial one.
- `scratch-guard.ts` and `backup-admin.ts`: before the Backups page's practice restore erases anything, a write-then-look probe proves the practice database is a different database from the live one (a nonce written through the practice connection must not be visible through the live one; anything unclear refuses). The page never passes `allowUnencrypted` or `allowFuture`.
- Known limit: `manifest.json` is not signed, so someone who can write to the vault (but has no lock key) can plant folders or edit a night's table list. The restore's shape checks catch the common forms only.

## Multi-tenancy boundary: agency vs. client vs. guest

Three distinct trust levels, each with its own entry point:

- **Agency staff** (`TeamMember`) — the main app at `/`, gated by the capability system above.
- **Clients** (`ClientUser`) — a separate, much smaller portal at `/portal/**`. Read-mostly:
  view their own assets/campaigns/workflows, submit intake forms, approve/comment on assets.
  Scoped by `clientId` on the session, never sees another client's data.
- **Guests** (no login) — tokenized share links at `/review/[token]` for one-off asset
  approval by someone outside the org entirely. The token itself is the only credential;
  routes under `/review/` authenticate by looking up the token, not a session.

When building a new feature, decide up front which of these three it belongs to — don't
default everything into the main agency app.

## Environment separation

Local dev and Vercel Preview point at a Neon **development** branch; only Vercel's Production
environment variable points at the real **production** branch. This is enforced by
convention (documented in `.env.example`), not by code — there's no runtime check preventing
a misconfigured `DATABASE_URL` from pointing dev at production. Double-check this whenever
setting up a new environment.
