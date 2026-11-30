# HighLevel lead link

When someone fills in the Check Availability form in HighLevel, the lead shows up in the Revenue Team's Marketing Inbox by itself. It lands with the next person in the lead rotation (set in Sales settings) and a first call due the next business day. This replaces the hand-off that sends new leads into Pipedrive.

It only saves the lead. It sends no message of any kind (Sales code is not allowed to). The team's text alert stays a HighLevel workflow, and only its trigger changes (step 6).

## Before you start: the key checklist

This follows the approved key safety page (`docs/credentials.md` has the register row).

1. A written reason and DJ's yes: this page is the reason. DJ's yes in chat starts step 1.
2. The code safety work is done and tested: the secret is checked before anything else, the link refuses after 60 leads in 10 minutes or 300 in a day (and tells the admins), booking events have their own limit of 600 in 10 minutes or 20,000 in a day, nothing is stored except the lead and what a booking event changes, and a test makes sure this code can never message Slack or email.
3. No spending cap is needed. No paid service is involved.
4. Smallest power: the key can add leads and apply booking events (add, move, cancel or tick done a meeting, and move a deal between Demo Scheduled and No Show/Cancel in New Mover Mail). It cannot read anything, cannot change an owner and cannot win or lose a deal.
5. Owner: DJ. Lives 90 days at most. Put a calendar reminder 7 days ahead when you make it.
6. The register row is already in `docs/credentials.md` (without the key). Fill in the date on the day you make it.
7. Recommended: in Vercel, Firewall, add a rate limit on `/api/webhooks/*` of about 60 a minute per IP.

## Steps

**1. DJ: make the key.** The key is a long random code. This command makes one and puts it on your clipboard without showing it. Run it in PowerShell:

```powershell
([guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")) | Set-Clipboard
```

Do not paste it anywhere except steps 2 and 3. Never in chat, email or a doc.

**2. DJ: put it in Vercel.** Open the project, Settings, Environment Variables. Add one named `WEBHOOK_INBOUND_SECRET`. Tick **Production only** and **Sensitive**. Paste the key. Save, then redeploy (restart the app so it sees the new setting).

**3. DJ: build the new HighLevel workflow.** Use the HighLevel account that holds the Check Availability form. Leave the old Pipedrive hand-off alone for now.
- Make a new workflow named "New lead to Revenue Team".
- Trigger: the same one the Pipedrive hand-off uses (the form being submitted).
- Action: **Webhook**. Method POST. Address: the app's address, then `/api/webhooks/leads/intake` (the same address you sign in at).
- Header: add one named `x-shared-secret` and paste the key as its value.
- HighLevel already sends the contact's id, name, email, phone, ZIP and company on its own. In Custom Data, add only what it does not send: `practice_name` and `practice_zip` (use the form's own fields), `form_type` (the form's name), and `event` set to `opt_in`. The app reads these names in other spellings too (for example `Practice Name`).
- If the webhook step has no place for a header, tell Claude before going further. The key can also go in Custom Data as `secret`, but a header is safer.
- Clear your clipboard when both steps are done: run `Set-Clipboard $null`.

**4. DJ and Claude: test it.** Make a test contact in HighLevel whose practice and name both start with `TEST ` (for example practice `TEST Webhook Dental`, name `TEST Webhook Lead`) and run the workflow on it.
- HighLevel's workflow history should show the call answered with `"created":true` and a lead id.
- In the app, open Revenue Team, Marketing Inbox. The lead is named after the practice, has an owner from the rotation, and carries a call "Reach out within 1 business day".
- Run the workflow on the same contact again. It should answer `"created":false` and no second lead appears.
- Clean up: Sales settings, Demo data, Remove TEST rows (tick "also remove notes, activities, files and field values the team added on TEST rows"). It asks for your password.

**5. Check the safety pieces once.** Run the workflow once with a wrong header value. HighLevel should show a refusal (401) and no lead appears.

**6. DJ and Claude: switch over, the same day.**
- Turn off the old HighLevel workflow that sends new leads to Pipedrive.
- Change the trigger of "SMS Internal Alert - New Lead (from Pipedrive)" to HighLevel's own new-lead event, so Ben and Robert keep getting the text. Update its text to point at the app.
- Then follow the rest of `docs/sales-pipedrive-cutover.md` (final copy, lock).
- Between step 3 and this step a real lead would arrive in both places and show twice after the next Pipedrive copy. Keep that gap short. If it happens, tell Claude the lead's name and it will be merged.

## If something goes wrong

- Leads stop arriving: look at the workflow history in HighLevel for the answer it got (401 means the key does not match, 503 means the key is not set in Vercel, 429 means a limit was reached).
- To go back: turn the old Pipedrive hand-off on again within 5 minutes, then turn the new workflow off.
- To turn the link off completely: delete `WEBHOOK_INBOUND_SECRET` in Vercel and redeploy. Every call is then refused.
- If the key leaks: delete it in Vercel and redeploy first, then make a new one. Look at Sales history for leads made by the webhook (it shows "webhook" as who made them).

## Changing the key (every 90 days, with no gap)

1. Make a new key (step 1).
2. In Vercel add it as `WEBHOOK_INBOUND_SECRET_NEXT` and redeploy. Both keys now work.
3. Change the header in the HighLevel workflow to the new key. Test.
4. In Vercel, move the new value into `WEBHOOK_INBOUND_SECRET`, delete `WEBHOOK_INBOUND_SECRET_NEXT`, redeploy.
5. Update the date in `docs/credentials.md` and the calendar reminder.

## What it does and does not do

- Makes the practice, the person and the lead. If the email or phone matches a person already there, it uses that person. If the practice name and ZIP match one already there, it uses that practice. It never edits an existing person or practice.
- The same contact sent twice makes one lead. A contact whose earlier lead is already converted or archived gets a new one.
- A contact is matched by HighLevel's contact id, or by email, or by phone (the spec's rule). So two people at one practice who share the office email or phone count as one contact while that lead is open: the second makes no new lead and their name is not saved. If that happens often, tell Claude.
- A request with no contact id, email or phone is matched by the practice name and ZIP (or the person's name), so a retry of it does not make a second lead.
- An opt-in never changes an existing lead's owner, stage or status. The only thing it adds to an existing open lead is HighLevel's contact id, when the lead did not have one. (A booking event is different: it can turn an open lead into a deal. See Booking events below.)
- A text reply from HighLevel is acknowledged and ignored.
- Not built yet, on purpose, and worth deciding: an inbox that saves each request and retries later. Today a crash answers 500 and HighLevel retries by itself. If HighLevel ever stops retrying, that one lead is not saved. The error is recorded in Sentry, and HighLevel keeps the workflow history, so the lead can be sent again.

## Booking events

When someone books a call in HighLevel, the app shows it. HighLevel pushes each change of the appointment to the same address as the lead link, with the same `x-shared-secret` header. There is no new key. The app never reads from HighLevel; it only listens.

What happens in the app:

- **Booked.** The person gets an open deal in the New Mover Mail pipeline, at **Demo Scheduled**. If they only have an open lead, the lead is turned into a deal (the same convert as the Convert button, so the deal keeps the lead's owner, title, source, person and practice). If the app has never heard of them, the lead is made first, the way an opt-in makes it, and then turned into a deal. A booking is never lost for lack of a lead. The deal gets a **meeting** at the appointment time, titled "Demo with {host name}", with the calendar's name in its notes.
- **The host.** The meeting belongs to the host: the app matches the host's email (then name) to a team member who has Sales access. With no match, the meeting goes to the deal owner and the host's name stays in the title and notes. **The owner of the deal and of the lead is never changed.** Owner and host are separate things.
- **Never backwards.** A deal earlier than Demo Scheduled moves to it. A deal already at Demo Scheduled, Proposal Sent, Follow-Up or Deal Won stays where it is, and so does a deal marked won or lost; it still gets the meeting. One exception: a deal sitting in No Show/Cancel moves back to Demo Scheduled, because a new booking after a miss is a fresh start.
- **Cancelled and no-show.** The meeting is closed (it leaves the to-do lists, and History says "Meeting cancelled" or "Meeting missed"), and the deal moves to **No Show/Cancel**. The app adds its usual "Reschedule the missed demo" call, as it always does for that stage. The deal is not moved if it is already further along than that stage (a proposal was sent), if it is won or lost, or if the deal has another HighLevel meeting still coming up (someone cancelled and re-booked).
- **Completed.** The meeting is ticked done. The stage is not touched.
- **Repeats.** HighLevel sometimes sends an event twice. The appointment's id is saved on the meeting, so the same booking never makes a second meeting, and a repeat of any event changes nothing. If the same appointment comes back booked with a new time, the one meeting moves to the new time ("Meeting rescheduled" in History).
- **An event for an appointment the app never saw** (for example one booked before this was switched on) is acknowledged and ignored.
- **Limits.** The link refuses booking events after 600 in 10 minutes or 20,000 in a day, tells the admins, and takes them again by itself. This is separate from the lead limit.
- **What HighLevel hears back.** 200 with the meeting and deal ids; 400 with a plain message when a booking has no appointment id or no start time that can be read (HighLevel's history shows the message); 401 for a wrong key; 429 at the limit. If New Mover Mail, Demo Scheduled or No Show/Cancel is renamed or removed in Sales, the app answers 500 and records the error, and HighLevel retries, so nothing is lost once the name is put back.

### The four HighLevel workflows (DJ builds these)

Build four workflows in the same HighLevel account as the lead workflow. Each one is: trigger, then one **Webhook** action. For every webhook: Method POST. Address: the app's address then `/api/webhooks/leads/intake` (the same as the lead workflow). Header: `x-shared-secret` with the key as its value. HighLevel already sends the contact's id, name, email, phone and time zone by itself; do not add those.

| Workflow name | Trigger | Custom Data `event` value |
| --- | --- | --- |
| New booking to Revenue Team | Appointment Status = **confirmed** | `appointment_booked` |
| Cancelled call to Revenue Team | Appointment Status = **cancelled** | `appointment_cancelled` |
| No-show call to Revenue Team | Appointment Status = **no-show** | `appointment_no_show` |
| Call held to Revenue Team | Appointment Status = **showed** | `appointment_completed` |

Put the `event` value in Custom Data exactly as shown (capitals and dashes do not matter). Filter each trigger to the calendar the demos are booked on, so other calendars do not send events.

Custom Data keys (type the key on the left, pick the merge field on the right by typing `{{` in the value box):

| Key | Needed for | Merge field | Status of the merge field |
| --- | --- | --- | --- |
| `event` | all four | typed as in the table above | not a merge field |
| `appointment_id` | all four (the app refuses an event without it) | `{{appointment.id}}` | **unconfirmed** |
| `appointment_start` | booked (the app refuses a booking without it) | `{{appointment.start_time}}` | **unconfirmed** (the name, and how it writes the date) |
| `appointment_end` | booked, optional | `{{appointment.end_time}}` | **unconfirmed** |
| `appointment_title` | booked, optional (goes into the meeting's notes) | `{{appointment.title}}` | **unconfirmed** (the calendar's name may be `{{appointment.calendar_name}}`, also unconfirmed) |
| `host_name` | booked, optional | `{{appointment.user.name}}` | **unconfirmed** |
| `host_email` | booked, optional | `{{appointment.user.email}}` | **unconfirmed** |

I could not look inside HighLevel to check these names, so treat every appointment merge field as unconfirmed: open the merge-field picker, find the field with the closest name, and use that. If HighLevel has no field for one of them, tell Claude which, and it will read it from somewhere else. The cancelled, no-show and completed workflows only need `event` and `appointment_id`; sending the booking's other keys on them too is harmless.

How the app reads the start time: a full date and time with its zone (`2026-12-02T14:00:00-05:00`) is exact. Plain date text ("Monday, December 2, 2026 2:00 PM", `2026-12-02 14:00:00`) is read in the contact's time zone when HighLevel sends one, else Eastern. If a meeting lands a few hours off, that is the cause: tell Claude what the date looked like in HighLevel's history. The app also reads the `calendar` block HighLevel sometimes adds to a calendar workflow's payload (`appointmentId`, `startTime`, `endTime`, `title`) when the Custom Data keys are empty. Whether HighLevel sends that block is also unconfirmed.

### Test it

1. Make a test contact whose name and practice start with `TEST `, and book it on the demo calendar yourself.
2. In HighLevel's workflow history the booking should show an answer with `"appointment":"booked"`. In the app, Revenue Team, Deals: a deal for the practice sits in New Mover Mail at Demo Scheduled, with a meeting "Demo with {host}" on the right day and time. The owner is whoever the lead rotation gave it to, not necessarily the host.
3. Open the deal's History: "Meeting scheduled", and a line from the webhook for each stage move.
4. Run the same workflow again on the same appointment: it should answer `"appointment":"unchanged"` and nothing new appears.
5. Cancel the appointment in HighLevel: the deal moves to No Show/Cancel, the meeting leaves the to-do list, and a "Reschedule the missed demo" call appears.
6. Clean up: Sales settings, Demo data, Remove TEST rows.

### What the screens show

- The meeting shows on the deal panel under Next steps, with its type, title and day and time. The Activities page lists it with its Owner column set to the host.
- Who sees a meeting follows who sees the deal, not who hosts it. A host who is not the deal's owner and who is not set to see everyone's deals (Sales settings, who can see what) will not find the meeting on their own Activities page. Everyone who may see the deal sees the meeting.
- The deal panel's Next steps list does **not** show who the host is (it shows no owner per meeting). The host is in the title ("Demo with Ben S.") and, on the Activities page, in the Owner column.
- A meeting's notes (the calendar's name, the end time, the host when no team member matched) are saved on the meeting, but no screen shows a meeting's notes yet.
- A cancelled or no-show meeting is closed the way the app's own missed-meeting rule closes one, so it disappears from Next steps and the Activities page. Its story is in the deal's History ("Meeting cancelled", "Meeting missed").
- A completed meeting leaves Next steps and shows under Done on the Activities page.
