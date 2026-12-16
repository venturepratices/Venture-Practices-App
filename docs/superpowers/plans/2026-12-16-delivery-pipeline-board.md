# Delivery Pipeline Board Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Client Delivery and Consulting Delivery pipelines work as full stage-column boards with a card panel, exactly as Robert's spec describes, in the app's own Venture look.

**Architecture:** The Deals board, list, panel, permissions and Lost dialog already exist for SALES/CONSULTING. We open them to DELIVERY pipelines by splitting one constant (board kinds vs forecast kinds), then add the delivery-only pieces: a Payment Confirmed gate, In-Home Week + next-plan rule, pinned document links, a delivery card face, a handoff action, and go-live seed cards.

**Tech Stack:** Next.js 16 (read `node_modules/next/dist/docs/` before touching routing/refresh APIs), Prisma 7, Tailwind + Base UI, vitest.

**Spec:** `venture-portal-pipeline-mockup-2026-12-15/BUILD-BRIEF-FOR-CLAUDE.md`, `SPEC-pipedrive-steps.md`, `mockup.html` (visual target, restyled to app tokens: teal #2D94C0, coral #F16857, system fonts, existing components).

## Global Constraints

- Stage names, order and the five pipelines already match the spec in `src/lib/sales/seed-data.ts`. Do NOT rename or reorder stages (Direct Mail's first stage stays "New Opt-In": the app has a Leads Inbox; renaming risks stage-name triggers).
- Sales secrecy: no `notify`, `notifyChannel`, Slack, email, `revalidatePath` anywhere in `src/lib/sales`, `src/app/api/sales`, `src/components/sales`, `src/app/(app)/sales` (`tests/lib/sales/sales-isolation.test.ts`). Nothing outside `components/sales` may mention Sales words (`tests/lib/sales/sidebar-secrecy.test.ts`; run `npm run check:sales-secrecy` after `build:ci`).
- Every new Sales API route: `export async function X(request)` with `requireSalesActor(request, null)` as first await (bots never), `readJson`/`assertSameOrigin` on mutations, shared `toErrorResponse`.
- Edit rights stay owner-or-admin (`canEditDeal`, `findDealForEdit`); non-owners see disabled controls, never forced.
- Mobile: every UI piece verified at 375px; `pointer-coarse:min-h-10` on controls; scrollers carry `relative`; no white text on `bg-green-[1-6]00`.
- Migrations are hand-authored, additive, in `prisma/migrations/2026121xxxxxxx_name/`; applied by `prisma migrate deploy` at build. Never run against production by us. New tables must be added to `src/lib/backup.ts` (and its guard test) and `tests/lib/sales/fake-sales-db.ts`.
- Test on dummies only. No real client data is touched except the go-live seed script, which DJ runs himself.
- Commit after every task. End commit messages with the attribution line the session reminder gives.

## Review Focus

1. A delivery deal marked Won must not inflate the Sales dashboard/insights won totals or forecast (revenue already counted in Sales). Test: dashboard/insights queries still filter `{SALES,CONSULTING}`.
2. Dragging a card straight from Agreement Signed to Production/First Mailing Live/Reporting must hit the gate, not only Payment Confirmed → Production. Test in Task 4.
3. A deal moved between pipelines into a post-gate Client Delivery stage must hit the same gate. Test in Task 4.
4. Setting In-Home Week to a past date with an open "Build the next mailing plan" must not leave two open activities. Test in Task 5.
5. A document link of `javascript:`/`data:` scheme must be refused. Test in Task 6.

## Deferred (tell DJ, not built here)

- Await-activity auto-close from inbound replies/bookings with a note naming what satisfied it (brief item 8). Needs HighLevel event matching; separate plan. Only the existing meeting auto-close gets a note here (Task 5).
- Drive folder moved to Archive on Lost (brief says "Drive folder to Archive"; no Drive write access in app).
- Signed card authorization is never filed: enforced by not offering a file type for it, nothing to build.

---

### Task 1: Open delivery pipelines to the board

**Files:**
- Modify: `src/lib/sales/constants.ts`, `src/lib/sales/board.ts`, `src/lib/sales/deal-panel.ts`, `src/lib/sales/settings.ts`, `src/lib/sales/view-preference.ts`, `src/app/api/sales/deals/[dealId]/move-pipeline/route.ts`, `src/lib/sales/dashboard.ts`, `src/lib/sales/insights.ts`, `src/lib/ghl/senders/deal.ts`, `src/components/sales/settings-client.ts` (label), `src/components/sales/deals-board.tsx` (hide Won/Lost-money wording only if needed)
- Test: `tests/lib/sales/constants.test.ts`, `board.test.ts`, `deal-panel.test.ts`, `stage-settings.test.ts`, `saved-views.test.ts`, `dashboard.test.ts`, `insights.test.ts`, `tests/lib/deal-move-pipeline.test.ts`

**Interfaces:**
- Produces: `BOARD_PIPELINE_KINDS = ["SALES","CONSULTING","DELIVERY"]`, new `FORECAST_PIPELINE_KINDS = ["SALES","CONSULTING"]`; `BoardPipeline.kind: "SALES"|"CONSULTING"|"DELIVERY"`; `isBoardPipeline` unchanged name.

- [ ] **Step 1: Failing tests.** `constants.test.ts`: `BOARD_PIPELINE_KINDS` equals the three kinds and `FORECAST_PIPELINE_KINDS` the two. `deal-panel.test.ts`: a DELIVERY deal now loads (replace the null expectation at :137-141). `dashboard.test.ts`/`insights.test.ts`: their `kind: {in: [...]}` is `FORECAST_PIPELINE_KINDS`.
- [ ] **Step 2: Run** `npx vitest run tests/lib/sales/constants.test.ts tests/lib/sales/deal-panel.test.ts tests/lib/sales/dashboard.test.ts tests/lib/sales/insights.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the constant; board.ts/deal-panel.ts/settings.ts/view-preference.ts/move-pipeline route keep using `BOARD_PIPELINE_KINDS`; dashboard.ts:269 and insights.ts:69,73,117 switch to `FORECAST_PIPELINE_KINDS`. Widen kind unions (board.ts:17, settings.ts:237) and fix settings-client label so DELIVERY reads "Delivery". In `src/lib/ghl/senders/deal.ts` skip (return skipped, no error row) for DELIVERY pipelines with a test beside the sender's existing tests. Leave `createDeal`/`convertLead` delivery refusal as is (Task 2 opens it narrowly).
- [ ] **Step 4: Update remaining pinned tests** listed in Files to the new constants; run the whole `tests/lib/sales` folder. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sales): open delivery pipelines to the deals board`.

### Task 2: Add cards to delivery pipelines and the handoff action

**Files:**
- Modify: `src/lib/sales/deals.ts` (`createDeal` allows DELIVERY), `src/lib/sales/lead-convert.ts` (still refuses DELIVERY; update message only), `src/components/sales/new-deal-dialog.tsx`
- Create: `src/lib/sales/delivery-handoff.ts`, `src/app/api/sales/deals/[dealId]/delivery-card/route.ts`, `src/components/sales/delivery-handoff-button.tsx`
- Test: `tests/lib/sales/deals.test.ts`, `tests/lib/sales/delivery-handoff.test.ts`

**Interfaces:**
- Produces: `createDeliveryCard(actor, sourceDealId, input: {stage: "agreement-signed"|"creative-and-approvals"; mailingNumber: number}, meta, now, db?) : Promise<{ok:true; deal:{id:string}} | SalesFail>`. Copies organization, person, owner and Product/How-to-start values from the source deal; title = organization name + " — Mailing " + two-digit number; refuses non-owner/non-admin (403) and a source deal that is itself in a DELIVERY pipeline (400).
- Consumes: `findDealForEdit`, `recordDealAudit`, `SALES_MEMBER_WHERE`.

- [ ] **Step 1: Failing tests.** `deals.test.ts`: `createDeal` into client-delivery succeeds (replaces :243-246). `delivery-handoff.test.ts`: creates at Agreement Signed with title "Lumos Dental Studio — Mailing 01"; creates at Creative and Approvals for a later mailing; 403 for a non-owner; 400 when source is delivery; audit row written.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** `createDeliveryCard` (one transaction, audit "created" with source deal id) and the POST route (`requireSalesActor(request, null)`, zod body with stage + mailingNumber 1-6). Implement `createDeal` change: drop `NO_DELIVERY` for DELIVERY kind, keep refusal for archived/missing pipeline. `NewDealDialog` lists delivery pipelines; hide value/MRR inputs there.
- [ ] **Step 4: UI.** `DeliveryHandoffButton` ("Create delivery card") in the panel header for open deals in a SALES pipeline, visible to everyone but disabled unless `canEdit`; opens a small dialog (stage choice, mailing number). On success `router.refresh()` and open the new card.
- [ ] **Step 5: Run** tests + `npx tsc --noEmit` (ignore `scratch/`). **Commit** `feat(sales): delivery cards can be created and handed off from a sales deal`.

### Task 3: Fields, options and stage tuning (migration + seed)

**Files:**
- Modify: `src/lib/sales/seed-data.ts`
- Create: `prisma/migrations/20261216000001_delivery_fields/migration.sql`, `scripts/report-start-values.ts` (read-only counter)
- Test: `tests/lib/sales/seed.test.ts`

**Interfaces:** New DEAL fields (keys are `kebab(label)`): "Product" SELECT [New Mover Market Lock, Saturation, Variable Data] on direct-mail, new-mover-mail, client-delivery; "In-Home Week" DATE on client-delivery; "Signed agreement" SELECT [Yes, No] and "Payment processed" SELECT [Yes, No] on client-delivery. Practice Name/ZIP/Address are NOT new fields: the panel reads them from the organization (`name`, `zip`, `address`).

- [ ] **Step 1: Failing test.** `seed.test.ts`: field count and the four new fields with their `pipelineKeys` and options exactly as above; no key collides with existing LEAD fields ("practice-zip").
- [ ] **Step 2: Run** `npx vitest run tests/lib/sales/seed.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** seed additions. Seed is insert-only, so the migration does the live changes: `UPDATE "SalesCustomField"` set `pipelineKeys` of `mailing-number` to add `client-delivery`; set `options` of `how-would-you-like-to-start` to `{"Build My Annual Plan","Start My 90-Day Trial","Not sure yet"}`; remap existing values in `SalesCustomFieldValue` ("Full program"→"Build My Annual Plan", "90-day trial"→"Start My 90-Day Trial"); set `rottingDays = NULL` for stages of kind DELIVERY pipelines. Keep "Not sure yet" so no stored value is orphaned (decision recorded in the migration comment).
- [ ] **Step 4:** `scripts/report-start-values.ts` (tsx, existing `@/lib/prisma` pattern, read-only) prints counts per stored value of the start field so DJ can see what the remap touches before deploy. Run `npx vitest run tests/lib/sales/seed.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sales): delivery fields, start options, no rotting on delivery stages`.

### Task 4: Payment Confirmed hard gate

**Files:**
- Modify: `src/lib/sales/rules.ts`, `src/lib/sales/stage-moves.ts`, `src/app/api/sales/deals/[dealId]/move-pipeline/route.ts`, `src/components/sales/use-deal-moves.tsx`, `src/components/sales/deals-board.tsx`
- Test: `tests/lib/sales/rules.test.ts`, `tests/lib/sales/stage-moves.test.ts`, `tests/lib/deal-move-pipeline.test.ts`

**Interfaces:**
- Produces: `checkDeliveryGate(args: {pipelineKey: string; targetStageKey: string; stageKeysInOrder: string[]; fieldValues: Record<string,string|null>}): RuleViolation | null` in `rules.ts`, code `DELIVERY_GATE`. Rule: when `pipelineKey === "client-delivery"` and target stage position is at or after `production`, both `signed-agreement` and `payment-processed` must equal "Yes". Message: "Production needs a signed agreement and a processed payment. Set both to Yes first."
- Consumes: `RuleViolation` (rules.ts:8), the two seeded field keys from Task 3.

- [ ] **Step 1: Failing tests.** Pure: Production, First Mailing Live and Reporting blocked without both flags; allowed with both "Yes"; Payment Confirmed/Onboarding/Creative and Approvals never blocked; non-delivery pipelines never blocked. `stage-moves.test.ts`: move Agreement Signed → Production without flags returns 422 `DELIVERY_GATE` and writes nothing; with flags succeeds. `deal-move-pipeline`: moving into client-delivery at Production without flags refused.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** `checkDeliveryGate`; in `attemptMove` (next to `checkStageMove`, before the guarded write) load the deal's two field values and the pipeline's stage keys in the same transaction and return `fail(422, message, "DELIVERY_GATE")`; do the same in move-pipeline route. Extend target-stage select as needed.
- [ ] **Step 4: UI.** `use-deal-moves.tsx` already toasts unknown 422 messages: confirm `DELIVERY_GATE` shows the server message and the card snaps back. Board column header for Payment Confirmed shows a "Hard gate" tag (coral token), per mockup.
- [ ] **Step 5: Run** tests. **Commit** `feat(sales): Payment Confirmed hard gate before Production`.

### Task 5: In-Home Week and the next-plan rule

**Files:**
- Modify: `src/lib/sales/deals.ts` (`setDealField` side effect), `src/lib/sales/rules.ts`, `src/lib/sales/constants.ts`, `src/lib/sales/no-show.ts` or a new `src/lib/sales/delivery-check.ts`, `src/app/api/cron/sales-no-show/route.ts` (runs the new check in the same daily job; no new cron), `src/lib/sales/appointments.ts` (note on auto-close), `src/lib/sales/board.ts` (card gets `inHomeWeek`)
- Test: `tests/lib/sales/deal-fields.test.ts`, `tests/lib/sales/delivery-check.test.ts`, `tests/lib/sales/appointments.test.ts`

**Interfaces:**
- Produces: `NEXT_PLAN_RULE = "rule:next-plan"`, `NO_DATE_RULE = "rule:in-home-week-missing"`; `inHomeWeekTrigger(inHomeWeek: string|null, now: Date): "none"|"flag"|"plan"` (plan when date is within 60 calendar days or past; flag when null); `runDeliveryCheck(now: Date, db?) : Promise<{planCreated:number; flagCreated:number}>`; `BoardCard.inHomeWeek: string|null`.
- Consumes: `resetTerritoryHoldCheck` pattern (deals.ts:491-536), `endOfDay`, audit actor `{system:"rule"}`.

- [ ] **Step 1: Failing tests.** `inHomeWeekTrigger`: 61 days out → none, exactly 60 → plan, past → plan, null → flag. `runDeliveryCheck`: creates one "Build the next mailing plan" TASK due today for the owner when trigger is plan and no open rule activity exists; creates none when one is open; for null date creates "Add the in-home date" due now+7 days; skips WON/LOST/archived deals; idempotent on second run. `deal-fields.test.ts`: editing In-Home Week archives open `rule:next-plan` and `rule:in-home-week-missing` activities and writes audit rows; a new date beyond 60 days leaves none open. `appointments.test.ts`: the HighLevel "completed" auto-close writes a note naming the event.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** the pure function, `runDeliveryCheck` (open client-delivery deals, one query for current open rule activities to avoid N+1, create inside per-deal transaction with in-transaction re-check), the `setDealField` branch for In-Home Week, wire `runDeliveryCheck` into the existing `sales-no-show` cron route beside the current job, add the note on appointment auto-close, add `inHomeWeek` to `CARD_SELECT`/`BoardCard` via the custom value join.
- [ ] **Step 4: Run** tests. **Commit** `feat(sales): in-home week next-plan task and missing-date flag`.

### Task 6: Pinned document links

**Files:**
- Modify: `prisma/schema.prisma`, `src/lib/backup.ts`, `tests/lib/sales/fake-sales-db.ts`, `src/lib/sales/deal-panel.ts`, `src/components/sales/deal-panel.tsx`
- Create: `prisma/migrations/20261216000002_sales_deal_link/migration.sql`, `src/lib/sales/deal-links.ts`, `src/app/api/sales/deals/[dealId]/links/route.ts`, `src/app/api/sales/deals/[dealId]/links/[linkId]/route.ts`, `src/components/sales/deal-links.tsx`
- Test: `tests/lib/sales/deal-links.test.ts`, existing backup guard test

**Interfaces:**
- Produces: model `SalesDealLink {id, dealId, label (<=80), url (<=2000), createdBy, createdAt}` indexed by `dealId`; `addDealLink(actor, dealId, {label,url}, meta, db?)`, `removeDealLink(actor, dealId, linkId, meta, db?)`; `DealPanelData.links: {id,label,url}[]`. URL must parse as `https:`; preset labels: Drive client folder, Buyer notes, Deck, Talk track, Analysis, Signed agreement; free label also allowed.

- [ ] **Step 1: Failing tests.** add/remove by owner and admin; 403 for others; `javascript:`, `data:`, `http:` and empty URLs refused (Review Focus 5); label trimmed; audit rows; backup guard fails until the table is registered.
- [ ] **Step 2: Run** `deal-links.test.ts` and the backup guard. Expected: FAIL.
- [ ] **Step 3: Implement** schema + migration (create table, FK cascade on deal delete), lib, two routes (`null` scope, `readJson`), backup registration, fake-db table and relation, loader returning links.
- [ ] **Step 4: UI.** "Documents" section in the panel above Files (`DealLinks`): rows with label and "Open" link (`rel="noopener noreferrer" target="_blank"`), add form and remove for `canEdit` only, empty state, 375px layout. Copy under it: "Exact sent version attaches at each stage."
- [ ] **Step 5: Run** tests + `npx prisma validate`. **Commit** `feat(sales): pinned document links on deal cards`.

### Task 7: Delivery card face, column header and panel details

**Files:**
- Modify: `src/components/sales/deal-card.tsx`, `src/components/sales/deals-board.tsx`, `src/components/sales/deals-list.tsx`, `src/components/sales/deal-panel-header.tsx`, `src/components/sales/deal-details.tsx`, `src/lib/sales/deal-panel.ts`
- Test: `tests/lib/sales/deals-view-render.test.ts`, `tests/lib/sales/deal-panel-header-render.test.ts`

**Interfaces:** `BoardPipeline.kind === "DELIVERY"` switches presentation: card shows practice (organization name, else title), owner avatar, In-Home Week date ("In-home Feb 7, 2027"), and a status pill (Won/Lost/Open, plus amber "Gate: needs agreement + payment" when the two flags are not both Yes on a card at or before Payment Confirmed); no value/MRR/rotting pill; column header shows card count, not money. Panel shows a "Pipeline › Stage" breadcrumb, organization address and ZIP read-only above delivery fields, and hides value/MRR/Expected close for delivery.

- [ ] **Step 1: Failing render tests** with a canned DELIVERY board (Lumos Feb 7, 2027; Kings Mountain): text contains practice, "In-home Feb 7, 2027", no "/mo", no "$"; panel header for a delivery deal has no MRR; 375px class assertions (`snap-center`, `pointer-coarse`) preserved.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement** the variants. Reuse `DealCardFace`, `OwnerAvatar`, `StageBar` and the existing pill constants; Venture tokens only.
- [ ] **Step 4: Verify in a browser** with a dummy pipeline dataset (see `reference_click_test_without_db` memory: stub-fetch harness + Playwright; delete the harness and `.next` before committing): board at desktop and 375px, open a card, drag with keyboard, hit the gate, add a document link, edit In-Home Week, Lost dialog.
- [ ] **Step 5: Commit** `feat(sales): delivery card face, column header and panel details`.

### Task 8: Lost follow-up

**Files:** Modify `src/lib/sales/stage-moves.ts` (`setDealStatus`), `src/lib/sales/rules.ts`. Test: `tests/lib/sales/stage-moves.test.ts`.

**Interfaces:** `LOST_FOLLOW_UP_RULE = "rule:lost-follow-up"`; `lostFollowUpDueAt(lostAt: Date): Date` (same day-of-month next month, clamped to month end, end of day).

- [ ] **Step 1: Failing tests:** marking Lost with no open activity creates one TASK "Follow up with a lost deal" due one month after (Jan 31 → Feb 28); with an open next step creates none; reopening archives the open `rule:lost-follow-up`.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement** inside the existing transaction with audit rows. **Step 4: Run** tests. **Step 5: Commit** `feat(sales): follow-up one month after a deal is lost`.

### Task 9: Go-live seed cards (DJ runs it)

**Files:** Create `scripts/seed-delivery-cards.ts`. Test: `tests/lib/sales/seed-delivery-cards.test.ts` (pure data builder).

**Interfaces:** `buildDeliveryCards(): {title; organizationName; inHomeWeek: string; artDue?: string; stage: string; mailingNumber: number}[]` returning: Piedmont (In-Home 2027-01-10, Reporting), Kings Mountain (2027-05-25), Lumos Dental Studio three cards (2027-02-07, 2027-03-21, 2027-04-25; art due 2026-12-30 on the first), Landmark (revisit 2027-01-26, no trigger). Script is idempotent by (pipeline, title), dry-run by default, `--apply` writes, owner = Robert by email lookup.

- [ ] **Step 1: Failing test** for exact dates/titles. **Step 2: Run.** **Step 3: Implement** builder and script (reads env through `@/lib/prisma` only; prints a plan). **Step 4: Run** test. **Step 5: Commit** `feat(sales): go-live delivery cards seed script`.

### Task 10: Whole-branch audit and acceptance

- [ ] **Step 1:** `npx tsc --noEmit -p tsconfig.json` (ignore `scratch/`), `npx eslint .`, `npx vitest run`, `npm run build:ci`, `npm run check:sales-secrecy`. Only the three failures already on master may remain (`deal-panel-header-render`, `cron-error-reporting-guard` on `ghl-outbox-drain`, `http.test` on `hot-100/demo`); anything else must be fixed.
- [ ] **Step 2: Acceptance walk-through** against a dummy dataset mirroring the brief: Robert (owner) opens Piedmont, edits it, sees "Build the next mailing plan" assigned to him due today; Lumos cards exist; a Garg/Somerset-style card can be closed Lost with a reason; a non-owner sees disabled controls.
- [ ] **Step 3:** Fresh-eyes review via the code-review skill on the whole branch (`origin/master...HEAD`), fix real findings, update `SESSION_NOTES.md` and add the memory note.
- [ ] **Step 4:** Report to DJ in four lines (done, changed, check, next). DJ then opens the PR; after merge he runs `scripts/seed-sales.ts`, then `scripts/seed-delivery-cards.ts --apply`, and turns on Robert's Sales access.
