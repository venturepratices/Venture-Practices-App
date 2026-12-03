# App → HighLevel outbound sync

Date: 2026-12-02
Branch: `claude/app-to-ghl-sync-db73e1`
Status: APPROVED by DJ 2026-12-02. Phase 3 build in progress.

### DJ's decisions (locked):
1. Deal archived in app → GHL opportunity is tagged `sales-archived` and kept (not deleted, not abandoned).
2. Organization renamed in app → update every linked person's `companyName` in GHL.
3. File uploaded to a deal → send GHL a short contact note `"File added: <filename>"`. Bytes stay in our private blob.

## 1. Problem

HighLevel (GHL) pushes leads and appointment events to our webhook at `/api/webhooks/leads/intake`. That half (GHL → App) is live.

The reverse half is missing. When Ben or Robert do anything in the Sales Command Center — move a deal, mark it won/lost, change the owner, edit a person, add a note, schedule or tick a task — GHL does not see it. The two systems drift. Reps still open GHL for texts and calls, so the drift confuses them.

Goal: a one-way App → GHL sync that mirrors every meaningful sales mutation into GHL, without touching the existing inbound webhook and without breaking the sales-isolation rules.

## 2. Scope of mutations (from the Phase 1 audit)

Phase 1 audited 69 distinct user-visible actions. Full table at `side-session-notes/.../app-to-ghl-sync/01-mutations-audit.md`.

- **29 YES** — mirror to GHL (stage moves, won/lost/reopen, pipeline moves, value/owner/contact changes, custom field writes, notes, activities, person edits, lead conversion, missed-meeting rule).
- **15 MAYBE** — small-value or risky (archive/restore, delete, merges, orgs, file adds). Build the slots but gate behind a per-kind config flag; default off for v1.
- **25 NO** — internal routing, bot admin, import routes, view preferences, demo data, webhook events themselves (the echo-loop guard).

## 3. Architecture

### 3.1 Choke point: `recordSalesAudit`

Every sales mutation already funnels through two functions in `src/lib/sales/audit.ts`:

- `recordSalesAudit(tx, actor, entry, meta)` — one audit row inside the caller's transaction.
- `recordSalesAuditMany(tx, actor, entries, meta)` — bulk insert (used by merges and Pipedrive import).

**The sync hook lives there**, not on the 40-odd mutation routes. Each audit row carries `actorType` (USER/BOT/SYSTEM/WEBHOOK), `entityType`, `action`, `before`, `after` — exactly what the outbox needs.

Why this is right:

- **One place to change, atomically consistent.** The outbox write goes in the same `tx` as the audit row and the mutation. If the mutation rolls back, the outbox row rolls back with it. No orphaned pushes.
- **Automatic loop guard.** `actorType = WEBHOOK` is already set by the inbound webhook; we filter it out. No chance of re-emitting a GHL-originated change back to GHL.
- **Automatic noise filter.** `actorType = SYSTEM` + `createdBy = "rule:..."` means a rule fired (missed-meeting cron, territory hold) — sync these. `SYSTEM` + `createdBy = "import:pipedrive"` means bulk copy — skip these. (Needs a small addition: `recordSalesAudit` doesn't currently carry `createdBy`; for the Pipedrive case we filter by the actor-name convention or add a new `source` field on the actor.)

### 3.2 Sync intent filter — `ghlSyncIntent(auditRow)`

A pure function in `src/lib/sales/ghl-sync-intent.ts` that takes an `{entityType, action, before, after, actorType}` and returns either:

```ts
{ kind: "deal.stage_changed", entityType: "SalesDeal", entityId: "ckxyz…", payload: {...} }
```

…or `null` (skip).

The full mapping table is in `01-mutations-audit.md` section 4. The function is pure, easy to unit test with fixtures, and lives in `src/lib/sales/` (sales-isolation safe — no HL imports, only Prisma JSON).

### 3.3 Outbox table

New model in `prisma/schema.prisma`:

```prisma
model GhlSyncOutbox {
  id             String   @id @default(cuid())
  kind           String   // "deal.stage_changed", "deal.won", ...
  entityType     String   // "SalesDeal" | "SalesLead" | "SalesPerson" | "SalesOrganization" | "SalesActivity" | "SalesNote"
  entityId       String
  auditLogId     String?  @unique  // link back to SalesAuditLog for provenance
  payload        Json     // snapshot of what to send (new stage key, value, etc.)
  idempotencyKey String   @unique  // `${kind}:${entityId}:${auditLogId ?? "manual"}`
  status         String   @default("pending") // pending | in_flight | succeeded | failed | skipped
  attempts       Int      @default(0)
  nextAttemptAt  DateTime @default(now())
  lastError      String?
  lastAttemptAt  DateTime?
  ghlRequest     Json?    // what we sent, redacted
  ghlResponse    Json?    // what GHL returned (ids, errors), for the health page
  succeededAt    DateTime?
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt

  @@index([status, nextAttemptAt])
  @@index([entityType, entityId, createdAt(sort: Desc)])
  @@index([createdAt])
}
```

Idempotency via `idempotencyKey` so a re-fire of the same audit row collapses to a single outbox entry (GHL offers no server-side idempotency per the Phase 1 API research). Rows are kept forever for audit — they double as a sync history.

### 3.4 Drain trigger: Next.js `after()` + daily reconciliation

Vercel Hobby forbids sub-daily cron intervals (confirmed — `src/app/api/cron/sales-pipedrive-sync` carries the "Hobby caps functions at 60 seconds" note, and all 16 existing crons are daily/weekly/monthly). A 1-minute drain cron is not an option on Hobby.

Hybrid approach:

1. **Real-time via `after()`.** Every sales API mutation calls `after(() => drainGhlOutbox())` right before returning its response. This runs after the response is sent to the user (no added latency) and processes a bounded batch of pending outbox rows (up to 50 per invocation, up to 25s wall-clock). On active traffic this keeps the outbox within a few seconds of live.

   `after()` lives in the response helper in `src/lib/sales/http.ts` (not blocked by the isolation regex — `@/lib/ghl/drain` is allowed; only `@/lib/highlevel*` is blocked). One change there covers every route that uses the helper.

2. **Daily reconciliation cron** at `/api/cron/ghl-outbox-drain` picks up anything the `after()` triggers missed (idle periods, failures, Vercel warm-start quirks). Runs at `30 2 * * *` (2:30am, off-peak). Fails fast if `GHL_PRIVATE_INTEGRATION_TOKEN` is unset so the app runs clean locally.

If DJ later upgrades to Vercel Pro, the cron schedule flips to `*/1 * * * *` with zero other changes.

### 3.5 HL client — new folder

`src/lib/ghl/` (fresh folder — the isolation regex blocks `@/lib/highlevel*` only, so this path is clean):

- `src/lib/ghl/client.ts` — the HTTP client. Reads `GHL_PRIVATE_INTEGRATION_TOKEN` and `GHL_LOCATION_ID` env vars. Bearer auth, `Version: 2021-07-28` header (matching the inbound-side client pattern — Phase 2 flagged the v3 header variant as UNCERTAIN; we try `2021-07-28` first and add a smoke test).
- `src/lib/ghl/senders/` — one tiny module per outbox `kind` (e.g. `deal-stage-changed.ts`, `deal-won.ts`, `lead-converted.ts`). Each exports a `send(outboxRow): Promise<SendResult>` that returns `{ ok, ghlResponse, ghlId? }` or `{ ok: false, retryable, error }`. Keeping them small keeps the fan-out testable.
- `src/lib/ghl/drain.ts` — fetches a batch of pending rows, runs them through the matching sender, writes back the status. Honours GHL's rate limit (100 requests per 10 seconds) with a token-bucket in-memory; if the bucket runs dry mid-batch, the leftover rows stay `pending` for the next trigger.
- `src/lib/ghl/config.ts` — reads the singleton `GhlSyncConfig` and exposes typed getters for pipeline/stage/lostReason/user maps.

### 3.6 Identity columns to add

Existing: `SalesLead.ghlContactId`, `SalesActivity.ghlAppointmentId`.

New columns (schema migration):

- `SalesPerson.ghlContactId String? @unique` — populated on first outbound touch or by backfill (match on email/phone).
- `SalesDeal.ghlOpportunityId String? @unique` — stored right after a `POST /opportunities/` returns the id.
- `SalesDeal.ghlContactId String?` — denormalized from the deal's person (or the deal's converted-from lead) to make the stage-change request fast.
- `SalesNote.ghlNoteId String? @unique` — stored after the contact-note create so note.edited can PUT instead of POST.
- `SalesActivity.ghlTaskId String? @unique` — stored after the task create so activity.completed can PUT the completed flag.
- `TeamMember.ghlUserId String?` — set manually by an admin on each team member's edit page, used to map `assignedTo` on contacts/opportunities/tasks.

### 3.7 Config singleton

New model:

```prisma
model GhlSyncConfig {
  id              String   @id @default("singleton")
  locationId      String?
  pipelineMap     Json     @default("{}")  // {"direct-mail": {ghlPipelineId: "abc"}}
  stageMap        Json     @default("{}")  // {"direct-mail:proposal-sent": {ghlStageId: "xyz"}}
  lostReasonMap   Json     @default("{}")  // {"Price": {ghlLostReasonId: "..."}}
  customFieldMap  Json     @default("{}")  // {"practice-zip": {ghlCustomFieldId: "..."}}
  tagForArchived  String?  @default("sales-archived")
  updatedAt       DateTime @updatedAt
}
```

Why a table and not env JSON: the mappings need editing without a deploy. The admin page at `/sales/sync-health` has a "Discover" button that calls `GET /opportunities/pipelines` and a readback form.

### 3.8 Admin page: `/sales/sync-health`

A staff-only page under `src/app/(app)/sales/sync-health/page.tsx` (gated by `canViewSalesSyncHealth` or admin). Shows:

- **Status strip:** total pending, succeeded today, failed, skipped. "Pause sync" switch (writes to `GhlSyncConfig.pausedAt`, read by the drain).
- **Last 50 outbox rows:** timestamp, kind, link to the entity (deal/lead/person), status badge, attempts, truncated last error.
- **Config section:** pipeline/stage mappings, team member → GHL user mappings, tag used for archived leads.
- **Backfill controls:** "Scan for missing GHL ids" and "Create missing opportunities" (both write-but-safe operations that enqueue outbox rows).

## 4. Rollout order (one PR)

1. Prisma migration: add `GhlSyncOutbox`, `GhlSyncConfig`, and the identity columns. No data move — all new columns default null.
2. Pure logic: `ghlSyncIntent.ts` (function + fixtures table).
3. Hook into `recordSalesAudit` and `recordSalesAuditMany`: for each entry, compute intent, write outbox row (same tx).
4. `src/lib/ghl/client.ts` + senders + drain.
5. Response helper: add `scheduleGhlDrain()` call in `src/lib/sales/http.ts` wrappers so every mutation route fires `after(drain)` without per-route edits.
6. `/api/cron/ghl-outbox-drain` daily reconciliation route (same `checkBearer`/`CRON_SECRET` pattern as the other crons) + entry in `vercel.json`.
7. Admin page `/sales/sync-health` + its data route `/api/sales/sync-health` (lists rows, counters, config get/set).
8. Backfill: `/api/sales/admin/ghl-backfill/[step]/route.ts` — one admin POST per step (`discover-config`, `backfill-contacts`, `backfill-opportunities`). Each step enqueues outbox rows for existing data; the drain handles them normally.
9. Tests.
10. Isolation-test guard update (see section 5).

## 5. Sales isolation test

Current regex (in `tests/lib/sales/sales-isolation.test.ts`):

```
/logActivity|notify|notifyChannel|slack|sendEmail|@\/lib\/email|@\/lib\/highlevel|revalidatePath|handleUpload|@vercel\/blob\/client|ASSETS_READ_WRITE_TOKEN/
```

It scans `src/lib/sales`, `src/app/api/sales`, `src/app/api/webhooks`, `src/components/sales`, `src/app/(app)/sales`.

- The outbox write in `recordSalesAudit` is just `tx.ghlSyncOutbox.create(...)` — no banned strings. Safe.
- `ghlSyncIntent.ts` is a pure filter — no banned strings. Safe.
- `src/lib/ghl/*` is NOT scanned by the regex. The HL client lives here and can import what it needs. Safe.
- `src/app/api/cron/ghl-outbox-drain/*` is NOT scanned. Safe.
- `src/app/(app)/sales/sync-health/page.tsx` IS scanned. It only reads `GhlSyncOutbox` rows via a query; no HL client imports. Safe.
- `src/lib/sales/http.ts` IS scanned. Its `after(drainGhlOutbox)` imports from `@/lib/ghl/drain` — which does NOT match `@/lib/highlevel`. Safe. The `drainGhlOutbox` function name must not contain any banned substring (it doesn't: no `notify`, `slack`, `logActivity`, `sendEmail`, `revalidatePath`, `handleUpload`).

**No change to the isolation test is required.** The regex stays intact and continues to protect inbound-direction leaks. The outbound path threads cleanly around it. Add a positive assertion to the isolation test's "catches each name" case to document that `@/lib/ghl` is deliberately allowed.

## 6. Env vars for DJ to add in Vercel

- `GHL_PRIVATE_INTEGRATION_TOKEN` — the agency's HighLevel Private Integration Token. DJ creates it in HL (Settings → Integrations → Private Integrations) with scopes: `opportunities.write`, `opportunities.readonly`, `contacts.write`, `contacts.readonly`, `locations.readonly`. DJ pastes the value into Vercel Production env vars. Claude never sees it.
- `GHL_LOCATION_ID` — the agency's HL location id (the sub-account that holds the sales pipeline). DJ copies this from HL. Not a secret.
- `GHL_SYNC_ENABLED` — `"true"` turns the sync on. Absent or `"false"` = outbox writes still happen but the drain skips, so nothing hits GHL. Lets DJ cut over at a specific moment.

DJ adds these in Vercel → Project → Settings → Environment Variables → Production scope. No `.env` edits in the repo.

## 7. Backfill plan (one-time, manual, click-driven)

1. Discover config. DJ hits the admin page's "Discover pipelines" button. It calls `GET /opportunities/pipelines` via the GHL client, prefills `GhlSyncConfig.pipelineMap` and `stageMap` by name match, and shows DJ a confirm form.
2. Backfill contact ids. DJ hits "Backfill contact ids". The admin walks all `SalesPerson` rows with no `ghlContactId`, calls `GET /contacts/search` by email then by phone, stores the match (or logs "no match" per person).
3. Backfill opportunities. DJ hits "Create missing opportunities". For every OPEN `SalesDeal` with no `ghlOpportunityId`, enqueue a `deal.created` outbox row; the drain handles them one per invocation.
4. Backfill team-member mapping. Admin visits Team → each member → sets their `ghlUserId` from a GHL dropdown ("Fetch GHL users" button pulls the list).
5. Flip `GHL_SYNC_ENABLED=true`. Real-time sync starts.

This is the "build, test on a real case, cut over" pattern DJ asked for — no 2-week parallel-run theater.

## 8. Tests (all new code TDD'd)

- `tests/lib/sales/ghl-sync-intent.test.ts` — 30+ cases, one per YES action. Fixtures: `{actorType, entityType, action, before, after}` → expected outbox row or null. Guards against regressions in the filter.
- `tests/lib/sales/audit-outbox.test.ts` — proves `recordSalesAudit` writes to outbox in the same tx (uses a real Prisma tx with a rollback at the end).
- `tests/lib/ghl/client.test.ts` — mocks fetch, verifies headers, retry on 429 (10s wait), error on 4xx.
- `tests/lib/ghl/senders/*.test.ts` — one per sender, mocks the client, verifies the request body matches the GHL API shape from `02-ghl-api-reference.md`.
- `tests/lib/ghl/drain.test.ts` — batch processing, status transitions, failed-row backoff, rate limit respect.
- `tests/lib/sales/sales-isolation.test.ts` — keep. Add a positive case asserting `@/lib/ghl/*` imports from sales ARE allowed.
- `tests/lib/backup.test.ts` — add `GhlSyncOutbox` and `GhlSyncConfig` to the backed-up model list so the daily DB snapshot covers them.
- `tests/lib/api-route-auth-guard.test.ts` — register the new admin, backfill and cron routes in the auth category list.
- `tests/api/sales/deals/move-ghl-sync.test.ts` — integration-style: move a deal, assert an outbox row shows up, run the drain against a mock client, assert the row goes `succeeded`.

Live-GHL verification (manual, documented in the PR): DJ sets up a HL dev sub-account with the token, enables sync, moves a test deal, checks GHL shows it.

## 9. Risks and open questions

Called out in Phase 2 (`02-ghl-api-reference.md`); none is a blocker, each has a mitigation path:

1. **Version header UNCERTAIN.** Docs show `v3`, Private Integration sample shows `2021-07-28`. Mitigation: smoke-test both on first call in `verifyHighLevelConnection`, record which worked.
2. **No opportunity-level notes.** Our `SalesNote` on a deal maps to a contact-level note prefixed with the deal title and GHL will show it under the contact, not the opportunity. Document the limitation in the sync-health page.
3. **No merge endpoint.** Person/org merges can't be mirrored 1:1. For v1, after a merge we tag the dropped contact `sales-merged-into-{keepName}` and update the kept contact. A warning banner on the merge admin screen tells the admin GHL will not merge.
4. **No native missed/no-show state on tasks.** Prefix the task title with `[Missed]` or `[Rescheduled]` when we PUT it, per Phase 2's workaround.
5. **Lost-reason map is required.** GHL wants a 24-char lostReasonId, not free text. The config table carries the map. If a lost deal has a reason we haven't mapped yet, send `status=lost` with no reason and surface the gap on sync-health.
6. **`SalesOrganization` has no good GHL counterpart.** For v1 we only write `contact.companyName`; the Businesses API is a v2 stretch. Flag organization-only changes as `skipped` with reason "no-org-mapping".
7. **Rate limit (100 per 10s).** Drain batch size 50 + a safety sleep after every 80 requests. Unlikely to bind unless a bulk reassign or bulk convert triggers 200+ outbox rows at once.

## 10. Open design decisions for DJ

(Small ones — each could go either way, none blocks PR.)

- **Archive in GHL on `deal.archived`?** A1: never delete — just tag `sales-archived`, keep the opportunity. A2: set `status=abandoned`. Recommend A1 (safer, non-destructive).
- **Send org edits?** A1: skip (companyName only flows via contact edits). A2: fan out — update every linked person's `companyName`. Recommend A2 (better data, higher cost; costs 1 request per linked person, capped at 500 by existing merge code).
- **File adds?** Recommend sending a contact note "File added: `{filename}`" rather than the bytes — bytes live in a private blob with auth, no public URL for GHL to fetch.

## 11. What "done" looks like

- ONE PR against master titled `feat(sales): sync app changes back to HighLevel`.
- All new code TDD'd, existing tests green.
- The PR description names the three env vars for Vercel, and walks DJ through: (a) set the token, (b) hit the "Discover pipelines" admin button, (c) click "Backfill contact ids", (d) click "Create missing opportunities", (e) flip `GHL_SYNC_ENABLED=true`, (f) move a real test deal in the app, (g) check GHL shows it.
- `/sales/sync-health` shows a live pulse that DJ can check anytime to confirm "sync is alive".
