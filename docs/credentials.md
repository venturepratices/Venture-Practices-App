# Key register

One row per key, token or webhook secret the app uses or hands out. **Never write a key here**, only facts about it. Rules: `.superpowers/sdd/2026-11-07-sales-plan-3b-security/key-safety-procedures-DRAFT.md` (DJ approved 2026-11-07).

| Name | Service | What it can do | Where it is stored | Owner | Created | Expires | How to cancel it |
|---|---|---|---|---|---|---|---|
| `WEBHOOK_INBOUND_SECRET` (and `WEBHOOK_INBOUND_SECRET_NEXT` while it is being changed) | HighLevel to the app | Adds new leads to the Marketing Inbox (Revenue Team). Nothing else: it cannot read anything and cannot change an owner, stage or status | Vercel, Production only, Sensitive; and in the header of the HighLevel workflow step | DJ | Not made yet (fill in the day DJ makes it) | 90 days at most. Calendar reminder 7 days before | Delete the variable in Vercel and redeploy (the link is off at once), then delete the workflow step in HighLevel |
| `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` | Google Drive (the app's backup account) | Adds, reads and edits files in the backup Shared Drive as a Contributor. It cannot delete or trash anything, and it sees nothing else in Google. The files it can read are locked with `BACKUP_ENCRYPTION_KEY` | Vercel, Production only, Sensitive; the downloaded key file in DJ's password manager (a new key can always be made, so no printed copy is needed) | DJ | Not made yet (fill in the day DJ makes it) | Does not expire by itself. Replace it every 12 months. Calendar reminder 14 days before | Delete the key in Google Cloud (Service accounts, Keys): it stops working at once. Then delete the variable in Vercel and redeploy. Removing the account from the Shared Drive's members also cuts it off |
| `GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON` | Google Drive (second vault, different Google account) | The same as above, but in the second vault only. Only used when the second vault has its own service account. Left unset, the first key is reused and that account must be a Contributor there too | Vercel, Production only, Sensitive; the key file in DJ's password manager | DJ | Not made yet (fill in the day DJ makes it) | Does not expire by itself. Replace it every 12 months. Calendar reminder 14 days before | Delete the key in Google Cloud, then delete the variable in Vercel and redeploy. Or remove the account from the second Shared Drive's members |
| `BACKUP_ENCRYPTION_KEY` | The app's own backup lock | Locks and unlocks every backup file before it goes to Google Drive. Anyone who has this key AND a copy of the vault can read every backup (all client data). It cannot sign in anywhere and cannot change anything in the app | Vercel, Production only, Sensitive; DJ's password manager; a sealed printed copy. Never in Google Drive | DJ | Not made yet (make it BEFORE the first backup) | No expiry. There is no command to change it yet: do not change it by hand (see `docs/backup-restore-runbook.md`, section C) | There is no cancel. If it leaks, treat the vault as readable by whoever holds a copy: make a new key and a new empty vault folder, and ask for help. Deleting the variable only makes backups stop with an alert |
| `BACKUP_SCRATCH_DATABASE_URL` | Neon (a throwaway branch) | Full read and write on that throwaway database. The Backups page's practice restore ("Run practice restore") ERASES it and fills it with a copy of a backup (real client data) | Vercel, Production only, Sensitive | DJ | Not made yet (fill in the day DJ makes it) | Lasts until the branch's password is reset. Reset it when anyone who saw it leaves | Delete the variable in Vercel and redeploy, then delete the Neon branch or reset its password. It must never be the production branch |
| `GOOGLE_DRIVE_IMPERSONATE_EMAIL` | Google Workspace (fallback mode only) | An email address, not a key. It only matters with domain-wide delegation: it tells the service account whose Drive to act as, so it can then do anything that person can do in Drive, including delete backups. Do NOT set it for the backup vault: it would undo the add-only rule | Vercel, Production only | DJ | Not used (leave unset) | None | Delete the variable in Vercel and redeploy, and remove the delegation in the Google Workspace admin console |
| `RESTORE_DATABASE_URL` | Neon (the NEW database being restored into) | Full read and write on that database. The restore command ERASES it first, then refills it. Used only on a laptop during a restore or a drill | Not stored. Copied from Neon and read from the clipboard into a PowerShell window for that one job (never typed, so it is not saved in PowerShell's command history). Then the window is closed and the history file deleted. Never in Vercel | DJ | Per use | One use. Gone when the window is closed | Close the window. Reset or delete the database's password in Neon when the restore is finished |
| `RESTORE_BLOB_READ_WRITE_TOKEN` and `RESTORE_ASSETS_READ_WRITE_TOKEN` | Vercel Blob (two NEW stores) | Read and write on the two NEW Blob stores the restored files go into. The restore command refuses to use the live stores' tokens | Not stored. Copied from Vercel and read from the clipboard into a PowerShell window for that one job (never typed, so it is not saved in PowerShell's command history). Then the window is closed and the history file deleted. Never in Vercel under these names | DJ | Per use | One use | Close the window. Delete or rotate the new stores' tokens in Vercel when the restore is finished |
| `CREDENTIALS_ENCRYPTION_KEY` | The app's own stored-password lock | Locks and unlocks the passwords saved in the Client Credentials vault and the saved connection keys (HighLevel, Google Calendar, Gmail) in the database. Anyone who has it AND a copy of the database can read them | Vercel (Sensitive where Vercel offers it); DJ's password manager; a sealed printed copy (it cannot be made again) | DJ | In use before this register (fill in the date it was made) | No expiry. Change it only with the steps in `.env.example` (`CREDENTIALS_ENCRYPTION_KEY_OLD` and `scripts/reencrypt-credentials.ts`). While a change is in progress, keep the old key too, as `CREDENTIALS_ENCRYPTION_KEY_OLD`, in the password manager | There is no cancel. Lost for good means every saved password and connection cannot be opened: in the live app once the Vercel value is gone or replaced, and after any restore. Changing it needs the re-encrypt steps |
| `AUTH_SECRET` | The app's own login | Signs the login cookies and the guest asset-review cookies. Anyone who has it can make a login cookie the app accepts | Vercel (Sensitive where Vercel offers it); DJ's password manager (no printed copy needed: losing it only signs everyone out) | DJ | In use before this register (fill in the date it was made) | No expiry. Change it if it leaks. Everyone then signs in again | Set a new random value in Vercel and redeploy. Everyone signs in again |

## HighLevel lead link (Revenue Team, `/api/webhooks/leads/intake`)

- Guide with every step: `docs/sales-highlevel-lead-link.md`.
- Off until `WEBHOOK_INBOUND_SECRET` (or `WEBHOOK_INBOUND_SECRET_NEXT`) is set in Vercel. With neither set, every call gets 503.
- The secret travels in the `x-shared-secret` header, never in the address. Only a workflow that cannot set a header may send it as `customData.secret` in the body.
- A wrong header secret is refused before the body is read. Refused calls write nothing and log nothing.
- It only makes leads. It saves no copy of the request, sends no message anywhere, and never edits an existing person, practice, owner, stage or status.
- Limits: 60 leads in 10 minutes and 300 in a day. Past either, calls get 429 and every admin gets an in-app note (at most one an hour per limit).
- Changing the secret: use the second secret so there is no gap (steps in the guide).
- Cancel: delete the variable, redeploy.

## Bot keys (Revenue Team, Bots screen)

- Made only on the Bots screen (`/sales/settings/bots`), by an admin who types their password again.
- Paused for everyone until `SALES_BOTS_ENABLED` is set to `true` in Vercel (Production only). Unset or anything else: every bot key is refused and none can be made.
- While paused, a bot call gets 403 "Bot keys are paused." on purpose (not the 401 invalid-key answer). It says only that keys are paused, never whether a key is real.
- A turned-off or expired key does a little more work than an unknown one (one lookup, a capped log row, one alert a day). Unknown keys write nothing.
- The app stores only a fingerprint (hash) and the last 4 characters. The full key is shown once.
- Lives 90 days at most. Admins get an in-app note 7 days before.
- Cancel: the Off switch on the Bots screen (works at once), or Delete.

## Hosting firewall rule to add (Vercel, Firewall, Rate Limit)

- `/api/sales/*` with an `Authorization` header: about 60 a minute per IP.
- `/api/webhooks/*`: about 60 a minute per IP.
- The app also slows down an address after 20 bad keys in 10 minutes, but only within one server copy, so the firewall rule is the real wall.

## Google Drive backup vault (Backups page, `/ops/backups`)

- Guide with every step, including the emergency restore: `docs/backup-restore-runbook.md`.
- Off until `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` and `GOOGLE_DRIVE_BACKUP_FOLDER_ID` are both set in Vercel. With neither set, nothing is backed up to Drive. With only one set, the backup refuses and alerts the admins that a Drive setting is missing or wrong.
- The folder ids (`GOOGLE_DRIVE_BACKUP_FOLDER_ID`, `GOOGLE_DRIVE_MIRROR_FOLDER_ID`, and each guardian script's `VAULT_FOLDER_ID`) are NOT secret. They are only the part of a folder's link after `folders/`. The id alone opens nothing: the Shared Drive is for members only.
- Make `BACKUP_ENCRYPTION_KEY` BEFORE the first backup. Nights written before it is set stay readable to anyone who can open the Drive.
- Keep these four in the password manager: `BACKUP_ENCRYPTION_KEY`, `CREDENTIALS_ENCRYPTION_KEY`, the service account key file, `AUTH_SECRET`. Vercel does not show a Sensitive value again after it is saved. The two that cannot be made again, `BACKUP_ENCRYPTION_KEY` and `CREDENTIALS_ENCRYPTION_KEY`, also need a sealed printed copy. The service account key can be replaced and `AUTH_SECRET` only signs everyone out if lost, so the password manager alone is enough for those.
- The guardian script (`docs/backup-guardian.gs`) runs in the Google account that owns a vault and holds no secret. Its Script Property is a folder id only (`VAULT_FOLDER_ID`). The second vault has its own copy of the script in the second Google account. Do not make DJ's main account a Manager of the second vault, and do not set `MIRROR_FOLDER_ID`: one account that can trash in both vaults defeats the second copy.
- The `RESTORE_` names are only for a restore or a drill, in a PowerShell window on a laptop, read from the clipboard (never typed, because typed lines are saved in PowerShell's history file). They are never set in Vercel.
- Cancel the whole thing: delete the service account's key in Google Cloud (it stops at once), then delete the variables in Vercel and redeploy. The backups already in Drive stay, locked.

## Log

One line per event: date, what happened, what was done.

(No events yet.)

**Template, not an event.** When the first backup has run, copy the line below, fill it in, and put it above this paragraph as a real Log line. Do not leave the placeholder date in the Log.

> YYYY-MM-DD (first backup): The first Google Drive backup ran. `BACKUP_ENCRYPTION_KEY` was made before it and saved in the password manager and a sealed printed copy. The service account was added to the Shared Drive as Contributor. The guardian script was installed and `dryRunGuardian` was read ("parent check works" and "healthy, nothing to trash.", no "PROBLEM" and no "cannot trash"; write down the script version from its first log line). Fill in the real date, and the service account's email address (not its key).
