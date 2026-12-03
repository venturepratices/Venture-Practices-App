# Backup and restore runbook

The plain-English guide to the encrypted backup of the app in Google Drive (the "vault").

**If the app or its database is gone right now, go straight to [section B](#b-the-emergency-procedure-the-app-and-database-are-gone).**

Every command here is for Windows PowerShell. Text in `<angle brackets>` is a placeholder: replace it, brackets and all. Never type a real key into this file.

## How it works in one minute

**Who:** anyone. **Time:** 1 minute.

Think of the vault as a safe with a mail slot.

- Every night the app copies its whole database, and every file people uploaded, into a folder in a Google Shared Drive. This runs at 03:30 UTC. It runs again at 09:30 UTC as a safety net, and that second run also reads the newest backup back to test it.
- Before anything leaves the app it is locked with a key (`BACKUP_ENCRYPTION_KEY`). The key is never put in Google Drive. Without it, the contents of the copy in Drive are unreadable, even to Google. (A few bookkeeping files are not locked: `manifest.json` lists table names and row counts. Files copied before the key was set also keep readable names.)
- The app's Google account is a **Contributor**. It can drop files in through the slot. It cannot delete anything. So even a hacked app cannot erase the backups. It can still replace a file it can see. Drive keeps the old version about 30 days (see the known limits at the end).
- Optionally, a **second vault** in a different Google account gets a copy of every finished night, so one closed or hacked Google account cannot take every copy.
- A small **guardian script** runs in your own Google account, outside the app. It emails you if no complete backup arrives for 2 days. It also tidies old backups into Drive's trash (it keeps 30 nightly and 12 monthly copies). A second vault has its own copy of the guardian, in the second Google account.
- A night only counts once its `manifest.json` file exists. That file is written last, like a receipt. No receipt means the night did not finish.
- Login sessions are left out on purpose (they are worthless after a restore). The older daily backup into Vercel Blob (03:00 UTC) is unchanged and still runs.

What is in the vault (names are exact, the restore finds files by these names, so never rename, move or delete anything in it by hand):

```text
Venture Practices App Backup/        the folder whose id goes into Vercel
  README-HOW-TO-READ-THIS-BACKUP.txt   a plain guide for whoever opens the folder
  vault-key.json                       the lock itself (useless without your key, safe to keep here)
  daily/                               one folder per night
    2026-12-03/                          one night, named by its UTC date
      manifest.json                      the receipt, written LAST: lists every file and its checksum
      blobs-index.json.gz                the list of uploaded files this night uses
      pool-refs.json                     which shared-pool files this night uses (readable without the key,
                                         but in a locked vault the names mean nothing)
      verified.json                      the result of the nightly read-back check
      tables/                            the database, one or more files per table
        <table>.part-0001.json.gz
      db-index.json                      internal bookkeeping while a night is being made
      blobs-progress.json                internal bookkeeping while a night is being made
      _tick-lock.json                    internal: stops two backups from running at once
  monthly/                             the first finished night of each month, kept for a year
    2026-12/                             a full copy of that night (the same files as above)
  blobs/                               the uploaded files, each stored once and shared by every night
    main/                                files from the main Vercel Blob store
    assets/                              files from the assets Vercel Blob store (locked ones end in .enc
                                         and have meaningless names)
```

[SCREENSHOT TODO: Backups page, healthy (take after the page is live)]

The Backups page is in the app's sidebar (admin only, address ends in `/ops/backups`). It shows a banner (Safe, Needs a look, or Not safe), a list of nightly backups, a **Back up now** button, and a "How your data is protected" list. Section F explains that list.

**About the page names in this runbook.** The page is being added in the same change as this runbook. The banner words, the button and dialog names come from the approved design. The six protection titles and the messages come from the code. Re-check the page names against the live page once it is up.

## Before a risky deploy

**Who:** DJ or whoever deploys. **Time:** 5 minutes.

The vault holds **one backup per UTC day**. Once a day's backup has its `manifest.json`, the app leaves that day alone. Pressing **Back up now** does not make a second one.

1. Open the Backups page and look at the date of the newest backup.
2. If it is not from today, press **Back up now**. Wait about 2 minutes, refresh the page, and wait until the banner is green and the newest backup is dated today.
3. If it is already from today, it is the latest backup that exists. Anything changed in the app since it ran (normally 03:30 UTC) is not in it. For a deploy that touches the database, also know how far back Neon's own history reaches on your plan (layer 1 in section F) before you start.

## A. One-time setup

**Who:** DJ, signed in as the Google Workspace admin. **Time:** about 30 minutes.

You need: a Google Workspace plan that has Shared Drives (Business Standard or above; confirm this first), your Google Cloud login, your Vercel login, your password manager, a printer, and Node.js on this laptop (for the key command in step A5, and for the optional steps).

Google changes its screens now and then. The button names below are the ones at the time of writing. Match the meaning, not the exact words.

### A1. Make the Shared Drive and the folder

1. Open Google Drive. In the left menu choose **Shared drives**, then **New**.
2. Name it, for example `Venture Practices Backups`. You become its **Manager**.
3. Open it and make a folder called exactly `Venture Practices App Backup`.
4. Open that folder. Its address looks like `https://drive.google.com/drive/folders/<FOLDER-ID>`. The folder id is only the part after `folders/`. Save it for step A6. It is not secret.

[SCREENSHOT TODO: Google Drive, "New shared drive" and the folder address bar. DJ's login needed]

**What good looks like:** the folder sits inside a Shared Drive (not "My Drive"), and you can see the folder id in the address.

### A2. Make the service account and its key in Google Cloud

A service account is a robot login for the app. It gets its own email address and a key file.

1. Go to the Google Cloud console and pick a project (or make one, for example `Venture Practices Backup`).
2. Turn on the **Google Drive API**: APIs and Services, Library, search "Google Drive API", Enable.
3. Make the account: IAM and Admin, Service accounts, Create service account. Name it, for example `vp-backup`. You do not need to give it any project roles. Skip those screens.
4. Open the new account, go to the **Keys** tab, choose Add key, Create new key, type **JSON**. A file downloads. Move it to your password manager at once and delete the copy in your Downloads folder. It is the key to the account. (Steps that need the file later, A6, A13, B5 and D1, say to save it from the password manager into `C:\secure\` and to delete it again afterwards. Make that folder first: `New-Item -ItemType Directory -Force "C:\secure" | Out-Null`.)
5. Copy the account's email address. It looks like `vp-backup@<project>.iam.gserviceaccount.com`. You need it in step A3.

[SCREENSHOT TODO: Google Cloud console, Enable the Google Drive API. DJ's login needed]
[SCREENSHOT TODO: Google Cloud console, Create service account. DJ's login needed]
[SCREENSHOT TODO: Google Cloud console, service account Keys tab, Add key, JSON. DJ's login needed]

If Google says creating keys is switched off by an organization policy, a Workspace admin has to allow it for this project first. Ask for help rather than guessing.

**What good looks like:** you have a `.json` key file (saved safely) and the account's email address.

### A3. Add the service account to the Shared Drive as Contributor

1. In the Shared Drive choose **Manage members**.
2. Add the service account's email address with the role **Contributor**. Do not pick a higher role.

**Why Contributor:** it can add files but cannot delete or trash any. So even if the app or the key is stolen, nobody can erase the backups with it. You, the Manager, are the only one who can remove things. (It can still replace a file it can see. See the known limits at the end.)

If Google will not let you add the account, check your Workspace sharing settings for outside accounts. Ask for help rather than picking a higher role.

[SCREENSHOT TODO: Google Drive, Manage members, service account as Contributor. DJ's login needed]

**What good looks like:** the members list shows you as Manager and the service account as Contributor, and nobody else you do not know.

### A4. Lock down the Shared Drive settings

Open the Shared Drive's settings (the gear, or Manage members then Settings). Set these. The exact words vary, the meaning is what counts.

- Only members can open the drive. People who are not members cannot be added to files.
- No sharing outside the company.
- Viewers and commenters cannot download, print or copy.

**Keep the service account working.** The service account's address (`...@<project>.iam.gserviceaccount.com`) is outside your Workspace domain, and in a second vault (a different Google account) it certainly is. Turning off outside access can block it, and then every backup fails with "Google Drive refused the backup". If Google offers an exception for service accounts or for listed domains, allow `iam.gserviceaccount.com`. After this step, the first backup (A9) or the live test (A13) must still succeed. If either says Google refused, this setting is the first thing to check.

[SCREENSHOT TODO: Google Drive, Shared drive settings. DJ's login needed]

**What good looks like:** members only, no outside sharing for people, viewers and commenters have no download or copy, and the service account is still a member that can add files.

### A5. Make the encryption key BEFORE the first backup

This is the most important step, so do it before anything else touches Vercel.

**Why first:** if the first nights are written unlocked (without a key), those nights stay readable by anyone who can open the Drive. And if a night is later rewritten locked, Google Drive keeps the older readable version in its version history for about 30 days. Setting the key before the first backup avoids both.

1. In PowerShell make a key. This copies it to the clipboard without showing it:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | Set-Clipboard
```

2. Paste it into your password manager right now, in a new entry named `BACKUP_ENCRYPTION_KEY`. It is 44 characters and ends with `=`.
3. Print a copy, seal it in an envelope, sign across the seal and keep it somewhere safe that is not next to this laptop. Section C says why.
4. Only now paste it into Vercel (step A6). Vercel does not show a Sensitive value again after you save it, so the password manager copy is your only readable copy.
5. Clear the clipboard by copying any ordinary text. If Windows clipboard history is on, press the Windows key and V, then Clear all.

**What good looks like:** the key is in your password manager and in a sealed envelope, and not in an email, a chat, a file in Drive or this repository.

### A6. Paste the settings into Vercel

In Vercel open the project, then Settings, Environment Variables. Add each one for **Production only**. Turn on **Sensitive** wherever Vercel offers it. Do not add them to Preview or Development (that would let test deployments write into the real vault).

| Name | Needed | What to paste |
|---|---|---|
| `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` | yes | The whole key file from A2, pasted as it is, or as base64 (see below). Secret. |
| `GOOGLE_DRIVE_BACKUP_FOLDER_ID` | yes | The folder id from A1. Only the id, not the whole link. Not secret. |
| `BACKUP_ENCRYPTION_KEY` | yes, strongly | The key from A5. Secret. Without it the vault is not locked and the Backups page shows an amber warning. |
| `GOOGLE_DRIVE_MIRROR_FOLDER_ID` | optional | The folder id of the second vault (A11). Setting it turns the second copy on. Not secret. |
| `GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON` | optional | A key for the second vault, only if it needs its own service account. Secret. |
| `GOOGLE_DRIVE_IMPERSONATE_EMAIL` | fallback only | Your Workspace email. Only for the fallback mode (domain-wide delegation). Leave it out normally. |
| `BACKUP_SCRATCH_DATABASE_URL` | optional | The address of a throwaway Neon branch (A12). Secret. Never the production branch. |

Already set, nothing to do: `CRON_SECRET`, `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN` (or `BLOB_STORE_ID`), `ASSETS_READ_WRITE_TOKEN`, `SLACK_BOT_TOKEN`, `NEXT_PUBLIC_APP_URL`.

If a multi-line key file does not paste cleanly, paste it as base64 instead. First save the key file from your password manager as `C:\secure\service-account-key.json` (make the folder first: `New-Item -ItemType Directory -Force "C:\secure" | Out-Null`). This copies the base64 text to the clipboard without showing it:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\secure\service-account-key.json")) | Set-Clipboard
```

Paste it into Vercel, then delete the key file again (`Remove-Item "C:\secure\service-account-key.json"`) and clear the clipboard.

[SCREENSHOT TODO: Vercel, Environment Variables, Production only and Sensitive. DJ's login needed]

**What good looks like:** the first three names are listed for Production, with the secret ones marked Sensitive.

### A7. Redeploy

New settings only reach a new deployment. In Vercel open Deployments, find the latest Production one, and choose Redeploy.

**What good looks like:** the redeploy finishes with no error.

### A8. Install the guardian script

The guardian is a small script in your own Google account. It needs no secrets: it runs as you. The file is `docs/backup-guardian.gs`. Its own header has the same steps. (Its header also mentions an optional `MIRROR_FOLDER_ID` property, only for one person who manages both vaults, and it says that this removes the protection of two separate accounts. Do not use it. The header agrees with A11: ONE GUARDIAN PER GOOGLE ACCOUNT, each vault gets its own guardian in its own Google account.)

1. While signed in as yourself (a Manager of the Shared Drive), open `script.google.com` and make a new project. Paste the whole of `docs/backup-guardian.gs` over the sample code. In the left bar, next to **Services**, press **+** and add **Drive API** (version v3, keep the name `Drive`).
2. Open Project Settings, then Script Properties. Add `VAULT_FOLDER_ID` with the folder id from A1. Add nothing else. (If you set up a second vault later, it gets a second copy of this script, in the second Google account: see A11.)
3. In the editor pick `installTrigger` and press **Run**. Accept the permission prompt. Google will probably say "Google hasn't verified this app". That is normal for your own script. Press **Advanced**, then **Go to <your project name> (unsafe)**, then **Allow**. It makes exactly one daily trigger.
4. Open the Triggers page (the clock icon in the left bar) and check there is exactly one trigger, for `dailyGuardian`.
5. Pick `dryRunGuardian` and press **Run**. It changes nothing, trashes nothing and emails nothing. Read the Execution log. Its first line is the script's version, `Backup guardian version 2026-12-03-2` for the file in this repository. (Every real email from the script ends with the same version line, so you can tell which copy sent it. If you changed or updated the file, the number changes with it.)

[SCREENSHOT TODO: Apps Script, add the Drive API service. DJ's login needed]
[SCREENSHOT TODO: Apps Script, Script Properties. DJ's login needed]
[SCREENSHOT TODO: Apps Script, "Google hasn't verified this app" screen. DJ's login needed]
[SCREENSHOT TODO: Apps Script, Execution log after dryRunGuardian. DJ's login needed]

**What good looks like:** before the first backup the log ends with `Main vault: found 0 run folder(s), 0 complete.`, `Main vault: parent check: nothing to look at.` and `Main vault (critical): no complete backup yet (Main vault)`. That is correct before any backup, not a fault. After the first backup (step A10) run `dryRunGuardian` again. A healthy log looks like this (dates and counts differ, and a `monthly/...` line appears too once the first night of a month has been copied):

```text
Backup guardian version 2026-12-03-2
Main vault: found 1 run folder(s), 1 complete.
Main vault:   daily/2026-12-03 complete
Main vault: parent check works (nothing to trash, so a sample of 2 item(s), the newest run folder and a pool file if there is one, all still in their folders).
Main vault: healthy, nothing to trash.
```

You must see the `parent check works` line and the last `healthy, nothing to trash.` line, and no `PROBLEM` line and no `cannot trash`. The parent check is a read-only look at the folder that holds each item the script would trash (or, when nothing is due, at a small sample: the newest run folder and one uploaded file). It is the last safety look the script takes before a real trash, so this proves the live path before the first real tidy-up. It never trashes or emails anything in a dry run. If you see `cannot trash in the vault`, the account running the script is not a Manager of the Shared Drive. If you see `could not finish`, `VAULT_FOLDER_ID` is probably wrong (A8, step 2). If you see `PROBLEM: parent check failed for N of M item(s):` followed by lines naming them, nothing was changed, but a real run would stop at those items: ask for help. This run is the proof that the script can really read your vault, so do not skip it.

### A9. Make the first backup

Normal way: open the Backups page and press **Back up now**. It answers "The backup has started" at once and runs in the background. Wait a couple of minutes and refresh.

If the Backups page is not live yet, the first backup runs by itself at 03:30 UTC and 09:30 UTC. Or you can start it by hand with your own `CRON_SECRET` from your password manager:

There are two lines, and the first one reads the secret from the clipboard. You never type the secret, so it is never saved in PowerShell's command history. **Order matters.** Copying the line from this page puts the line itself on the clipboard. So: (1) copy the first line below from this page and paste it into PowerShell, but do NOT press Enter yet; (2) copy `CRON_SECRET` from your password manager; (3) click back into PowerShell and press Enter. (The full explanation, and what to do if it goes wrong, is in B5, "How to run a line that reads the clipboard".)

```powershell
$secret = (Get-Clipboard -Raw).Trim()
```

Then the second line (copy it and paste it as usual):

```powershell
(Invoke-WebRequest -UseBasicParsing -Uri "https://<your-app-address>/api/cron/backup-to-drive" -Headers @{ Authorization = "Bearer $secret" }).Content
```

The answer is a short line of text. `"ok":true` and `"status":"complete"` means it finished. `"status":"in-progress"` with a number in `remaining` means it copied what it could in about 40 seconds and needs another go: run the same command again until it says `complete` (or `partial`, which means a few files were too big or unreadable, see section E). The first backup is the biggest. It can take several goes.

Other answers: `"skipped":"tick-in-progress"` means another backup is running right now, so wait a minute and try again. `"skipped":"drive-not-configured"` means the Drive settings are not in Vercel yet (or you have not redeployed). PowerShell shows an error for `401` (the secret is wrong: most often the first line read the wrong thing from the clipboard, so redo the three steps) and `500` (the backup failed: look for a Slack alert, section E).

When you finish, copy any ordinary text to clear the clipboard (and clear Windows clipboard history: Windows key and V, then Clear all), and close the window.

**What good looks like:** the answer says `"ok":true`, `"status":"complete"` and `"encrypted":true`.

### A10. Check the Drive folder and the Backups page

1. In the vault folder in Google Drive you should see `README-HOW-TO-READ-THIS-BACKUP.txt`, `vault-key.json`, a `daily` folder holding today's date, and a `blobs` folder.
2. Open `daily`, then today's folder. `manifest.json` must be there. Open it (Drive can preview it). Check that `"status"` says `"complete"` and that `"encryption"` is a block that contains `"alg": "aes-256-gcm"`, not the word `"none"`.
3. On the Backups page the banner should be green, and the newest backup should show as locked.
4. Run `dryRunGuardian` again (A8) and look for `parent check works` and, at the end, `healthy, nothing to trash.` (and no `PROBLEM` line).

[SCREENSHOT TODO: Backups page, healthy (take after the page is live)]
[SCREENSHOT TODO: Backups page, "How your data is protected" list (take after the page is live)]
[SCREENSHOT TODO: Google Drive, the vault folder after the first backup. DJ's login needed]

**What good looks like:** green banner, a dated folder with `manifest.json`, and `"encryption"` is not `"none"`. An amber "not locked" warning means the key is missing in Vercel, or the deploy is older than the key. Fix it (A6, A7). The next night's backup will be locked. A night already written unlocked stays unlocked (see the known limits at the end).

### A11. Optional: a second vault in a different Google account

Do this when the first vault works. It is the protection against losing the whole Google account.

1. Sign in to the SECOND Google account (keep its login in your password manager and turn on 2-step verification). Make a Shared Drive and a folder, as in A1. A normal "My Drive" folder will not work: Google does not let a service account own files there, so the second account needs Shared Drives too. Check A4 there as well.
2. Add the service account as **Contributor** there. By default the same service account from A2 is reused, so no second key is needed. If you want a different account for the second vault, make one in Google Cloud and paste its key into `GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON` (a separate account is better, but both keys still sit in the same Vercel project).
3. In Vercel add `GOOGLE_DRIVE_MIRROR_FOLDER_ID` (Production only). Redeploy. It must be a different folder from the first vault.
4. **Do not add your main Google account to the second drive.** A Manager can trash files and empty that drive's trash, so one hacked main account could then take both copies, which is what the second vault is there to prevent. Instead, sign in to the SECOND Google account and install a second copy of the guardian there (A8), with `VAULT_FOLDER_ID` set to the second vault's folder id and no `MIRROR_FOLDER_ID`. Leave `MIRROR_FOLDER_ID` out of the first guardian. (The script's own header agrees: "ONE GUARDIAN PER GOOGLE ACCOUNT", and `MIRROR_FOLDER_ID` is only for one person who manages both vaults, which removes the protection of two separate accounts.) The first guardian never looks at the second vault. Only the second guardian watches and tidies it. It does the same watching and tidying as the first, and its emails go to the second account's address (they will say "Main vault", because from its point of view that is its only vault). Until the first night has been copied there, it may email "no complete backup yet" from the second account. That is expected. Check that mailbox now and then, or forward that mailbox's mail to your main address (email only, no Drive access).

**What good looks like:** after the next backup finishes, the second vault holds the same folders and the same `vault-key.json`, and the Backups page shows "A second copy in a different Google account" as in place. The second copy can trail by a day while it catches up. In the second account, `dryRunGuardian` (the second copy of the script) shows `parent check works` and ends with `Main vault: healthy, nothing to trash.` (it says "Main vault" because that copy knows only one vault), with no `PROBLEM` line.

### A12. Optional: a scratch Neon branch for the "test restore" button

The Backups page can test a restore into a throwaway database. It needs one.

1. In Neon, make a new branch (a copy of production is the easiest way to get the app's tables). Name it something you will recognise, for example `backup-scratch`.
2. Copy that branch's connection address and add it in Vercel as `BACKUP_SCRATCH_DATABASE_URL` (Production only, Sensitive). Redeploy.

**Never use the production branch.** A test restore erases everything in that database and fills it with a copy of the backup (real client data), so treat the scratch branch like production. The app refuses when the address is the same database as `DATABASE_URL`.

**Keep it up to date.** A branch is a copy made at one moment. After a release that changes the database's tables, the scratch branch is behind, and a test restore into it fails with "The practice database refused the data". The app does not update the scratch branch's tables. In Neon, open the scratch branch and choose **Reset from parent** (it gets production's current tables again; the restore erases its data anyway). Do this before every drill and after every release that changes the database.

**What good looks like:** the Backups page offers "Test a restore into the practice database".

### A13. Optional: run the live Drive test once

The code that uploads to real Google Drive has been tested against a fake Drive only. This test runs the real thing once, in a scratch folder.

1. In the same Shared Drive make a folder called `scratch-test`. Copy its folder id. This is not the real vault folder.
2. In PowerShell, in the project folder (after `npm ci`, see B3), run:

```powershell
$env:GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON = Get-Content -Raw "C:\secure\service-account-key.json"
$env:GOOGLE_DRIVE_TEST_FOLDER_ID = "<the scratch folder id>"
npx vitest run tests/integration/drive-live.test.ts
```

3. Delete the key file copy (`C:\secure\service-account-key.json`) and close the window when done.

It writes about 10 MB into one uniquely named subfolder, reads it back byte for byte, and checks it. Because the service account is only a Contributor it cannot clean up after itself: delete that subfolder by hand (you are the Manager).

**What good looks like:** vitest says 1 passed. If it says skipped, one of the two variables was not set.

## B. The emergency procedure (the app and database are gone)

**Who:** DJ, or someone DJ trusts with the keys. **Time:** a few hours, most of it waiting for downloads and installs.

**If the app still works but the data is wrong** (a bad deploy, a deleted client, a wrong click), do not use this section. Use Neon's own history first (layer 1 in section F). This section is only for when the app and the database are gone. Never point `RESTORE_DATABASE_URL` at the live database.

Take a breath. The restore only ever writes into the NEW database you give it, and it checks every file before it touches that database. Follow the order.

**Start here if everything is gone** (the short version; the steps below explain each one). You need Node.js 22.12 or newer and Git first.

1. Get your keys: `BACKUP_ENCRYPTION_KEY` (password manager or the sealed printed copy) and the Google service account key (or make a new key, B5). The vault folder's address in Drive holds its id: copy that too (B5).
2. Open the vault in Google Drive, open the newest `daily` folder that has a `manifest.json`, and copy its `commitSha` (B1).
3. Get the code at that commit, install it, and run `npx prisma generate` (B2, B3).
4. Make a new, empty Neon database and give it the app's tables with `npx prisma migrate deploy` (B4).
5. Tell the restore command where things are: the new database, the vault, your key (B5).
6. Check the backup with `--verify-only` (B6).
7. Optional rehearsal with `--dry-run` (B7). If you do it, add `--allow-wipe` to the real restore.
8. Make two new empty Blob stores in Vercel, then restore for real into the new empty database with `--blobs` (B8).
9. Make a new Vercel project, set every secret again, deploy (B10).
10. Sign in, check, press **Back up now**, then delete the key files and the command history (B11).

You need:

- `BACKUP_ENCRYPTION_KEY` from your password manager (or the sealed printed copy).
- Either the service account key file and the vault folder id, or a downloaded copy of the vault on a disk (B5 explains both).
- A laptop with Node.js 22.12 or newer (Prisma 7 needs 20.19, 22.12 or 24 and up; the project's own checks run on Node 22) and Git.
- Logins for GitHub (the code), Neon (the database) and Vercel (hosting and file storage).
- If the main Google account is gone too, the login of the second Google account (the second vault lives there).

### B1. Find which version of the code to use

Open the vault folder in Google Drive (you are the Manager, so your own login works), open `daily`, open the newest folder that has a `manifest.json` in it (a folder without one did not finish), and open `manifest.json`. Find the line `"commitSha"`. Copy that value. It is the version of the app that wrote this backup, so it has the matching database layout. If it says `null`, use the newest code on `master`. (Once the restore command can run, it prints the same value on a line starting `Code version of this backup:`. B6 uses that line to confirm you have the right code.)

### B2. Get the code

```powershell
git clone https://github.com/venturepratices/Venture-Practices-App.git "C:\restore\app"
cd "C:\restore\app"
git checkout "<commitSha from the manifest>"
```

That is the repository's address at the time of writing. GitHub's green **Code** button shows the current one. If GitHub is also gone, any copy of the project folder works.

### B3. Install it

```powershell
npm ci
npx prisma generate
```

The second line is needed. The generated database code is not stored in git, and the restore command will not start without it.

**What good looks like:** both commands finish without errors.

### B4. Make a new, empty database and give it the app's tables

1. In Neon make a new project (a new, empty database). Copy its connection address. If Neon shows two (pooled and direct), use the direct address (the one without `-pooler` in it) for `prisma migrate deploy`.
2. Give it the app's tables. This step reads `DATABASE_URL`, not `RESTORE_DATABASE_URL`, so set `DATABASE_URL` for this one command and then remove it. The address is read from the clipboard (copied from Neon, so you never type it and it is never saved in PowerShell's command history). The order matters, see "How to run a line that reads the clipboard" in B5. First, paste this line into PowerShell and do NOT press Enter yet:

```powershell
$env:DATABASE_URL = (Get-Clipboard -Raw).Trim()
```

Then copy the Neon address, click back into PowerShell and press Enter. Then run these two lines (they do not need the clipboard):

```powershell
npx prisma migrate deploy
Remove-Item Env:DATABASE_URL
```

Removing it matters. The restore command refuses to write to whatever `DATABASE_URL` points at. That is a safety lock so it can never wipe a live database by mistake.

**What good looks like:** Prisma lists the migrations and ends by saying they were all applied.

### B5. Tell the restore command where everything is

In the same PowerShell window. **Never type a secret into PowerShell.** Whatever you type is saved to a history file on disk. So copy each secret from your password manager (or from Neon) and let a line read it from the clipboard.

**How to run a line that reads the clipboard.** The line is `(Get-Clipboard -Raw).Trim()` inside a command, and it reads whatever is on the clipboard at the moment you press Enter. Copying the line from this page puts the line itself on the clipboard, so the order matters:

1. Copy the line from this page and paste it into PowerShell, but do NOT press Enter yet.
2. Copy the secret from your password manager (or from Neon or Vercel).
3. Click back into PowerShell and press Enter.

If you copy the line after the secret, the secret is gone from the clipboard and the step fails, or a later step fails because it was given the wrong text. Nothing is harmed: copy the secret again and redo the step. You may also type the short line yourself, since the line is not a secret. Your password manager may clear the clipboard after a short time, so copy the secret right before you press Enter.

Every clipboard line below is in a block of its own so you can copy exactly that line.

1. The new database address. Paste this line, do NOT press Enter, then copy the new database address from Neon, click back and press Enter:

```powershell
$env:RESTORE_DATABASE_URL = (Get-Clipboard -Raw).Trim()
```

2. The encryption key. Paste this line, do NOT press Enter, then copy `BACKUP_ENCRYPTION_KEY` from your password manager, click back and press Enter:

```powershell
$env:BACKUP_ENCRYPTION_KEY = (Get-Clipboard -Raw).Trim()
```

3. The Google lines. First make the folder for key files (it is fine if it already exists):

```powershell
New-Item -ItemType Directory -Force "C:\secure" | Out-Null
```

Then save the service account key file from your password manager as `C:\secure\service-account-key.json` (or make a new key, see below). Then the Google lines. They hold a file path and an id, so nothing secret is typed. The vault folder id is the part of the vault folder's address in Drive after `folders/` (the same id as `GOOGLE_DRIVE_BACKUP_FOLDER_ID` in Vercel, see A1), and it is not secret:

```powershell
$env:GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON = Get-Content -Raw "C:\secure\service-account-key.json"
$env:GOOGLE_DRIVE_BACKUP_FOLDER_ID = "<the vault folder id>"
```

- **If only the service account key is gone**, make a new one: in Google Cloud open the service account, Keys tab, Add key, Create new key, JSON (A2, step 4), and save it as `C:\secure\service-account-key.json`. That is much faster than downloading the whole vault. Nothing is lost by making a new key.
- **If Google Cloud or the account is gone, or you want to restore from a copy on a disk,** download the vault folder yourself from Google Drive (right click, Download, then unzip; if the main Google account is gone, sign in to the second Google account and download the second vault) so that you have a folder that contains `daily` and `monthly` (and `blobs`). Skip the two Google lines of step 3 and add `--from-folder "D:\vault-copy"` (your folder) to every restore command below.
- **Option, a key file instead of step 2.** If you use this, do not run step 2. Make sure `C:\secure` exists (the first line of step 3 makes it), then paste the line below into PowerShell without pressing Enter, copy `BACKUP_ENCRYPTION_KEY` from your password manager, click back and press Enter. Then add `--key-file "C:\secure\backup-key.txt"` to every restore command below. Delete the file when you are done (B11). Do not make this file with `>` or `Out-File`: on many Windows PowerShell 5.1 setups those write UTF-16, which the restore command cannot read (it stops with "BACKUP_ENCRYPTION_KEY is not a valid key"). The command reads the file as plain text, trims spaces and line breaks, and needs the 44 character key on its own.

```powershell
(Get-Clipboard -Raw).Trim() | Set-Content -Encoding ascii -NoNewline "C:\secure\backup-key.txt"
```

- The command also reads a file named `.env` in the project folder if there is one. Variables set in your window win over that file.

Now check which database you are about to write into. Print its host (no password) and compare it with the host Neon shows for the new database. Every Neon branch has its own host:

```powershell
([uri]$env:RESTORE_DATABASE_URL).Host
```

### B6. Check the backup is intact (changes nothing)

```powershell
npx tsx scripts/restore-from-drive-backup.ts --verify-only
```

**What good looks like:** it prints a line starting `Backup 2026-12-03 (daily), finished ...`, then a line `Code version of this backup: <a long code>`, then `BACKUP VERIFIED: ... files checked and none are damaged.` Without the key it only checks sizes and checksums, and says so.

**Check you have the right code.** In the project folder, run this and compare its answer with the `Code version of this backup:` line. They must be the same:

```powershell
git rev-parse HEAD
```

If they differ, go back to B2 and run `git checkout` with the code from that line, then repeat B3 and B4 (make a new empty database for B4 if the first one already has tables from the wrong version). If the line says `not recorded`, use the newest code on `master`. If the backup says `partial (some files were skipped)`, some uploaded files were never copied into the vault, see B9.

If it says `BACKUP DAMAGED`, try the night before with `--run 2026-12-02` (use a date that exists in the `daily` folder). Add `--run` with a month like `2026-12` to use a monthly copy.

### B7. Optional rehearsal: a dry run (recommended if you have 10 minutes)

A dry run restores into the target and compares every table with the backup, so you know the real restore will work.

```powershell
npx tsx scripts/restore-from-drive-backup.ts --dry-run
```

**What good looks like:** `SCRATCH RESTORE VERIFIED: all <N> tables in the target match the backup's row counts.`

The target must be a brand new EMPTY database. After the rehearsal it is no longer empty, so the real restore in B8 needs `--allow-wipe` added. That is fine here because the database is your own new one. **Only ever add `--allow-wipe` to a database you made yourself and can afford to erase.** (The command treats a database as empty when it holds no team members.)

### B8. The real restore, with the uploaded files

First, in Vercel, open Storage and create two NEW, empty Blob stores: one **Private** (the main store) and one **Public** (the assets store). You connect them to the new project in B10. Then, one at a time, in the same order as in B5 (paste the line, do NOT press Enter, copy the token, click back and press Enter):

1. Paste this line, then copy the read and write token of the new Private store, then press Enter:

```powershell
$env:RESTORE_BLOB_READ_WRITE_TOKEN = (Get-Clipboard -Raw).Trim()
```

2. Paste this line, then copy the read and write token of the new Public store, then press Enter:

```powershell
$env:RESTORE_ASSETS_READ_WRITE_TOKEN = (Get-Clipboard -Raw).Trim()
```

3. Restore:

```powershell
npx tsx scripts/restore-from-drive-backup.ts --blobs
```

Add `--allow-wipe` if you did the rehearsal in B7. Add `--run 2026-12-03` to pick a night other than the newest. The command refuses to use the tokens of a live store.

**What good looks like** (your numbers will differ):

```text
Backup 2026-12-03 (daily), finished 2026-12-03T03:41:12.000Z: 79 tables, 128402 rows, encrypted.
Code version of this backup: <a long code of letters and numbers>
Checking every file of the backup before touching the database...
All files check out. Snapshot v<N> from <date>.
Restoring into database "<name>" on "<host>".
Bot keys were restored turned off. Rotate each key, then turn it back on.
RESTORE COMPLETE: all 79 tables in the target match the backup's row counts.
Restoring the uploaded files into the new Blob stores...
Put 214 files into the new stores and pointed 120 asset links at them.
```

It ends with exit code 0. A failure ends with 1, and a typo in the options ends with 2. In PowerShell, `$LASTEXITCODE` shows it.

### B9. What came back, and what did not

- **Some uploaded files may be missing from the vault.** If the first line of the command says `partial (some files were skipped)`, a few files were never copied into the vault (one over 200 MB, one that could not be read that night, or a whole Blob store that could not be listed). They cannot come back from this backup. Open that night's `manifest.json` and look under `skipped`: each entry has a reason. In an unencrypted night the entry shows the file's name. In an encrypted night it shows `hidden:` and a code, and nothing maps that code back to a name, so you can count the missing files and read the reasons but not name the files. Files that were copied but then fail a check are a different case, see the table below ("N files could not be restored").
- **Bot keys come back turned OFF.** A restored key may be one that was meant to be dead. For each bot, make a new key, then turn it on.
- **Saved login sessions are not restored** (on purpose, they are worthless after a restore). Logins are cookies signed with `AUTH_SECRET`. Use the same `AUTH_SECRET` if you have it (people who were signed in may stay signed in until their login runs out). A new one is fine too: it only signs everyone out.
- The Sales history log is never wiped by a restore (a database rule forbids deleting it).
- The Vercel settings (environment variables) are not in any backup. Set them again in step B10. The passwords and connections saved inside the database do come back, but they stay locked until `CREDENTIALS_ENCRYPTION_KEY` is set again.

### B10. Point a new Vercel project at it and set the secrets again

1. Make a new Vercel project from the GitHub repository (newest code on `master`). Add the settings in steps 2 to 5 before the first deploy, or redeploy after adding them. The build runs `prisma migrate deploy` against `DATABASE_URL`, so any change newer than the backup is applied to your restored database by itself.
2. Set `DATABASE_URL` to the new database. Connect the two new Blob stores to the project (the ones you made in B8). Connect the main store as usual. Connect the assets store with the custom prefix `ASSETS`, so Vercel names its variables `ASSETS_READ_WRITE_TOKEN` (and `ASSETS_STORE_ID`). The app reads exactly those names, and a production build fails without one of them (`.env.example` explains this, and `BLOB_STORE_ID` and `BLOB_READ_WRITE_TOKEN` for the main store). If Vercel names them differently, add them by hand under those names.
3. Set every secret again from your password manager. `.env.example` is the full list of names. The ones that matter most are in section C. Use the SAME `CREDENTIALS_ENCRYPTION_KEY` and `BACKUP_ENCRYPTION_KEY` as before, or the saved passwords cannot be opened and the nightly backup will refuse to run. `AUTH_SECRET`: the same one if you have it, a new one only signs everyone out. Make a new `CRON_SECRET`. Set the other service keys again (Slack, HighLevel, Google and so on).
4. Set `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON`, `GOOGLE_DRIVE_BACKUP_FOLDER_ID` and `BACKUP_ENCRYPTION_KEY` as in A6, with the same folder, so the nightly backup carries on in the same vault.
5. If the app's web address changed, update `NEXT_PUBLIC_APP_URL` and the allowed redirect addresses at Google (see `.env.example`).

### B11. Check the app, then tidy up

1. Sign in. Open a few clients. Open a few uploaded pictures and files. Open the Backups page and press **Back up now**.
2. Delete the key files you made on this laptop and PowerShell's command history. Then clear the clipboard (copy any ordinary text, and clear Windows clipboard history: Windows key and V, then Clear all) and close PowerShell. The `-ErrorAction SilentlyContinue` part only hides the error if a file was never made:

```powershell
Remove-Item "C:\secure\backup-key.txt", "C:\secure\service-account-key.json" -ErrorAction SilentlyContinue
Remove-Item (Get-PSReadLineOption).HistorySavePath -ErrorAction SilentlyContinue
```

3. Rotate every bot key. When you are sure the new app is fine, cancel the old Neon project, Blob stores and Vercel project tokens.

### If the restore command says something you do not understand

| What it says | What it means | What to do |
|---|---|---|
| `BACKUP_ENCRYPTION_KEY does not open this vault. Use the same key that locked it ...` | Wrong key. The backup is fine. | Use the key from the password manager or the sealed copy. Check nothing was cut off. Try the other copy. |
| `BACKUP_ENCRYPTION_KEY does not open this backup, although it looks like the right key for this vault (this night's copy of the locked data key may be damaged). ...` | The key is the right one for this vault, but that night's copy of the lock is damaged. | Check once that the key is exactly the saved one, then try other nights (`--run 2026-12-02`, and so on). Every night carries its own copy of the lock. If every night says this, the backups cannot be read without the right key: ask for help. |
| `BACKUP_ENCRYPTION_KEY is not a valid key. It must be exactly 32 random bytes written as standard base64.` | The pasted key is cut off, has extra characters, or is not the key. | Paste it again. It is 44 characters and ends with `=`. |
| `This backup is encrypted, so opening it needs the key that locked it ...` | No key was given. | Set `BACKUP_ENCRYPTION_KEY` or add `--key-file <path>`. |
| `The backup failed its integrity check (N problems): ...` or `A backup file failed its authentication check: it was changed, damaged or swapped for another file, or it was locked with a different key.` | A file does not match the receipt. It was damaged or changed. | Do not use that night. Nothing was written to your database. Try an earlier night with `--run`, or the same night from the second vault (sign in to the second Google account to reach it). |
| `BACKUP DAMAGED: N problems found.` | The same, found by `--verify-only`. | The same. |
| `RESTORE_DATABASE_URL is not set. ...` | The target is missing. | Set it as in B5. |
| `RESTORE_DATABASE_URL points at the live database (the same one as DATABASE_URL). Nothing was changed. ...` | The safety lock worked. | Remove `DATABASE_URL` (`Remove-Item Env:DATABASE_URL`) or point `RESTORE_DATABASE_URL` at the new database. |
| `The target database already holds data (N team members), and a restore wipes everything in it. Nothing was changed. ...` | The target is not empty. | If it is the new database you made (or filled in the B7 rehearsal), add `--allow-wipe`. If you do not recognise the database, STOP. |
| `The target database could not be read, most likely because it has no tables yet. Create them from the app's code at commit <code>. In PowerShell: set $env:DATABASE_URL ...` | The new database has no tables yet. | Do B4 (the message lists the same steps: set `DATABASE_URL` to the new database's direct address, run `npx prisma migrate deploy`, then `Remove-Item Env:DATABASE_URL`), using the code at the commit the message names, then run the restore command again. |
| `The restore stopped: No complete daily backup was found in this vault. ...` | No finished night, or the wrong folder. (A message that starts with "The restore stopped:" is an unexpected problem the command wrapped. The reason follows.) | Check the folder id. For a cold copy that only has `monthly`, add `--run 2026-12`. |
| `The restore stopped: ...` followed by a line of advice | Something outside the restore itself: Google refused or could not be reached, a file could not be read, or the network failed. | Read the reason. If Google refused, check the service account is still a member of the Shared Drive. If you cannot fix it, download the vault yourself and use `--from-folder`. |
| `No Google Drive vault is set up here. ...` | The Google variables are missing. | Set both, or use `--from-folder`. |
| `RESTORE FAILED: the database refused the data, so nothing was changed. (...)` | The most common cause in a drill: the scratch database is behind (it was made before the latest release, so it lacks the newest tables or columns). In a real emergency: the tables were made from different code than the backup came from. | In a drill, reset the scratch branch from parent in Neon (A12) and run again. In an emergency, check you used the code at the `Code version of this backup:` line (B6), make a fresh database and try again. |
| `RESTORE FAILED: the database stopped the restore before it finished: one pass took longer than the time allowed ...` | The restore has to finish inside 2 minutes and this one did not (a slow connection, or a big backup on a small database). The command rolled it back: nothing was changed. | Try again from a machine with a faster connection to the database, or on a bigger database tier. If it repeats, ask for help. |
| `RESTORE FAILED: N tables did not come back with the number of rows the backup has.` | The data was written but the counts differ. | Do not use this database. Make a new one and try again. If it repeats, ask for help. |
| `RESTORE FAILED: The data was written, but the final count check could not finish ...` | The data went in but the last check failed. | Do not assume the database is empty. Run again with `--allow-wipe`. |
| `--blobs needs RESTORE_BLOB_READ_WRITE_TOKEN and RESTORE_ASSETS_READ_WRITE_TOKEN ...` or `... is the token of the live Blob store ...` | The new store tokens are missing, or you used a live store's token. | Make NEW stores and use their tokens (B8). |
| `RESTORE FAILED: N files could not be restored.` followed by one line per file | The database came back, but some uploaded files did not. Each line names the file and says why (missing from the vault's file folder, damaged, or could not be uploaded). | Run again with `--allow-wipe` (and `--blobs`, and the same `--run`). Files already restored are replaced. If a line says a file "was uploaded, but" it did not match its checksum, delete that file from the new Blob store first. This is a different case from a file that was never copied into the vault (over 200 MB, or unreadable that night): those cannot come back at all, and B9 explains how to find them. |
| `Unknown option ...`, `... needs a value.`, `Use either --verify-only or --dry-run, not both.` | A typo in the options. Exit code 2. | Fix the command. |

## C. Keys that must live outside Vercel

**Who:** DJ. **Time:** 15 minutes, once, and again whenever a key changes.

Every one of these four lives in Vercel (so the app works) and in your password manager. Vercel does not show a Sensitive value again after you save it, so if the password manager copy is gone, the value is gone. Never put them in Google Drive, email, chat or this repository.

Two of them cannot be made again, so they ALSO need a **sealed printed copy** kept somewhere safe (not next to your laptop): `BACKUP_ENCRYPTION_KEY` and `CREDENTIALS_ENCRYPTION_KEY`. The other two can be replaced, so the password manager alone is enough: the service account key (make a new one in Google Cloud) and `AUTH_SECRET` (losing it only signs everyone out).

| Key | What it does | If you lose it |
|---|---|---|
| `BACKUP_ENCRYPTION_KEY` | Locks and unlocks every backup file. | The locked backups cannot be opened by anyone, the app and the restore command included. They are useless. The app still runs. Start a new vault at once so new nights are protected, and ask for help. A new key alone is not enough. Also change: `GOOGLE_DRIVE_BACKUP_FOLDER_ID` (a new, empty folder, because the old folder holds the old lock), a new empty folder for the second vault and `GOOGLE_DRIVE_MIRROR_FOLDER_ID` (the old second vault also holds the old lock), and `VAULT_FOLDER_ID` in each guardian. |
| `CREDENTIALS_ENCRYPTION_KEY` | Locks the passwords saved in the Client Credentials vault and the saved connection keys (HighLevel, Google Calendar, Gmail) inside the database. | The live app can no longer open those saved passwords and connections once the key is gone from Vercel (or replaced by a different one), not only after a restore. After a restore the database comes back, but they cannot be decrypted. Everything else works normally. You would enter the passwords and reconnect the services again. |
| The service account key file | Lets the app write into the vault. | Make a new key for the same service account in Google Cloud (A2, step 4) and paste it into Vercel. Nothing is lost. Delete the old key if it turns up. If the whole Google Cloud project is gone, make a new service account and add it to the Shared Drive as Contributor. Until then nightly backups fail and tell you. |
| `AUTH_SECRET` | Signs the login cookies (and the guest asset-review cookies). | Everyone has to sign in again, and guests on a review link start their session over. No data is lost. Make a new random value (A5's command works for it). |

**While a `CREDENTIALS_ENCRYPTION_KEY` change is in progress** (see `.env.example`), the old key is also set, as `CREDENTIALS_ENCRYPTION_KEY_OLD`. Keep that one in the password manager too until the change is finished, or values saved with the old key cannot be opened.

**Changing `BACKUP_ENCRYPTION_KEY`.** There is no command for this yet. Do not change it by hand. A changed key stops new backups until the lock in `vault-key.json` is re-wrapped under the new key. Also, once it is changed, the second vault's `vault-key.json` must be replaced with the new one, or the second copy stops, with the alert "The second copy of the backups could not be updated". Ask for help first.

**Check your saved copy works.** The monthly drill (section D) opens a backup with the copy from your password manager. If it passes, the saved key is right.

## D. The drills

A backup nobody has restored is not a backup. These two drills prove it works.

### D1. Monthly drill

**Who:** DJ. **Time:** about 15 minutes.

This restores the newest backup into a scratch database and compares every table. It also checks one older night, because the nightly check only ever reads the newest night. Use a scratch Neon branch (see A12) that is neither production nor the one you use for development, because the restore erases it.

0. **First, in Neon, open the scratch branch and choose Reset from parent.** The scratch branch was made at one moment. If a release has changed the database since, it is behind, and the drill fails with "the database refused the data". Reset gives it production's current tables. The drill erases its data anyway.

1. In PowerShell, in the project folder, bring the code up to date:

```powershell
cd "<your project folder>"
git pull
npm ci
npx prisma generate
```

2. Make the folder for key files (fine if it already exists):

```powershell
New-Item -ItemType Directory -Force "C:\secure" | Out-Null
```

Save the service account key file from your password manager as `C:\secure\service-account-key.json`. Then the scratch branch's address. Never type it. The line below reads it from the clipboard, so use the order from B5: paste the line into PowerShell, do NOT press Enter, copy the scratch branch's address from Neon, click back into PowerShell and press Enter:

```powershell
$env:RESTORE_DATABASE_URL = (Get-Clipboard -Raw).Trim()
```

Then these three lines, which do not use the clipboard:

```powershell
$env:GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON = Get-Content -Raw "C:\secure\service-account-key.json"
$env:GOOGLE_DRIVE_BACKUP_FOLDER_ID = "<the vault folder id>"
([uri]$env:RESTORE_DATABASE_URL).Host
```

The last line prints the host of the database you are about to erase. Compare it with the scratch branch's host in Neon. If it is the production host, **stop**.

3. Make the key file (delete it at the end). Do not make it with `>` or `Out-File`, which can write UTF-16 that the restore command cannot read. The line reads the clipboard, so again: paste the line into PowerShell, do NOT press Enter, copy `BACKUP_ENCRYPTION_KEY` from your password manager, click back and press Enter:

```powershell
(Get-Clipboard -Raw).Trim() | Set-Content -Encoding ascii -NoNewline "C:\secure\backup-key.txt"
```

4. If the host matched, run the checks. The first checks the newest night, the second an older night (pick a date from the `daily` folder about three weeks back; the vault keeps 30 nights, and if it is newer than that, use its oldest night, or skip the second check while the vault has only a few nights), the third restores the newest night into the scratch branch:

```powershell
npx tsx scripts/restore-from-drive-backup.ts --key-file "C:\secure\backup-key.txt" --verify-only
npx tsx scripts/restore-from-drive-backup.ts --key-file "C:\secure\backup-key.txt" --verify-only --run "<an older night, for example 2026-11-12>"
npx tsx scripts/restore-from-drive-backup.ts --key-file "C:\secure\backup-key.txt" --dry-run --allow-wipe
```

`--allow-wipe` is needed because the scratch branch already has data. Each `--verify-only` also opens 10 random uploaded files, so a different set is tested every month.

5. Clean up. Delete the key file, clear the clipboard (and Windows clipboard history), delete PowerShell's command history, then close the window:

```powershell
Remove-Item "C:\secure\backup-key.txt"
Remove-Item "C:\secure\service-account-key.json"
Remove-Item (Get-PSReadLineOption).HistorySavePath
```

**What good looks like:** `BACKUP VERIFIED: ...` twice and then `SCRATCH RESTORE VERIFIED: all <N> tables in the target match the backup's row counts.` Write the date down (a calendar note is fine, or a line in the Log at the bottom of `docs/credentials.md`).

If the Backups page is live and the scratch database is set up in Vercel (A12), the same checks are available in the browser, on a backup's restore options. Replacing the live data is never a browser button.

### D2. Quarterly cold copy drill

**Who:** DJ. **Time:** about an hour, mostly downloading.

This proves you can restore from a copy on a disk with no Google access at all.

1. On an external disk make a folder, for example `E:\vault-cold-copy`.
2. In Google Drive open the vault folder. Download the newest folder inside `monthly` (for example `2026-12`) and the `blobs` folder. Drive makes zip files. Unzip them so that these exist: `E:\vault-cold-copy\monthly\2026-12\manifest.json` and `E:\vault-cold-copy\blobs\main`. Every other quarter, do this from the second vault instead (sign in to the second Google account), so both copies get tested.
3. In Neon, choose Reset from parent on the scratch branch (D1, step 0). Do the project update (D1, step 1), make the `C:\secure` folder (the first line of D1, step 2) and make the key file (D1, step 3).
4. Make sure no Google variables are set:

```powershell
Remove-Item Env:GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON, Env:GOOGLE_DRIVE_BACKUP_FOLDER_ID -ErrorAction SilentlyContinue
```

Then the scratch branch's address, in the order from B5: paste this line into PowerShell, do NOT press Enter, copy the scratch branch's address from Neon, click back and press Enter:

```powershell
$env:RESTORE_DATABASE_URL = (Get-Clipboard -Raw).Trim()
```

Then print its host:

```powershell
([uri]$env:RESTORE_DATABASE_URL).Host
```

5. Check the host is the scratch branch's (stop if it is production), then restore from the disk:

```powershell
npx tsx scripts/restore-from-drive-backup.ts --from-folder "E:\vault-cold-copy" --run 2026-12 --key-file "C:\secure\backup-key.txt" --verify-only
npx tsx scripts/restore-from-drive-backup.ts --from-folder "E:\vault-cold-copy" --run 2026-12 --key-file "C:\secure\backup-key.txt" --dry-run --allow-wipe
```

6. Clean up as in D1, step 5 (delete the key file, clear the clipboard, delete the command history, close the window):

```powershell
Remove-Item "C:\secure\backup-key.txt"
Remove-Item (Get-PSReadLineOption).HistorySavePath
```

You must give `--run` a month, because a cold copy of only `monthly` has no `daily` folder for "newest" to look in. If you leave the `blobs` folder out of the copy, `--verify-only` reports the sample of uploaded files as missing. That is expected. `--dry-run` still works.

**What good looks like:** the same two good lines as the monthly drill. Write the date down.

## E. What each alert means

**Who:** DJ, or whoever receives the alert. **Time:** about 5 minutes per alert.

Alerts come three ways: a Slack message to every admin (or the team channel if no admin could be reached), the Backups page banner, and emails from the guardian script. Slack messages have a kicker "Backup", a title, and bullet lines.

### Slack alerts from the app

| Title and words | What it means | What to do |
|---|---|---|
| **The Google Drive backup failed**: `Google Drive refused the backup.` plus a hint | Google said no. Usually the folder is a normal My Drive folder, the service account is not a Contributor (or higher), or the Shared Drive's settings block outside accounts (A4). | Put the folder in a Shared Drive and add the service account as Contributor (A1, A3). If that is already right, check the Shared Drive settings (A4): the service account's address must still be allowed. |
| `BACKUP_ENCRYPTION_KEY does not open the backup vault, so nothing was backed up. Use the key that locked it (saved in the password manager).` | The key in Vercel is not the key that locked this vault. | Put the right key (from the password manager) into Vercel and redeploy. |
| `The backup vault is locked but BACKUP_ENCRYPTION_KEY is not set in Vercel, so nothing was backed up.` | The key variable went missing. The app will never write an unlocked backup into a locked vault. | Set it again and redeploy. |
| `The backup vault holds locked files but its vault-key.json is gone, so nothing was backed up. The backup runbook says how to bring it back.` | The lock file vanished from the vault root. | See "If `vault-key.json` is gone" below. |
| `BACKUP_ENCRYPTION_KEY is set but is not a usable key (it must be 32 random bytes written as base64), so nothing was backed up.` | The pasted key is damaged. | Paste it again from the password manager (A5 explains the format). |
| `A Google Drive backup setting in Vercel is missing or wrong, so nothing was backed up. Check the GOOGLE_DRIVE_ variables.` | A Drive variable is missing, has the whole link instead of the id, or the key is not valid JSON. | Check the variable names and values in A6. |
| `An older file in today's backup could not be checked or replaced, so the backup stopped.` and `Move or trash today's backup folder in the vault by hand, then press Back up now (or wait for the next run).` | Today's folder holds an older file from an earlier try (a database table file, the list of uploaded files, a progress record, or a second file with the same name; for example an unlocked file from before you set the key) that the app could not check or replace. The app stops rather than leave it next to the locked files. It says this in general words, whatever the exact cause. | In Drive, as Manager, move today's folder inside `daily` to the trash (only if it has no `manifest.json`, because a folder with one is a finished backup), then press **Back up now**, or wait for the next run. |
| `The backup stopped because of an unexpected problem. The Vercel function logs for /api/cron/backup-to-drive have the details.` | Something else. | Press **Back up now** once more. If it repeats, ask for help with the Vercel logs. |
| **The Google Drive backup is failing**: `There is no complete backup yet.` | No night has finished. | Finish setup (A9). |
| `No complete backup in the last 2 days. The newest complete backup is from <date>, <n> days ago.` | Nothing has finished for at least 3 days. | Look for an alert above that says why. Press **Back up now**. Check Drive is still shared with the service account. |
| **The Google Drive backup needs attention**: `<N> files in the newest backup (<date>) could not be copied, so it is only partly complete. The Backups page shows how many were skipped, not which ones.` (It says `1 file` for one, and `Some files` when the count is not known.) | A file was too big (over 200 MB) or could not be read. The database part is complete. | The Backups page shows only how many files were skipped, never their names. For the reasons, open that night's `manifest.json` in Drive and look under `skipped`. In a locked vault each entry shows `hidden:` and a code, not a name, and the names cannot be recovered from the vault (a known limit, see the end), so you can count the files and read the reasons but not name them. Press **Back up now** to try again (a finished night is not redone on the same day, so a retry helps only from the next day). A file over 200 MB is never copied, so keep a copy of it somewhere else. |
| `The newest backup (<date>) is not locked (not encrypted), so anyone who can open the vault in Google Drive can read it. Set BACKUP_ENCRYPTION_KEY in Vercel to turn locking on.` | That night was written without a key. | Make the key (A5), set it, redeploy. New nights will be locked. The unlocked nights stay readable until you start a new vault. |
| `The backup has not been checked (read back and tested) yet.` | The nightly read-back check has not run yet. | It runs at 09:30 UTC. If it keeps saying this, check the 09:30 cron in Vercel. |
| `The backup has not been checked (read back and tested) in the last 8 days. The last check was on <date>.` | The check stopped running. | Look at the Slack alerts and the 09:30 cron in Vercel. You can still check by hand on the Backups page, or with `--verify-only` (B6). |
| `The second copy of the backups has no complete backup yet.` | The second vault is set up but empty so far. | Wait for the next backups. If it stays empty, see the "second copy failed" alert below. Also check the second Shared Drive's outside access setting (A4): the service account lives outside that Google account's domain, and turning outside access off there can block it. |
| `The second copy of the backups is <n> days behind: it has <date>, but the main copy has <date>.` | The second vault is not keeping up. | Check the second vault is still shared with the service account (as Contributor) and has room, and that the second Shared Drive's outside access setting (A4) still lets the service account in. See the "second copy failed" alert below. |
| `Old backups are not being tidied up. There are <n> complete daily backups but only 30 should be kept, so the guardian script is not cleaning up (and the app's own cleanup is not either). Check that the guardian script is still running.` | More than 40 nights are stored. The guardian is not running. | In Apps Script check Triggers and Executions (A8). Run `installTrigger` again if the trigger is gone. |
| **Monthly backup copy failed**: `The first backup of the month could not be copied into the monthly folder ...` | The monthly copy did not finish. | It is tried again at the next backup. If it repeats, check the vault. |
| **Backup cleanup needs attention**: `Cleanup of old backups in the ... was refused: it would have removed more than one cleanup pass may. Nothing was deleted. Look at the Backups page.` | The safety limit stopped a big cleanup. Nothing was deleted. | Look at the Backups page and the vault. If the old nights are the ones you expect, move them to the Drive trash by hand. |
| `Cleanup of old backup files in the ... was skipped because the file list of a backup that is kept could not be read. Nothing was deleted.` | A kept backup has no readable `pool-refs.json`. | Nothing was deleted. Ask for help if it repeats. |
| `<n> backup folder(s) in the ... could not be read, so they were kept and not cleaned up.` | A `manifest.json` exists but cannot be read (a newer format or damage). Such a folder is kept, never trashed. | Run the check on that backup from the Backups page. |
| **Backup cleanup could not run**: `Old backups in the ... could not be cleaned up because Google Drive failed during the cleanup. ...` | Drive failed during cleanup. | It is tried again at the next backup. |
| **The backup vault could not be read**: `The backup finished, but the vault could not be listed afterwards, so the read-back check and the health check were skipped. ...` | A Drive hiccup after the backup. | They run again at the next backup. |
| **The backup check found a problem**: `<n> problem(s) in the latest backup.` and `Files affected: ...` | The read-back found a file that does not match its receipt. | Run the check from the Backups page. If a file is really damaged, a new backup cannot repair an old night. Use the same night from the second vault, or an earlier night (B6). |
| **The backup check was only partial**: `The newest backup was checked by file size and checksum only, not opened with BACKUP_ENCRYPTION_KEY, so its contents were not tested.` | The check could not open the files. The key may be wrong. | Check `BACKUP_ENCRYPTION_KEY` in Vercel against the password manager. |
| **The backup check could not run**: `The newest backup could not be read back and tested. ...` | The check itself failed. | It runs again at the next 09:30. |
| **The second copy of the backups failed**: `A setting for the second vault is missing or wrong, or it points at the same folder as the main vault. Check the GOOGLE_DRIVE_MIRROR_ variables in Vercel.` or `The second copy of the backups could not be updated. The main copy is fine. ...` | The second vault has a settings problem, a permission problem, or already holds a different lock (`vault-key.json`). | Check the second vault in Google Drive and the `GOOGLE_DRIVE_MIRROR_` names in Vercel. Check too that the second Shared Drive's outside access setting (A4) does not block the service account (a likely cause, because the service account is outside that Google account's domain). The main copy is fine meanwhile. |

### Emails from the guardian script

These come from your own Google account. If you have a second vault, its guardian (in the second Google account) sends the same emails to that account's mailbox, and they say "Main vault" too, because each guardian has only one vault. The subject starts with `Backup guardian:`. The guardian emails only when something is wrong, never to say all is well. The urgent ones repeat every day they last. The calmer ones come at most once a week.

| Subject and words | What it means | What to do |
|---|---|---|
| `no complete backup in the last 2 days (Main vault)`: `No complete backup in the last 2 days. The newest complete backup is from <date>, <n> days ago.` | Same as the Slack alert, but sent from outside the app, so it also reaches you when the app is down. | Open the Backups page and the Drive folder. Press **Back up now**. If the app is gone, go to section B. |
| `no complete backup yet (Main vault)`: `There is no complete backup in the vault.` | The vault has no finished night. | Finish setup (A9). |
| `cannot trash in the vault (Main vault)`: `the Google account running this script cannot move files to the trash in this vault (it needs the Manager role on the Shared Drive), so no old backups were cleaned up.` | The account running the script is not a Manager there. | Make that account a Manager of the Shared Drive. |
| `mass-deletion guard tripped (Main vault)`: `the cleanup wanted to move ... backup folders to the trash in one run, which is more than one run may do ..., so NOTHING was moved.` or `... unused files in blobs/ ... so NOTHING was moved from blobs/.` | The safety limit stopped a big cleanup. For backup folders it names them. | If those are the old nights you expect, move them to the Drive trash by hand. If it was files in `blobs/`, and the backups look healthy, check `blobs/` in Drive before trashing anything by hand. If not, look at the vault. |
| `a kept backup has no readable pool list (Main vault)`: `a kept backup has no readable pool-refs.json, so unused files in blobs/ are not being cleaned up ...` | Calm one. Old files in `blobs` are not being tidied. | Nothing urgent. Ask for help if it stays. |
| `backups with an unreadable manifest (Main vault)`: `these backup folders have a manifest.json this script cannot read ... so they are kept and never cleaned up` | Calm one. A `manifest.json` is damaged or a newer format. | Run the check on those nights from the Backups page. |
| `stopped early (Main vault)`: `stopped early because the time limit was reached. The next daily run carries on.` | Calm one. The vault is big. | Nothing to do. |
| `stopped early, backups not checked (Main vault)`: `stopped early because the time limit was reached before the guardian could check whether a recent complete backup exists, so the backups were NOT checked this time. The next daily run tries again.` | Urgent. The guardian ran out of time before it could tell whether a backup is missing. | Open the vault in Drive and look for a recent `daily` folder with a `manifest.json`. If this repeats every day, ask for help. |
| `could not finish (Main vault)`: `the guardian could not finish its check, so nothing may have been tidied.` | Drive failed, or a Script Property is wrong. | Check `VAULT_FOLDER_ID` in the Script Properties (A8). |
| `parent check failed (Main vault)` (only ever in a dry run: the log shows it as `PROBLEM: parent check failed for N of M item(s):`, and a dry run never sends a real email): `the dry run could not confirm that N of M item(s) are still in their folders (the last safety look before a real trash), so a real run would stop at them.` | The read-only look at the folders that hold the items the script would trash did not match. Nothing was changed. | Do not rely on the script yet. Check nobody moved or renamed things in the vault by hand, run `dryRunGuardian` again, and ask for help if it repeats. |

### If `vault-key.json` is gone

The alert says the lock file vanished. The app will not make a new lock for a vault that already holds locked files, because that would strand them.

1. Easiest: if you have a second vault, sign in to the second Google account, download its `vault-key.json`, and upload it into the main vault's root folder. It is the same file.
2. Otherwise rebuild it from any night that was written locked. Download that night's `manifest.json` (not a night whose `"encryption"` is `"none"`), and run this (change the two paths). The second to last line writes the file without a hidden marker at its start, which the app needs:

```powershell
$manifest = Get-Content -Raw -Encoding UTF8 "C:\secure\manifest.json" | ConvertFrom-Json
$json = @{ formatVersion = 1; encryption = $manifest.encryption } | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText("C:\secure\vault-key.json", $json)
```

3. Upload `C:\secure\vault-key.json` into the root of the vault folder in Google Drive (next to `daily`). Then press **Back up now**.

## F. The seven layers

**Who:** anyone who wants to know why it is built this way. **Time:** 5 minutes to read.

The vault is protected in layers, so one failure is not enough to lose everything. There are seven layers. The Backups page shows a "How your data is protected" list with six lines (the last column says which line belongs to which layer). Layers 1, 2 and 6 have no line on the page: Neon and Vercel look after the first two, and the cold copy is a drill you do yourself.

[SCREENSHOT TODO: Backups page, "How your data is protected" list (take after the page is live)]

| Layer | What it protects | Which failure it covers | What breaks if it is missing | Backups page line |
|---|---|---|---|---|
| 1. Neon's own history | The live database, for as far back as your Neon plan keeps history | A bad deploy, a wrong click or a deleted table, made recently | The quickest way back for yesterday afternoon's mistake. Nightly backups only reach back to the last night. Check how far back your plan reaches. | None (Neon manages it) |
| 2. Daily copy in Vercel Blob | The database rows (not the uploaded files), kept about a year | The database being damaged while Vercel still works | You would have only the copy in Google Drive. It lives in the same company as the app, so it goes if the Vercel account goes. | None (the older 03:00 UTC backup) |
| 3. The encrypted Google Drive vault | The database and every uploaded file | The whole app, database and Blob stores being gone | Nothing outside Neon and Vercel to rebuild from. | "Scrambled before it leaves the app" |
| 4. A second vault in a different Google account | The backups themselves | One Google account being hacked, closed or locked | One account problem could lose every backup. It protects best when it has its own guardian in the second account and its own service account. By default both vaults share one service account, and both keys would sit in the same Vercel project. | "A second copy in a different Google account" |
| 5. Out of the app's reach | The backups, from the app | A bug or a stolen app key trying to delete backups, or a cleanup mistake. Contributor cannot delete. The guardian does the tidying with a limit on how much it may remove, and Drive keeps older versions about 30 days and its Trash 30 days. | If the app could delete, a hacked app could erase the backups. If the guardian is missing, nobody emails you when backups stop, and old backups pile up. It does not stop a stolen key from replacing a file it can see: Drive keeps the old version about 30 days. | "The app can add files but cannot delete them", "A watcher outside the app", "Older copies tidied automatically" |
| 6. Cold copy on a disk | Your ability to restore with no Google at all | Google access gone, or Drive down, when you need it | A Google problem would block your restore. | None (the quarterly drill, D2) |
| 7. Zero errors: checking | Your trust that the backups can really be read | A silent bad file, a half-written file, or a wrong key found too late | You could hold 30 unreadable backups and not know. Every upload is checked against Google's checksum, the 09:30 run reads the newest back, and the monthly drill restores one for real. | "Checked by reading it back" |

## What is NOT covered, and the known limits

**Who:** DJ. **Time:** 5 minutes to read.

Be honest with yourself about these.

- **The live Google upload has not been run against real Google yet.** It is tested against a fake Drive. Your first backup (A9) is the real test, and step A13 runs it deliberately in a scratch folder. Watch the first backup.
- **The app calling itself to carry on a long backup has not run on a real deployment.** Each call copies for about 40 seconds. If the self-call does not work, only the two daily runs (03:30 and 09:30 UTC) carry a big backup forward, and you can run the cron address in A9 again by hand. Hobby's real time limit for a function is also unconfirmed.
- **The manifest is not signed.** The restore checks every file against `manifest.json` (and a locked file is tied to its own night and name), but nothing proves that `manifest.json` itself is genuine. Someone who could edit files in the vault could change it so a restore brings back less (for example, leaving a table out of it), and the restore might not say so. The add-only account, the second vault and the checks make this hard, but do not remove it. The same night in the second vault is the way to compare.
- **Add-only means cannot delete, not cannot change.** The app can still replace a file it can see, because it needs to finish a night's work. Drive keeps the older version of a replaced file for about 30 days, and that is the real protection. The second vault helps only if its service account is different, and even then both keys sit in Vercel. The nightly check reads only the newest night, so the monthly drill (D1), which also checks one older night, is what would show damage to older nights.
- **One backup per UTC day.** Once a day's backup is finished it is not made again that day, so **Back up now** cannot capture a change made after it.
- **Some names are not locked.** The contents are locked, but `manifest.json` stays readable: it lists table names, row counts, sizes of the files and the reasons for any skipped files. In a locked night the uploaded files are stored under meaningless names (ending in `.enc`, also in `pool-refs.json`), and a skipped file shows as `hidden:` and a code, so Drive shows no uploaded file name. Nights written before the key was set, and uploaded files copied before it was set, keep their readable names. Share the Shared Drive only with people who may see those names.
- **Files over 200 MB are not copied.** They are listed under "skipped" in that night's `manifest.json`, and the night shows as partial. In a locked night the entry shows `hidden:` and a code, and nothing maps that code back to a file name, so you can count the missing files but not name them. The Backups page shows the count only.
- **Nights written before you set the key stay readable** to anyone who can open the Drive until you start a new vault. That is why A5 comes first.
- **"Empty" means no team members.** The restore treats a database with no team members as empty. A restore replaces everything in the target database, so the target must be one you can afford to erase.
- **The live database check only compares with `DATABASE_URL`.** On a laptop that is normally the development database, so the restore command cannot tell production from any other database. Read the host in B5 yourself. The Sales history log is never wiped, so a target that already had history keeps those old rows.
- **Secrets, the code and Vercel settings are not in the backup.** The code is in GitHub. Keep the keys in section C.
- **No tool exists yet for rotating `BACKUP_ENCRYPTION_KEY`.**
- **Your Google plan must have Shared Drives.** Confirm this before you start.
- **The guardian's first real tidy-up usually only happens when a 31st nightly folder exists** (about a month in); an old unused uploaded file or an abandoned unfinished night, both older than 3 days, can be tidied earlier. Until then `dryRunGuardian` usually says there is nothing to trash, and its `parent check works` line (a check of a small sample) is what proves the safety look works before the first real tidy-up.
