import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { drive_v3 } from "googleapis";

import type { DriveConfig } from "./config";
import { DriveAccessError, DriveIntegrityError, HINT_CONTRIBUTOR, HINT_SHARED_DRIVE } from "./errors";
import type { DriveCapabilities, DriveEntry, DriveStore } from "./types";

// The classes live in ./errors so every part of the vault throws and catches the same ones.
export { DriveAccessError, DriveIntegrityError } from "./errors";

/**
 * The DriveStore for Google Drive, written for this app's situation: the app's
 * service account is a CONTRIBUTOR on a Shared Drive. It can add and edit files
 * but cannot trash or delete them, so:
 *
 * - `upload` of an existing name edits that file in place (`files.update`),
 *   never delete-then-create;
 * - `trash` (only retention uses it, and only when `capabilities().canTrash`)
 *   sets `trashed: true`; `files.delete` is never called;
 * - `copy` onto a different same-name file trashes it first only when the role
 *   can, else it throws a DriveAccessError that says what to change.
 *
 * Every Drive call passes `supportsAllDrives: true`.
 *
 * Retry: HTTP 429, 500, 502, 503, 504 and 403 rateLimitExceeded or
 * userRateLimitExceeded are tried up to 3 times in total, waiting 500 ms and
 * then 1000 ms. googleapis's own retry (on for GET requests) is switched off so
 * this is the only retry policy and the wait is predictable. Network errors
 * with no HTTP status are not retried; callers resume at file level.
 *
 * Every write is checked: the md5 Drive reports must equal the md5 of the bytes
 * that were sent.
 *
 * googleapis (v174) cannot make resumable uploads: its create and update always
 * send `uploadType=media` or `multipart`. A body over 5 MB, and every stream,
 * therefore goes through Google's resumable protocol by hand over the same
 * authorised client (see uploadResumable).
 */

/** Raw HTTP, used only for resumable uploads (googleapis has no call for them). */
export type DriveRawRequest = {
  method: "POST" | "PATCH" | "PUT";
  url: string;
  params?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: Buffer | string;
};
/** `data` is the parsed JSON body when there is one, else the text ("" for an empty body). */
export type DriveRawResponse = { status: number; headers: Headers; data: unknown };

export type GoogleDriveStoreDeps = {
  /** A ready Drive client. Tests pass a fake; production builds one from the credentials. */
  drive?: drive_v3.Drive;
  /** Authorised raw HTTP for resumable uploads. Defaults to the service account's own client. */
  request?: (req: DriveRawRequest) => Promise<DriveRawResponse>;
  /** Waits `ms` milliseconds (the retry backoff). Tests pass an instant one. */
  sleep?: (ms: number) => Promise<void>;
};

/** A raw (resumable upload) request that Drive answered with an error status. */
class DriveHttpError extends Error {
  readonly status: number;
  readonly reason: string | undefined;
  constructor(status: number, reason: string | undefined) {
    super(`Google Drive answered HTTP ${status}${reason ? ` (${reason})` : ""}.`);
    this.name = "DriveHttpError";
    this.status = status;
    this.reason = reason;
  }
}

type DriveFile = drive_v3.Schema$File;
type JwtClient = InstanceType<(typeof import("googleapis"))["google"]["auth"]["JWT"]>;

const KIB = 1024;
const MIB = 1024 * KIB;

const FOLDER_MIME = "application/vnd.google-apps.folder";
const ENTRY_FIELDS = "id,name,mimeType,size,md5Checksum,modifiedTime,appProperties";
const PROBE_NAME = ".write-probe";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

/** A Buffer up to this size goes up in one request; anything bigger, and any stream, is resumable. */
const SMALL_UPLOAD_LIMIT = 5 * MIB;
/** Bytes per resumable chunk. Google needs every chunk but the last to be a multiple of 256 KiB. */
const CHUNK_SIZE = 8 * MIB;

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 500;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

/** Passed to every googleapis call: this file's retry is the only one. */
const NO_LIBRARY_RETRY = { retry: false } as const;

const CANNOT_REPLACE_HINT =
  "A file with this name is already in the destination with different content, and this role can add files but not trash them. Remove or rename the old file by hand, or give the service account the Content manager role.";

const escapeQuery = (value: string): string => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const md5Hex = (bytes: Buffer): string => createHash("md5").update(bytes).digest("hex");

export function createGoogleDriveStore(config: DriveConfig, deps: GoogleDriveStoreDeps = {}): DriveStore {
  return new GoogleDriveStore(config, deps);
}

class GoogleDriveStore implements DriveStore {
  readonly rootId: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private clients: Promise<{ auth: JwtClient; drive: drive_v3.Drive }> | undefined;

  constructor(
    private readonly config: DriveConfig,
    private readonly deps: GoogleDriveStoreDeps
  ) {
    this.rootId = config.folderId;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ---- DriveStore ----------------------------------------------------------

  async ensureFolder(parentId: string, name: string): Promise<string> {
    const folder = await this.call(async () => {
      const existing = await this.findByName(parentId, name, true);
      if (existing) return existing;
      const drive = await this.api();
      const created = await drive.files.create(
        { requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] }, fields: "id", supportsAllDrives: true },
        NO_LIBRARY_RETRY
      );
      return created.data;
    });
    return folder.id!;
  }

  async list(folderId: string): Promise<DriveEntry[]> {
    const entries: DriveEntry[] = [];
    let pageToken: string | undefined;
    do {
      const token = pageToken;
      const page = await this.call(async () => {
        const drive = await this.api();
        return drive.files.list(
          {
            q: `'${escapeQuery(folderId)}' in parents and trashed = false`,
            fields: `files(${ENTRY_FIELDS}),nextPageToken`,
            pageSize: 1000,
            pageToken: token,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
          },
          NO_LIBRARY_RETRY
        );
      });
      for (const file of page.data.files ?? []) entries.push(toEntry(file));
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken);
    return entries;
  }

  async upload(
    folderId: string,
    name: string,
    body: Buffer | Readable,
    opts?: { mimeType?: string; appProperties?: Record<string, string> }
  ): Promise<DriveEntry> {
    let sent: { file: DriveFile; md5: string };
    if (Buffer.isBuffer(body) && body.length <= SMALL_UPLOAD_LIMIT) {
      sent = { file: await this.uploadInOneRequest(folderId, name, body, opts), md5: md5Hex(body) };
    } else {
      sent = await this.uploadResumable(folderId, name, body, opts);
    }
    await this.verify(sent.file, name, sent.md5);
    return toEntry(sent.file);
  }

  async download(fileId: string): Promise<Buffer> {
    const stream = await this.openStream(fileId);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  }

  async openStream(fileId: string): Promise<Readable> {
    const response = await this.call(async () => {
      const drive = await this.api();
      return drive.files.get({ fileId, alt: "media", supportsAllDrives: true }, { responseType: "stream", ...NO_LIBRARY_RETRY });
    });
    return response.data as unknown as Readable;
  }

  async copy(fileId: string, folderId: string, name: string): Promise<DriveEntry> {
    const source = await this.call(async () => {
      const drive = await this.api();
      return (await drive.files.get({ fileId, fields: ENTRY_FIELDS, supportsAllDrives: true }, NO_LIBRARY_RETRY)).data;
    });
    const file = await this.call(async () => {
      // Looked up again on every attempt, so a copy whose answer was lost is found instead of repeated.
      const existing = await this.findByName(folderId, name, false);
      if (existing?.id) {
        if (existing.md5Checksum && existing.md5Checksum === source.md5Checksum) return existing;
        if (!(await this.readCapabilities()).canTrash) throw new DriveAccessError("Google Drive cannot replace the existing file.", CANNOT_REPLACE_HINT);
        await this.trashFile(existing.id);
      }
      const drive = await this.api();
      const response = await drive.files.copy(
        { fileId, requestBody: { name, parents: [folderId], appProperties: source.appProperties ?? {} }, fields: ENTRY_FIELDS, supportsAllDrives: true },
        NO_LIBRARY_RETRY
      );
      return response.data;
    });
    if (source.md5Checksum) await this.verify(file, name, source.md5Checksum);
    return toEntry(file);
  }

  async trash(id: string): Promise<void> {
    await this.call(() => this.trashFile(id));
  }

  async checkWritable(): Promise<void> {
    await this.atRoot(async () => {
      const probe = await this.upload(this.rootId, PROBE_NAME, Buffer.from("1"));
      // A Contributor cannot trash: its probe stays, and the next probe updates it in place.
      if ((await this.capabilities()).canTrash) await this.trash(probe.id);
    });
  }

  async capabilities(): Promise<DriveCapabilities> {
    return this.atRoot(() => this.call(() => this.readCapabilities()));
  }

  // ---- uploads -------------------------------------------------------------

  /** Up to 5 MB: one googleapis call (multipart), so each attempt can send a fresh stream of the same Buffer. */
  private async uploadInOneRequest(
    folderId: string,
    name: string,
    body: Buffer,
    opts?: { mimeType?: string; appProperties?: Record<string, string> }
  ): Promise<DriveFile> {
    const mimeType = opts?.mimeType;
    return this.call(async () => {
      // Looked up again on every attempt: a create whose answer was lost must be found, not repeated.
      const existing = await this.findByName(folderId, name, false);
      const drive = await this.api();
      // googleapis pipes the body, so it must be a stream.
      const media = { mimeType, body: Readable.from([body]) };
      if (existing?.id) {
        const response = await drive.files.update(
          {
            fileId: existing.id,
            requestBody: { appProperties: replacementProperties(existing, opts?.appProperties) as Record<string, string>, ...(mimeType ? { mimeType } : {}) },
            media,
            fields: ENTRY_FIELDS,
            supportsAllDrives: true,
          },
          NO_LIBRARY_RETRY
        );
        return response.data;
      }
      const response = await drive.files.create(
        {
          requestBody: { name, parents: [folderId], ...(mimeType ? { mimeType } : {}), ...(opts?.appProperties ? { appProperties: opts.appProperties } : {}) },
          media,
          fields: ENTRY_FIELDS,
          supportsAllDrives: true,
        },
        NO_LIBRARY_RETRY
      );
      return response.data;
    });
  }

  /**
   * Google's resumable protocol: one request opens a session, then the bytes go
   * up in 8 MiB chunks, each stating its place in the file (`Content-Range`).
   *
   * Retry rule for streams, kept simple: a stream can be read only once, so it
   * is never replayed. Opening the session is retried (nothing has been read
   * yet). Each chunk is held in memory while it is sent, so a failed chunk is
   * retried alone: ask Drive how many bytes it has, then send the rest of that
   * chunk. Any other failure, including the stream's own, is thrown, and the
   * caller starts the file again.
   */
  private async uploadResumable(
    folderId: string,
    name: string,
    body: Buffer | Readable,
    opts?: { mimeType?: string; appProperties?: Record<string, string> }
  ): Promise<{ file: DriveFile; md5: string }> {
    const session = await this.call(async () => {
      const existing = await this.findByName(folderId, name, false);
      return this.openSession(existing, folderId, name, opts);
    });

    const hash = createHash("md5");
    const blocks = chunksOf(body)[Symbol.asyncIterator]();
    let file: DriveFile | null = null;
    let offset = 0;
    let current = await blocks.next();
    if (current.done) file = await this.sendChunk(session, name, Buffer.alloc(0), 0, 0);
    while (!current.done) {
      const block = current.value;
      hash.update(block);
      // Reading one block ahead is how the last chunk is known, and it is the only chunk that states the total.
      const next = await blocks.next();
      file = await this.sendChunk(session, name, block, offset, next.done ? offset + block.length : null);
      offset += block.length;
      current = next;
    }
    if (!file) throw new Error(`Google Drive did not confirm the upload of "${name}".`);
    return { file, md5: hash.digest("hex") };
  }

  /** Asks Drive for an upload address for this file (a new one, or an edit of `existing`). */
  private async openSession(
    existing: DriveFile | null,
    folderId: string,
    name: string,
    opts?: { mimeType?: string; appProperties?: Record<string, string> }
  ): Promise<string> {
    const mimeType = opts?.mimeType;
    const headers = { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mimeType ?? "application/octet-stream" };
    const params = { uploadType: "resumable", supportsAllDrives: true, fields: ENTRY_FIELDS };
    const response = existing?.id
      ? await this.raw({
          method: "PATCH",
          url: `${UPLOAD_URL}/${encodeURIComponent(existing.id)}`,
          params,
          headers,
          body: JSON.stringify({ appProperties: replacementProperties(existing, opts?.appProperties), ...(mimeType ? { mimeType } : {}) }),
        })
      : await this.raw({
          method: "POST",
          url: UPLOAD_URL,
          params,
          headers,
          body: JSON.stringify({ name, parents: [folderId], ...(mimeType ? { mimeType } : {}), ...(opts?.appProperties ? { appProperties: opts.appProperties } : {}) }),
        });
    const location = response.headers.get("location");
    if (!location) throw new Error("Google Drive did not give an upload address.");
    return location;
  }

  /**
   * Sends one chunk (`offset` is where it starts in the file, `total` the file's
   * size when this is the last chunk). Returns the finished file when Drive says
   * the upload is complete, else null.
   */
  private async sendChunk(session: string, name: string, block: Buffer, offset: number, total: number | null): Promise<DriveFile | null> {
    const end = offset + block.length;
    let from = offset; // the first byte of this chunk that Drive does not have yet
    for (let attempt = 0; ; attempt++) {
      let answer: DriveRawResponse;
      try {
        const range = block.length === 0 ? `bytes */${total}` : `bytes ${from}-${end - 1}/${total ?? "*"}`;
        answer = await this.raw({ method: "PUT", url: session, headers: { "Content-Range": range }, body: block.subarray(from - offset) });
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS - 1 || !isRetryable(error)) throw error;
        await this.sleep(BASE_DELAY_MS * 2 ** attempt);
        // Did Drive keep any of it (or all of it)? A failure here is not retried: the upload fails and the caller starts over.
        answer = await this.raw({ method: "PUT", url: session, headers: { "Content-Range": `bytes */${total ?? "*"}` } });
      }
      if (answer.status === 200 || answer.status === 201) return answer.data as DriveFile;

      // 308: Drive has the file up to the byte named in the Range header.
      const kept = keptBytes(answer);
      if (kept < offset) throw new Error(`Google Drive lost part of "${name}" that it had already confirmed. Upload it again.`);
      if (kept >= end) return null;
      if (attempt >= MAX_ATTEMPTS - 1) throw new Error(`Google Drive keeps accepting only part of a chunk of "${name}".`);
      from = kept;
    }
  }

  // ---- single Drive calls (no retry of their own) --------------------------

  private async readCapabilities(): Promise<DriveCapabilities> {
    const drive = await this.api();
    const response = await drive.files.get(
      { fileId: this.rootId, fields: "capabilities(canAddChildren,canTrashChildren)", supportsAllDrives: true },
      NO_LIBRARY_RETRY
    );
    return { canAdd: response.data.capabilities?.canAddChildren === true, canTrash: response.data.capabilities?.canTrashChildren === true };
  }

  private async trashFile(id: string): Promise<void> {
    const drive = await this.api();
    await drive.files.update({ fileId: id, requestBody: { trashed: true }, fields: "id", supportsAllDrives: true }, NO_LIBRARY_RETRY);
  }

  /** The oldest live file (or folder) called exactly `name` in `parentId`, or null. */
  private async findByName(parentId: string, name: string, folder: boolean): Promise<DriveFile | null> {
    const drive = await this.api();
    const response = await drive.files.list(
      {
        q: `'${escapeQuery(parentId)}' in parents and trashed = false and name = '${escapeQuery(name)}' and mimeType ${folder ? "=" : "!="} '${FOLDER_MIME}'`,
        fields: `files(${ENTRY_FIELDS})`,
        orderBy: "createdTime",
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      },
      NO_LIBRARY_RETRY
    );
    return (response.data.files ?? []).find((file) => file.name === name) ?? null;
  }

  // ---- clients -------------------------------------------------------------

  /** Builds the service account client (and the Drive client on it) on first use, so the library only loads when needed. */
  private signedIn(): Promise<{ auth: JwtClient; drive: drive_v3.Drive }> {
    this.clients ??= (async () => {
      const { google } = await import("googleapis");
      // The key is read by name: `credentials` hides private_key from enumeration, so it must not be spread or copied.
      const auth = new google.auth.JWT({
        email: this.config.credentials.client_email,
        key: this.config.credentials.private_key,
        scopes: [DRIVE_SCOPE],
        subject: this.config.impersonate ?? undefined,
      });
      return { auth, drive: google.drive({ version: "v3", auth }) };
    })();
    return this.clients;
  }

  private async api(): Promise<drive_v3.Drive> {
    return this.deps.drive ?? (await this.signedIn()).drive;
  }

  /** One raw HTTP request. 4xx and 5xx become errors; 308 (resume incomplete) is an ordinary answer. */
  private async raw(req: DriveRawRequest): Promise<DriveRawResponse> {
    const response = this.deps.request ? await this.deps.request(req) : await this.signedInRequest(req);
    if (response.status >= 400) throw new DriveHttpError(response.status, reasonOf({ response: { data: response.data } }));
    return response;
  }

  private async signedInRequest(req: DriveRawRequest): Promise<DriveRawResponse> {
    const { auth } = await this.signedIn();
    const response = await auth.request<string>({
      url: req.url,
      method: req.method,
      params: req.params,
      headers: req.headers,
      data: req.body,
      responseType: "text",
      // Status codes are read here, not thrown by the library: 308 is the normal answer to a chunk.
      validateStatus: () => true,
      retry: false,
    });
    return { status: response.status, headers: response.headers, data: parseJson(response.data) };
  }

  // ---- retry, error translation, integrity ---------------------------------

  /** Runs `fn`, retrying the failures worth retrying, and explains the access problems a person can fix. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (error) {
          if (attempt >= MAX_ATTEMPTS - 1 || !isRetryable(error)) throw error;
          await this.sleep(BASE_DELAY_MS * 2 ** attempt);
        }
      }
    } catch (error) {
      throw explainAccess(error);
    }
  }

  /** For work on the root folder alone: a 404 there means it is missing or not shared with this account. */
  private async atRoot<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      throw new DriveAccessError("Google Drive cannot find the backup folder.", `Folder not found, or not shared with ${this.config.credentials.client_email}.`);
    }
  }

  /** Compares the checksum Drive reports with the one of the bytes that were sent. A bad file is trashed if the role allows it. */
  private async verify(file: DriveFile, name: string, expectedMd5: string): Promise<void> {
    if (file.md5Checksum === expectedMd5) return;
    if (file.id) await this.trash(file.id).catch(() => undefined);
    throw new DriveIntegrityError(
      `Google Drive stored "${name}" with checksum ${file.md5Checksum ?? "(none reported)"}, but the bytes sent have checksum ${expectedMd5}.`
    );
  }
}

/**
 * The body of an in-place replacement: Drive merges appProperties on update, so
 * keys that are no longer wanted are cleared with null, which makes the new set
 * replace the old one as a whole (like the other stores).
 */
function replacementProperties(existing: DriveFile, wanted: Record<string, string> | undefined): Record<string, string | null> {
  const cleared = Object.fromEntries(Object.keys(existing.appProperties ?? {}).map((key) => [key, null]));
  return { ...cleared, ...(wanted ?? {}) };
}

/** The body as blocks of CHUNK_SIZE bytes (the last one may be shorter, and an empty body gives none). */
async function* chunksOf(body: Buffer | Readable): AsyncGenerator<Buffer> {
  if (Buffer.isBuffer(body)) {
    for (let start = 0; start < body.length; start += CHUNK_SIZE) yield body.subarray(start, start + CHUNK_SIZE);
    return;
  }
  let pending: Buffer[] = [];
  let pendingLength = 0;
  for await (const piece of body) {
    let rest = Buffer.from(piece as Uint8Array);
    while (pendingLength + rest.length >= CHUNK_SIZE) {
      const take = CHUNK_SIZE - pendingLength;
      yield Buffer.concat([...pending, rest.subarray(0, take)]);
      pending = [];
      pendingLength = 0;
      rest = rest.subarray(take);
    }
    if (rest.length > 0) {
      pending.push(rest);
      pendingLength += rest.length;
    }
  }
  if (pendingLength > 0) yield Buffer.concat(pending);
}

/** How many bytes of the file Drive says it has, from the Range header of a 308 answer (no header: none). */
function keptBytes(response: DriveRawResponse): number {
  const match = /^bytes=0-(\d+)$/.exec(response.headers.get("range") ?? "");
  return match ? Number(match[1]) + 1 : 0;
}

function parseJson(text: string): unknown {
  if (typeof text !== "string" || text === "") return text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toEntry(file: DriveFile): DriveEntry {
  const isFolder = file.mimeType === FOLDER_MIME;
  return {
    id: file.id ?? "",
    name: file.name ?? "",
    isFolder,
    size: isFolder || file.size == null ? null : Number(file.size),
    md5: isFolder ? null : (file.md5Checksum ?? null),
    modifiedTime: file.modifiedTime ?? "",
    appProperties: file.appProperties ?? {},
  };
}

type ErrorShape = {
  status?: unknown;
  reason?: unknown;
  response?: { status?: unknown; data?: { error?: { errors?: { reason?: unknown }[] } } };
  errors?: { reason?: unknown }[];
};

/** The HTTP status of a failed Drive call (googleapis puts it on `status` and on `response.status`), if it has one. */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const shape = error as ErrorShape;
  const status = shape.status ?? shape.response?.status;
  return typeof status === "number" ? status : undefined;
}

/** Drive's machine-readable reason for a failure ("rateLimitExceeded", "storageQuotaExceeded"), if it gave one. */
function reasonOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const shape = error as ErrorShape;
  const reason = shape.reason ?? shape.response?.data?.error?.errors?.[0]?.reason ?? shape.errors?.[0]?.reason;
  return typeof reason === "string" ? reason : undefined;
}

function isRetryable(error: unknown): boolean {
  const status = statusOf(error);
  if (status === undefined) return false;
  if (RETRY_STATUSES.has(status)) return true;
  const reason = reasonOf(error);
  return status === 403 && reason !== undefined && RATE_LIMIT_REASONS.has(reason);
}

/** Turns the 403s that mean "wrong kind of folder" or "wrong role" into a DriveAccessError with a fix. Anything else is returned as it came. */
function explainAccess(error: unknown): unknown {
  if (statusOf(error) !== 403) return error;
  switch (reasonOf(error)) {
    case "storageQuotaExceeded":
      return new DriveAccessError("Google Drive would not store the file.", HINT_SHARED_DRIVE);
    case "insufficientFilePermissions":
    case "forbidden":
      return new DriveAccessError("Google Drive says this account is not allowed to do that.", HINT_CONTRIBUTOR);
    default:
      return error;
  }
}
