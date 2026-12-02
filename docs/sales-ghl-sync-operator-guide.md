# HighLevel Sync: Operator Guide for DJ

Plain-English guide. Read it on your phone.

## What this sync does

- GHL and the app stay in step.
- When someone in the app moves a deal or edits a person, GHL updates to match.
- You do not need to do anything for normal changes.

## Where to watch it

Open `/sales/sync-health` in the app.

- **Counters at the top:** pending, sent today, failed, paused.
- **Last 50 changes:** each one has a badge.
  - Green means sent.
  - Yellow means waiting.
  - Red means failed.
- **"Pause sync" switch:** for emergencies only.
- **Config section:** shows which GHL pipelines match which app pipelines.

## Daily check (30 seconds)

- Open `/sales/sync-health`.
- Pending should be under 20 most of the day.
- Failed should be zero or one.
- If failed is above 5, read the next section.

## When something is stuck or failing

- Tap the failed row.
- Read the error message. It is written in plain text.
- Common reasons and what to do:
  - **"GHL contact not found":** the person needs to be matched. Click "Backfill contact ids" on the admin page.
  - **"GHL opportunity not found":** the deal is new and sync tried to update it before creating it. It fixes itself on the next retry. Wait 5 minutes.
  - **"Rate limited":** GHL is slowing us down. Wait 10 seconds. The sync retries on its own.
  - **"Version mismatch":** message Claude.
- If rows look stuck, click "Retry failed".

## How to pause sync in an emergency

- Use the "Pause sync" switch at the top of `/sales/sync-health`.
- While paused, changes still save in the app. They do not go to GHL.
- Turn it back on by pressing the same switch, now labeled "Resume sync".
- The waiting changes then go to GHL at the next change or at the 2:30am run.
- Use this when GHL is down, or if a bad batch is going out.

## How to turn sync off entirely

- In Vercel, set `GHL_SYNC_ENABLED` to `false`, then redeploy.
- The app keeps recording every change, so no history is lost.
- Nothing reaches GHL while it is off.

## Cutover checklist (first-time setup)

1. In HighLevel, go to Settings, then Integrations, then Private Integrations. Create a token with these scopes: opportunities.write, opportunities.readonly, contacts.write, contacts.readonly, locations.readonly.
2. In Vercel, open the project, then Settings, then Environment Variables. Add these three for Production:
   - `GHL_PRIVATE_INTEGRATION_TOKEN` (the token you just made)
   - `GHL_LOCATION_ID` (the sub-account id that holds the sales pipeline)
   - `GHL_SYNC_ENABLED` set to `false` for now
3. Deploy.
4. Open `/sales/sync-health`.
5. Click "Discover pipelines". Check the mapping looks right.
6. Click "Backfill contact ids". This matches people to their GHL contact by email or phone. Takes a few minutes.
7. Click "Create missing opportunities". GHL learns about every open deal. Takes a few minutes.
8. Watch the queue drain to zero.
9. Set `GHL_SYNC_ENABLED` to `true` in Vercel, then redeploy.
10. Move a test deal in the app. Check GHL. If the move shows up within 30 seconds, you are live.

## Things the sync does not touch

- GHL texts and calls. They stay in GHL only.
- Appointments made in GHL. Those come into the app through the webhook.
- Anything in the Marketing Inbox before it is converted.
- View preferences, bot admin, and the Pipedrive import.

## Who built it

- Claude built it with DJ on 2026-12-02.
- Full plan: `docs/superpowers/plans/2026-12-02-app-to-ghl-sync.md`.
