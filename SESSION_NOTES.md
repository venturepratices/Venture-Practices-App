# Session Notes — set-aside / unfinished / parked work

This file is a running "don't lose track of this" list, kept up to date across
sessions (and refreshed before any context compaction) so nothing here gets
silently dropped. It is NOT a feature spec — see the Claude Code plan file for
full build history and detailed designs. This is just the punch list.

Last updated: 2026-11-19

## State 2026-11-19 (HighLevel lead link, Plan 3B: BUILT, NOT PUSHED)

DJ said "start building it" (wants it live today, no padded timeline). Worktree `C:\Users\EG PRO SHOP\Claude Code\pm-hl-webhook`, branch `sales/hl-lead-webhook`, 4 local commits on top of master `1051ee2`. Nothing pushed, no PR. Plan: `docs/superpowers/plans/2026-11-19-sales-highlevel-lead-link.md`. Guide for DJ: `docs/sales-highlevel-lead-link.md`.

- What it is: `POST /api/webhooks/leads/intake`. HighLevel posts a form opt-in, the app makes the lead (+ person + practice) in the Leads Inbox, owner from the rotation, first call "Reach out within 1 business day" due the next business day. Off until `WEBHOOK_INBOUND_SECRET` is set in Vercel (DJ makes it, never in chat). `WEBHOOK_INBOUND_SECRET_NEXT` for rotation.
- NO Slack or in-app message per lead: `tests/lib/sales/sales-isolation.test.ts` (approved "Sales is secret" rule) forbids Sales code from notify/Slack, and the approved key-safety page says the same for webhooks. I first designed a Slack DM and dropped it. The team text alert stays a HighLevel workflow; DJ only changes its trigger (cutover step 7). Told DJ: this is his and Ben's call if they want the rule lifted.
- Safety built: secret checked before the body, header preferred, 32 KB cap, 60 leads/10 min and 300/day limits (429 + in-app note to admins), advisory locks so one contact makes one lead, nothing stored but the lead.
- NOT built (decision for DJ): encrypted inbox + retry cron + dead-letter list from the key-safety page. A crash answers 500 and HighLevel retries; Sentry records it.
- Verified: tsc 0, eslint 0, full vitest 170 files / 3359 pass, `build:ci` 0, `check:sales-secrecy` OK, plus a live run on the DEV database (11 checks: 5 simultaneous requests made 1 lead, two people from a new practice made 1 practice, all TEST rows deleted). Independent Opus security review: no auth bypass, no deadlock; 4 findings, 3 fixed (trailing-space secret, practice lock, no-id retry) and 1 kept on purpose (shared office email/phone = one contact, per spec 9.1; written in the guide). 5th commit `319e7d9` has the fixes.
- Environment note: this worktree has its own `npm ci` node_modules (the main folder's node_modules lacks `sanitize-html`, which master needs). Do not re-link it.
- Next (DJ): yes to push + PR, merge, then the guide steps 1 to 6 (make key, Vercel var, HighLevel workflow, test with `TEST ` contact, switch over, then final Pipedrive copy).

## State 2026-11-16 (shipped)

- PR #4 Pipedrive copy + automatic sync: **MERGED**, production deployed.
- PR #5 Bots screen for Muse: **MERGED**, production deployed (rebased on new master).
- PR #6 hotfix: **MERGED**, lowered sync cron to once a day and function limit to 60s because the app is on Vercel Hobby (not Pro as I guessed).

Still waiting on DJ in Vercel:
1. Add `PIPEDRIVE_API_TOKEN` for Production (lets the import screen read Pipedrive).
2. `SALES_PIPEDRIVE_SYNC_ENABLED=true` for the automatic sync (after practice run).
3. `SALES_BOTS_ENABLED=true` for bot keys to work at all.
4. Add the Vercel Firewall rule from docs/credentials.md before any real key.

Then in the app:
5. Team settings → turn Robert's Sales access on.
6. Bots screen → make Ben's Muse key and Robert's Muse key (each: Read only, their own deals, their pipelines, 90 days).

## State 2026-11-14 (overnight by Opus 4.7)

Two feature branches built and verified, NOT pushed, waiting on DJ's yes.

1. **Pipedrive sync and copy**, branch `sales/pipedrive-import` in worktree `C:\Users\EG PRO SHOP\Claude Code\pm-pipedrive-import`, HEAD `6563c12`.
   - Everything from the 11/12-13 build (manual copy tool, chunked and resumable, admin screen, verify report, cutover doc).
   - **NEW tonight:** automatic sync cron at `src/app/api/cron/sales-pipedrive-sync/route.ts`, runs three times a day once turned on with `SALES_PIPEDRIVE_SYNC_ENABLED=true` in Vercel. Off by default. Pauses the chunk when Pipedrive asks us to slow down; the next cron picks up. Stops on its own after the final lock. Import screen shows "Automatic sync is on/off" and "Last synced ...".
   - **NEW tonight:** fixed the 8 old failing tests. Full vitest: 3017 pass, 0 fail. Fix was a vitest alias for `next/server` (next-auth needs it under Vite) and a "sales" rule in `tests/lib/api-route-auth-guard.test.ts`.
   - **NEW tonight:** safety and backup audit for DJ at `docs/safety-and-backup-audit-2026-11-14.md`. Plain words. What is protected, what is weak, what could blow up, recommended order.
   - Verified: tsc, eslint, secrecy, build:ci clean; vitest 3017/3017.
   - Cutover plan: add token in Vercel -> practice run -> real run -> spot-check 5 deals with Ben -> turn on automatic sync -> HighLevel link (Plan 3B) -> final run + lock -> 2 weeks read-only -> cancel Pipedrive.

2. **Bots screen for Ben's Muse**, branch `sales/bots-screen` in worktree `C:\Users\EG PRO SHOP\Claude Code\pm-bots`, HEAD `7da2231`.
   - Admin-only screen at `/sales/settings/bots`. Big finding: on master NO Sales route accepted a bot key. Added one deny-by-default `requireSalesActor` to every Sales route; only 13 open handlers.
   - Safety: password re-check with 5-try lockout, master pause `SALES_BOTS_ENABLED=true`, 7/30/60/90-day expiry, 60/min + 2000/day + 5000 records read/day, own-deals default, pipeline limits, call log with 90-day trim, admin-only in-app alerts, auto-off after abuse, offboarding, restored keys must rotate, Sentry masking, security headers, `docs/credentials.md`.
   - Click-tested on dev DB (throwaway test admin since deleted): create, one-time key box, wrong password, rotate, off (key refused at once), delete confirm, 375px no overflow, real curl calls (read 200, write 403, wrong key 401).
   - No real key exists.

Both branches touch `prisma/schema.prisma`, `settings-view.tsx`, `backup.ts` — expect small conflicts on merge. Pipedrive first, then Bots.

## Waiting on DJ (checklist at start of 2026-11-14 session)

1. Yes to push both branches and open PRs for merge. See `project_pipedrive_import.md` and `project_bots_screen.md` memory for details.
2. DJ 2026-11-15: Robert gets Sales access, Robert gets his own Muse. Ask both Ben and Robert whether Muse connects by web address + key or MCP. Each person gets their own key, scoped to their own deals.
3. Check whether HighLevel or Slack shows the app inside an iframe. New security headers would blank that frame.
4. Which Vercel plan? Pro gives multiple crons and 300s functions (I assumed Pro for the sync build).
5. After merge: add `PIPEDRIVE_API_TOKEN` in Vercel, do a practice run, run the HighLevel 3-contact test.

## Admin Health page mockup (DJ to review)

Published as Artifact 2026-11-15: https://claude.ai/artifact/6qgn45hLs3ChnEy9u2ppKS
Source file: `scratch/admin-health-mockup.html` on the Pipedrive worktree, uncommitted.
Shape: 9 cards (backup, Pipedrive sync, HighLevel, bot keys, errors, scheduled checks, database, Google Workspace, team). Light and dark theme. Phone and desktop. Each card has a big headline number and 3-4 sub-stats. Links point at detail views that do not exist yet.
Addresses safety audit item #10 (no admin health page). Not yet approved for a real build.

## Client Delivery tracker mockup (DJ to review) — 2026-12-15

Robert asked (Dec 7 + Dec 14 emails) for a "Client Delivery" tracker with an
In-Home Week date and a 60-day auto-task. Scope doc:
`docs/superpowers/plans/2026-12-15-client-delivery-tracker-scope.md` — key
finding: the Client Delivery pipeline has existed in the live database since
2026-11-04 (seed ran fine), but the board/list/panel UI for DELIVERY-kind
pipelines was deliberately never built (`BOARD_PIPELINE_KINDS` in
`src/lib/sales/board.ts` only lists SALES/CONSULTING — documented as
"Phase 2" in the original Nov 5 board plan). So Robert's "it's missing" is
really "the screen for it was never built," not a bug to flip on. Separately,
Robert's TeamMember.canUseSales is still false — same item already sitting
unresolved on line 35 above since 2026-11-16 ("Team settings → turn Robert's
Sales access on"). That alone also explains why he can't open Garg/Somerset.

DJ reviewed the first mockup on a call and asked for 3 layout variations, plus
a double-check against Robert's exact Dec 8 spec quote before presenting. That
re-read found a missed 4th state (a card with NO date on record at all gets
its own "flagged" badge, separate from the 60-day countdown) and a cadence
detail (the check is weekly, every Monday — not daily, as this doc first
assumed). Fixed in all three before publishing. Also found + fixed 2 real
mobile bugs while click-testing (an invisible date input, a clipped client
name on Layout B's narrow rows).

Three artifacts published 2026-12-15, same dummy data/fields/4 states, only
the board layout differs:
- Layout A — Pipeline stages (columns by production stage, like the existing Deals board): https://claude.ai/artifact/CuUKwfLAvLn7un8hAvUTqk
- Layout B — Priority list (one vertical list grouped by urgency, built for a fast weekly scan): https://claude.ai/artifact/LXforCrpAmMmDSUnPpD6YM
- Layout C — Urgency board (same card-board feel as A, columns by urgency instead of stage): https://claude.ai/artifact/73V7WDX6KRUF43p5Xa7LuT

Source files: `scratch/client-delivery-mockup/layout-{a,b,c}-*.html`, uncommitted.
Real sidebar/topbar/breadcrumb chrome in all three, In-Home Week field, all 4
trigger badges (booked / 60-days-out / overdue / no-date-flagged), working
detail panel with a live book-a-mailing demo button. Desktop + 375px mobile,
click-tested in all three. Light theme only (app has no theme toggle yet).

Note: a 2026-11-19 note above still says this build is "SECRET FROM ROBERT" —
that's stale. Robert is already emailing about this module by name, so the
secrecy phase is clearly over; flagging in case anyone acts on that old line.

### Built for real — 2026-12-15 (DJ picked Layout C, Urgency board, on the call)

DJ also decided the open question from the scope doc: a client lands in
Client Delivery by **hybrid** — automatically the moment its Sales/Consulting
deal is marked Won, or by hand ("+ Add to Client Delivery") for a client with
no deal on record. Both paths refuse a second card for the same organization
or person (one card per client, per spec).

What shipped (uncommitted, on `sales/plan-3a-leads-contacts`):
- `src/lib/sales/client-delivery.ts` — the urgency bucket (flagged/overdue/
  within-60/on-track), the board loader, the manual add, the auto-add-on-Won,
  and the weekly check.
- New page `/sales/client-delivery` + `src/components/sales/client-delivery-view.tsx`
  (real Tailwind/brand tokens, not the mockup's hand-copied CSS). Nav entry
  added right after Deals.
- `src/lib/sales/stage-moves.ts` — marking a Sales/Consulting deal Won now
  also starts its Client Delivery card (unless one's already open).
- `src/lib/sales/deals.ts` — editing In-Home Week now closes the open
  "Build the next mailing plan" check (booking a mailing resets the clock,
  per spec); the cron is what creates the next one.
- New weekly cron `/api/cron/client-delivery-check`, Mondays 12:30pm UTC
  (`vercel.json`), DMs the deal owner when it creates a task.
- New `In-Home Week` DATE field on the Client Delivery pipeline
  (`seed-data.ts`) — needs `scripts/seed-sales.ts` run once after this
  deploys, same as any new seed field.
- New `CLIENT_DELIVERY_DUE` notification type (migration included) + wired
  into the 3 notification-config files that needed it.
- Default owner for an auto-added card: Robert, **once his Sales access is
  turned on** (`canUseSales`) — until then it falls back to the won deal's
  own owner, so this is one more reason to flip that toggle (Team settings),
  not just so he can see the board.

Verification: 2020 tests pass (new file `tests/lib/sales/client-delivery.test.ts`
+ a render test for the new page + extended `deal-fields.test.ts`/
`stage-moves.test.ts`/`seed.test.ts`/`nav.test.ts`), `tsc --noEmit` clean,
`eslint` clean, `next build` (CI mode, no migration) compiles clean. **Not
click-tested live in a browser** — creating a throwaway login to do that was
correctly blocked as an account-creation action needing DJ's own okay; say
the word and I'll do it next, or DJ can click through it himself once deployed.

Nothing pushed or committed. Next deploy's `prisma migrate deploy` applies the
one new migration (adds `CLIENT_DELIVERY_DUE` to the notification enum)
automatically, same as every other schema change.

## Still to build (ordered)

- **HighLevel link (Plan 3B)**: webhook that replaces Pipedrive's lead feed and text alert. Needs a new secret key and DJ's explicit yes. DJ creates it in Vercel.
- **Gmail inside the app**: approved as next after Sales launch.
- **Google Drive off-site backup with tested restore** (from the safety audit).
- **Admin health page** (needs mockup first per standing rule).
- **Scheduled regular checks + monthly plain-words safety report**.
- **Exit export to Drive in open formats** (data readable without the app).

## In progress: Sales Command (Pipedrive replacement), TOP PRIORITY, SECRET FROM ROBERT

- Brief + spec: `Sales Module Handoff/` (START-HERE.md, sales-module-spec.md).
  DJ's decisions are in memory `project_sales_platform.md`.
- Mockup APPROVED by DJ 2026-11-05: `scratch/sales-mockup/sales-command-mockup.html`
  (deep links `#s=deals|leads|bots|...&clean=1` for screenshots).
- Visual user guide (picture-first, real screenshots of the mockup):
  `scratch/sales-mockup/sales-guide.html` (+ `guide-img/`), single-file copy
  `sales-guide-standalone.html`, private artifact
  https://claude.ai/artifact/VjWky8ASX2BXnHFsTRDdkj. Later: turn it into an
  in-app Sales help page with real app screenshots once Plan 2 screens exist.
- Feature gaps vs Pipedrive/HubSpot/Close (Top 8 for Plans 2-4):
  `scratch/sales-mockup/feature-gaps.md`.
- Plan 1 (foundation, backend only) BUILT on branch `sales/plan-1-foundation`
  (20 commits, NOT pushed, NOT merged; all checks green, 266 tests): plan
  `docs/superpowers/plans/2026-11-05-sales-plan-1-foundation.md`, ledger with
  every ruling `docs/superpowers/plans/2026-11-05-sales-plan-1-ledger.md`.
  Includes the backup fix (all 61 tables now backed up + guard test), Sales
  switch on Team, 15 new tables + 7 migrations (dev DB only), seed
  (5 pipelines / 33 stages / 11 fields), rules, locked history log, bot keys
  with roles/limits/off switch, lead round-robin settings.
- Pushing = 7 migrations run on production (empty hidden tables). Ask DJ first.
- 2026-11-05 night: master (with PR #1) merged into the Plan 1 branch (d17931b);
  the old duplicate PR #1 edits are parked in `git stash@{0}` (identical to
  master, safe to drop later).
- Plan 2 (deals board + deal panel) BUILT 2026-11-05 on branch
  `sales/plan-2-board` by workflow run `wf_f177ae20-5d2` (11 code commits plus
  2 plan-doc commits on top of d17931b; NOT pushed, NOT merged). Plan
  `docs/superpowers/plans/2026-11-05-sales-plan-2-board.md`; ledger, briefs and
  per-task reports in `.superpowers/sdd/2026-11-05-sales-plan-2-board/`.
  Finish gate (Task 10, no browser): tsc clean except untracked `scratch/`,
  eslint clean, 715 tests pass, `npm run build:ci` passes (it only fails while
  untracked `scratch/` is in the type-check, so build with it moved aside),
  `prisma migrate diff` against dev is empty, no forbidden file in any commit,
  no notify/slack anywhere in Sales code.
  Includes: Deals board + list (mouse drag, keyboard drag, long-press menu,
  Won/Lost drop zones with Undo, filters, Everyone/Just me, remembered view,
  rotting pill), slide-in deal panel (details, custom fields, composer, next
  steps, notes, history, territory hold), Activities page with the next-step
  prompt, shortcuts (`/ n e t Esc ?`), server-enforced stage rules (proposal
  value, lost reason, No Show), daily No Show cron, Origin check on every Sales
  route, delete-member refusal toast. One migration
  (`20261106000001_sales_board`, columns only, dev DB only; pushing runs it on
  production, so ask DJ first).
- 2026-11-05 ~10:25: final whole-branch review + final fix done (b7c7896, 792
  tests, clean-worktree build:ci passes). Controller CLICK-THROUGH DONE ~11:30
  (dev server, temp QA users `qa-admin/qa-rep/qa-nosales@sales-qa.test` on the
  DEV DB, creds in the session scratchpad, keys blanked in a temporary
  `.env.development.local`): almost everything passed (see ledger). Found on
  phones: a hidden screen-reader label in deal cards widens the page, so the
  deal panel and Add deal are cut off on phones (fix: `relative` on the board
  scroller, verified by hand), and the pipeline picker shrinks to an empty box.
  Plus 7 small items. All listed in
  `.superpowers/sdd/2026-11-05-sales-plan-2-board/cleanup-brief.md`.
- DONE: cleanup workflow `wf_93e03b75-bfa` (groups A and B, 3 lenses, verify,
  final fix, gate). HEAD 601caa9: 849/849 tests, eslint clean, clean-worktree
  build:ci OK, `check:sales-secrecy` OK. F3 (Esc keeps a composer draft) was
  checked live in Chrome and holds; do not "fix" it again.
- DONE: the 13 Minor notes M1-M14 (workflow `wf_a33f44ce-807`, commits
  601caa9..6a35915, 879 tests, both groups reviewer-approved; stopped on
  purpose before its gate). Live-checked M1, M5, M11, M12.
- DONE: tidy-up K1-K4 (`controller-tidy-brief.md`; workflow `wf_36504a03-0db`,
  commits 6a35915..1090ed0). PLAN 2 FINISHED at HEAD 1090ed0 (2026-11-05
  ~19:15): 1017/1017 tests, eslint clean, tsc only the 4 known `scratch/`
  errors, clean-worktree build:ci OK, `check:sales-secrecy` OK. Live-checked
  in headless Chrome: K1, K2, M8 ("Moved back to X (undo)"), Esc keeps drafts.
  Deck screenshots still match (no shown screen changed in dark mode).
- Parked for Plan 3, first item (ruling P2-R14): two light-mode 4.32:1 spots on
  the accent fill (Add deal popup detail line while highlighted,
  `new-deal-dialog.tsx` ~395; column header text while a card is dragged over
  it, `deals-board.tsx` ~327); retitle `tests/lib/sales/name-examples-scan.test.ts`.
- CLEANED UP: dev preview stopped, `.env.development.local` deleted, QA users
  and the 15 sample deals deleted from the DEV DB (their locked history rows
  stay), `scratch/qa-sales-users.ts` and the saved test passwords deleted.
- 2026-11-07: DJ said "just start and let's finish it". RULE: no new API key
  of any kind until a fresh security + API audit has run and key-safety
  procedures are written. So Plan 3 is split: PLAN 3A (no keys: Leads Inbox +
  convert, Contacts edit/merge, deal Files, Sales dashboard, Sales settings) on
  branch `sales/plan-3a-leads-contacts` (from 1090ed0), then PLAN 3B (audit +
  procedures, then Bots tab, bot API, HighLevel webhook), then Plan 4
  (Pipedrive copy + launch). Research workflow `wf_ad4ca4ad-7ba` writes maps to
  `.superpowers/sdd/2026-11-07-sales-plan-3a-leads-contacts/research/`.
  Told DJ: delete VIKTOR_API_KEY + ANTHROPIC_API_KEY in Vercel (unused on
  origin/master) and delete AGENT_API_TOKEN instead of making a new one.
  Research done (spec/backend/ui/mockup/rulings maps + critic); controller
  rulings in `research/controller-rulings-3a.md` (R1-R30 + amendments A1-A11;
  key ones: files upload through the app, 4 MB, private store, no client
  tokens until 3B; convert needs person OR org; merge admin-only).
  DONE: plan `docs/superpowers/plans/2026-11-07-sales-plan-3a-leads-contacts.md`
  (28 tasks, 3-lens reviewed + fixed, committed 94c1852) and Mockup v2
  `scratch/sales-mockup/sales-command-mockup-v2.html` (reviewed + fixed),
  published as version 2 of the preview artifact (link below).
  DONE 2026-11-10: ALL 28 TASKS of Plan 3A complete. Branch
  `sales/plan-3a-leads-contacts` has 104 commits over master, HEAD 33784b3.
  1980 tests pass, tsc clean, eslint clean, build:ci clean (ran in a fresh
  scratchpad worktree), secrecy scan clean, migrate diff empty, EXPLAIN on
  every indexed query uses its index.
  ONLY left for DJ (Task 28 steps 7-8): browser click-through at 375/768/1280
  light+dark, and visual check as Robert O. that no Sales UI leaks. Full
  checklist in `.superpowers/sdd/2026-11-07-sales-plan-3a-leads-contacts/task-28-report.md`.
  Branch not merged, not pushed; waiting on DJ's OK (pushing runs migrations
  on production). Ledger
  `.superpowers/sdd/2026-11-07-sales-plan-3a-leads-contacts/progress.md` says
  which tasks are complete). DONE: read-only security audit for 3B
  (output in `.superpowers/sdd/2026-11-07-sales-plan-3b-security/`). Security
  fixes on branch `security/fixes-2026-11-07` in worktree
  `C:/Users/EG PRO SHOP/Claude Code/pm-security-fixes`: round 1 DONE (8 commits
  15ff780..6571e34: XSS clean, login lockout, image resizer, HL debug log; 198
  tests, build OK). Round 2 RUNNING (workflow `wf_73b74829-ba3`: task/archive
  access leaks, Slack redirect, Sentry scrub, bearer checks, API guard test,
  key versioning). Log: `fixes-log.md` there. Never push without DJ's OK.
  DJ APPROVED (2026-11-07 ~19:45): Mockup v2 (Task 16 done; UI Tasks 17-27
  start after Task 15), the key-safety procedures, and publishing the
  security fixes once done. DJ asked for help with his provider steps
  (sent clear step list). Open: once DJ confirms he has done those steps,
  publish `security/fixes-2026-11-07` (22 commits, 651 tests pass, build
  OK; not merged, not pushed; branch has 11defd0 as HEAD after round 3).
  NEW REQUEST FROM ROBERT (2026-11-08 04:0x): pull EVERY piece of call
  data from HighLevel into the app (recordings included) so Muse bot can
  read it through the app. Plan written:
  `docs/superpowers/plans/2026-11-08-highlevel-calls-and-bot-permissions.md`
  (15 tasks, ~2-3 sessions). Has 5 open decisions for DJ at the top
  (recording storage, UI location, bot UI location, Muse scopes, poll vs
  webhook). Blocked on: security/fixes-2026-11-07 must merge first, and
  DJ answers the 5 decisions. Robert still doesn't know about Sales;
  plan keeps the two apart.
  Nov 8 preview for Ben: artifact JKnnYkn4JuBCUfKBVS7PBr version 3
  (added a green "Build update (Nov 8)" banner at the top).
- Clickable design preview for Ben (private artifact, the approved mockup):
  https://claude.ai/artifact/JKnnYkn4JuBCUfKBVS7PBr (it shows Robert as a sales
  user: share with Ben only).
- Deck for DJ's meeting with Ben (2026-11-05): private artifact
  https://claude.ai/artifact/6nQdm2eUZv7LTJgNRSszhw (9 slides, real
  screenshots from the dev server; sources in `scratch/ben-deck/`, never
  commit). Sample deals (mockup's 13 Direct Mail practices + "Elm Ridge
  Dental" lost) were added through the API as the QA users and are now
  deleted (the deck keeps its pictures). Screenshot script (needs new QA users
  and a creds file to run again):
  `<session scratchpad>/ben-shots.mjs <out> <credsFile> seed|shots`.
- Note: the topbar Sign out button asks `window.confirm`; the automated browser
  declines it, so sign out in tests via POST /api/auth/signout. Not a bug.
- SECRECY GAP on `/team`: FIXED in fix round 1 (commit 55eb22c). The Team member
  form dialog (names Sales) was a static import of `/team`, so its chunk went to
  everyone who opens the page. `src/components/team/team-member-form-dialog-lazy.tsx`
  now loads it with React.lazy + Suspense (shows the trigger button while the
  chunk loads), rendered only inside the admin Members tab. After a build,
  `npm run check:sales-secrecy` reports 0 for all 54 non-Sales pages. Guards:
  `tests/lib/sales/team-secrecy.test.ts` (in npm test) and the build scan
  `scripts/check-sales-secrecy.ts` (run after every build that touches shared
  client code). Clicked 2026-11-05: "New team member" opens the dialog with the
  Sales switch (first click while the chunk loads did nothing; cleanup item F6).
- Small race gaps left open on purpose (rare, never leak data): deal PATCH vs a
  move in the same instant (`deals.ts` line ~303 is not a guarded write), two
  admins deleting one deal at once (two `archived` rows), scheduling an
  activity while the owner changes. Fix pattern: `updateMany` with the read
  values in the `where`, then retry or 409, as in `stage-moves.ts`.
- Plan 3 picks up: Leads Inbox (with the auto first activity for form leads),
  Contacts (organizations and people: edit, merge duplicates), the File tab, the
  Sales dashboard with forecasts (lost stages count 0%), Sales settings
  (including Ruling 24: explain a refused settings save when the saved single
  person lost access, and per-stage rotting days, now fixed at 14), the
  HighLevel calls/texts box, the bots screen. Later (feature-gaps): insights,
  CSV export, bulk edit. Slack alerts stay off while Sales is secret.
- Security audit session's work (remove Ask Viktor + AI meeting summary) is
  PR #1 on branch `remove-ai-credit-features`, waiting for DJ. Its duplicate
  uncommitted edits still sit in this working tree; never commit them here.
- Nothing posted anywhere Robert could see.

## In progress — Issues List & Rocks (Andrea's EOS request, DJ's Q4 Week-1 item)

- **Built, verified locally, and pushed 2026-10-06 on the user's "push it"**
  (after they viewed it on the dev copy). Needs to be live before the next
  Monday leadership meeting (~2026-10-12, 10:30am ET) — confirm the deploy
  and the production migration succeeded.
- Approved design: mockup Option A (`scratch/eos-mockup/issues-rocks-mockup.html`)
  plus four extras the user said yes to: Problem vs "Just watching" tag,
  "Turn into task" defaulting to one week out, Monday-morning Slack reminder to
  Rock owners (`/api/cron/rock-checkin`, `0 12 * * 1`), and an off-track post to
  the internal channel.
- New migration `20261006000000_add_issues_and_rocks` (Issue,
  IssueRecommendation, Rock, `TeamMember.canUseLeadership`, `ROCK_CHECKIN`
  notification type). **Applied to the dev branch only** — pushing applies it
  to production via the build script.
- **After deploy, an admin must tick "Issues List & Rocks" (Team → member →
  Leadership) for each non-admin who should see it** — new permissions
  default off. Rock owners can only be picked from people with that access.
- Deliberately deferred: the guided Meeting screen, People Headlines,
  Scorecard, quarter rollover, deleting a recommendation, a restore UI for
  removed issues/Rocks (they're soft-archived via `archivedAt`, recoverable in
  the DB).
- Also fixed along the way: `endOfDay()` in `src/lib/utils.ts` was landing on
  the NEXT day's 00:00:00.998 (milliseconds dropped in `tzLeadMs`).
- The task due-date-off-by-one bug spotted during this work was fixed
  straight after — see its own section below.
- Local testing ran with Slack blanked out (a temporary
  `.env.development.local`, since deleted), so the Monday reminder and the
  off-track post were never seen in real Slack — check them after deploy. Test
  accounts and data were removed from the dev DB.

## Templates grouped under one sidebar menu — pushed 2026-11-04

- User asked to put all the template links in one place. Mockup option A was
  approved: a collapsible "Templates" item in the left sidebar with Project /
  Direct Mail / Order underneath (`src/components/layout/sidebar.tsx`,
  `TEMPLATE_LINKS`). Each sub-link still needs its own capability, so an
  orders-only user sees just Templates → Order. Opening any template page
  auto-expands the group. The template pages themselves are unchanged.

## "Bi-Monthly" now repeats every 2 weeks — LIVE 2026-11-04

- Ashley reported (email, 2026-10-15) that completing a Bi-Monthly task made
  the next one 2 months out. Confirmed in the live app's task history: her two
  "November Social Media" tasks (Journey Smiles, Shelby Dental Care Center) due
  Oct 28 came back as Dec 28; she moved both to Nov 11 herself within a minute.
- The team means every 2 WEEKS. `computeNextDeadline` now adds 14 days, and
  the option is relabeled "Recurring Every 2 Weeks". The enum keeps the name
  `RECURRING_BIMONTHLY` (no migration). Counting still starts from the old due
  date, which matches what Ashley did by hand.
- All 10 Bi-Monthly tasks in production were Ashley's, so nobody relied on the
  2-month meaning. 8 are still due Oct 28, so they hit the bug if completed
  before this deploys.
- **Vercel silently skipped the first deploy.** `34b5124` reached GitHub and
  passed CI on 2026-10-17, but Vercel never created a deployment, so production
  ran the old code until 2026-11-04 (Ashley re-dated ~12 tasks by hand in the
  meantime). An empty commit (`7a67477`) re-triggered it. **After every push,
  confirm the change is actually visible in the live app** — a green push is
  not a deploy.
- **After deploy: send Ashley the reply** (drafted in chat, held until the fix
  is live). No production data was touched.

## Issues page redesigned as Planning-style cards — pushed 2026-10-06 (`8e6d9a0`)

- The user asked for the Issues page to work like a client's **Planning**
  section: "in the card you can put things and recommendations." They picked
  **Option A** from the in-app mockups
  (`scratch/eos-mockup/issue-cards-mockup.html`,
  `scratch/eos-mockup/issue-cards-in-app.html`): cards that **open in place**,
  holding the detail, the recommendations and every action, with a
  Planning-style **inline add form** instead of a dialog.
- New: `src/components/leadership/issue-card.tsx` (the whole card) and
  `src/components/leadership/new-issue-form.tsx`. `issues-board.tsx` rewritten
  from a table to a card list. **Deleted:** `issue-detail-panel.tsx` and
  `add-issue-dialog.tsx` (the side panel and the add dialog they replace).
- More than one card can be open at once; the Top-3 #1 issue starts open, and
  an `?issueId=` deep link opens that one instead. Recommendations now load
  with the list (`src/app/(app)/issues/page.tsx`) because the cards expand in
  place rather than fetching on open.
- **Everything was clicked live** on the dev copy with Slack blanked: expand,
  add recommendation, mark as decision, title edit, type toggle, description
  save-on-blur, inline add, Turn into task, Make it a Rock, Mark solved, all
  five filter chips, and 375px mobile. All four checks pass.
- Open question the user hasn't answered: whether Issues should also get a
  Planning-style **folder sidebar**, or stay one list.

## Task due dates were a day early — fixed and pushed 2026-10-06 (`f24a668`)

- **The rule now, in one line:** a deadline is a calendar DATE, stored as the
  last millisecond of that day in `America/New_York`. Always write one with
  `deadlineFromDateInput()` and read it back into a date input with
  `dateInputValue()` — both in `src/lib/utils.ts`, which is where the
  convention is documented.
- **Never** read a deadline back with `.toISOString().slice(0, 10)` again.
  That was the original bug's other half: end-of-day locally is the NEXT day
  in UTC, so a UTC slice silently re-introduces the off-by-one.
- What was wrong: the date picker stored UTC midnight, every display renders
  in ET, so `2026-10-12T00:00:00Z` showed as 10/11 — and the overdue check
  fired at 8pm the evening BEFORE the task was due.
- Migration `20261006120000_fix_deadline_timezone` backfills `Task` and
  `ArchivedTask`, matching only rows at exact UTC midnight (the picker was the
  only thing that produced those) so computed deadlines are left alone. It is
  idempotent. Applied to dev; production got it on the `f24a668` deploy —
  confirm it ran.
- Also moved onto the convention: recurring-task advance (which additionally
  used `setDate`/`setMonth`, so it had been doing calendar math in the
  SERVER's timezone — different results locally vs. on Vercel), direct-mail
  template tasks, and the `Due between` filters on both `/tasks` and
  `/my-tasks` (whose `from` end would otherwise have started matching the
  previous day).
- `tests/lib/dates.test.ts` locks all of this in, including DST crossings.
- Known remaining inconsistencies, deliberately NOT touched: `/my-tasks`
  duplicates the filter logic in `src/lib/task-filter-where.ts` instead of
  calling it (and is missing its `TODAY` branch); campaign `mailDate` and the
  meeting-note/share-link date inputs still use the UTC-slice pattern for
  their own (non-deadline) fields.

## Waiting on the user (do these first when picking this back up)

- **Nothing blocking right now.** Both migrations reached production on
  2026-08-18 and all of Ask Viktor + the templates redesign is live (see
  "Recently shipped"). The remaining items below are older and unchanged.

- **Click "Create channel" for Journey Smiles and LandMark Dental** in the live
  app: Settings → Notifications → Connections → CLIENT CHANNELS. Shipped in
  commit `b015eac` and now deployed (three commits have shipped since). These
  are the two real clients (plus "Ben Shaver- Test 7/26", a test client, which
  can be ignored) that predate the Slack wiring, so `ensureClientChannel` never
  fired for them.
  - **The button's render is verified; the actual create click is NOT yet
    exercised end-to-end.** Deliberately not clicked locally: local `.env`
    points at the *dev* Neon branch but `SLACK_BOT_TOKEN` points at the *real*
    Slack workspace, so clicking here would create the real channel and store
    its id in the dev database — leaving production still showing "Not created
    yet" and then failing with `name_taken` on the real click. If the
    production click errors, the message appears inline under the row.
- **Archive the 5 test Slack channels** (workspace-visible, so the user's call):
  `client-test-client---dj`, `client-test-client-bug-fix`,
  `client-test-dental-client`, `client-zztest-slack-channel-verify`,
  `client-ben-shaver--test-726`. Note `Test Dental Client` is still an Active
  *client* in production, so confirm before treating it as disposable. Faster
  for the user to do in Slack directly — the bot token lacks `channels:read`
  and `groups:read`, so channel ids can't be looked up by name from code.
- **The `/team` production Sentry error** (`JAVASCRIPT-NEXTJS-2`, 2026-08-12,
  `venture-practices.sentry.io/issues/7668169804`) — the message is redacted by
  Next.js in production builds and the Sentry dashboard needs a login. Paste
  the details from the dashboard to unblock. May already be fixed by the ~15
  commits since.

## Decided this session (don't re-litigate)

- **The Slack notification card format is settled** (commit `ed39355`, arrived
  at over four rounds of the user reviewing ~20 real cards in Slack). Four
  non-negotiables, each traceable to a specific complaint:
  1. A **kicker** tag above the headline (`Task · Status changed`) — the user
     saw `🚨 You're up next` and couldn't tell what kind of event it was.
  2. **Every value carries a label** — Description / Client / Status /
     Deadline, never a bare line. Their words: "as if they are looking in the
     task."
  3. The **subject line is labeled too** (`*Campaign:* September Mailer`),
     defaulting to `What:` when the entity type isn't known (channel posts).
     A bare name with nothing naming it was the specific thing they flagged.
  4. **A divider at the top AND bottom** of every card, so each notification
     reads as a sealed box. Slack cannot draw a line *between* two messages
     (each is its own `chat.postMessage`), so bookending each card is the
     closest real equivalent — this was explained and accepted, not a
     workaround to revisit.
  - Also rejected along the way: literal `====Header====` text (the user's
    first suggestion, then "not exactly like that but I think you get the
    point") — the divider blocks are the cleaner Slack-native version.
- **Slack channel naming stays as-is** (`client-journey-smiles` etc.). Slack
  forbids capital letters in channel names — that's a platform rule, not an app
  choice, so matching the app's capitalization is impossible in the name
  itself. Keeping the `client-` prefix keeps all 16 existing channels
  consistent; no renaming.
- **Per-client Slack channels stay private** (`is_private: true`) by design, so
  channel visibility mirrors the app's own per-client permission model. The
  padlock icon is intentional. Making them public would let the whole workspace
  read any client's activity.

## Paused mid-build

- **HighLevel call tracking for HIPAA dental clients — set aside 2026-11-04
  for the Sales system.** Robert hand-counts call stats (duration,
  answered/missed, tracking number dialed, first-time vs repeat) because HIPAA
  sub-accounts block the Conversations API (calls live there; no public
  calls/reports endpoint). The existing Calls tab doesn't capture those fields
  even for non-HIPAA clients. Agreed plan, nothing built: (1) a webhook
  receiver in the app (`ClientHighLevelConnection.webhookSecret` is reserved
  for it) that logs whatever arrives; (2) OUR team (not Robert) builds one
  inbound-call workflow → webhook in Belmont Pediatric Dentistry's HighLevel,
  sending metadata only, never the caller's phone number (that's PHI); (3) two
  test calls from a team member's own phone. Unknowns the test answers:
  whether HIPAA mode allows outbound workflow webhooks, and whether the call
  trigger exposes the tracking number. Live API probe of Belmont was never run
  (its token is only in the production DB; needs the user's OK to read it).

- **Email sending (Resend) — set aside by the user 2026-08-15, mid-discussion,
  before any decision was made.** Two files are written and sitting
  **uncommitted and inert** in the working tree; nothing in the app calls
  either, so leaving them costs nothing:
  - `src/lib/email.ts` — `sendEmail()` via plain `fetch` to Resend's HTTP API
    (no SDK, mirroring how `src/lib/slack.ts` works), plus `isEmailConfigured()`
    and `renderEmailShell()`. Never throws; guards on `RESEND_API_KEY` +
    `EMAIL_FROM`.
  - `src/app/api/me/notification-preferences/test-email/route.ts` — a
    self-only wiring test (sends to the caller's own address, deliberately not
    a compose box / open relay).
  - **The undecided fork**, when this is picked back up — the user was asked and
    dismissed the question, so nothing is settled: **(A)** the app sends
    automatically on triggers, an email counterpart to the existing Slack
    notifications, vs **(B)** a compose box on each client's page that a person
    types into. Not exclusive; A is the bigger build and the bigger win.
  - **Real external blocker either way:** until `venturepractices.com` is
    verified with Resend via DNS records, Resend rejects sends to any address
    other than the account owner's own. That is provider-side anti-spoofing —
    there is no way to code around it, and the user has not verified it yet.
  - **Do NOT sweep these two files into an unrelated commit.** They were
    deliberately held back from `31f14e1`.

- **Rich Calls tab (HighLevel)** — Slices A–E, explicitly paused by the user.
  - Slice A (capture call-specific fields from the HighLevel payload) is
    blocked on pulling one real `[HL-DEBUG] full raw Call/Voicemail message:`
    log line from Vercel Runtime Logs, to confirm HighLevel's actual field
    shapes before building the schema/normalizer against them.
  - Slices B (tracking-number attribution), C (recording/voicemail playback
    proxy route), D (contact-level utm/campaign attribution), E (rich Calls
    UI + filters) all sit behind Slice A.

## Known rough edges (worth fixing, nobody's blocked)

- **`DropdownMenuLabel` throws unless wrapped in a Group — and the whole four-
  check gate misses it.** It wraps Base UI's `Menu.GroupLabel`, whose
  `useMenuGroupRootContext()` **throws unconditionally** when there's no
  `<Menu.Group>`/`<Menu.RadioGroup>` ancestor (see
  `node_modules/@base-ui/react/menu/group/MenuGroupContext.js`). Used bare in
  `workflow-template-card.tsx`, it shipped to production and crashed the page
  to the error boundary the instant anyone clicked ⋮.
  - **Why every check passed anyway:** the throw is render-time, inside a
    portal that only mounts on click. `tsc`, `lint`, `npm test`, and
    `build:ci` all pass. Loading the page in a browser passes too. **Only
    actually clicking the control catches it.**
  - **The lesson, generalized:** after adding any interactive control
    (dropdown, popover, dialog, menu), click it in the browser before calling
    the work verified. Rendering the page that contains it is not enough.
    This cost two failed production deploys and ~30 minutes of the user
    re-testing before the real cause was found.
  - **Fix used:** a plain `<div className="px-1.5 py-1 text-xs font-medium
    text-muted-foreground">` — the exact classes `DropdownMenuLabel` would
    have applied, no context requirement, cannot throw. If a real grouped
    label is ever wanted, wrap the items in `DropdownMenuGroup` (already
    exported, currently unused anywhere).
  - Related, same file, found while diagnosing: `DropdownMenuTrigger` should
    be **self-closing** with the icon *inside* the `render={<Button/>}`, not
    passed as children alongside a `render` prop. Both working call sites
    (`member-filter.tsx`, `column-visibility-menu.tsx`) do it the self-closing
    way; copy one of them rather than writing a trigger from scratch.

- **Nothing in this workflow checks CI after a push, so a red build can sit
  unnoticed for days.** That's exactly what happened: CI broke at `3972fe6`
  and stayed broken through `b015eac` and `ed39355` (2 days, 3 failures) with
  no one noticing, because the only signal is a GitHub email to the user's
  inbox — which this session only read when the user forwarded a screenshot of
  it. Two things make this easy to miss:
  - **`gh` (the GitHub CLI) is now installed** — v2.97.0 via
    `winget install --id GitHub.cli`, on the machine PATH, so any new terminal
    finds it. **Authentication is still pending and only the user can do it**
    (logging in / authorizing OAuth is off-limits for me): they run
    `gh auth login --hostname github.com --git-protocol https --web` once, in
    their own interactive terminal. `git push` works via Git Credential
    Manager, but gh does NOT read those stored credentials, so git working is
    not evidence that gh will.
  - Once authenticated, the post-push check is
    `gh run list --limit 3` (add `gh run view --log-failed` on a red run to
    read the actual error instead of guessing). **Do this after every push.**
  - Fallback that needs no auth: search Gmail for
    `from:notifications@github.com subject:"Run failed"` — absence of a new
    email means it passed (GitHub only emails on failure). This is what was
    used on 8/15 to confirm `a3cc6a7` went green.
  - **Local `npm run build` ≠ CI.** CI also runs `npm run lint`, which is a
    *blocking* gate as of `7c4f6b2`. Running only `tsc` + `build` locally (the
    long-standing habit in this project) will miss lint errors every time.
    Run all four — `tsc --noEmit`, `npm run lint`, `npm run build:ci`,
    `npm test` — before calling a change verified.
- **Two testing gotchas in the in-app browser**, both of which looked like real
  bugs before being chased down: a synthetic `new Event('blur')` does **not**
  fire React's `onBlur` (React listens to `focusout`), so save-on-blur has to be
  tested with a real click + Tab; and `window.confirm()` is suppressed and
  always returns false, so anything gated behind a confirm (Sign out, for one)
  silently does nothing until `window.confirm = () => true` is set first.
- **`react-hooks/refs` bans the `useRef` "previous props" trick.** Re-seeding a
  local draft when a prop changes must use the `useState` form
  (`const [seen, setSeen] = useState(prop); if (seen !== prop) { setSeen(prop); ... }`)
  — reading or writing `ref.current` during render is a *blocking* lint error,
  so it passes `tsc` and fails CI.
- **`npm run build` runs out of memory on this machine** — needs
  `NODE_OPTIONS="--max-old-space-size=6144"`, which is NOT baked into
  `package.json`'s build script or `vercel.json`. Every build has to type it by
  hand, and if Vercel's container ever hits the same ceiling a deploy could
  fail even though it built fine locally. Worth fixing for real.
- **The dev server caches the Prisma client at import time.** After any schema
  change + `prisma generate`, the running `next dev` still throws
  `PrismaClientValidationError: Unknown field 'X' for select statement`. Fix is
  restarting the dev server, not changing code. This has bitten the project
  repeatedly and has fired to Sentry as a false alarm more than once — it's now
  encoded as a known false alarm in the Sentry auto-fix routine.

## Parked ideas (not started, no commitment)

- **Viktor AI Slack VA** (viktor.com) — Ben's idea, a conversational Slack
  bot that pulls data from this app and reports back in-channel. Blocked on
  Ben answering whether its service account may see HighLevel
  conversation/call content (a materially bigger exposure than task/notes
  data). A task/notes-only version could be built without that answer, but
  hasn't been started.
- From the 2026-07-13 team meeting, still just ideas: Fathom auto-attach to
  meeting notes, onboarding task templates.

## Standing user instructions (apply every session, not just once)

- Always prototype UI in a throwaway HTML mockup and get it approved before
  writing real UI code — even for "just build this" requests.
- Explain technical things in plain English with non-technical analogies —
  standing rule, not case-by-case.
- Check in with the user before starting a large multi-file effort, so they
  can `/compact` first if they want to.
- **Never log in on the user's behalf** or enter a password into any field,
  even when asked directly. Verify no-login surfaces with a throwaway
  `/review-*` route instead (`src/proxy.ts`'s matcher excludes any path
  starting with `review`) — and always delete it before committing.
  - Anything named `_scratch_*` is now gitignored (commit `0402d4f`), so a
    forgotten throwaway can't land in a commit. Still delete them — the ignore
    is a safety net, not a licence to leave clutter on disk.
- **Verifying Slack work means actually posting to Slack.** The established
  pattern: a throwaway `scripts/_scratch_*.ts` (must start with
  `import "dotenv/config";` — the known tsx gotcha here) that posts real cards
  to the user's own DM (`U0BH93ETPC4`), then delete it. Screenshots of a local
  mockup are not proof; Slack's renderer has its own rules (see the card-format
  decisions above, several of which only surfaced once posted for real).
- **Local development points at the dev Neon branch, production at the real
  one** (the July Phase B split). A local Prisma query reads DEV data, not what
  the team actually uses — don't work around that separation, and don't report
  local query results as if they described production.
- **Before an auto-compact happens, refresh this file** with whatever is
  currently set aside/unfinished, and make sure paused/parked work survives
  the compaction rather than silently dropping out of context.

## Recently shipped (context for "what's next" conversations)

- **Project Templates redesign** — commits `84e912a` + `8f17b56` + `c4b4e7f`,
  **pushed and live, user-confirmed working in production 2026-08-18.** Folder
  sidebar (agency-wide `WorkflowTemplateFolder`, distinct from the per-client
  `WorkflowFolder`) + card grid + popup editor with one-stage-per-page paging
  replacing the old expandable dropdown editor (deleted).
  - **Shipped with a crash that took two follow-up commits to fix** — see the
    Base UI GroupLabel entry under "Known rough edges." Worth reading before
    adding any new DropdownMenu.
  - Promised to Ashley separately: a task **"Duplicate" option** — the user
    committed to this in writing in an email to her. Not started.

- **Ask Viktor** — commit `027b43a`, **pushed and live.** Topbar sparkle button
  (admin-only v1) → chat panel with per-user conversation history
  (`AiConversation`/`AiMessage`), `src/lib/viktor.ts` stub until
  `VIKTOR_API_KEY` exists (`TODO(viktor-wire)`), read-only agent API under
  `/api/agent/v1/**` behind `AGENT_API_TOKEN`, settings page at
  `/settings/ai-assistant`.
  - **Still to do before Viktor actually answers anything:** user sets
    `AGENT_API_TOKEN` (+ optionally `VIKTOR_API_KEY`) in Vercel, then hands
    Viktor the base URL + `/api/agent/v1/openapi.json` + the token. Until then
    the panel works end-to-end but replies "not connected yet." **The panel was
    never clicked in production** — only the templates half of this deploy was
    verified live.

- **Both production migrations applied 2026-08-18** —
  `20260817120000_add_ai_conversations` and
  `20260818100000_add_workflow_template_folders`. Method that worked, for next
  time: `set "DATABASE_URL=<prod>"` in cmd did **not** override (`.env` won),
  so the reliable route was temporarily commenting out the dev `DATABASE_URL`
  line in `.env`, adding the production one below it, running
  `npx prisma migrate deploy`, then reverting `.env`. Always confirm the
  `Datasource "db": ... at "ep-XXXX"` line in the output shows a **different**
  endpoint than the dev branch's `ep-long-dew-ad8nkrdc` — that check is what
  caught two silent no-op runs against dev.

- **Client Dashboard tab removed** — commit `31f14e1`, pushed. The Tasks tab
  already carries the same four headline numbers (added in `03a41ce`), so a
  separate tab was two doors to one thing. **The `/clients/[clientId]/briefing`
  page itself is deliberately still live**, just not in the tab row: the weekday
  morning Slack digest deep-links to it per client with a `?date=` param
  (`src/app/api/cron/daily-briefing/route.ts:59`), so deleting the page would
  404 every digest link already sitting in Slack. If it's ever removed for real,
  repoint that `linkPath` at the Tasks tab first.

- **Client Tasks dashboard + filters** — commit `03a41ce`, pushed. Four
  toggle-aware stat cards (Overdue / Due today / Open tasks / Needs a decision)
  above each client's task list, plus a full filter bar with search. New shared
  `src/lib/task-filter-where.ts` so the two Tasks pages (`/tasks` and the
  per-client tab) can't drift as filters get added — its `buildTaskFilterWhere`
  returns `{filters, searchClause}` **separately** on purpose, because search is
  an `OR` and callers set their own top-level `OR` for permission scoping;
  merging them would silently overwrite.

- **Repo hygiene: track the punch list, ignore the noise** — commit `0402d4f`,
  pushed. This file is now tracked in git (it previously existed only on the
  one local machine). Two things newly gitignored: `_scratch_*` throwaways, and
  the ~31 MB `APP UI UX DESIGN INSPO*/` folder of downloaded reference
  screenshots — kept on disk, deliberately not in history, since git never
  forgets a blob and they're inputs to the UI work, not part of the app.

- **CI lint failure fixed** — commit `a3cc6a7`, pushed; first green run since
  8/14. `link-popover.tsx` set its input value inside a `useEffect` keyed on
  `open`, tripping the *blocking* `react-hooks/set-state-in-effect` rule.
  Seeding it in the toggle handler instead removes the cascading render with
  identical behavior; the effect now only does the `requestAnimationFrame`
  text-select, which genuinely must wait a frame for the input to exist.
  - Full failure history, since it was worth diagnosing properly rather than
    just patching: six failures, two unrelated causes. 8/12's three
    (`29c6dc4`, `7c4f6b2`, `edb21cf`) were a missing `prisma generate` step,
    already fixed by `696068a`. 8/14's three (`3972fe6`, `b015eac`, `ed39355`)
    were this lint error, inherited by every push after it landed.
  - **The app was never broken by any of it** — Vercel builds independently of
    the GitHub Actions check, so production kept deploying fine throughout.
  - The user asked whether these belong in Sentry: no. Sentry watches runtime
    errors real users hit; CI watches code before deploy, when nobody is using
    the app. Different moments, no overlap. See the CI blind-spot note under
    "Known rough edges."

- **Slack notification cards redesigned** — commit `ed39355`, pushed. Kicker
  tags, fully labeled fields, labeled subject line, and bookend dividers (see
  "Decided this session" for the four settled rules and why each exists).
  New `src/lib/slack-card.ts` (the Block Kit card builder) and
  `src/lib/notification-type-labels.ts` (the single source of truth for
  friendly type names, extracted from `notification-filters.tsx` so the in-app
  filter dropdown and the Slack kicker can't drift apart).
  - **Key implementation note:** `deriveCardFromLegacy()` regex-splits the
    existing `title`/`lines` strings that all ~30 `notify()`/`notifyChannel()`
    call sites already pass, so every notification type app-wide got the new
    format with **zero changes to those 13 call-site files**. Only two call
    sites were touched deliberately: `tasks/route.ts` (ASSIGNED now includes
    the task description via `stripHtml`, plus explicit Client/Status/Deadline
    fields) and `tasks/[taskId]/route.ts` (`Now:` → `Status:`).
  - One Slack API gotcha worth remembering: passing a top-level `text`
    *alongside* `attachments` makes Slack render it as a separate plain line
    **above** the colored card — which was the original "why does this look
    like two separate things" complaint. `buildSlackCard` deliberately returns
    only `attachments`; each carries its own `fallback` for push previews.

- **Admin "Create channel" button** for clients with no Slack channel —
  commit `b015eac`, pushed. New `POST /api/admin/notifications/client-channel`
  (`requireAdmin`, 422 if `SLACK_BOT_TOKEN` unset, 404 on a deleted client) and
  a per-row button in the Connections tab that only renders while the channel
  is missing. Closes the long-standing gap where `ensureClientChannel` only
  ever fired from `createClientAction` — `updateClientAction` does not call it,
  so re-saving a client never backfilled one. See "Waiting on the user" above.

- **Self-service notification settings + admin Slack connections dashboard** —
  commit `5f68af2`, pushed. Closes what this file previously listed as the big
  "confirmed gap." `TeamMember.notificationPreferences Json?` plus a new
  category axis (`src/lib/notification-preferences.ts`) mapping all 21
  `NotificationType` values into 6 user-mutable buckets (tasks, projects,
  directMail, assets, orders, briefing) — the severity tier controls *how*
  delivery happens, the category controls *whether* the person wants it at all.
  `notify()` now loads the recipient before creating the row and early-returns
  on a muted category; the Ambient digest cron skips anyone with Slack or the
  digest switched off, leaving their items undigested so re-enabling catches up.
  Reachable from a new slider icon in the topbar → `/settings/notifications`.

- **Rich text editor: inline link popover** replacing `window.prompt()` —
  commit `3972fe6`, pushed. Found via a real Sentry report: some embedded
  browser environments block `prompt()` outright, so the "Add link" button did
  nothing. New `src/components/ui/link-popover.tsx` matches the existing
  color-picker popover pattern.

- **Sentry auto-fix routine** — a scheduled Claude task (Routines tab, id
  `sentry-error-check`, config at
  `C:\Users\EG PRO SHOP\.claude\scheduled-tasks\sentry-error-check\SKILL.md`,
  outside the repo so it won't show in git) runs every 4 hours at :17. Searches
  Gmail for Sentry alerts, triages them, fixes confirmed real bugs on an
  `autofix/<slug>` branch (tsc + build must pass), returns to `master`, and
  reports. Hard-blocked from `git push`, committing to master, deploying,
  migrations, and login — the user ships a fix by saying
  "publish autofix/<slug>". The user checks the Routines tab manually;
  notifications only reach an open session.

## State 2026-11-20 (Robert's call numbers hotfix)
- Branch `hotfix/hl-sync-calls-first` in worktree `pm-hl-sync` (from master 1051ee2), commit 8c1d0b8. NOT pushed. Own `npm ci` node_modules (do not re-link; Turbopack refuses a junction out of the project).
- What it does: HighLevel sync runs calls first and independent of messages; "Sync now" shows the real cause (401 token, 403 permissions, 404/422 Location ID, unreadable saved token) plus amber warnings when only half worked; new daily cron `/api/cron/highlevel-calls-sync` (10:00 UTC) refreshes call details for all connected clients.
- Verified: tsc 0, eslint 0, vitest 171 files / 3278 pass, build:ci 0, check:sales-secrecy OK.
- Not verified: the real Belmont cause. Only known after deploy + pressing Sync now (message will name it).
- Still open for Robert: DJ pushes/merges; DJ connects South Gaston + Kings Mountain tokens; confirm Robert's login has `canViewConversations`; Muse has no bot-key route for call stats yet (plan: `read:highlevel-calls`).
- Meeting connector had no notes for 2026-11-20 morning (only a failed Nov 19 Google Meet, no transcript). The meeting list DJ typed is the only record.

## State 2026-11-20 (calls fixes, PR 12 merged)
- PR 11 (calls first, real sync errors, daily call refresh) and PR 12 (client Calls tab reads call table, all filters type-to-search and show names, tracking numbers can be named in-app, exact answered per number) are merged to master. Vercel deploys on merge.
- Belmont check after deploy: Calls tab should show calls; Sync note says message history skipped (token lacks conversations/message.readonly). Call numbers unaffected.
- DJ's open asks (not built): (1) flexible Date range: more presets + custom from/to; mockup shown, waiting for his yes. (2) Tracking filter like HighLevel's: show NUMBER POOLS (e.g. "Belmont Direct Mail"), "All numbers" at top with a check, then narrow to one number inside a pool. HighLevel API: GET /phone-system/number-pools?locationId= (Version 2021-07-28, scope `numberpools.read`; response shape NOT documented, so parse defensively and show a plain warning if unrecognized). Needs new table (migrations auto-run on deploy via `prisma migrate deploy`) and DJ ticks `numberpools.read` when remaking each client token. (3) Top four tiles ignore the tracking filter.
- Still owed to Robert: DJ sends update email (draft given). Muse still has no bot-key route for call stats.

## State 2026-11-20 (meeting items started)
- PR 13 (flexible date range) merged. PR 14 (renames: Revenue Team, Marketing Inbox) is open on branch `feat/revenue-team-renames`, waiting for green checks and DJ's "merge". Merge it before updating the unmerged Sales branches (33 files overlap).
- Account manager on each client: built and committed locally on branch `feat/account-manager` (commit 4eac5fb) in worktree `pm-hl-sync`. MERGED 2026-11-20 as PR 15 and deployed; migration confirmed in the real database (all 21 clients start "Not assigned"). Merging ran an additive migration (`20261120000001_client_account_manager`) on the real database via the Vercel build. Verified: tsc 0, eslint 0, vitest 177 files / 3359 pass, clicked through in a real browser at desktop and 375px using a temporary preview page with fake data (removed). Not verified against the real database: the local env points at the REAL database (21 real clients), so I did not touch its structure.
- Ben + DJ meeting saved: memory note `project_ben_dj_meeting_2026_11_20.md`, full notes `scratch/meetings/2026-11-20-ben-dj-meeting.md` (written by DJ's other session from the Fathom transcript). Ben's Google Doc stays the build reference (DJ's rule).
- Next from the meeting: HighLevel lead link (Plan 3B branch `sales/hl-lead-webhook`) and Pipedrive removal (no parallel run); billing sheet (Open/Closed, 5 days to Ashley + Kristen, denied card to account manager, builds on existing client orders, mockup first); four departments and the workflow builder (checklists + Loom links, mockup first); DJ's 7-day HighLevel follow-up per entry point then NitroSend (about 40 Facebook opt-ins un-nurtured).
- 2026-11-20: HighLevel lead link pushed as PR 16 (branch `sales/hl-lead-webhook`, worktree `pm-hl-webhook`, rebased on master, 6 commits). Waiting on green checks + DJ's "merge". Pipedrive copy tool and Muse bots screen are ALREADY merged (PRs 5, 7); real DB has zero Pipedrive copy runs. DJ's cutover steps: token in Vercel, practice run, real copy, check with Ben, lead link key + HighLevel workflow + TEST contact, switch day (final copy + LOCK, switch off HL to Pipedrive hand-off, retarget text alert), turn off `SALES_PIPEDRIVE_SYNC_ENABLED`. Next build item: billing mockup (monthly sheet per client, Open/Closed, CC denied, 5 days to Ashley + Kristen, denied card to account manager).
- 2026-11-20 evening: HighLevel lead link is MERGED (PR 16) and TESTED end to end. `WEBHOOK_INBOUND_SECRET` is set in Vercel (Production, Sensitive, redeployed); a wrong key gets 401. DJ built the HighLevel workflow "New lead to Revenue Team" (two Form submitted triggers: New Mover Get Started/90 day trial, New Mover Opt-In (Check Availability); one Webhook action; custom data event=opt_in, practice_name={{contact.company_name}}, practice_zip={{contact.postal_code}}; header x-shared-secret). It is still DRAFT (unpublished). A test lead "TEST Dental" landed in the Marketing Inbox (source Check Availability form, owner DJ, first call Mon Nov 23); running the test twice made no duplicate. TEST row not yet confirmed removed (Sales settings, Demo data, Remove TEST rows). LESSON: screenshots wipe DJ's clipboard, and one screenshot showed part of a key (that key was thrown away and replaced); never ask for screenshots of the HighLevel webhook panel.
- The Pipedrive hand-off lives INSIDE the live HighLevel workflow "NM - Workflow 1: Opt-in (Initial Follow up Sequence)": a "Sync to Pipedrive" step in each of two branches. The "SMS Internal Alert - New Lead (from Pipedrive)" workflow only RECEIVES Pipedrive events (new_lead branch already disabled; no_show, cancelled, text_reply, deal_won, deal_lost branches will stop when Pipedrive goes). Switch plan proposed: publish the new workflow, delete the two Sync steps (same sitting), then token + practice run + real copy + check + final copy and LOCK, then turn off SALES_PIPEDRIVE_SYNC_ENABLED.

## 2026-11-27 Pipedrive switch state (main session)
- Copy tool fixed and live (PRs 19 and 22). Real copy finished Nov 27 12:34 AM ET, check matched everything (85 orgs, 95 people, 30 deals, 63 leads, 165 notes; 10 activities left out on purpose; 946 files NOT copied, they sit on people and orgs and must be exported to Google Drive before Pipedrive is cancelled).
- HighLevel: workflow "New lead to Revenue Team" is published and proven (200 from the app, brand-new fake contact landed). Its two SMS steps are paused because "NM - Workflow 1" already texts Ben and Robert. No Pipedrive step is left in "NM - Workflow 1". The lead link key was half-visible in a screenshot, swap it when convenient.
- DJ sent Ben and Robert the "stop using Pipedrive" email. NEXT: wait for replies, Check the copy, then "Final copy and lock" (type LOCK). After LOCK: Team settings, Robert Sales access ON; Sales settings, lead rotation Ben and Robert; Sales settings, Demo data, Remove TEST rows (also deletes Pipedrive test deals "DJ Dental test 11/24/2026" and "Test Org"); tell Ben and Robert to start; keep Pipedrive until the 946 files are exported.
- Set aside, in progress: (1) Booking and no-show events build, branch feat/sales-bookings (background helper). Decisions: booked moves to Demo Scheduled, cancelled and no-show move to No Show/Cancel, meeting assigned to the HOST, owner never changes. DJ must later build 4 HighLevel workflows (guide goes in docs/sales-highlevel-lead-link.md). (2) Lead history timeline: design note and mockup are in the session scratchpad (lead-timeline-design.md, lead-timeline-mockup.html); DJ has not approved the mockup yet; nightly backup must be chunked before millions of rows. (3) Guardian session (security, backups, spend) is running its own phase 3 PRs with DJ. (4) Later: HighLevel "one door" texts from the app (needs rule lift and a new send-only key), 7-day follow-up for about 40 Facebook leads, billing section, four departments.
