/**
 * Outbound HighLevel client for the App -> HighLevel sync. Write-capable and
 * deliberately separate from `src/lib/highlevel.ts` (the read-only inbound
 * client).
 *
 * `getGhlCreds()` means "we have a token and a location" — the admin backfill
 * steps use it before DJ flips the enabled switch, so GHL_SYNC_ENABLED is
 * checked separately by `isGhlSyncEnabled()` (and by the drain, via
 * `getSyncConfig().enabled`). The split lets DJ do his cutover in the planned
 * order: add the token, run backfill, THEN flip the switch.
 */

const HL_BASE = "https://services.leadconnectorhq.com";
const PRIMARY_VERSION = "2021-07-28";
const FALLBACK_VERSION = "v3";
const REQUEST_TIMEOUT_MS = 15_000;

const BUCKET_CAPACITY = 100;
const BUCKET_WINDOW_MS = 10_000;

export type SendResult =
  | { ok: true; response: unknown }
  | { ok: false; retryable: boolean; error: string; status?: number };

export class GhlApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly body: unknown;

  constructor(status: number, message: string, retryable: boolean, body: unknown = null) {
    super(message);
    this.name = "GhlApiError";
    this.status = status;
    this.retryable = retryable;
    this.body = body;
  }
}

/** The error message when our own token bucket is empty, so the drain can stop the batch without burning an attempt. */
export const LOCAL_RATE_LIMIT_MESSAGE = "HighLevel rate limit reached, try again shortly";

export type GhlClient = {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
  put(path: string, body: unknown): Promise<unknown>;
  delete(path: string, body?: unknown): Promise<unknown>;
};

export type GhlCreds = { token: string; locationId: string };

/** The token and location, or null when either env var is unset. Does NOT check GHL_SYNC_ENABLED — use `isGhlSyncEnabled()` for that. */
export function getGhlCreds(): GhlCreds | null {
  const token = process.env.GHL_PRIVATE_INTEGRATION_TOKEN?.trim();
  const locationId = process.env.GHL_LOCATION_ID?.trim();
  if (!token || !locationId) return null;
  return { token, locationId };
}

/** Cheap env-only check (no DB hit) that scheduleGhlDrain uses before firing after(drain). */
export function isGhlSyncEnabled(): boolean {
  return process.env.GHL_SYNC_ENABLED === "true";
}

// --- Token bucket: 100 requests per 10 seconds, refilled continuously. ---
let bucketTokens = BUCKET_CAPACITY;
let bucketUpdatedAt = Date.now();

function takeToken(): boolean {
  const now = Date.now();
  bucketTokens = Math.min(BUCKET_CAPACITY, bucketTokens + ((now - bucketUpdatedAt) / BUCKET_WINDOW_MS) * BUCKET_CAPACITY);
  bucketUpdatedAt = now;
  if (bucketTokens < 1) return false;
  bucketTokens -= 1;
  return true;
}

// --- Version header: probed once per process, then cached. ---
let VERSION_HEADER: string | null = null;
let versionProbe: Promise<string> | null = null;

/** Test hook: forget the cached version header and refill the bucket. */
export function resetGhlClientState(): void {
  VERSION_HEADER = null;
  versionProbe = null;
  bucketTokens = BUCKET_CAPACITY;
  bucketUpdatedAt = Date.now();
}

function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const record = body as { message?: unknown; error?: unknown };
    const raw = record.message ?? record.error;
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) return raw.map(String).join("; ");
  }
  return typeof body === "string" && body ? body.slice(0, 300) : fallback;
}

async function rawRequest(
  creds: GhlCreds,
  version: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  if (!takeToken()) {
    throw new GhlApiError(429, LOCAL_RATE_LIMIT_MESSAGE, true);
  }
  let res: Response;
  try {
    res = await fetch(`${HL_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${creds.token}`,
        Version: version,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new GhlApiError(0, `network error: ${error instanceof Error ? error.message : String(error)}`, true);
  }

  const text = await res.text().catch(() => "");
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: keep the raw text as the body.
  }
  if (!res.ok) {
    const retryable = res.status === 429 || res.status >= 500;
    throw new GhlApiError(res.status, errorMessage(parsed, `HighLevel responded ${res.status}`), retryable, parsed);
  }
  return parsed;
}

function mentionsVersion(error: GhlApiError): boolean {
  return /version/i.test(`${error.message} ${JSON.stringify(error.body ?? "")}`);
}

async function probeVersion(creds: GhlCreds): Promise<string> {
  const path = `/locations/${encodeURIComponent(creds.locationId)}`;
  try {
    await rawRequest(creds, PRIMARY_VERSION, "GET", path);
    return PRIMARY_VERSION;
  } catch (first) {
    if (!(first instanceof GhlApiError)) throw first;
    if (first.retryable) throw first;
    if ((first.status !== 400 && first.status !== 401) || !mentionsVersion(first)) {
      throw new GhlApiError(first.status, `HighLevel rejected the token: ${first.message}`, false, first.body);
    }
    try {
      await rawRequest(creds, FALLBACK_VERSION, "GET", path);
      return FALLBACK_VERSION;
    } catch (second) {
      if (second instanceof GhlApiError && second.retryable) throw second;
      const message = second instanceof Error ? second.message : String(second);
      throw new GhlApiError(
        second instanceof GhlApiError ? second.status : 401,
        `HighLevel rejected the token on both API versions: ${message}`,
        false,
        second instanceof GhlApiError ? second.body : null,
      );
    }
  }
}

async function versionHeader(creds: GhlCreds): Promise<string> {
  if (VERSION_HEADER) return VERSION_HEADER;
  versionProbe ??= probeVersion(creds).then(
    (version) => {
      VERSION_HEADER = version;
      return version;
    },
    (error) => {
      versionProbe = null;
      throw error;
    },
  );
  return versionProbe;
}

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const creds = getGhlCreds();
  if (!creds) throw new GhlApiError(401, "HighLevel sync is not configured", false);
  const version = await versionHeader(creds);
  return rawRequest(creds, version, method, path, body);
}

export const hlGet = (path: string) => request("GET", path);
export const hlPost = (path: string, body: unknown) => request("POST", path, body);
export const hlPut = (path: string, body: unknown) => request("PUT", path, body);
export const hlDelete = (path: string, body?: unknown) => request("DELETE", path, body);

export const ghlClient: GhlClient = { get: hlGet, post: hlPost, put: hlPut, delete: hlDelete };
