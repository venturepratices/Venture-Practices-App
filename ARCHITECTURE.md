# Architecture

This covers the patterns that repeat across the codebase and should be followed by any new
feature, not a feature-by-feature history (that's [`SESSION_NOTES.md`](./SESSION_NOTES.md) and
[`docs/`](./docs)).

## Data model shape

`prisma/schema.prisma` is the single source of truth — about 90 models, all in one file. A few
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

## Rules that are easy to break

- **Client pages check access themselves.** A layout does not re-run when someone switches tabs,
  so every page under `clients/[clientId]` calls `canAccessClient()` or `requireClientAccess()`
  before reading anything. Guard: `tests/app/client-pages-access-guard.test.ts`.
- **API routes call `requireUser()` (or a stricter `require*`), never `auth()` alone.** `auth()`
  only reads the session cookie. `requireUser()` re-reads the account, so it also refuses ended
  sessions and temporary passwords. `tests/lib/api-route-auth-guard.test.ts` catches a route
  with no check, but it accepts `auth()`, so review has to catch this.
- **A password change ends other sessions.** The session carries a stamp of the password
  (`src/lib/password-stamp.ts`), checked in `src/lib/permissions.ts`. Sessions made before stamps
  existed run to their own limit (30 days at most).
- **Two kinds of date.** Campaign and meeting dates are calendar dates stored at UTC midnight:
  show them with `formatCalendarDate()`. Task deadlines are end of day in New York: use
  `deadlineFromDateInput()` and `dateInputValue()`. All in `src/lib/utils.ts`.
- **Browser saves show failures.** Use `sendChange()` (`src/components/send-change.ts`) and show
  its `error`. Some older components still call `fetch` directly.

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
changed, etc.). It writes an in-app `Notification` row (unless the person muted that category)
and, unless `slack: false`, they turned Slack off, or the type is low priority
(`notification-tier.ts`, sent later by the digest job), also DMs that person on Slack (`src/lib/slack.ts`), resolved by matching their email to a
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

## Sales area

The pipeline, leads and contacts, plus what feeds them.

**Access.** Every route starts with `requireSalesActor(request, scope)`
(`src/lib/sales/actor.ts`): a signed-in person with `canUseSales` or admin, or a bot key with
that scope. `scope: null` means no bot. A few older routes call `requireSalesUser()`
(`src/lib/sales/access.ts`), and admin screens use `requireAdmin()`. `access.ts` also holds the
rules for which deals and pipelines an actor may see or edit. Pages call `requireSalesPage()`
(`src/lib/sales/page-gate.ts`), each one itself.

**Sales is invisible without access.** Pages answer 404, and nothing loaded outside Sales may
name it. After a build, run `npm run check:sales-secrecy` (CI does). Sales code sends nothing
to shared Slack channels.

**Bot keys** let an outside assistant call Sales routes. Admins make them at
`/sales/settings/bots`; only a hash is stored. All keys are refused unless
`SALES_BOTS_ENABLED` is `true`. Rules and limits: [`docs/credentials.md`](./docs/credentials.md).

**HighLevel.** Inbound leads and bookings arrive on `/api/webhooks/leads/intake`
([guide](./docs/sales-highlevel-lead-link.md)). Outbound, the Sales history writer
(`src/lib/sales/audit.ts`) queues an outbox row with the change; `src/lib/ghl/` sends it just
after the response, with the daily cron as the backstop. Switch and monitoring:
[operator guide](./docs/sales-ghl-sync-operator-guide.md). The per-client Conversations and
Calls views are a separate, read-only client (`src/lib/highlevel.ts`).

**Pipedrive** is only read, never written ([cutover checklist](./docs/sales-pipedrive-cutover.md)).

**Gmail.** Each person connects their own mailbox at `/settings/gmail` to read and reply to
lead email (`src/lib/gmail/`). Tokens are encrypted; message bodies are not stored.

**Marketing** (`src/lib/marketing/`) is a separate area behind `canUseMarketing`
(`requireMarketingUser()`, `requireMarketingPage()`). The sequence list is hand-maintained in
`sequences.ts`. With `NITROSEND_API_KEY` set it can edit flow emails as drafts; it never
publishes.

## Background jobs

Vercel Cron (`vercel.json`) calls the routes under `src/app/api/cron/`: 15 routes, 17 schedule
entries. Each checks `Authorization: Bearer <CRON_SECRET>`, with no session, and refuses if the
header is wrong or missing or `CRON_SECRET` is unset. The check is
`checkBearer(request, process.env.CRON_SECRET)` from `src/lib/secret-compare.ts` (constant
time); the agent API and MCP route compare their secrets with the same module, and
`tests/lib/secret-compare-guard.test.ts` fails if any secret env value is compared with `===`.
A cron route that catches an error must report it (`src/lib/cron-failure.ts`, guarded by
`tests/lib/cron-error-reporting-guard.test.ts`). Times below are UTC.

| Route | Schedule | Job |
|---|---|---|
| `ghl-outbox-drain` | daily 02:30 | send Sales changes to HighLevel that were not sent right away |
| `backup` | daily 03:00 | database snapshot to Vercel Blob; prunes those older than 365 days |
| `highlevel-prune` | daily 04:00 | trim cached HighLevel conversations to the retention window |
| `bot-maintenance` | daily 04:30 | trim the bot call log to 90 days; warn admins about keys expiring within 7 days |
| `storage-check` | 05:00 on the 1st of the month | post storage and backup numbers to the internal Slack channel |
| `calendar-sync` | daily 06:00 | refresh every connected Google Calendar |
| `highlevel-calls-sync` | daily 10:00 | refresh call details for every connected client |
| `sales-no-show` | daily 11:00 | move deals with a missed meeting to No Show; daily in-home week check on Client Delivery cards |
| `daily-briefing` | weekdays 12:00 | morning summary to client Slack channels and to each team member |
| `rock-checkin` | Mondays 12:00 | ask each Rock owner to mark unfinished Rocks on or off track |
| `notification-digest` | daily 13:00, 17:00, 21:00 | send low-priority notifications as one Slack message per person |
| `asset-due-soon` | daily 13:00 | remind about assets due within 24 hours |
| `priority-auto-escalate` | daily 13:45 | raise task priority as deadlines get close (never lowers it) |
| `task-due-soon` | daily 14:00 | tasks due within 24 hours, and newly overdue ones |
| `sales-pipedrive-sync` | daily 15:00 | copy Pipedrive into Sales; does nothing unless `SALES_PIPEDRIVE_SYNC_ENABLED` is `true` |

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
