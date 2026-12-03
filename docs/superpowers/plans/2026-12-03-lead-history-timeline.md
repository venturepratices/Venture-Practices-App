# Lead History Timeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every lead and deal a rich, one-screen activity timeline (Layout B of the three mockups) that tells the lead's whole story: ads, forms, texts, calls, bookings, emails, notes, stage moves, tasks, pinned moments, journey bar, next scheduled touch, team filter, search, and multi-select kind filters.

**Architecture:** One aggregator reads existing stores (`SalesAuditLog`, `SalesActivity`, `SalesNote`, `SalesHistoryEntry`, HighLevel `ConversationMessage` / `HighLevelCallSummary`) and normalizes them into one `TimelineEventV2` shape, keyed per lead or deal. A new `SalesTimelinePin` table records per-user stars. One React container (`TimelineV2`) composes small presentational pieces (snapshot strip, journey bar, next-up, team row, search bar, pinned, day group, date jumper, event modal). The feature replaces `DealHistory` inside the lead and deal panels, and ships a standalone full-page view at `/sales/leads/[leadId]/timeline` for phone-first use.

**Tech Stack:** Next.js 16 App Router + React 19, Prisma 7 / Neon Postgres, Tailwind + shadcn/ui, Vitest for unit tests, Playwright for one end-to-end flow. Follows the project's existing sales module conventions (actor + access guards, `visibleLeadWhere` / `visibleDealWhere`, audit-log writes via `audit.ts`).

**Spec:** `scratchpad/mockup-b.html` V4 (the approved mockup) + this plan. The mockup fixes layout, copy, filter labels, modal structure, journey step labels, and the "Would open: X" link convention. Where the plan and the mockup disagree, the plan wins.

## Global Constraints

- **No em dashes** in any string visible to a team member (UI copy, toast text, API error messages). Use periods, commas, or parentheses.
- **No new HighLevel API calls.** The timeline only reads HL data already stored in `ConversationMessage` and `HighLevelCallSummary` (written by the webhook isolation layer). Never add a pull, never add a sync job, never call GHL's REST or MCP from this feature.
- **Hands off the `app-to-ghl-sync` session's files:** do not edit `src/lib/sales/sync-outbox.ts`, `src/app/api/sales/sync-health/*`, or the `ghlOpportunityId` / `ghlContactId` schema columns. Read `ghlContactId` on `SalesLead` only.
- **Mobile first.** Every screen must work at 375px (iPhone SE width). Verify by resizing the browser to 375px, not by eyeballing dev tools at 1024px.
- **Click every interactive control** before claiming the feature works. Modals, chips, search, star, journey steps, date jumper, team avatars, pinned items. Type checking and build passes do not prove a modal renders.
- **Right-sized model.** Opus coordinates and writes the plan; Sonnet subagents do the per-task builds. Haiku is fine for any pure-text test-fixture work.
- **DJ handles all secrets.** No subagent reads `.env`, copies DATABASE_URL, or echoes a token. The feature needs no new secrets.
- **Never send email from DJ's Gmail.** The feature has no outbound-email action. Any "Reply in Gmail" button in a modal is a link to Gmail, not a submit.
- **One PR to master.** All work lands on the current `claude/lead-timeline-a15a0b` branch and opens one PR when the plan is complete.
- **Tests go next to the code.** Follow the existing sales-lib convention (`src/lib/sales/__tests__/xxx.test.ts`).
- **Prisma migration name:** `sales_timeline_pin`. One migration, one table. No destructive changes to existing tables.

## Review Focus

- **A lead with no HL mapping** (`ghlContactId: null`): the HL source must return an empty array, never throw. Timeline still shows audit, note, and activity rows.
- **A lead with thousands of events** (long-term warm lead): the API paginates with a stable cursor, and the UI shows only the recent 30-day window by default with a working "Show earlier history" collapse. No N+1 queries. No "load everything" fallback.
- **A timestamp missing or in the future:** every source row has a defensive date parse. A row with a NaN or future `occurredAt` sorts as "unknown" at the bottom, never crashes the sort or breaks the day group.
- **A viewer who cannot read this lead** (no owner, no admin, access rule denies): the API returns 404 the same way `loadLeadTimeline` does today, and the component shows the same "Lead not found" state as the existing lead panel.
- **An HL message body with XSS-y content** (user-supplied SMS or email text): the UI renders the body as text only. No `dangerouslySetInnerHTML`. If a shape is ever needed for rich mail, it goes through a DOM sanitizer in a later PR, not this one.

## File Structure

New library files (`src/lib/sales/`):
- `timeline-v2.ts` — public API: `loadTimelineV2(target, cursor)`, exports `TimelineEventV2` type.
- `timeline-sources.ts` — pure-ish per-source readers: `auditEvents`, `activityEvents`, `noteEvents`, `historyEvents`, `hlMessageEvents`, `hlCallEvents`. Each returns `TimelineEventV2[]` for a given target set.
- `timeline-pins.ts` — public API: `pinEvent`, `unpinEvent`, `loadPinsForTarget`. Writes to `SalesTimelinePin`.
- `timeline-snapshot.ts` — pure stats calculator: `computeSnapshot(events)` returns the five snapshot-strip tile values.
- `timeline-journey.ts` — pure pipeline-journey builder: `buildJourney(deal, events)` returns the 6-step journey array for the journey bar.

New API routes (`src/app/api/sales/`):
- `leads/[leadId]/timeline-v2/route.ts` — `GET` returns `{ events, nextCursor, pins, snapshot, journey, nextUp, team }`.
- `deals/[dealId]/timeline-v2/route.ts` — same shape.
- `timeline/pins/route.ts` — `POST` creates a pin; body: `{ eventKind, eventId }`.
- `timeline/pins/[kind]/[eventId]/route.ts` — `DELETE` removes a pin.

New React components (`src/components/sales/timeline/`):
- `timeline-v2.tsx` — container; holds state (query, filter, team filter, pins), renders children.
- `snapshot-strip.tsx` — 5 tiles.
- `journey-bar.tsx` — 6-step pipeline progress.
- `next-up.tsx` — upcoming-touch card.
- `team-row.tsx` — team avatars with click-to-filter.
- `search-bar.tsx` — search input + match count.
- `filter-chips.tsx` — multi-select kind chips.
- `pinned-section.tsx` — pinned events list.
- `day-group.tsx` — day header + rows.
- `event-row.tsx` — one event row (used by day-group and pinned-section).
- `date-jumper.tsx` — right-side month scrubber (desktop only, `hidden lg:block`).
- `event-modal.tsx` — rich detail popup; dispatches to per-kind body components.
- `event-bodies/` — folder with one small file per kind (`ad-body.tsx`, `form-body.tsx`, `text-body.tsx`, `call-body.tsx`, `booking-body.tsx`, `email-body.tsx`, `note-body.tsx`, `stage-body.tsx`, `task-body.tsx`).

Modified files:
- `prisma/schema.prisma` — add `SalesTimelinePin` model.
- `src/components/sales/lead-panel.tsx` — replace `DealHistory` import with `TimelineV2` and wire the new fetcher.
- `src/components/sales/deal-panel.tsx` — same.
- `src/lib/sales/api-client.ts` — add `getLeadTimelineV2`, `getDealTimelineV2`, `pinTimelineEventRequest`, `unpinTimelineEventRequest`.

New page:
- `src/app/(app)/sales/leads/[leadId]/timeline/page.tsx` — standalone full-page view that renders the same `TimelineV2` without the sheet chrome. Mobile landing target for links from Slack or email.

Pure-helpers test files (next to each lib file):
- `src/lib/sales/__tests__/timeline-v2.test.ts`
- `src/lib/sales/__tests__/timeline-sources.test.ts`
- `src/lib/sales/__tests__/timeline-pins.test.ts`
- `src/lib/sales/__tests__/timeline-snapshot.test.ts`
- `src/lib/sales/__tests__/timeline-journey.test.ts`

API integration tests (`src/app/api/sales/__tests__/`): one file per new route.

Playwright e2e (one file): `e2e/lead-timeline.spec.ts` — opens a seeded lead, asserts the snapshot strip renders, clicks a day row to open the modal, stars the event, closes modal, asserts star shows in pinned section.

---

### Task 1: Prisma migration for `SalesTimelinePin`

**Files:**
- Modify: `prisma/schema.prisma` (append new model near the other `SalesXxx` models)
- Create: `prisma/migrations/<timestamp>_sales_timeline_pin/migration.sql`

**Interfaces:**
- Consumes: nothing (first task).
- Produces: `SalesTimelinePin` Prisma model with fields: `id String @id @default(cuid())`, `userId String` (fk `TeamMember.id`, onDelete Cascade), `targetKind String` ("lead" or "deal"), `targetId String`, `eventKind String` (one of the `TimelineEventKind` values, see Task 3), `eventId String` (the source row id; uuid-ish, length-bounded 1..64), `createdAt DateTime @default(now())`. Composite unique index on `(userId, targetKind, targetId, eventKind, eventId)`. Secondary index on `(targetKind, targetId)` for the per-target pins load.

- [ ] **Step 1: Write the schema change**

Append the new model exactly as specified above in Interfaces. No relation back to `TeamMember` from `TeamMember`; one-way relation is enough.

- [ ] **Step 2: Generate migration**

Run: `pnpm prisma migrate dev --name sales_timeline_pin --create-only`
Expected: a new `prisma/migrations/<ts>_sales_timeline_pin/migration.sql` with `CREATE TABLE "SalesTimelinePin"` and two indexes.

- [ ] **Step 3: Apply and regenerate client**

Run: `pnpm prisma migrate dev` then `pnpm prisma generate`
Expected: migration applies clean, client regenerates, `SalesTimelinePin` appears in `src/generated/prisma/client`.

- [ ] **Step 4: Commit**

```bash
git add prisma/schema.prisma prisma/migrations
git commit -m "feat(sales): add SalesTimelinePin table for per-user starred events"
```

---

### Task 2: Pin library (`timeline-pins.ts`)

**Files:**
- Create: `src/lib/sales/timeline-pins.ts`
- Test: `src/lib/sales/__tests__/timeline-pins.test.ts`

**Interfaces:**
- Consumes: `prisma` client, `SalesActor` from `access.ts`.
- Produces:
  - `type PinTarget = { kind: "lead" | "deal"; id: string }`
  - `type PinKey = { eventKind: TimelineEventKind; eventId: string }` (re-exported from `timeline-v2.ts`)
  - `async function pinEvent(actor: SalesActor, target: PinTarget, key: PinKey): Promise<void>` — upserts one pin for the current user; idempotent.
  - `async function unpinEvent(actor: SalesActor, target: PinTarget, key: PinKey): Promise<void>` — deletes by composite key; idempotent.
  - `async function loadPinsForTarget(actor: SalesActor, target: PinTarget): Promise<PinKey[]>` — returns this user's pins on this target, ordered by `createdAt desc`.

- [ ] **Step 1: Write failing tests**

```ts
test("pinEvent inserts one row, idempotent on repeat", async () => { /* arrange seed user + lead, call twice, assert count === 1 */ });
test("unpinEvent removes the pin, idempotent on repeat", async () => { /* ... */ });
test("loadPinsForTarget returns only the current user's pins", async () => { /* ... */ });
test("loadPinsForTarget filters by targetKind and targetId", async () => { /* ... */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run src/lib/sales/__tests__/timeline-pins.test.ts`
Expected: fail with "pinEvent is not a function" or similar.

- [ ] **Step 3: Implement** `pinEvent`, `unpinEvent`, `loadPinsForTarget` in `timeline-pins.ts`. Use Prisma's `upsert` keyed on the composite unique index for idempotency on pin; use `deleteMany` for unpin so missing rows are not an error.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run src/lib/sales/__tests__/timeline-pins.test.ts`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/lib/sales/timeline-pins.ts src/lib/sales/__tests__/timeline-pins.test.ts
git commit -m "feat(sales): pin and unpin helpers for timeline events"
```

---

### Task 3: Shared timeline type + source helpers (`timeline-sources.ts`)

**Files:**
- Create: `src/lib/sales/timeline-sources.ts`
- Test: `src/lib/sales/__tests__/timeline-sources.test.ts`

**Interfaces:**
- Consumes: Prisma client, types from `@/generated/prisma`.
- Produces:
  - `type TimelineEventKind = "ad" | "form" | "text" | "call" | "booking" | "email" | "stage" | "note" | "task"`
  - `type TimelineDirection = "in" | "out" | null`
  - ```ts
    type TimelineEventV2 = {
      id: string;              // "<kind>:<sourceId>", globally stable across pages
      sourceId: string;         // the underlying row id (SalesAuditLog.id, SalesActivity.id, …)
      kind: TimelineEventKind;
      occurredAt: string;        // ISO 8601, defensively parsed
      direction: TimelineDirection;
      actor: { id: string | null; name: string; role: "team" | "lead" | "auto" };
      title: string;             // one-line summary; mockup column
      preview: string;            // mockup's row preview text
      source: "audit" | "activity" | "note" | "history" | "hl-message" | "hl-call";
      raw: Record<string, unknown>; // modal reads from this; shape per source
    };
    ```
  - `async function auditEvents(db, target): Promise<TimelineEventV2[]>` — reads `SalesAuditLog` for the target's entityType/entityId (and the lead it converted from for deals) and maps to `TimelineEventV2`. Covers `stage`, `note` (as a "note" kind), lead/deal created, task (activity added, done, missed).
  - `async function activityEvents(db, target): Promise<TimelineEventV2[]>` — reads done activities (`SalesActivity` where `doneAt not null`) as `call` / `booking` / `task` by the activity type map.
  - `async function noteEvents(db, target): Promise<TimelineEventV2[]>` — reads `SalesNote` and maps to `kind: "note"`. Skips notes already covered by the audit `note_added` row to avoid doubling; use a `Set` on `note.id` from the audit pass.
  - `async function historyEvents(db, target): Promise<TimelineEventV2[]>` — reads `SalesHistoryEntry` for the target, mapping `EMAIL` → `email`, `CALL` → `call`, `NOTE` → `note`, `ACTIVITY_NOTE` → `note`.
  - `async function hlMessageEvents(db, ghlContactId): Promise<TimelineEventV2[]>` — `ConversationMessage` for that contactId, mapping `channel: "SMS"` → `text`, `"Email"` → `email`, `"Call"` → `call`. Returns `[]` when `ghlContactId` is null. Direction is `in`/`out` from the `direction` column.
  - `async function hlCallEvents(db, ghlContactId): Promise<TimelineEventV2[]>` — `HighLevelCallSummary` for the contactId. Returns `[]` when `ghlContactId` is null. Mapped to `kind: "call"`, direction from `direction` column.

- [ ] **Step 1: Write failing tests**

```ts
test("auditEvents includes lead_created and stage rows for a lead", async () => { /* seed one lead with 2 audit rows, expect 2 events, kinds "task"|"stage"|"note" */ });
test("activityEvents returns done calls as kind 'call'", async () => { /* seed one done activity type=CALL, expect one event with kind: 'call', direction: 'out' when activity note contains outbound marker, else null */ });
test("noteEvents skips notes whose ids appear in the audit pass", async () => { /* arrange audit with note_added for noteId X, seed note X, call noteEvents(... excludeIds=[X]), expect empty */ });
test("historyEvents maps EMAIL to 'email' and respects direction", async () => { /* seed one SalesHistoryEntry, assert mapping */ });
test("hlMessageEvents returns [] when ghlContactId is null", async () => { expect(await hlMessageEvents(db, null)).toEqual([]); });
test("hlMessageEvents maps SMS to kind 'text' with in/out direction", async () => { /* seed two ConversationMessage, one inbound sms, one outbound email, assert kinds */ });
test("hlCallEvents returns [] when ghlContactId is null", async () => { /* ... */ });
test("every source sets occurredAt as a valid ISO string even when stored field is bad", async () => { /* seed a row with a NaN date (Prisma accepts null), assert the mapper either filters it out or writes a fallback ISO string 1970-01-01 */ });
```

- [ ] **Step 2: Run tests, verify fail**

Run: `pnpm vitest run src/lib/sales/__tests__/timeline-sources.test.ts`
Expected: fail.

- [ ] **Step 3: Implement all six source helpers in `timeline-sources.ts`.** Each function takes `db: Pick<typeof prisma, "…">` so tests can pass in mocks. For the `note_added` dedup set, `auditEvents` exports the set of covered note ids alongside its events (either return a tuple or expose a helper). Keep each source function under 60 lines; branch inside a single `switch` on `kind` where needed. No N+1 lookups: every sub-fetch (actor names, note bodies) uses one `IN` query per page.

- [ ] **Step 4: Run tests, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/lib/sales/timeline-sources.ts src/lib/sales/__tests__/timeline-sources.test.ts
git commit -m "feat(sales): per-source timeline readers for audit, activity, note, history, HL"
```

---

### Task 4: Timeline aggregator (`timeline-v2.ts`)

**Files:**
- Create: `src/lib/sales/timeline-v2.ts`
- Test: `src/lib/sales/__tests__/timeline-v2.test.ts`

**Interfaces:**
- Consumes: Task 3 source helpers; `loadPinsForTarget` from Task 2; `SalesActor`, `visibleLeadWhere`, `visibleDealWhere`.
- Produces:
  - `type TimelineV2Target = { kind: "lead"; id: string } | { kind: "deal"; id: string }`
  - `type TimelineV2Cursor = { at: string; id: string } | null`
  - ```ts
    type TimelineV2Page = {
      events: TimelineEventV2[];      // newest first, paged
      nextCursor: TimelineV2Cursor;
      pins: PinKey[];                  // this user's pins for this target
      team: Array<{ actorId: string | null; name: string; role: "team" | "lead" | "auto"; count: number }>;
      snapshot: SnapshotStripData;      // from Task 5
      journey: JourneyData;             // from Task 6
      nextUp: NextUpData | null;         // from Task 7
    };
    ```
  - `async function loadTimelineV2(actor: SalesActor, target: TimelineV2Target, cursor: TimelineV2Cursor, db?): Promise<TimelineV2Page | null>` — null when the viewer may not see the target. The aggregator: (1) resolves the `ghlContactId` from the lead or from the deal's converted-from-lead if any; (2) calls all six sources in parallel; (3) merges and sorts by `occurredAt desc`, breaking ties by id desc; (4) paginates by `TIMELINE_V2_PAGE_SIZE` (40); (5) computes snapshot, journey, nextUp, team from the full result for the first page only (when `cursor === null`).

- [ ] **Step 1: Write failing tests**

```ts
test("loadTimelineV2 returns null when actor cannot see the lead", async () => { /* ... */ });
test("merges events from all sources newest-first", async () => { /* seed one of each source, assert order by occurredAt desc */ });
test("respects TIMELINE_V2_PAGE_SIZE and returns a working cursor", async () => { /* seed 45 events, assert first page has 40, cursor is non-null, second page has 5 */ });
test("snapshot, journey, nextUp are omitted on paged (non-first) loads", async () => { /* ... call with cursor !== null, assert these fields are undefined-safe or match a documented empty shape */ });
test("team row counts group auto rows under role 'auto'", async () => { /* ... */ });
test("ghlContactId null still returns a page (just no HL events)", async () => { /* ... */ });
```

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement.** Use `Promise.all` for parallel source reads; one `[].concat(...)` + sort; stable tiebreak with `.id`. On the first page only, pass the full merged array to `computeSnapshot`, `buildJourney`, `buildNextUp`, `buildTeamRow` (Tasks 5–7, plus an inline `buildTeamRow` whose test lives here). `TIMELINE_V2_PAGE_SIZE = 40` in `constants.ts` (append; do not duplicate TIMELINE_PAGE_SIZE which is used by v1).

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/lib/sales/timeline-v2.ts src/lib/sales/__tests__/timeline-v2.test.ts src/lib/sales/constants.ts
git commit -m "feat(sales): unified timeline aggregator for leads and deals"
```

---

### Task 5: Snapshot strip calculator (`timeline-snapshot.ts`)

**Files:**
- Create: `src/lib/sales/timeline-snapshot.ts`
- Test: `src/lib/sales/__tests__/timeline-snapshot.test.ts`

**Interfaces:**
- Consumes: `TimelineEventV2[]`, a `deal: { valueCents, status, wonAt } | null` object when target is a deal.
- Produces:
  - ```ts
    type SnapshotStripData = {
      dealValue: { amountLabel: string; status: string } | null;   // "$28.5k", "Closed Won Nov 7"; null when no deal (open lead)
      totalTouches: { count: number; spanLabel: string };            // 28, "Across 48 days"
      responseRate: { percent: number; detail: string };              // 94, "17 of 18 outreach"
      avgReply: { label: string; fastestLabel: string };               // "3h 12m", "Fastest 4h 23m"
      journeyDays: { count: number; detail: string } | null;           // 20, "Ad to signed contract"; null if open
    };
    ```
  - `function computeSnapshot(events: TimelineEventV2[], deal: DealFacts | null, now: Date): SnapshotStripData`

- [ ] **Step 1: Write failing tests**

```ts
test("dealValue reads from deal.valueCents formatted with formatMoney", () => { expect(computeSnapshot([], { valueCents: 2850000, status: "WON", wonAt: new Date("2026-11-07T14:14:00Z") }, new Date("2026-12-02T12:00:00Z")).dealValue).toEqual({ amountLabel: "$28.5k", status: "Closed Won Nov 7" }); });
test("totalTouches counts events excluding kind 'stage'", () => { /* ... */ });
test("responseRate counts outbound texts/calls/emails as outreach and inbound replies within 72h as reply", () => { /* ... */ });
test("avgReply uses the mean reply gap, fastest uses the min", () => { /* ... */ });
test("journeyDays is between first 'ad' event and 'won' stage move, or null when either is missing", () => { /* ... */ });
test("spanLabel reads 'Across X days' from first to now when events exist", () => { /* ... */ });
```

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement.** Use `formatMoney` from `format.ts` for `$28.5k` style; use `clockTime` / `formatDate` from existing helpers for labels. Keep every string DJ-visible as plain ASCII, no em dashes.

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/lib/sales/timeline-snapshot.ts src/lib/sales/__tests__/timeline-snapshot.test.ts
git commit -m "feat(sales): compute timeline snapshot strip stats"
```

---

### Task 6: Journey bar builder (`timeline-journey.ts`)

**Files:**
- Create: `src/lib/sales/timeline-journey.ts`
- Test: `src/lib/sales/__tests__/timeline-journey.test.ts`

**Interfaces:**
- Consumes: `TimelineEventV2[]`, `deal: { stageId, pipelineId } | null`, the deal's pipeline stages (optional).
- Produces:
  - ```ts
    type JourneyStep = { key: string; label: string; state: "done" | "active" | "upcoming"; whenLabel: string; jumpEventId: string | null };
    type JourneyData = { steps: JourneyStep[]; subtitle: string };
    ```
  - `function buildJourney(events: TimelineEventV2[], deal: DealFacts | null, now: Date): JourneyData` — returns 6 steps for deals (Ad view / Form fill / Walkthrough / Proposal / Won / Next review) using the earliest matching event per step; returns 5 steps for an unconverted lead (Ad view / Form fill / Qualified text or call / Meeting booked / Next scheduled).

- [ ] **Step 1: Write failing tests**

```ts
test("steps 'done' when matching event exists at or before now", () => { /* ... */ });
test("active step is the first upcoming step with no matching event yet", () => { /* ... */ });
test("whenLabel uses 'MMM D' like 'Oct 15' for step with a matched event", () => { /* ... */ });
test("subtitle for a won deal reads 'Ad view to Won in N days, Onboarded MMM D'", () => { /* ... */ });
test("builds a 5-step shape for an unconverted lead", () => { /* ... */ });
```

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement** with a static step template array per target kind; walk `events` once to populate; label with `formatDate(..., { month: "short", day: "numeric" })`.

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/lib/sales/timeline-journey.ts src/lib/sales/__tests__/timeline-journey.test.ts
git commit -m "feat(sales): journey bar step builder for timeline"
```

---

### Task 7: Next-up calculator (inline in `timeline-v2.ts`)

**Files:**
- Modify: `src/lib/sales/timeline-v2.ts`
- Test: add `test("buildNextUp picks the earliest open activity after now")` to the existing `timeline-v2.test.ts`.

**Interfaces:**
- Produces:
  - `type NextUpData = { kind: "call" | "booking" | "task" | "email"; title: string; whenLabel: string; subtitle: string; actionLink: string | null }`
  - `function buildNextUp(events: TimelineEventV2[], openActivities: PanelActivity[], now: Date): NextUpData | null` — picks from the lead/deal's open activities (not the historical events), returning the earliest one with a formatted `whenLabel` (relative like "In 3 days" when within 30 days, otherwise "Fri Dec 5 at 2:00 PM ET").

- [ ] **Step 1: Write test**

```ts
test("buildNextUp picks earliest open activity by dueAt", () => { /* ... */ });
test("buildNextUp returns null when there are no open activities", () => { /* ... */ });
test("whenLabel uses relative form within 30 days, absolute otherwise", () => { /* ... */ });
```

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement** inside `timeline-v2.ts`; loadTimelineV2 passes `openActivities` from the same query it does today for the Next Steps section.

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/lib/sales/timeline-v2.ts src/lib/sales/__tests__/timeline-v2.test.ts
git commit -m "feat(sales): next-up card calculator in timeline v2"
```

---

### Task 8: API route for lead timeline v2

**Files:**
- Create: `src/app/api/sales/leads/[leadId]/timeline-v2/route.ts`
- Test: `src/app/api/sales/leads/[leadId]/timeline-v2/__tests__/route.test.ts`

**Interfaces:**
- Consumes: `requireSalesActor`, `loadTimelineV2`, `LEAD_NOT_FOUND`, `fail`/`failResponse`, `toErrorResponse`.
- Produces: `GET(request, { params })` returning the `TimelineV2Page` JSON. Mirrors the existing `timeline/route.ts` for cursor reading, access guards, and error mapping.

- [ ] **Step 1: Write failing tests (contract level)**

```ts
test("GET returns 404 for a lead the actor cannot see", async () => { /* ... */ });
test("GET returns a TimelineV2Page with events, nextCursor, pins, team, snapshot, journey, nextUp", async () => { /* ... */ });
test("GET accepts ?cursor=<at>|<id> and returns the next page", async () => { /* ... */ });
test("GET without ?cursor returns snapshot/journey/nextUp; GET with ?cursor returns null for those (paged)", async () => { /* ... */ });
```

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement** by copying the shape of `src/app/api/sales/leads/[leadId]/timeline/route.ts`; swap `loadLeadTimeline` for `loadTimelineV2`. Use `readTimelineCursor` to decode `?cursor=at|id` (the same encoding v1 uses).

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/app/api/sales/leads/[leadId]/timeline-v2
git commit -m "feat(sales): GET /api/sales/leads/[leadId]/timeline-v2"
```

---

### Task 9: API route for deal timeline v2

**Files:**
- Create: `src/app/api/sales/deals/[dealId]/timeline-v2/route.ts`
- Test: `src/app/api/sales/deals/[dealId]/timeline-v2/__tests__/route.test.ts`

**Interfaces:**
- Produces: `GET(request, { params: { dealId } })` returning the same `TimelineV2Page`.

- [ ] **Step 1: Write failing tests** (same shape as Task 8, swap lead for deal, use `DEAL_NOT_FOUND`).

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/app/api/sales/deals/[dealId]/timeline-v2
git commit -m "feat(sales): GET /api/sales/deals/[dealId]/timeline-v2"
```

---

### Task 10: Pin + unpin API routes

**Files:**
- Create: `src/app/api/sales/timeline/pins/route.ts`
- Create: `src/app/api/sales/timeline/pins/[kind]/[eventId]/route.ts`
- Test: `src/app/api/sales/timeline/pins/__tests__/route.test.ts` (covers both)

**Interfaces:**
- Produces:
  - `POST /api/sales/timeline/pins` body `{ targetKind: "lead" | "deal"; targetId: string; eventKind: TimelineEventKind; eventId: string }` → `{ ok: true }`.
  - `DELETE /api/sales/timeline/pins/[kind]/[eventId]?targetKind=lead&targetId=<id>` → `{ ok: true }`.
- Both require `requireSalesActor(request, "write")` and check the viewer can see the target via `visibleLeadWhere` / `visibleDealWhere`. A pin on an invisible target is 404, not 403.

- [ ] **Step 1: Write failing tests**

```ts
test("POST pin returns 404 when the target is not visible", async () => { /* ... */ });
test("POST pin is idempotent on repeat", async () => { /* ... */ });
test("DELETE pin is idempotent on an already-unpinned event", async () => { /* ... */ });
test("POST pin rejects body missing fields with 400 and a plain-English reason", async () => { /* ... */ });
```

- [ ] **Step 2: Run, verify fail**

- [ ] **Step 3: Implement** calling `pinEvent` / `unpinEvent` after an access check.

- [ ] **Step 4: Run, verify pass**

- [ ] **Step 5: Commit**

```bash
git add src/app/api/sales/timeline/pins
git commit -m "feat(sales): pin and unpin API routes for timeline events"
```

---

### Task 11: API client glue

**Files:**
- Modify: `src/lib/sales/api-client.ts`

**Interfaces:**
- Produces:
  - `getLeadTimelineV2(leadId, cursor): Promise<ApiResult<TimelineV2Page>>`
  - `getDealTimelineV2(dealId, cursor): Promise<ApiResult<TimelineV2Page>>`
  - `pinTimelineEventRequest(input: { targetKind; targetId; eventKind; eventId }): Promise<ApiResult<void>>`
  - `unpinTimelineEventRequest(input: { targetKind; targetId; eventKind; eventId }): Promise<ApiResult<void>>`
- All follow the file's existing `ApiResult` conventions.

- [ ] **Step 1: Add the four functions** following the existing `getLeadTimeline`, `editNoteRequest` patterns. No new tests here; routes cover the HTTP shape.

- [ ] **Step 2: Build check**

Run: `pnpm tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/sales/api-client.ts
git commit -m "feat(sales): api-client helpers for timeline v2 and pins"
```

---

### Task 12: Presentational pieces, no data wiring

Each component is pure UI. The container (Task 13) passes everything in; these take typed props and render. Use the existing shadcn primitives (`Button`, `Sheet`, `Skeleton`). Tailwind for tokens; no inline styles.

**Files:**
- Create: `src/components/sales/timeline/snapshot-strip.tsx`
- Create: `src/components/sales/timeline/journey-bar.tsx`
- Create: `src/components/sales/timeline/next-up.tsx`
- Create: `src/components/sales/timeline/team-row.tsx`
- Create: `src/components/sales/timeline/search-bar.tsx`
- Create: `src/components/sales/timeline/filter-chips.tsx`
- Create: `src/components/sales/timeline/pinned-section.tsx`
- Create: `src/components/sales/timeline/day-group.tsx`
- Create: `src/components/sales/timeline/event-row.tsx`
- Create: `src/components/sales/timeline/date-jumper.tsx`

**Interfaces:**
- Each component exports one named React component. Prop shapes:
  - `SnapshotStrip({ data: SnapshotStripData })`
  - `JourneyBar({ data: JourneyData; onJump: (eventId: string) => void })`
  - `NextUp({ data: NextUpData })`
  - `TeamRow({ team: TeamRowData; selected: Set<string>; onToggle: (actorId: string) => void })` where `TeamRowData = Array<{ actorId: string | null; name: string; role: "team" | "lead" | "auto"; count: number }>`
  - `SearchBar({ value: string; matchCount: number | null; onChange: (value: string) => void; onClear: () => void })`
  - `FilterChips({ counts: Record<TimelineEventKind | "all", number>; selected: Set<TimelineEventKind | "all">; onToggle: (kind: TimelineEventKind | "all", multi: boolean) => void; onReset: () => void })`
  - `PinnedSection({ events: TimelineEventV2[]; onOpen: (eventId: string) => void })` — empty state copy per mockup.
  - `DayGroup({ day: DayGroupData; onOpen: (eventId: string) => void; onTogglePin: (event: TimelineEventV2) => void })` where `DayGroupData = { dateLabel: string; relLabel: string; countsByKind: Partial<Record<TimelineEventKind, number>>; events: TimelineEventV2[]; monthKey: string }`
  - `EventRow({ event: TimelineEventV2; pinned: boolean; onOpen: () => void; onTogglePin: () => void })` — 5-column grid at desktop, 4-column at phone, `row-right` hidden under 480px per mockup.
  - `DateJumper({ months: Array<{ key: string; label: string; count: number }>; activeMonthKey: string | null; onJump: (monthKey: string) => void })` — `hidden lg:block sticky top-[72px]`.

- [ ] **Step 1: Build each file with its exact interface.** Copy strings, spacing, and semantics from `mockup-b.html` V4. Use Tailwind utilities; no `<style>` blocks. No data fetching inside any of these.

- [ ] **Step 2: tsc + lint**

Run: `pnpm tsc --noEmit && pnpm lint`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/components/sales/timeline
git commit -m "feat(sales): presentational components for timeline v2 layout B"
```

---

### Task 13: Event-modal + per-kind body components

**Files:**
- Create: `src/components/sales/timeline/event-modal.tsx`
- Create: `src/components/sales/timeline/event-bodies/ad-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/form-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/text-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/call-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/booking-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/email-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/note-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/stage-body.tsx`
- Create: `src/components/sales/timeline/event-bodies/task-body.tsx`

**Interfaces:**
- `EventModal({ event: TimelineEventV2 | null; onClose: () => void; onJump: (eventId: string) => void })` — renders a shadcn `Dialog` when `event !== null`. Reads `event.kind` and dispatches to the matching body. Dialog width `max-w-[480px]`, body `max-h-[calc(100vh-80px)]` with internal scroll. Keyboard: Escape closes; Dialog handles it.
- Each body component takes `({ event: TimelineEventV2; onJump: (eventId: string) => void })` and renders the kind-specific KV panel + any sub-panels (ad creative, msg bubble, player, pdf attachment chip). Strings and layout from `mockup-b.html` V4. No inline styles for colors; use Tailwind tokens from the mockup's `--primary`, etc.
- "Linked identifiers" (the `.lnk` dashed-underline links in the mockup) render as a reusable `<TimelineLink dest={string}>` component that opens a shadcn `Sonner` toast with "Would open: {dest}" when clicked — the real route wiring lands in a later PR; this PR proves the hook works.

- [ ] **Step 1: Build `event-modal.tsx`** with the Dialog shell + dispatch switch.

- [ ] **Step 2: Build nine kind bodies** one file each.

- [ ] **Step 3: Build `TimelineLink`** (export from `event-modal.tsx` or a dedicated `timeline-link.tsx`; either is fine).

- [ ] **Step 4: tsc + lint**

- [ ] **Step 5: Verify every body renders without throwing, and that bodies with user-supplied text render it as text only (XSS pin from Review Focus):**

```ts
test.each(EVENT_KINDS)("event body for kind %s mounts without throwing", (kind) => {
  const event = fixtureEvent(kind);
  const { container } = render(<EventModal event={event} onClose={() => {}} onJump={() => {}} />);
  expect(container.textContent).toBeTruthy();
});

test("text and email bodies render HL body as text, never HTML", () => {
  const xssBody = '<img src=x onerror="window.__pwned=true">';
  for (const kind of ["text", "email"] as const) {
    delete (window as { __pwned?: boolean }).__pwned;
    const event = { ...fixtureEvent(kind), raw: { ...fixtureEvent(kind).raw, body: xssBody } };
    const { container, unmount } = render(<EventModal event={event} onClose={() => {}} onJump={() => {}} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<img");
    expect((window as { __pwned?: boolean }).__pwned).toBeUndefined();
    unmount();
  }
});
```

- [ ] **Step 6: Commit**

```bash
git add src/components/sales/timeline/event-modal.tsx src/components/sales/timeline/event-bodies
git commit -m "feat(sales): event modal and per-kind body components"
```

---

### Task 14: Container (`timeline-v2.tsx`), state + data wiring

**Files:**
- Create: `src/components/sales/timeline/timeline-v2.tsx`

**Interfaces:**
- `TimelineV2({ target: { kind: "lead" | "deal"; id: string }; initial: TimelineV2Page; onReload: () => void })` — holds:
  - `page: TimelineV2Page` (hydrated from `initial`, grown by loading more with the cursor)
  - `query: string` (search)
  - `selectedKinds: Set<TimelineEventKind | "all">` (default `new Set(["all"])`)
  - `selectedActors: Set<string>` (team filter)
  - `showingEarlier: boolean`
  - `modalEventId: string | null`
- Applies filters client-side (search + kinds + actors) over `page.events`, computes `visible` for filter counts, groups visible events by day (reuse `groupTimelineByDay` pattern), splits into recent (within 30 days) and earlier.
- Star toggle calls `pinTimelineEventRequest` / `unpinTimelineEventRequest` and updates `page.pins` optimistically; on error, revert and toast with plain-English reason.
- Journey-step click → open the mapped event id if present, else no-op.
- Date jumper click → scroll the first `.day-group[data-month=…]` into view; opens the earlier block first if the month is older than 30 days.
- "Show earlier history" button toggles the `showingEarlier` flag and reveals the earlier day-group block.

- [ ] **Step 1: Build the component** with the state above. Keep business logic (grouping, filtering, matching) in `panel-client.ts` or a new `src/lib/sales/timeline-client.ts`, not in the TSX.

- [ ] **Step 2: Add tests for `src/lib/sales/timeline-client.ts`** covering: filter by kind set, filter by actor set, filter by query substring (case-insensitive), group-by-day, split recent vs earlier (30-day cutoff) based on a `now` arg, per-day kind counts.

- [ ] **Step 3: Run tests, verify pass**

Run: `pnpm vitest run src/lib/sales/__tests__/timeline-client.test.ts`

- [ ] **Step 4: Commit**

```bash
git add src/components/sales/timeline/timeline-v2.tsx src/lib/sales/timeline-client.ts src/lib/sales/__tests__/timeline-client.test.ts
git commit -m "feat(sales): timeline v2 container with state, filters, pins"
```

---

### Task 15: Wire into lead-panel and deal-panel

**Files:**
- Modify: `src/components/sales/lead-panel.tsx` (replace `DealHistory` with `TimelineV2`; keep `DealHistory` import deleted only if no other reference remains).
- Modify: `src/components/sales/deal-panel.tsx` (same).

**Interfaces:**
- Both panels fetch `getLeadTimelineV2` / `getDealTimelineV2` on open, pass the first page to `<TimelineV2>`, and refresh via `onReload` after any panel write.

- [ ] **Step 1: Make the edit.** Keep `DealHistory` exported for now (another PR may still use it from the dashboard; check with `grep -r "DealHistory" src`).

- [ ] **Step 2: Run the app's unit test suite + typecheck**

Run: `pnpm tsc --noEmit && pnpm vitest run`

- [ ] **Step 3: Commit**

```bash
git add src/components/sales/lead-panel.tsx src/components/sales/deal-panel.tsx
git commit -m "feat(sales): lead and deal panels use TimelineV2"
```

---

### Task 16: Standalone timeline page

**Files:**
- Create: `src/app/(app)/sales/leads/[leadId]/timeline/page.tsx`
- Create: `src/app/(app)/sales/leads/[leadId]/timeline/loading.tsx`

**Interfaces:**
- Server component `TimelinePage({ params: { leadId } })` that: requires the sales actor, calls `loadTimelineV2` on the server, 404s when null, otherwise renders `<TimelineV2>` inside the sales layout with a wider container (`max-w-5xl`). Uses the sales breadcrumb pattern already in use on other sales pages.

- [ ] **Step 1: Build the page** using `loadTimelineV2` directly on the server; pass `initial` to the client container.

- [ ] **Step 2: Add a `loading.tsx`** with a `<Skeleton>` matching the lead-head and snapshot shape.

- [ ] **Step 3: tsc**

- [ ] **Step 4: Commit**

```bash
git add src/app/\(app\)/sales/leads/\[leadId\]/timeline
git commit -m "feat(sales): standalone /sales/leads/[leadId]/timeline page"
```

---

### Task 17: End-to-end smoke test

**Files:**
- Create: `e2e/lead-timeline.spec.ts`

**Interfaces:**
- One Playwright test:

- [ ] **Step 1: Write the test**

```ts
test("lead timeline opens, filters, pins, and the modal opens", async ({ page }) => {
  await loginAs(page, "ben@venturepractices.com");
  await page.goto("/sales/leads/<seeded-lead-id>/timeline");
  await expect(page.getByRole("heading", { name: /Arun Garg|seeded/i })).toBeVisible();
  // Snapshot strip renders
  await expect(page.getByText(/deal value/i)).toBeVisible();
  // Filter to texts, verify day groups shrink
  await page.getByRole("button", { name: /texts/i }).click();
  await expect(page.getByText(/sms|text/i).first()).toBeVisible();
  // Open an event
  await page.getByRole("button", { name: /walkthrough call/i }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  // Star it from inside the modal or from the row
  await page.keyboard.press("Escape");
  const starButtons = page.getByRole("button", { name: /pin this moment|pinned/i });
  await starButtons.first().click();
  await expect(page.getByText(/pinned moments/i)).toBeVisible();
});
```

- [ ] **Step 2: Run the e2e against the dev server**

Run (background): `pnpm dev`, then `pnpm playwright test e2e/lead-timeline.spec.ts`
Expected: pass.

- [ ] **Step 3: Commit**

```bash
git add e2e/lead-timeline.spec.ts
git commit -m "test(sales): e2e for lead timeline open, filter, pin, modal"
```

---

### Task 18: Verify in the browser at 375px, 768px, 1280px

**Files:** none; verification only.

- [ ] **Step 1: Start the dev server** (keep it running for Task 17 if not already).
- [ ] **Step 2: Open `/sales/leads/<seeded-lead-id>/timeline` in the browser** and in each viewport width (375px, 768px, 1280px):
  - [ ] Snapshot strip wraps to 2 columns under 720px.
  - [ ] Journey bar steps stay readable; labels truncate before they wrap.
  - [ ] Day feed rows collapse to 4-column at phone width.
  - [ ] Pinned section shows ≥1 pinned item after a star click.
  - [ ] Filter chips scroll horizontally if they overflow.
  - [ ] Search clears with the "×" button.
  - [ ] Multi-select filter: shift-click adds a kind; a second shift-click removes it.
  - [ ] Team avatar click filters the feed.
  - [ ] Journey-step click opens the mapped event modal.
  - [ ] Date jumper hides under `lg` (1024px); when visible, click scrolls and highlights the month; scroll updates the active month.
  - [ ] "Show earlier history" reveals the older block; a second click hides it.
  - [ ] Event modal: every kind renders without a layout break at 375px.
  - [ ] Dark mode (`data-theme="dark"`): no literal-color leaks; every surface uses the token.

- [ ] **Step 3: Capture screenshots** (manual) and attach to the PR description.

- [ ] **Step 4: Commit any tiny CSS fixes** found during verification, then push.

```bash
git push -u origin claude/lead-timeline-a15a0b
```

---

### Task 19: Open the PR

**Files:** none; PR only.

- [ ] **Step 1: Open the PR**

Run: `gh pr create --base master --title "feat(sales): lead history timeline, layout B" --body "<body>"`

The body:
- One-paragraph what and why.
- "Verified at 375 / 768 / 1280 px; dark and light mode; every event kind modal opens; pin, search, multi-select filter, team filter, journey jump, date jumper, show-earlier confirmed."
- Screenshots.
- "No new HighLevel calls; reads only from stored `ConversationMessage` / `HighLevelCallSummary`."
- "No em dashes in DJ-visible copy."
- Links the artifact (`https://claude.ai/artifact/XYbU5AVwTUJnow1RdkY25v`) for reviewers.

- [ ] **Step 2: Bind the PR** via `mcp__ccd_pr__bind_pr` so the session can report its CI status.

- [ ] **Step 3: Report back to the coordinator** session with the PR URL.
