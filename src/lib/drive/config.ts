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
 * The second vault (the mirror) is read with the prefix GOOGLE_DRIVE_MIRROR:
 *
 *   GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON  optional: without it the first vault's key is reused
 *   GOOGLE_DRIVE_MIRROR_FOLDER_ID             turns the mirror on
 *   GOOGLE_DRIVE_MIRROR_IMPERSONATE_EMAIL     optional, never taken from the first vault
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

/** The prefix of the first vault's variables. Any other prefix is a second vault (GOOGLE_DRIVE_MIRROR). */
const PRIMARY_PREFIX = "GOOGLE_DRIVE";
const JSON_VAR = `${PRIMARY_PREFIX}_SERVICE_ACCOUNT_JSON`;

/** The three variable names of one vault. The first vault's folder is "..._BACKUP_FOLDER_ID", a second one's "..._FOLDER_ID". */
function variableNames(prefix: string): { json: string; folder: string; impersonate: string } {
  return {
    json: `${prefix}_SERVICE_ACCOUNT_JSON`,
    folder: prefix === PRIMARY_PREFIX ? `${prefix}_BACKUP_FOLDER_ID` : `${prefix}_FOLDER_ID`,
    impersonate: `${prefix}_IMPERSONATE_EMAIL`,
  };
}

/**
 * `prefix` picks which vault's variables to read (see the top of this file). A second vault with
 * a folder id but no key of its own reuses the first vault's key; its credentials are built by
 * the same code as any other (never copied), so `private_key` stays hidden from logs.
 */
export function getDriveConfig(env: Record<string, string | undefined> = process.env, prefix: string = PRIMARY_PREFIX): DriveConfig | null {
  const vars = variableNames(prefix);
  const isPrimary = prefix === PRIMARY_PREFIX;
  const ownKey = clean(env[vars.json]);
  const folderId = clean(env[vars.folder]);

  if (!ownKey && !folderId) return null;

  const reusedKey = !ownKey && !isPrimary ? clean(env[JSON_VAR]) : undefined;
  const rawKey = ownKey ?? reusedKey;
  const keyVar = reusedKey ? JSON_VAR : vars.json;
  const what = isPrimary ? "the Google Drive backup" : "the second vault";

  if (!rawKey) {
    const keyNames = isPrimary ? vars.json : `${vars.json} (or ${JSON_VAR}, which the second vault reuses)`;
    throw new DriveConfigError(`${vars.folder} is set but ${keyNames} is not. Set both to turn on ${what}, or remove both to leave it off.`);
  }
  if (!folderId) {
    throw new DriveConfigError(`${vars.json} is set but ${vars.folder} is not. Set both to turn on ${what}, or remove both to leave it off.`);
  }

  if (/[\s/]/.test(folderId)) {
    throw new DriveConfigError(
      `${vars.folder} should be only the folder id, the part of the folder's link after "folders/", not the whole link.`
    );
  }

  const impersonate = clean(env[vars.impersonate]);
  if (impersonate && !impersonate.includes("@")) {
    throw new DriveConfigError(`${vars.impersonate} should be an email address.`);
  }

  return {
    credentials: parseCredentials(rawKey, keyVar),
    folderId,
    impersonate: impersonate ?? null,
  };
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** `varName` is the variable the key came from, so a message names the right one. */
function parseCredentials(raw: string, varName: string): DriveCredentials {
  const account = parseObject(raw) ?? parseObject(Buffer.from(raw, "base64").toString("utf8"));
  if (!account) {
    throw new DriveConfigError(
      `${varName} is neither the service account's JSON key nor that JSON encoded as base64. Paste the whole downloaded key file again.`
    );
  }

  const clientEmail = account.client_email;
  if (typeof clientEmail !== "string" || !clientEmail.trim()) {
    throw new DriveConfigError(
      `${varName} has no client_email, so it does not look like a service account key. Use the JSON key file made for the service account.`
    );
  }
  const privateKey = account.private_key;
  if (typeof privateKey !== "string" || !privateKey.trim()) {
    throw new DriveConfigError(
      `${varName} has no private_key, so it does not look like a service account key. Use the JSON key file made for the service account.`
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
