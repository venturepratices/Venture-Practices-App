# Google Drive Backup Vault Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every day, copy every database row and every Vercel Blob file into a Google Drive folder DJ owns, keep 30 daily and 12 monthly copies, and prove with a tested restore that a brand-new app and a brand-new Postgres can be rebuilt from Drive alone.

**Architecture:** One `DriveStore` interface (list, upload, download, copy, trash) with three implementations: Google Drive (production), in-memory (unit tests), local folder (offline restore from a downloaded copy of the Drive folder). A resumable "tick" function does the work in time-boxed slices (database first, then files, then a manifest written last), driven by a daily Vercel cron plus an `after()` self-trigger. The restore is a library plus a CLI that verifies checksums, restores into a target Postgres, and compares every table to the manifest.

**Tech Stack:** Next.js 16 route handlers + `after()`, Prisma 7, `googleapis` (already a dependency), `@vercel/blob`, Node `zlib`/`crypto`, vitest. New dev-only dependencies: `@prisma/adapter-pg`, `pg` (restore into any plain Postgres, used by CI and by a replacement operator).

**Spec:** The task brief from the session that started this one (DJ's words: "a vault in there for all of our information in the app so that it can have a safety back up if ever the app got unexpectedly destroyed or gone"), plus `docs/safety-and-backup-audit-2026-11-14.md` weak points 1, 2, 3, 4, 5. Standing rules: `feedback_bulletproof_app`, `feedback_dj_handles_all_secrets`, `feedback_prototype_before_building_ui`, `feedback_always_mobile_optimized`.

## Global Constraints

- No em dashes anywhere in new code, comments, docs, commit messages or PR text.
- TDD: a failing test is committed-in-spirit before each implementation (write it, watch it fail, then implement).
- DJ handles ALL secrets. Code reads `process.env` only. Env var NAMES appear in docs; no values anywhere, no value ever typed back to chat.
- Touch only: `src/lib/drive/`, `src/lib/restore-snapshot.ts` (new), `src/app/api/cron/backup-to-drive/`, `src/app/(app)/ops/backups/`, `scripts/restore-from-drive-backup.ts`, `docs/`, `tests/lib/drive/`, `tests/integration/`, plus these small wiring edits: `vercel.json` (add cron entries), `.env.example` (add names), `.github/workflows/ci.yml` (add job), `package.json` (dev deps), `scripts/restore-from-backup.ts` (becomes a thin wrapper), `src/components/layout/sidebar.tsx` (one admin-only link). No sales module file is touched. `npm run check:sales-secrecy` must still pass.
- Vercel Hobby: crons run at most once a day per entry; every function has `export const maxDuration = 60`; a tick spends at most 40 seconds.
- The existing daily Blob backup (`/api/cron/backup`) stays exactly as it is. Drive is a second, independent copy.
- Cron route must call `checkBearer(request, process.env.CRON_SECRET)` and use the answer (enforced by `tests/lib/api-route-auth-guard.test.ts`). Never compare secrets with `===`.
- What is in the backup comes from the existing `createDatabaseSnapshot()` / `BACKUP_MODEL_KEYS`, so `tests/lib/backup-coverage.test.ts` keeps guarding it. No second list of tables.
- UI: approved mockup first (inside the real sidebar, top bar and app tokens), then code. Verify at 375px and desktop. Click every control before calling it verified.
- Retention: 30 daily + 12 monthly. Deletion means Drive trash (recoverable), never permanent delete.
- Read `node_modules/next/dist/docs/` for `after` and `maxDuration` before touching the route (done for this plan: `after` runs inside the route's `maxDuration`, so a longer job needs a new invocation).

## Decisions (the brief's eight questions)

| # | Question | Decision | Why |
|---|---|---|---|
| 1 | What exists | `createDatabaseSnapshot()` reads all 79 tables into one object; `/api/cron/backup` writes it to Vercel Blob daily; `restore-from-backup.ts` wipes and refills a DB. | Reuse the snapshot so the table list has one owner. |
| 2 | Format | One folder per run. `tables/<table>.part-0001.json.gz` (gzip JSON array, 20,000 rows per part), `blobs-index.json.gz`, and `manifest.json` (plain, written LAST). Manifest: `formatVersion`, `snapshotVersion` (=`BACKUP_VERSION`), `runId`, `startedAt`, `completedAt`, `commitSha` (`VERCEL_GIT_COMMIT_SHA`), `encryption: "none"`, `omittedTables`, per-table `rows` + `parts[{file,rows,bytes,sha256}]`, blob totals, `totalBytes`. | A run with no `manifest.json` is by definition incomplete, so "complete" needs no database flag. `commitSha` tells the restorer which schema to migrate to. |
| 3 | Blob files | Bytes are COPIED into Drive (a URL list is useless once the Vercel account is gone). To avoid re-uploading everything daily, files go to a shared pool `blobs/main/` and `blobs/assets/`, named `<pathname with / as __>__<etag first 8>`, uploaded once. Each run's `blobs-index.json.gz` lists `{store, pathname, size, sha256, etag, driveFileId}`. Pool files no retained manifest references are trashed during retention. Stores: main (`BLOB_READ_WRITE_TOKEN`/`BLOB_STORE_ID`) and assets (`ASSETS_READ_WRITE_TOKEN`). Skip the `backups/` prefix. | Deviation from "one self-contained folder per run": 30 daily copies of every file would be 30x the storage and bandwidth. The manifest still makes each run complete. |
| 4 | Auth | Service account, no end-user OAuth. Primary mode: a **Shared Drive** named "Venture Practices App Backup" with the service account added as Content manager (files are owned by the drive, no quota problem). Fallback mode: domain-wide delegation, impersonating DJ (`GOOGLE_DRIVE_IMPERSONATE_EMAIL`). All calls use `supportsAllDrives: true`. Scope `drive`. | Google service accounts cannot own files in a normal My Drive folder (`storageQuotaExceeded`), so "a folder DJ owns, shared with the service account" fails on first upload. Shared Drive needs Workspace Business Standard or above; DJ confirms. Delegation grants the key access to all of DJ's Drive, so it is the fallback only. |
| 5 | Layout | `<root>/README-HOW-TO-READ-THIS-BACKUP.txt`, `<root>/daily/YYYY-MM-DD/`, `<root>/monthly/YYYY-MM/`, `<root>/blobs/{main,assets}/`. | As briefed, plus the shared pool. |
| 6 | Retention | Newest 30 complete `daily/` folders and newest 12 `monthly/` folders survive; the rest go to Drive trash. The first complete run of each month is copied server-side into `monthly/YYYY-MM/`. Strict name patterns only; never touches anything else under the root; never deletes the newest complete run; never deletes a run younger than 3 days without a manifest (it may be resuming). | Retention is the one place a bug can destroy backups, so it is pure, tested, and conservative. |
| 7 | Verified restore | Library `src/lib/drive/restore.ts` + CLI. `--verify-only` (no database): download, check every sha256, byte size and row count against the manifest, check every pooled file. `--dry-run`: restore into `RESTORE_DATABASE_URL` (a scratch DB it may wipe), then compare every table to the manifest. Plain run: restore into an EMPTY database (refuses otherwise unless `--allow-wipe`), optionally `--blobs` to put files into a new Blob store and rewrite `AssetVersion.blobUrl`. The target variable is `RESTORE_DATABASE_URL`, never `DATABASE_URL`, and it refuses when the two are equal. `--from-folder <path>` reads a downloaded copy of the Drive folder, so recovery works even with no Google API access. | A backup nobody has restored is not a backup. Separate variable name means a stale production URL in a shell can never be wiped by accident. |
| 8 | Monitoring | On failure: Slack DM to every admin (resolved by `resolveSlackUserId`), falling back to `notifyChannel`. A second daily cron pass (09:30 UTC) resumes unfinished work and raises "no complete backup in 2 days" or "latest backup is partial". Optional independent watchdog: a 20-line Google Apps Script in DJ's Workspace that emails DJ if the newest folder in the vault is older than 2 days (works even if the whole app is gone). No new Prisma enum value, so no migration. | The in-app check cannot fire if Vercel is down; the Apps Script can. |

**Two deliberate deviations from the brief, for DJ's yes at review:**
1. The admin page's "Restore from this backup" dialog offers "Check this backup is intact" and "Test restore into the scratch database" (only when `BACKUP_SCRATCH_DATABASE_URL` is set). Replacing live data is NOT a browser button: a 60 second function cannot finish it, and one wrong click would wipe production. The dialog shows the exact command and links the runbook.
2. No app-level encryption in v1. Drive encrypts at rest, restricted to DJ and the service account; secrets inside rows are already encrypted or hashed. `sessions` and `verificationTokens` are left out of the Drive copy (login state, worthless after a restore). The manifest reserves `encryption` so a later PR can add it without a format break. **Loud runbook warning:** `CREDENTIALS_ENCRYPTION_KEY` must also live in DJ's password manager, not only in Vercel, or backed-up client passwords cannot be read after a disaster.

## Review Focus

Failure modes the brief implies but does not spell out, most likely first. Each has a pinning test in the owning task.

1. **Service account has no quota or only Viewer rights.** First upload fails with `storageQuotaExceeded` or 403. Expect a plain-English error ("use a Shared Drive, or add the service account as Content manager") from a startup probe that writes and deletes a tiny file. (Task 2)
2. **A run is killed mid-way.** The folder has files but no `manifest.json`. Expect: the next cron pass resumes without duplicating files, retention never counts it as a backup, `--run latest` skips it. (Tasks 3, 4, 5)
3. **One big or unreadable file.** A file over 500 MB or a Blob read that keeps failing must not wedge the run. Expect: database part completes and is restorable, run is marked `partial`, health goes to warning, admins are told. (Tasks 3, 4)
4. **Restore pointed at the live database.** `RESTORE_DATABASE_URL` equals `DATABASE_URL`, or the target already has team members. Expect a refusal with an explanation before any delete runs. (Task 5)
5. **Month and day edges.** Re-running on the same UTC day overwrites in place (no `-2` duplicates), the 31st rolls into the 1st correctly, and 31 complete daily runs keeps exactly 30. (Tasks 3, 4)

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/drive/types.ts` | `DriveStore`, `DriveEntry`, `BlobSource`, `BlobItem`, `Manifest`, `RunSummary` types |
| `src/lib/drive/format.ts` | Part naming, chunking, gzip/gunzip, sha256, manifest build and zod-validate, run-id helpers, pool file names |
| `src/lib/drive/config.ts` | `getDriveConfig()` (env parsing; raw JSON or base64 key), friendly config errors |
| `src/lib/drive/memory-store.ts` | In-memory `DriveStore` for tests |
| `src/lib/drive/local-folder-store.ts` | `DriveStore` over a downloaded folder on disk (offline restore) |
| `src/lib/drive/google-store.ts` | `DriveStore` over `googleapis` (auth, retry, resumable upload, write probe) |
| `src/lib/drive/blob-source.ts` | `BlobSource` over `@vercel/blob` for the two stores |
| `src/lib/drive/backup-run.ts` | `runBackupTick()` database then files then manifest, resumable |
| `src/lib/drive/retention.ts` | `planRetention()`, `applyRetention()`, `promoteMonthly()`, `sweepBlobPool()` |
| `src/lib/drive/runs.ts` | `listRuns()`, `readManifest()` (shared by retention, health, restore, admin page) |
| `src/lib/drive/health.ts` | `assessHealth()` |
| `src/lib/drive/alerts.ts` | `alertAdmins()` |
| `src/lib/drive/restore.ts` | `resolveRun()`, `loadSnapshot()`, `verifyBlobPool()`, `restoreBlobs()` |
| `src/lib/restore-snapshot.ts` | `restoreSnapshot()` and `countTables()` extracted from `scripts/restore-from-backup.ts` |
| `scripts/restore-from-drive-backup.ts` | The CLI |
| `src/app/api/cron/backup-to-drive/route.ts` | Cron entry, auth, self-trigger, retention, health |
| `src/app/(app)/ops/backups/` | Admin page, server actions, components |
| `tests/lib/drive/*.test.ts`, `tests/integration/drive-roundtrip.test.ts` | Unit and real-Postgres round trip |
| `docs/backup-restore-runbook.md`, `docs/backup-watchdog.gs` | Emergency procedure, optional watchdog |

---

### Task 1: Foundation (types, format, test stores, config)

Sequential, first. Everything else imports from it.

**Files:**
- Create: `src/lib/drive/types.ts`, `format.ts`, `config.ts`, `memory-store.ts`, `local-folder-store.ts`, `runs.ts`
- Test: `tests/lib/drive/format.test.ts`, `memory-store.test.ts`, `local-folder-store.test.ts`, `config.test.ts`, `runs.test.ts`, shared `store-contract.ts`

**Interfaces:**
- Produces (`types.ts`):
  - `DriveEntry = { id: string; name: string; isFolder: boolean; size: number | null; md5: string | null; modifiedTime: string; appProperties: Record<string, string> }`
  - `DriveStore = { rootId: string; ensureFolder(parentId, name): Promise<string>; list(folderId): Promise<DriveEntry[]>; upload(folderId, name, body: Buffer | Readable, opts?: { mimeType?: string; appProperties?: Record<string, string> }): Promise<DriveEntry>; download(fileId): Promise<Buffer>; openStream(fileId): Promise<Readable>; copy(fileId, folderId, name): Promise<DriveEntry>; trash(id): Promise<void>; checkWritable(): Promise<void> }`. `upload` REPLACES a same-name file in that folder (idempotent). `list` never returns trashed entries.
  - `BlobItem = { store: "main" | "assets"; pathname: string; size: number; etag: string; uploadedAt: string }`; `BlobSource = { list(): Promise<BlobItem[]>; open(item: BlobItem): Promise<Readable> }`.
  - `Manifest`, `TableEntry`, `PartEntry`, `RunSummary = { runId: string; folderId: string; kind: "daily" | "monthly"; complete: boolean; manifest: Manifest | null; ageDays: number }`.
- Produces (`format.ts`): `FORMAT_VERSION = 1`, `PART_ROWS = 20000`, `OMITTED_TABLES = ["sessions", "verificationTokens"]`, `dateKey(d: Date): string` (UTC `YYYY-MM-DD`), `monthKey(d)`, `isRunId(s)`, `isMonthId(s)`, `splitParts<T>(rows: T[]): T[][]` (an empty table still yields one empty part), `partFileName(table: string, n: number): string`, `gzipJson(v: unknown): Buffer`, `gunzipJson<T>(b: Buffer): T`, `sha256Hex(b: Buffer | string): string`, `poolFileName(item: BlobItem): string`, `parseManifest(text: string): Manifest` (zod, throws `ManifestError` with every problem listed).
- Produces (`config.ts`): `getDriveConfig(env = process.env): DriveConfig | null` returning `{ credentials, folderId, impersonate: string | null }`, `null` when neither variable is set, and throwing `DriveConfigError` with a plain message when only one is set or the JSON is unreadable. `credentials.client_email` is exposed for display; the private key is never logged.
- Produces: `class MemoryDriveStore implements DriveStore` (plus `files()` helper for assertions and `failNth(op: keyof DriveStore, n: number, error: Error)` for fault injection: the n-th future call of that operation throws once); `class LocalFolderStore implements DriveStore` (read-only: write methods throw).
- Produces (`runs.ts`, shared by Tasks 4, 5, 9): `readManifest(store: DriveStore, folderId: string): Promise<Manifest | null>` (null when `manifest.json` is absent, throws `ManifestError` when present but invalid); `listRuns(store: DriveStore, now: Date): Promise<RunSummary[]>` listing `daily/` and `monthly/` children whose names match `isRunId`/`isMonthId`, newest first, `complete` true only when a valid `manifest.json` exists, `ageDays` whole days between `now` and the run date (UTC), a run with an invalid manifest listed as incomplete.

- [ ] **Step 1: Write the failing tests.** `runs.test.ts` (on `MemoryDriveStore`): names that do not match the patterns are ignored; a folder without `manifest.json` is `complete: false`; newest first; `ageDays` for a run dated 3 days before `now` is 3. `format.test.ts`: `splitParts` of 45,000 rows gives parts of 20,000 / 20,000 / 5,000 and of `[]` gives one empty part; `gunzipJson(gzipJson(x))` deep-equals `x` for strings with unicode, nulls, nested JSON; `poolFileName({store:"assets",pathname:"assets/c1/a1/pic.png",etag:"abcdef1234"})` equals `"assets__c1__a1__pic.png__abcdef12"`; `dateKey(new Date("2026-12-31T23:59:59Z"))` equals `"2026-12-31"`; `parseManifest` of a manifest missing `tables` throws `ManifestError` whose message names `tables`. `config.test.ts`: both unset returns `null`; JSON and base64 forms of the key parse to the same credentials; only folder id set throws `DriveConfigError` mentioning `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON`; the error text never contains the private key. Store tests run one shared contract suite (`describeDriveStoreContract(makeStore)`) against `MemoryDriveStore` and `LocalFolderStore`: same-name upload replaces, `list` hides trashed, `copy` duplicates bytes, `ensureFolder` is idempotent.
- [ ] **Step 2: Run** `npx vitest run tests/lib/drive` and confirm every new test fails (modules missing).
- [ ] **Step 3: Implement** the files above. Contract suite is exported from `tests/lib/drive/store-contract.ts` so Task 2 reuses it.
- [ ] **Step 4: Run** `npx vitest run tests/lib/drive` and `npx tsc --noEmit`. Expected: all pass, no type errors.
- [ ] **Step 5: Commit** `feat(drive): backup format, store interface, test stores, config`.

---

### Task 2: Google Drive store

**Files:** Create `src/lib/drive/google-store.ts`. Test: `tests/lib/drive/google-store.test.ts`, `tests/integration/drive-live.test.ts` (skipped unless `GOOGLE_DRIVE_TEST_FOLDER_ID` and the key are set).

**Interfaces:**
- Consumes: `DriveStore`, `DriveEntry` (Task 1), `getDriveConfig`.
- Produces: `createGoogleDriveStore(config: DriveConfig, deps?: { drive?: drive_v3.Drive; sleep?: (ms: number) => Promise<void> }): DriveStore`; `class DriveAccessError extends Error` with a `hint` string.

- [ ] **Step 1: Write failing tests** against a hand-rolled fake `drive_v3.Drive`: runs the Task 1 contract suite; every call passes `supportsAllDrives: true`; a 429 then 200 retries with exponential backoff (injected `sleep`), 3 attempts then throws; a 403 with reason `storageQuotaExceeded` makes `checkWritable()` throw `DriveAccessError` whose hint contains "Shared Drive"; a 403 `insufficientFilePermissions` hint says "Content manager"; `upload` of a stream over 5 MB uses a resumable upload; `trash` sets `trashed: true` and never calls `files.delete`; the md5 returned by Drive is compared with the md5 of the bytes sent and a mismatch throws (this is the per-file integrity check).
- [ ] **Step 2: Run** the test file, confirm failure.
- [ ] **Step 3: Implement** with `google.auth.JWT({ email, key, scopes: ["https://www.googleapis.com/auth/drive"], subject: impersonate ?? undefined })`. `checkWritable()` uploads then trashes a 1-byte `.write-probe` in the root.
- [ ] **Step 4: Run** tests and typecheck. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): Google Drive store with retry and write probe`.

---

### Task 3: Backup run (database, files, manifest)

**Files:** Create `src/lib/drive/backup-run.ts`, `blob-source.ts`. Test: `tests/lib/drive/backup-run.test.ts`, `blob-source.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `BlobSource`, format helpers (Task 1); `createDatabaseSnapshot`, `BACKUP_VERSION`, `BACKUP_MODEL_KEYS` from `src/lib/backup.ts`.
- Produces: `runBackupTick(deps: { store: DriveStore; snapshot: () => Promise<DatabaseSnapshot>; blobs: BlobSource; commitSha: string | null; now: () => Date }, opts?: { budgetMs?: number }): Promise<TickResult>` where `TickResult = { runId: string; status: "in-progress" | "complete" | "partial"; uploaded: number; remaining: number; skipped: { pathname: string; reason: string }[] }`. Also `createBlobSource(env?: NodeJS.ProcessEnv): BlobSource` (main store and assets store, paged `list`, skips `backups/`, `open` streams `get()`).

Tick algorithm (the plan's one non-obvious design): (1) `runId = dateKey(now)`, `ensureFolder(daily/runId)`; if `manifest.json` exists return `complete`. (2) Database phase unless `db-index.json` exists in the folder: snapshot once, drop `OMITTED_TABLES`, split into parts, upload each part with md5 check, upload `db-index.json` last. (3) File phase: list both stores, list the pool, upload each missing item (stream, compute sha256, store `sha256` and `etag` in `appProperties`) until `budgetMs` is spent; files over 500 MB or failing twice go to `skipped`. (4) If nothing is missing, or the tick uploaded nothing (so retrying cannot help): write `blobs-index.json.gz`, then `manifest.json` LAST, return `complete` or `partial`. Otherwise return `in-progress`. The folder contents are the state, so no database table is needed.

- [ ] **Step 1: Write failing tests** with `MemoryDriveStore`, a fake snapshot of 3 tables, a fake `BlobSource`: complete run produces `manifest.json` whose per-table rows equal the snapshot counts and whose part sha256 values match the stored bytes; `sessions` and `verificationTokens` are absent and listed in `omittedTables`; using the REAL `createDatabaseSnapshot()` with `@/lib/prisma` mocked by a Proxy whose every `findMany` returns `[]`, the manifest holds exactly the snapshot's table keys minus `OMITTED_TABLES`, and the snapshot has `BACKUP_MODEL_KEYS.length` tables (guard against a table silently missing; note snapshot keys are plural, `BACKUP_MODEL_KEYS` entries are singular model names, so compare counts not names); a table with 45,000 rows makes 3 parts; budget 0 returns `in-progress` and a second call finishes, uploading no file twice; killing the store mid-way (`failNext("upload")`) leaves no `manifest.json` and the next tick completes; calling the tick twice on the same date leaves exactly one run folder and one copy of each file; an open() that always throws yields `partial` with that pathname in `skipped` and a restorable database part; a 600 MB item is skipped without being opened.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement** as described. Also upload `README-HOW-TO-READ-THIS-BACKUP.txt` to the root (plain English: what each folder is, how to open a `.json.gz`, where the runbook is).
- [ ] **Step 4: Run** tests, typecheck, and `npx vitest run tests/lib/backup-coverage.test.ts`. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): resumable backup run to Drive`.

---

### Task 4: Retention, health, alerts

**Files:** Create `src/lib/drive/retention.ts`, `health.ts`, `alerts.ts`. Test: `tests/lib/drive/retention.test.ts`, `health.test.ts`, `alerts.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `RunSummary`, `isRunId`, `isMonthId`, `parseManifest`, `listRuns`, `readManifest` (Task 1).
- Produces: `planRetention(input: { daily: { id: string; complete: boolean; ageDays: number }[]; monthly: string[]; keepDaily?: number; keepMonthly?: number }): { deleteDaily: string[]; deleteMonthly: string[] }`; `applyRetention(store: DriveStore, now: Date): Promise<{ trashedDaily: string[]; trashedMonthly: string[]; trashedPool: number; skippedPoolSweep: boolean }>`; `promoteMonthly(store: DriveStore, runId: string): Promise<boolean>`; `assessHealth(runs: RunSummary[], now: Date): { status: "ok" | "warning" | "failing"; lastCompleteRunId: string | null; reasons: string[] }`; `alertAdmins(message: { title: string; lines: string[] }): Promise<void>` (never throws).

- [ ] **Step 1: Write failing tests.** `planRetention`: 31 complete dailies keeps newest 30 and trashes the oldest; 13 monthlies keeps 12; names not matching `YYYY-MM-DD` or `YYYY-MM` are never in the result; an incomplete run younger than 3 days is kept and never counted toward the 30; an incomplete run older than 3 days is deleted; never deletes the newest complete run even with `keepDaily: 0`; month boundary: runs `2026-01-31` and `2026-02-01` are both kept and `promoteMonthly` for `2026-02-01` creates `monthly/2026-02` with copies of all files, and is a no-op when that month already exists. `sweepBlobPool` (via `applyRetention`): a pool file referenced by any retained manifest survives; an unreferenced one is trashed; if any retained manifest cannot be read, `skippedPoolSweep` is `true` and nothing is trashed. `assessHealth`: newest complete run 3 days old gives `failing` with a reason mentioning "2 days"; newest complete is partial gives `warning`; no runs gives `failing`; fresh complete gives `ok`. `alertAdmins`: DMs each admin with a resolvable Slack id, falls back to `notifyChannel` when none, swallows Slack errors.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement.** `alertAdmins` uses `prisma.teamMember.findMany({ where: { isAdmin: true } })`, `resolveSlackUserId`, `postSlackCard` (existing helpers in `src/lib/slack.ts`).
- [ ] **Step 4: Run** tests and typecheck. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): retention, health and admin alerts`.

---

### Task 5: Restore library and CLI

**Files:** Create `src/lib/restore-snapshot.ts`, `src/lib/drive/restore.ts`, `scripts/restore-from-drive-backup.ts`. Modify `scripts/restore-from-backup.ts` (thin wrapper). Test: `tests/lib/drive/restore.test.ts`, `tests/lib/restore-snapshot.test.ts` (pure parts), `tests/lib/drive/restore-cli-guards.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `parseManifest`, `gunzipJson`, `sha256Hex`, `listRuns`, `readManifest` (Task 1); `reviveDates`, `topologicalBatches`, `restoredBotToken`, `missingV3Tables` from `src/lib/restore-helpers.ts`.
- Produces (`restore-snapshot.ts`): `restoreSnapshot(prisma: PrismaClient, snapshot: RestorableSnapshot): Promise<{ restored: Record<string, number>; mismatches: [string, number, number][]; warnings: string[] }>` containing the existing wipe and insert order unchanged (moved, not rewritten); `countTables(prisma): Promise<Record<string, number>>`. `scripts/restore-from-backup.ts` calls it and prints exactly what it printed before.
- Produces (`restore.ts`): `resolveRun(store, ref: "latest" | string): Promise<{ runId; folderId; manifest }>` (`latest` means newest COMPLETE daily); `loadSnapshot(store, run): Promise<{ snapshot: RestorableSnapshot; report: VerifyReport }>` where a bad sha256, size, row count or missing part throws `BackupIntegrityError` listing every problem; `verifyBlobPool(store, run): Promise<VerifyReport>`; `restoreBlobs(store, run, targets): Promise<{ put: number; rewritten: number }>`; `assertSafeTarget(restoreUrl: string, liveUrl: string | undefined, teamMemberCount: number, allowWipe: boolean): void`.
- CLI flags: `--run <latest|YYYY-MM-DD|YYYY-MM>`, `--from-folder <path>`, `--verify-only`, `--dry-run`, `--allow-wipe`, `--blobs`. Env: `RESTORE_DATABASE_URL`, `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON`, `GOOGLE_DRIVE_BACKUP_FOLDER_ID`, and for `--blobs` `RESTORE_BLOB_READ_WRITE_TOKEN`, `RESTORE_ASSETS_READ_WRITE_TOKEN`. The client uses `PrismaNeon` for `*.neon.tech` hosts and `PrismaPg` otherwise.

- [ ] **Step 1: Write failing tests.** `restore.test.ts` (MemoryDriveStore holding a hand-built run): `latest` skips a newer folder that has no manifest; flipping one byte in a part throws `BackupIntegrityError` naming that file; deleting a part throws naming it; a manifest row count that disagrees with the part throws; `loadSnapshot` revives ISO strings to `Date`. `restore-cli-guards.test.ts`: `assertSafeTarget` throws when the two URLs are equal, throws when `teamMemberCount > 0` without `allowWipe`, passes for an empty target; `--verify-only` makes zero database calls (spy). `restore-snapshot.test.ts`: the existing `restore-helpers.test.ts` still passes untouched.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Move** the body of `main()` in `scripts/restore-from-backup.ts` into `restoreSnapshot` without changing any delete or insert line; then write `restore.ts` and the CLI. `--dry-run` prints `SCRATCH RESTORE VERIFIED` or `SCRATCH RESTORE FAILED` plus the mismatch table and sets the exit code.
- [ ] **Step 4: Run** `npx vitest run tests/lib` and typecheck. Expected: pass, including the unchanged `restore-helpers` tests.
- [ ] **Step 5: Commit** `feat(drive): verified restore library and CLI`.

---

### Task 6: Cron route and wiring

Needs Tasks 2, 3, 4.

**Files:** Create `src/app/api/cron/backup-to-drive/route.ts`, `src/lib/drive/advance.ts`. Modify `vercel.json`, `.env.example`. Test: `tests/api/backup-to-drive-route.test.ts`, `tests/lib/drive/advance.test.ts`.

**Interfaces:**
- Consumes: `getDriveConfig`, `createGoogleDriveStore`, `createBlobSource`, `runBackupTick`, `applyRetention`, `promoteMonthly`, `listRuns` (Task 1), `assessHealth`, `alertAdmins`, `createDatabaseSnapshot`, `checkBearer`.
- Produces: `GET(request: Request)`; exports `runtime = "nodejs"`, `dynamic = "force-dynamic"`, `maxDuration = 60`. Also `advanceBackup(options: { chain: number }): Promise<TickResult | { skipped: "drive-not-configured" }>` in `src/lib/drive/advance.ts`, shared with the admin "Back up now" action.

Behavior: 401 without the bearer. Drive not configured: 200 `{ ok: false, skipped: "drive-not-configured" }` plus a console warning (same pattern as missing Blob credentials). Otherwise `checkWritable()` once, then one tick. If `in-progress` and `chain < 20`, `after()` fires a fire-and-forget request to this same route (`?chain=n+1`, bearer `CRON_SECRET`, 5 second abort that is swallowed). If `complete`: `promoteMonthly`, `applyRetention`, then `assessHealth`, alerting on anything but `ok`. Any thrown error: log, alert admins, respond 500 with a fixed message (never the error text). `vercel.json` gets two entries for the path: `30 3 * * *` and `30 9 * * *` (the second resumes and acts as the quiet-day check).

- [ ] **Step 1: Write failing tests** (mock the drive modules): no header 401; wrong secret 401; unconfigured 200 skipped; `complete` calls promote, retention, health in that order; `in-progress` schedules exactly one `after` callback and none at `chain=20`; a throw calls `alertAdmins` once and returns 500 with no error text; `failing` health alerts, `ok` does not. `tests/lib/api-route-auth-guard.test.ts` must pass unchanged.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement** route, `advance.ts`, `vercel.json` entries, and `.env.example` blocks for the names in the table below.
- [ ] **Step 4: Run** `npx vitest run`, `npx tsc --noEmit`, `npm run lint`. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): daily Drive backup cron with resume pass`.

---

### Task 7: Round-trip integration test and CI job

Needs Tasks 3, 5.

**Files:** Create `tests/integration/drive-roundtrip.test.ts`, `tests/integration/helpers/scratch-db.ts`. Modify `.github/workflows/ci.yml`, `package.json` (dev deps `@prisma/adapter-pg`, `pg`, `@types/pg`).

**Interfaces:**
- Consumes: `runBackupTick`, `MemoryDriveStore`, `LocalFolderStore`, `loadSnapshot`, `restoreSnapshot`, `countTables`.
- Produces: `createScratchDatabase(adminUrl: string): Promise<{ url: string; drop(): Promise<void> }>` (creates a uniquely named database or schema, runs `prisma migrate deploy` against it so the real migrations, including the Sales audit-log trigger, are applied).

Gate: `describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)`. CI gets a second job `restore-roundtrip` with a `postgres:16` service and `INTEGRATION_DATABASE_URL` set, running only this file. Locally, DJ (or Claude with a throwaway server such as `prisma dev`) sets the variable; no secret is ever read from `.env`.

- [ ] **Step 1: Write the failing test.** Seed a source database through Prisma with at least one row in every model that can be created cheaply (team member, client, tasks with status options, assets, sales pipeline with deal and audit log, a bot token), including awkward values: unicode and emoji text, 1 MB string, null and populated JSON columns, dates at epoch and far future. Run `runBackupTick` into a `MemoryDriveStore` with a fake `BlobSource` of three files (0 bytes, 1 byte, 3 MB random). Assert 1: manifest rows equal live counts. Create a second scratch database, `loadSnapshot` then `restoreSnapshot`. Assert 2: for EVERY table in the manifest, rows from source and target are deeply equal after JSON normalization (the two expected differences are asserted explicitly: bot tokens come back `enabled: false, mustRotate: true`; omitted tables are empty). Assert 3: `restoreBlobs` into a fake target yields byte-identical files (sha256 equal). Assert 4 (kill test): run the backup with a store that throws on the 10th upload, confirm no manifest, `resolveRun("latest")` refuses it, resume to completion, then restore succeeds. Assert 5: the same run copied to a temp directory and read through `LocalFolderStore` restores identically (the "Drive is gone, I downloaded the folder" path).
- [ ] **Step 2: Run** `INTEGRATION_DATABASE_URL=... npx vitest run tests/integration/drive-roundtrip.test.ts` and confirm it fails for the expected reason (helpers missing), then after helpers exist, that any real mismatch is reported per table and per column.
- [ ] **Step 3: Implement** the helpers; fix any real restore defect the test finds in `restore-snapshot.ts` or the format (do not weaken the assertion).
- [ ] **Step 4: Run** the file until green, then `npx vitest run` (integration skipped without the variable) and push to confirm the CI job is green.
- [ ] **Step 5: Commit** `test(drive): real-Postgres backup and restore round trip`.

---

### Task 8: Admin page mockup (UI gate, runs in parallel from the start)

DJ's standing rule: no UI code before an approved mockup.

**Files:** Create `C:\Users\EG PRO SHOP\AppData\Local\Claude-Data\claude_pzs8sxrjxfjjc\side-session-notes\local_a702ee4b-6f1e-417a-b152-89d5dde54a27\mockups\drive-backups.html` (outside the repo), plus desktop and 375px screenshots beside it.

- [ ] **Step 1:** Read `src/app/(app)/layout.tsx`, `src/components/layout/sidebar.tsx`, `topbar.tsx`, the sales sync-health page for card style, and the app tokens (teal `#2d94c0`, coral `#f16857`, Apple system font stack, light and dark).
- [ ] **Step 2:** Build the mockup inside the real sidebar, top bar and breadcrumb ("Backups" under the admin area). Content: health banner (green "Last backup 4 hours ago, all 79 tables and 214 files, verified"; amber and red variants), a "Back up now" button, a 30-row run table (date, status, size, rows, files, verified) that becomes cards on a phone, a monthly list, a "Where it lives" box showing the Drive folder link and the service account email to share with, and the "Restore from this backup" dialog with its three choices (check intact, scratch test, replace live data = instructions and copy button).
- [ ] **Step 3:** Screenshot at 1280px and 375px; send the lead session ONE short message with the file paths asking DJ to approve or change it. Do not start Task 9 until the answer arrives.

---

### Task 9: Admin page `/ops/backups`

Needs Tasks 5, 6 and the approved mockup.

**Files:** Create `src/app/(app)/ops/backups/page.tsx`, `actions.ts`, `src/components/ops/backups/*.tsx`. Modify `src/components/layout/sidebar.tsx` (one admin-only link). Test: `tests/app/ops-backups-actions.test.ts`, `tests/components/ops-backups-dialog.test.ts`.

**Interfaces:**
- Consumes: `listRuns`, `assessHealth`, `advanceBackup`, `loadSnapshot`, `resolveRun`, `restoreSnapshot`, `requireAdmin`, `isAdmin`.
- Produces (server actions, each starts with `await requireAdmin()`): `runBackupNowAction(): Promise<{ ok: boolean; message: string }>` (schedules `advanceBackup` in `after()`); `verifyBackupAction(runId: string): Promise<{ ok: boolean; problems: string[] }>`; `scratchRestoreAction(runId: string): Promise<{ ok: boolean; mismatches: [string, number, number][] }>`, which refuses unless `BACKUP_SCRATCH_DATABASE_URL` is set and differs from `DATABASE_URL`, and sets `maxDuration = 60` on the page.

- [ ] **Step 1: Write failing tests:** every action rejects a non-admin; `scratchRestoreAction` refuses when the scratch URL is unset, or equals `DATABASE_URL`; `verifyBackupAction` returns the problem list for a corrupted fake run and never calls the database; the page answers `notFound()` for non-admins; the dialog's "replace live data" choice renders the command text and has no submit that calls any action.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement** to match the approved mockup exactly. Page shows health, last 30 runs, monthly list, folder link, service account email (from the key JSON's `client_email`, never the key). Empty and unconfigured states say exactly which variable is missing.
- [ ] **Step 4: Verify in the browser** with `preview_start`: load the page, click Back up now, open the dialog, click each choice, check console and network, resize to 375px and back. Run tests, typecheck, lint, `npm run check:sales-secrecy`.
- [ ] **Step 5: Commit** `feat(ops): backups page with verify and scratch restore`.

---

### Task 10: Runbook, watchdog script, PR

Last.

**Files:** Create `docs/backup-restore-runbook.md`, `docs/backup-watchdog.gs`, screenshots under `docs/images/backup/`. Modify `README.md` (one link), `ARCHITECTURE.md` (a short "Drive backup" paragraph), `docs/safety-and-backup-audit-2026-11-14.md` (mark weak points 1, 2, 3, 4, 5 as addressed once the first real run is verified).

- [ ] **Step 1: Write the runbook** in DJ's plain-English style: (A) one-time setup, step by step (create the Shared Drive, create the service account and key in Google Cloud, add the account to the drive as Content manager, copy the folder id, paste three variables into Vercel, redeploy, press Back up now, check the Drive folder and the admin page); (B) the emergency procedure, numbered and short: get the code at the manifest's `commitSha`, `npm ci`, create an empty Neon database, `npx prisma migrate deploy` with `DATABASE_URL` pointed at it, run the CLI with `--verify-only`, then `--dry-run`, then the real restore with `--blobs`, point a new Vercel project at it; (C) the keys that must live in DJ's password manager (`CREDENTIALS_ENCRYPTION_KEY`, the service account key, `AUTH_SECRET`); (D) the monthly drill (run `--dry-run`, record the date); (E) what each alert means. Screenshots: the admin page (from Task 9) and the Drive folder layout (diagram). Google Cloud console screenshots need DJ's own login, so the runbook marks those slots and the PR says so.
- [ ] **Step 2: Write `backup-watchdog.gs`** (time-driven daily; finds the newest folder under `daily/`; emails DJ if older than 2 days or if no folder exists) and its three-step install note.
- [ ] **Step 3: Full verification:** `npx vitest run`, `npx tsc --noEmit`, `npm run lint`, `npm run build:ci`, `npm run check:sales-secrecy`, the integration file against a real Postgres. Paste the actual output counts into the PR.
- [ ] **Step 4: Open one PR against master** with: env var NAMES to add in Vercel (table below), how to share the Drive, how to run the first backup (admin button, or the cron URL with DJ's own `CRON_SECRET`), how to run a verified restore, the two deviations from the brief, and what was not verified (the live Google Drive upload and the Preview-deploy self-trigger, unless DJ supplied a test folder).
- [ ] **Step 5: Reply to the lead** with the PR link, a 3-bullet plain-English summary, and the env var names.

---

## Environment variables DJ adds in Vercel (names only)

| Name | Required | What it is |
|---|---|---|
| `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` | yes | The service account key file contents (raw JSON or base64). Production only, Sensitive. |
| `GOOGLE_DRIVE_BACKUP_FOLDER_ID` | yes | The id of the "Venture Practices App Backup" folder in the Shared Drive. Not secret. |
| `GOOGLE_DRIVE_IMPERSONATE_EMAIL` | only for the fallback mode | DJ's Workspace email when using domain-wide delegation. |
| `BACKUP_SCRATCH_DATABASE_URL` | optional | A throwaway Neon branch, so the admin page can run a "test restore". Never the production branch. |
| existing | already set | `CRON_SECRET`, `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN` or `BLOB_STORE_ID`, `ASSETS_READ_WRITE_TOKEN`, `SLACK_BOT_TOKEN`, `NEXT_PUBLIC_APP_URL` |

For the emergency CLI on a laptop: `RESTORE_DATABASE_URL`, `RESTORE_BLOB_READ_WRITE_TOKEN`, `RESTORE_ASSETS_READ_WRITE_TOKEN`, and the two Google variables above (or `--from-folder`).

## Execution order

1. Task 1 alone (everything imports it).
2. In parallel, disjoint files: Tasks 2, 3, 4, 5 and Task 8 (mockup).
3. Task 6, then Task 7.
4. Ask for mockup approval, then Task 9.
5. Task 10.

## Self-review

- **Coverage:** brief items 1 to 8 map to Decisions 1 to 8; Phase 2 slices map to Tasks 2, 3, 4, 5, 6, 9; Phase 3 maps to Tasks 7 and 10; the "restore actually works" requirement is Task 7 assertions 2 to 5.
- **Type consistency:** `DriveStore`, `BlobSource`, `Manifest`, `RunSummary` are defined once in Task 1 and only consumed afterwards; `advanceBackup` is defined in Task 6 and consumed in Task 9; `restoreSnapshot` is defined in Task 5 and consumed in Tasks 7 and 9.
- **Proportion:** the plan holds signatures, test names, assertions and the one non-obvious algorithm (the tick); no function bodies.
- **Known unknowns to verify on a Preview deploy:** the 5 second fire-and-forget self-trigger keeps the second invocation running after the caller disconnects (the 09:30 pass is the safety net); real Blob volume (decides whether one tick is usually enough); Hobby's real `maxDuration`.
- **Not in this PR:** app-level encryption, a CSV exit export (audit item 5 is satisfied by readable JSON plus the README for now), and updating `storage-check` to report Drive usage.
