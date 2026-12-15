# Client Delivery tracker — scoping pass (built 2026-12-15)

Date: 2026-12-15
Requested by: Robert (account manager), relayed by DJ
Status: **Built.** DJ picked Layout C (Urgency board) and a hybrid entry rule (auto on Won + manual "+ Add to Client Delivery") after reviewing 3 mockups. Real code is in, uncommitted, not click-tested live yet — see SESSION_NOTES.md's "Built for real" entry for the exact file list and what's still unverified.

## Robert's ask, in two parts

1. (Dec 7-8 email) A "Client Delivery" tracker: a card per client with an **"In-Home Week"** field (date of that client's last scheduled mailing), so a weekly manual scan shows who needs their next mailing planned.
2. (Dec 14 email) On top of that:
   - (a) Fix his login — he can't open Client Delivery records, same problem he has on the Garg/Somerset deal records.
   - (b) An automatic trigger: when In-Home Week is 60 days out or closer and no newer mailing is booked, auto-create a task "Build the next mailing plan" assigned to Robert. Booking a new mailing updates the date and resets the 60-day clock.

**Exact spec quote (Robert, Dec 8 email), re-read 2026-12-15 before building the layout mockups below, to check nothing was missed:**

> "Structure: a Client Delivery board with one card per active client... One field does the work: In-Home Week, holding the in-home date of that client's last scheduled mailing... The check that runs on it, **every Monday**: any card whose In-Home Week is within 60 days or past, with no next mailing plan already in motion, gets a dated activity to build the next mailing plan. **A card with no date and no open next step gets flagged rather than sitting quiet.**"

Two details this surfaced that the first pass of this doc had slightly wrong or missing, now corrected below:
- The check runs **weekly, every Monday** — not a continuous daily scan. (Section 4, corrected.)
- There is a **fourth, distinct card state**: no In-Home Week date on record at all, which gets its own "flagged" treatment — separate from the 60-day countdown, and easy to miss since it's not a countdown case at all. (Now in the mockups and the estimate below.)

## 1. What already exists vs. what's net-new

**Already built:** A "Client Delivery" pipeline is already set up in the Sales section's database (`src/lib/sales/seed-data.ts:117-130`), with the right stages (Agreement Signed → Payment Confirmed → Onboarding → Creative and Approvals → Production → First Mailing Live → Reporting). There's also a working "custom field" system already used elsewhere (e.g. a "Territory Hold Expiry" date field on Direct Mail deals) — adding a new date field like "In-Home Week" to a pipeline is a known, cheap operation once the rest of this exists.

**The big catch — this is the key finding:** Client Delivery cards are not just "missing a field." **The Client Delivery board itself was never built.** It was deliberately left out of Phase 1 of the Sales system (documented in the original build plan as "Delivery pipelines hidden — Phase 2"). Concretely, right now:
- The deal board/list only shows the Sales and Consulting pipelines. Client Delivery is coded to be invisible.
- You can't even create a record in Client Delivery today — the app explicitly refuses with "Deals can't be added to a delivery pipeline yet."
- Opening an existing Client Delivery record (if one somehow existed) also fails — the detail view is coded to refuse delivery-pipeline records too.

So Robert is right: **"Client Delivery cards are missing from the app" is literally true today, by original design, not a bug.** It was planned as a later phase that hasn't happened yet.

## 2. Why Client Delivery isn't showing up live — the exact root cause

DJ asked me to run this down specifically, since the pipeline's been defined in the code since the Nov 5 commit that seeded it, yet it still doesn't appear in the live Sales > Deals pipeline dropdown. I checked all three possibilities directly against the live production database:

- **Did the one-time setup step ever actually run?** Yes. I queried the live database directly: the "Client Delivery" row exists in the pipelines table, created 2026-11-04 — the same day the Sales module itself was first set up. So this isn't a missed setup step, and running that setup step again would change nothing (it's a safe, repeatable "create what's missing" step — it already has nothing left to create).
- **Is there a feature flag or admin setting hiding it until someone turns it on?** No. There's no such switch anywhere for this. It's not an "admin hasn't enabled it yet" situation.
- **What's actually going on:** The dropdown, the board, and the "add a deal" button are all hard-coded to only offer two kinds of pipeline — "Sales" and "Consulting." "Client Delivery" is a third kind, and that kind is explicitly left out, by name, in the code (`src/lib/sales/board.ts`, a one-line list that only names the first two kinds). It's not a bug or an oversight — it's a leftover deliberate cut from the original build, written into the original Sales plan as "Delivery pipelines hidden — Phase 2" (i.e., "we're building this later"). The data has been sitting there, fully set up, waiting for that "Phase 2" screen that was never built.

**In plain terms:** nothing is broken or needs re-running. The row has existed, correctly set up, since day one. It's invisible because the screen that would show it was never built. **The fix for this is exactly the "Client Delivery board/cards" build described below — there's no separate, smaller fix.** This is the real root of Robert's Dec 7 "I can't find it" email: he wasn't missing a field, he was missing the entire screen.

## 3. Robert's access problem — diagnosed, and it's a 2-minute fix

I checked his account directly (read-only, no changes made). Robert Ortiz currently has **Sales access turned completely off** (`canUseSales = false` on his team profile). That one setting blocks him from every Sales record — Garg, Somerset, and any future Client Delivery card alike. It is not a bug in the code and not a narrower "which deals can he see" scoping issue — the whole Sales section is locked for him.

**Fix:** An admin (DJ or Ben) opens Robert's profile on the [Team](/_app/team) admin page and switches on his Sales access. No code change, no deploy. Minutes.

One dependency to flag: even after this is fixed, Robert still won't be able to see a Client Delivery card specifically, because (per #1) that part of the app doesn't exist yet for anyone. Fixing his access is necessary but not sufficient on its own.

## 4. The 60-day auto-trigger — how it would work

The app doesn't have a GHL-appointment-triggered webhook pattern in this codebase to borrow from (that piece — the HighLevel lead-link work — is still on its own branch, not merged in yet). But it has something even better already working for almost exactly this situation: the **Territory Hold** feature on Direct Mail deals.

Today, when someone edits a deal's "Territory Hold Expiry" date, the app automatically:
- clears out any old reminder task for that deal, then
- creates one fresh follow-up task, due a set number of days before the new expiry date, assigned to the deal's owner.

That is the same shape as what Robert wants for "In-Home Week": a date field that drives an auto-created task, and resets cleanly when the date changes. The plan would reuse this exact pattern:

- When "In-Home Week" is set or changed on a Client Delivery card → close out any existing "Build the next mailing plan" task (or flag) for that deal, then create a fresh one due 60 days before the new date (or immediately if it's already closer than that), assigned to Robert.
- **Robert's spec is explicit that this check runs weekly, every Monday** — not continuously. That's simpler than what the first pass of this doc assumed (a daily check modeled on the morning Slack digest): a **weekly** scheduled job (same Vercel Cron pattern as the daily digest, just on a Monday-only schedule) that scans open Client Delivery cards once a week and (a) creates the "Build the next mailing plan" task for any card that has crossed the 60-day line since last Monday, and (b) separately flags any card with no In-Home Week date and no open next step at all — the fourth state above, which isn't a countdown and doesn't wait for 60 days to fire. Either way, that job also needs to actually ping Robert (Slack + in-app), which doesn't exist yet for Sales tasks today (only PM-module tasks get due-soon pings) — that notification step is new, small work, not a reuse.

## 5. Time/complexity estimate

| Piece | What it takes | Estimate |
|---|---|---|
| Robert's access fix | Flip one setting on his Team profile | **Tiny — minutes.** No code. |
| "In-Home Week" field itself | Add one new date field to the Client Delivery pipeline (the field system already supports this) | **Small — a couple hours**, but it has nothing to attach to until the board below exists |
| **Client Delivery board/cards** (the actual missing piece) | Build a real board/list view for Client Delivery, open up the detail view that currently refuses these records, and decide + build how a record gets into Client Delivery in the first place (auto-created when a sale is won, vs. created by hand — this is a decision for DJ/Ben, not just a build task) | **Medium-large — a few days.** This is the real size of the ask; it's a new screen, not a tweak |
| 60-day trigger + no-date flag | Reuse the existing Territory Hold pattern for reset-on-edit, plus build a small new weekly (Monday) check + Slack/in-app ping (doesn't exist yet for Sales tasks) covering both the 60-day countdown and the separate no-date flag | **Medium — a day or two**, and it only makes sense to build after the board above exists |

**Bottom line:** Robert's access can be fixed today in two minutes. The Client Delivery tracker itself is a real, multi-day build — not because of the date field (that part's cheap) but because the whole Client Delivery board/card view was intentionally skipped in the first build and still needs to be made from scratch. The 60-day trigger rides on top of that board and reuses a pattern the app already has.

## Recommendation / open decision for DJ + Ben

Before building, one product decision is needed: **how does a client land in Client Delivery in the first place** — automatically the moment a Sales deal is marked won, or manually by an admin? That decision changes the board-build scope slightly and should get picked before real code is written. The mockup below shows a manual "+ Add delivery" button as a placeholder only — it isn't wired to anything yet, precisely because this decision isn't made.

## Mockups (2026-12-15) — three layout options, same data and behavior

Built and click-tested, not real code. Same dummy test data, same fields, same four trigger states and the same working detail panel with the live book-a-mailing demo in all three — only the board's layout differs, so DJ can pick a direction:

| Layout | What it looks like | Link |
|---|---|---|
| **A — Pipeline stages** | Columns by production stage (Agreement Signed → Reporting), matching the existing Deals board's look | https://claude.ai/artifact/CuUKwfLAvLn7un8hAvUTqk |
| **B — Priority list** | One vertical list, grouped into sections by urgency (most urgent first), built for a fast weekly scan rather than production tracking | https://claude.ai/artifact/LXforCrpAmMmDSUnPpD6YM |
| **C — Urgency board** | Same card-board feel as A, but the columns are urgency groups instead of production stages — a middle ground between A and B | https://claude.ai/artifact/73V7WDX6KRUF43p5Xa7LuT |

Source files: `scratch/client-delivery-mockup/layout-a-pipeline-stages.html`, `layout-b-priority-list.html`, `layout-c-urgency-board.html`. All three checked at desktop width and at 375px (phone); the first pass had a real mobile bug (a date field invisible on narrow screens, and on Layout B a client name clipped to one character) — both found and fixed during click-testing, not left for DJ to find.

**Confirmed against Robert's exact Dec 8 spec quote above — all three layouts cover all four required pieces:**
1. ✅ One card per active client.
2. ✅ The In-Home Week field, shown on every card and editable in the detail panel.
3. ✅ The 60-day-or-past trigger: a card within 60 days shows an amber "plan next mailing" badge and an auto-created task; a card already past shows a red "overdue — build the plan" badge.
4. ✅ **The no-date state, which the first mockup round missed:** a card with no In-Home Week on record and no open next step shows a distinct coral "No date on record — flagged" badge — a different visual treatment from both the amber and red countdown states, since Robert's spec treats it as its own case, not a flavor of "overdue." Added to all three layouts after re-reading the spec, before presenting.

Nothing else in the spec quote was missed as far as this doc can tell; flag back if DJ or Robert reads something differently.

**Standing scoping note (unchanged from the first mockup round):** there is still no safe way to "turn on" Client Delivery as a quick, separate fix ahead of the real board build — see section 2. Flipping the one line that hides it, before the board/panel/field work in section 5 is actually built, would expose a half-built, confusing screen rather than anything usable. The "fix the root cause" and "build the board" line items in the estimate table are the same piece of work, not two. That's why only mockups (not real code) exist so far — the actual build waits for DJ's go-ahead on one of these three.
