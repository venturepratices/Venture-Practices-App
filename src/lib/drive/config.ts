/**
 * Reads the Google Drive backup settings from environment variables.
 *
 *   GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON  the service account key, raw JSON or base64 of that JSON
 *   GOOGLE_DRIVE_BACKUP_FOLDER_ID      the id of the vault folder (or Shared Drive) in Drive
 *   GOOGLE_DRIVE_IMPERSONATE_EMAIL     optional, only for domain-wide delegation
 *
 * Neither of the first two set means Drive backup is off (getDriveConfig
 * returns null). Exactly one set is a mistake and throws a DriveConfigError.
 *
 * Errors here are plain English, name the variable, and NEVER repeat any part
 * of the key: not the private key, and not the JSON parser's own message,
 * which can quote a piece of the text it choked on.
 */

/**
 * The parsed service account key. `private_key` is a NON-ENUMERABLE property:
 * read it by name (`credentials.private_key`, which is what the Google auth
 * library does), but do not spread or copy the object to carry it along (a
 * `{ ...credentials }` copy has no private_key). That is deliberate, so a
 * stray `console.log(config)` or `JSON.stringify(config)` never prints it.
 */
export type DriveCredentials = {
  client_email: string;
  private_key: string;
  [field: string]: unknown;
};

export type DriveConfig = {
  credentials: DriveCredentials;
  folderId: string;
  /** Set only when using domain-wide delegation: the person whose Drive the service account acts as. */
  impersonate: string | null;
};

export class DriveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriveConfigError";
  }
}

const JSON_VAR = "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON";
const FOLDER_VAR = "GOOGLE_DRIVE_BACKUP_FOLDER_ID";
const IMPERSONATE_VAR = "GOOGLE_DRIVE_IMPERSONATE_EMAIL";

export function getDriveConfig(env: Record<string, string | undefined> = process.env): DriveConfig | null {
  const rawKey = clean(env[JSON_VAR]);
  const folderId = clean(env[FOLDER_VAR]);

  if (!rawKey && !folderId) return null;
  if (!rawKey) {
    throw new DriveConfigError(
      `${FOLDER_VAR} is set but ${JSON_VAR} is not. Set both to turn on the Google Drive backup, or remove both to leave it off.`
    );
  }
  if (!folderId) {
    throw new DriveConfigError(
      `${JSON_VAR} is set but ${FOLDER_VAR} is not. Set both to turn on the Google Drive backup, or remove both to leave it off.`
    );
  }

  if (/[\s/]/.test(folderId)) {
    throw new DriveConfigError(
      `${FOLDER_VAR} should be only the folder id, the part of the folder's link after "folders/", not the whole link.`
    );
  }

  const impersonate = clean(env[IMPERSONATE_VAR]);
  if (impersonate && !impersonate.includes("@")) {
    throw new DriveConfigError(`${IMPERSONATE_VAR} should be an email address.`);
  }

  return {
    credentials: parseCredentials(rawKey),
    folderId,
    impersonate: impersonate ?? null,
  };
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseCredentials(raw: string): DriveCredentials {
  const account = parseObject(raw) ?? parseObject(Buffer.from(raw, "base64").toString("utf8"));
  if (!account) {
    throw new DriveConfigError(
      `${JSON_VAR} is neither the service account's JSON key nor that JSON encoded as base64. Paste the whole downloaded key file again.`
    );
  }

  const clientEmail = account.client_email;
  if (typeof clientEmail !== "string" || !clientEmail.trim()) {
    throw new DriveConfigError(
      `${JSON_VAR} has no client_email, so it does not look like a service account key. Use the JSON key file made for the service account.`
    );
  }
  const privateKey = account.private_key;
  if (typeof privateKey !== "string" || !privateKey.trim()) {
    throw new DriveConfigError(
      `${JSON_VAR} has no private_key, so it does not look like a service account key. Use the JSON key file made for the service account.`
    );
  }

  const credentials = { ...account, client_email: clientEmail.trim() } as DriveCredentials;
  // Pasted into some dashboards, the key's line breaks arrive as the two characters backslash and n.
  const normalizedKey = privateKey.replace(/\\n/g, "\n");
  // Not enumerable, so JSON.stringify, console.log, util.inspect, Object.keys and
  // a spread all leave it out: a stray log of the config cannot print the key.
  Object.defineProperty(credentials, "private_key", {
    value: normalizedKey,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return credentials;
}

/** The parsed value when `text` is a JSON object, else null. Never throws and never reports why. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
