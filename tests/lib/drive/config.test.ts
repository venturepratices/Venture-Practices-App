import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { DriveConfigError, getDriveConfig } from "@/lib/drive/config";

// Every value here is fake. The key text is distinctive on purpose, so a test
// can prove it never shows up in an error message.
const FAKE_KEY_BODY = "FAKE-DISTINCTIVE-KEY-BODY-9f3a7c1e";
const FAKE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${FAKE_KEY_BODY}\n-----END PRIVATE KEY-----\n`;

const SERVICE_ACCOUNT = {
  type: "service_account",
  project_id: "fake-project",
  client_email: "backup-bot@fake-project.iam.gserviceaccount.com",
  private_key: FAKE_PRIVATE_KEY,
};

const JSON_VAR = "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON";
const FOLDER_VAR = "GOOGLE_DRIVE_BACKUP_FOLDER_ID";
const IMPERSONATE_VAR = "GOOGLE_DRIVE_IMPERSONATE_EMAIL";

const asBase64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

function errorFrom(env: Record<string, string | undefined>): DriveConfigError {
  try {
    getDriveConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(DriveConfigError);
    return error as DriveConfigError;
  }
  throw new Error("expected getDriveConfig to throw");
}

describe("getDriveConfig", () => {
  it("returns null when neither variable is set", () => {
    expect(getDriveConfig({})).toBeNull();
  });

  it("treats empty and whitespace-only values as not set", () => {
    expect(getDriveConfig({ [JSON_VAR]: "", [FOLDER_VAR]: "   " })).toBeNull();
  });

  it("returns the parsed credentials, the folder id and no impersonation by default", () => {
    const config = getDriveConfig({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [FOLDER_VAR]: "folder-123" });
    expect(config).not.toBeNull();
    expect(config!.folderId).toBe("folder-123");
    expect(config!.impersonate).toBeNull();
    expect(config!.credentials.client_email).toBe(SERVICE_ACCOUNT.client_email);
    expect(config!.credentials.private_key).toBe(FAKE_PRIVATE_KEY);
    expect(config!.credentials.project_id).toBe("fake-project");
  });

  it("reads the same credentials from raw JSON and from base64 of the JSON", () => {
    const json = JSON.stringify(SERVICE_ACCOUNT);
    const fromJson = getDriveConfig({ [JSON_VAR]: json, [FOLDER_VAR]: "f" });
    const fromBase64 = getDriveConfig({ [JSON_VAR]: asBase64(json), [FOLDER_VAR]: "f" });
    expect(fromBase64).toEqual(fromJson);
    expect(fromBase64!.credentials.client_email).toBe(SERVICE_ACCOUNT.client_email);
  });

  it("reads base64 that was made URL-safe, and base64 wrapped in whitespace", () => {
    const json = JSON.stringify(SERVICE_ACCOUNT);
    const urlSafe = asBase64(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(getDriveConfig({ [JSON_VAR]: urlSafe, [FOLDER_VAR]: "f" })!.credentials.client_email).toBe(SERVICE_ACCOUNT.client_email);
    expect(getDriveConfig({ [JSON_VAR]: `\n  ${asBase64(json)}\n`, [FOLDER_VAR]: "f" })!.credentials.client_email).toBe(
      SERVICE_ACCOUNT.client_email
    );
  });

  it("turns literal backslash-n sequences in the private key into real newlines", () => {
    const withLiteralBackslashN = { ...SERVICE_ACCOUNT, private_key: FAKE_PRIVATE_KEY.replace(/\n/g, "\\n") };
    expect(withLiteralBackslashN.private_key).not.toContain("\n");

    const config = getDriveConfig({ [JSON_VAR]: JSON.stringify(withLiteralBackslashN), [FOLDER_VAR]: "f" });

    expect(config!.credentials.private_key).toBe(FAKE_PRIVATE_KEY);
  });

  it("leaves a key that already has real newlines exactly as it is", () => {
    const config = getDriveConfig({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [FOLDER_VAR]: "f" });
    expect(config!.credentials.private_key).toBe(FAKE_PRIVATE_KEY);
  });

  it("reads the optional impersonation email", () => {
    const config = getDriveConfig({
      [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT),
      [FOLDER_VAR]: "f",
      [IMPERSONATE_VAR]: " dj@example.com ",
    });
    expect(config!.impersonate).toBe("dj@example.com");
  });

  it("trims the folder id", () => {
    expect(getDriveConfig({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [FOLDER_VAR]: "  abc_DEF-123\n" })!.folderId).toBe("abc_DEF-123");
  });

  it("keeps the private key out of JSON.stringify, console.log and util.inspect, but still readable by name", () => {
    const config = getDriveConfig({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [FOLDER_VAR]: "folder-123" })!;

    // Read by property name, which is how the Google auth library takes it.
    expect(config.credentials.private_key).toBe(FAKE_PRIVATE_KEY);

    // A stray log or serialization of the whole config must not print it.
    const printed = [
      JSON.stringify(config),
      JSON.stringify(config.credentials),
      inspect(config, { depth: 10 }),
      inspect(config.credentials, { depth: 10 }),
      String(Object.keys(config.credentials)),
    ].join("\n");
    expect(printed).not.toContain(FAKE_KEY_BODY);
    expect(printed).not.toContain("PRIVATE KEY");
    expect(Object.keys(config.credentials)).not.toContain("private_key");

    // The harmless fields still show, so a log line is still useful.
    expect(printed).toContain(SERVICE_ACCOUNT.client_email);
    expect(printed).toContain("folder-123");
  });

  it("gives the same private key from the JSON and base64 forms (toEqual cannot see hidden fields)", () => {
    const json = JSON.stringify(SERVICE_ACCOUNT);
    const fromJson = getDriveConfig({ [JSON_VAR]: json, [FOLDER_VAR]: "f" })!;
    const fromBase64 = getDriveConfig({ [JSON_VAR]: asBase64(json), [FOLDER_VAR]: "f" })!;
    expect(fromBase64.credentials.private_key).toBe(fromJson.credentials.private_key);
    expect(fromJson.credentials.private_key).toBe(FAKE_PRIVATE_KEY);
  });

  it("reads process.env when no environment is passed", () => {
    const saved = { json: process.env[JSON_VAR], folder: process.env[FOLDER_VAR] };
    try {
      process.env[JSON_VAR] = JSON.stringify(SERVICE_ACCOUNT);
      process.env[FOLDER_VAR] = "from-process-env";
      expect(getDriveConfig()!.folderId).toBe("from-process-env");
    } finally {
      for (const [name, value] of [[JSON_VAR, saved.json], [FOLDER_VAR, saved.folder]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("getDriveConfig errors", () => {
  it("names GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON when only the folder id is set", () => {
    const error = errorFrom({ [FOLDER_VAR]: "folder-123" });
    expect(error.message).toContain(JSON_VAR);
    expect(error.message).toContain(FOLDER_VAR);
  });

  it("names GOOGLE_DRIVE_BACKUP_FOLDER_ID when only the key is set, and never prints the key", () => {
    const error = errorFrom({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT) });
    expect(error.message).toContain(FOLDER_VAR);
    expectNoSecret(error);
  });

  it("says plainly that the key is neither JSON nor base64, and never prints it", () => {
    // Truncated JSON that still contains the key text: the sort of thing a bad paste produces.
    const truncated = `{"client_email":"a@b.example","private_key":"${FAKE_KEY_BODY}"`;
    const error = errorFrom({ [JSON_VAR]: truncated, [FOLDER_VAR]: "f" });
    expect(error.message).toContain(JSON_VAR);
    expect(error.message).toMatch(/JSON/);
    expectNoSecret(error);
  });

  it("reports base64 that decodes to something that is not JSON, without printing it", () => {
    const error = errorFrom({ [JSON_VAR]: asBase64(`not json ${FAKE_KEY_BODY}`), [FOLDER_VAR]: "f" });
    expect(error.message).toContain(JSON_VAR);
    expectNoSecret(error);
  });

  it("rejects JSON that is not an object", () => {
    for (const value of ["123", '"just a string"', "[]", "null"]) {
      const error = errorFrom({ [JSON_VAR]: value, [FOLDER_VAR]: "f" });
      expect(error.message).toContain(JSON_VAR);
    }
  });

  it("names client_email when it is missing, and never prints the key", () => {
    const withoutEmail: Partial<typeof SERVICE_ACCOUNT> = { ...SERVICE_ACCOUNT };
    delete withoutEmail.client_email;
    const error = errorFrom({ [JSON_VAR]: JSON.stringify(withoutEmail), [FOLDER_VAR]: "f" });
    expect(error.message).toContain("client_email");
    expect(error.message).toContain(JSON_VAR);
    expectNoSecret(error);
  });

  it("names private_key when it is missing or empty", () => {
    const withoutKey: Partial<typeof SERVICE_ACCOUNT> = { ...SERVICE_ACCOUNT };
    delete withoutKey.private_key;
    for (const account of [withoutKey, { ...SERVICE_ACCOUNT, private_key: "  " }]) {
      const error = errorFrom({ [JSON_VAR]: JSON.stringify(account), [FOLDER_VAR]: "f" });
      expect(error.message).toContain("private_key");
    }
  });

  it("explains a folder id that is really a link", () => {
    const error = errorFrom({
      [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT),
      [FOLDER_VAR]: "https://drive.google.com/drive/folders/abc123",
    });
    expect(error.message).toContain(FOLDER_VAR);
    expect(error.message).toMatch(/folders\//);
    expectNoSecret(error);
  });

  it("explains an impersonation value that is not an email address", () => {
    const error = errorFrom({
      [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT),
      [FOLDER_VAR]: "f",
      [IMPERSONATE_VAR]: "dj",
    });
    expect(error.message).toContain(IMPERSONATE_VAR);
  });

  it("is a DriveConfigError with its own name", () => {
    const error = errorFrom({ [FOLDER_VAR]: "x" });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("DriveConfigError");
  });
});

function expectNoSecret(error: Error): void {
  const everything = [error.message, error.stack ?? "", JSON.stringify(error, Object.getOwnPropertyNames(error))].join("\n");
  expect(everything).not.toContain(FAKE_KEY_BODY);
  expect(everything).not.toContain("PRIVATE KEY");
}

describe("getDriveConfig with a prefix (the second vault)", () => {
  const MIRROR = "GOOGLE_DRIVE_MIRROR";
  const MIRROR_JSON_VAR = "GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON";
  const MIRROR_FOLDER_VAR = "GOOGLE_DRIVE_MIRROR_FOLDER_ID";
  const MIRROR_IMPERSONATE_VAR = "GOOGLE_DRIVE_MIRROR_IMPERSONATE_EMAIL";

  const MIRROR_ACCOUNT = {
    ...SERVICE_ACCOUNT,
    client_email: "mirror-bot@other-project.iam.gserviceaccount.com",
    private_key: FAKE_PRIVATE_KEY.replace(FAKE_KEY_BODY, "OTHER-MIRROR-KEY-BODY-55d2"),
  };

  function mirrorErrorFrom(env: Record<string, string | undefined>): DriveConfigError {
    try {
      getDriveConfig(env, MIRROR);
    } catch (error) {
      expect(error).toBeInstanceOf(DriveConfigError);
      return error as DriveConfigError;
    }
    throw new Error("expected getDriveConfig to throw");
  }

  it("is off (null) when no mirror variable is set, even when the primary is fully set", () => {
    expect(getDriveConfig({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [FOLDER_VAR]: "primary-folder" }, MIRROR)).toBeNull();
  });

  it("reads the mirror's own key, folder id and impersonation email", () => {
    const config = getDriveConfig(
      {
        [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT),
        [FOLDER_VAR]: "primary-folder",
        [IMPERSONATE_VAR]: "primary-person@example.com",
        [MIRROR_JSON_VAR]: JSON.stringify(MIRROR_ACCOUNT),
        [MIRROR_FOLDER_VAR]: "mirror-folder",
        [MIRROR_IMPERSONATE_VAR]: "mirror-person@example.com",
      },
      MIRROR
    );
    expect(config!.folderId).toBe("mirror-folder");
    expect(config!.impersonate).toBe("mirror-person@example.com");
    expect(config!.credentials.client_email).toBe(MIRROR_ACCOUNT.client_email);
    expect(config!.credentials.private_key).toBe(MIRROR_ACCOUNT.private_key);
  });

  it("reuses the primary key when only the mirror folder id is set", () => {
    const config = getDriveConfig(
      { [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [FOLDER_VAR]: "primary-folder", [MIRROR_FOLDER_VAR]: "mirror-folder" },
      MIRROR
    );
    expect(config!.folderId).toBe("mirror-folder");
    expect(config!.credentials.client_email).toBe(SERVICE_ACCOUNT.client_email);
    expect(config!.credentials.private_key).toBe(FAKE_PRIVATE_KEY);
  });

  it("keeps private_key non-enumerable on the reused credentials (a log of the config never prints it)", () => {
    const config = getDriveConfig(
      { [JSON_VAR]: asBase64(JSON.stringify(SERVICE_ACCOUNT)), [FOLDER_VAR]: "primary-folder", [MIRROR_FOLDER_VAR]: "mirror-folder" },
      MIRROR
    )!;
    expect(config.credentials.private_key).toBe(FAKE_PRIVATE_KEY);
    expect(Object.keys(config.credentials)).not.toContain("private_key");
    const printed = [JSON.stringify(config), inspect(config, { depth: 10 })].join("\n");
    expect(printed).not.toContain(FAKE_KEY_BODY);
    expect(printed).not.toContain("PRIVATE KEY");
  });

  it("does not hand the primary's impersonation email to the mirror (it is another account)", () => {
    const config = getDriveConfig(
      {
        [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT),
        [FOLDER_VAR]: "primary-folder",
        [IMPERSONATE_VAR]: "primary-person@example.com",
        [MIRROR_FOLDER_VAR]: "mirror-folder",
      },
      MIRROR
    );
    expect(config!.impersonate).toBeNull();
  });

  it("names the mirror folder variable when only the mirror key is set", () => {
    const error = mirrorErrorFrom({ [MIRROR_JSON_VAR]: JSON.stringify(MIRROR_ACCOUNT) });
    expect(error.message).toContain(MIRROR_FOLDER_VAR);
    expect(error.message).not.toContain("OTHER-MIRROR-KEY-BODY-55d2");
  });

  it("names both keys when the mirror folder id is set and no key exists anywhere", () => {
    const error = mirrorErrorFrom({ [MIRROR_FOLDER_VAR]: "mirror-folder" });
    expect(error.message).toContain(MIRROR_FOLDER_VAR);
    expect(error.message).toContain(MIRROR_JSON_VAR);
    expect(error.message).toContain(JSON_VAR);
  });

  it("names the primary variable when the reused primary key is the broken one, and never prints it", () => {
    const error = mirrorErrorFrom({ [JSON_VAR]: `{"client_email":"a@b.example","private_key":"${FAKE_KEY_BODY}"`, [MIRROR_FOLDER_VAR]: "mirror-folder" });
    expect(error.message).toContain(JSON_VAR);
    expectNoSecret(error);
  });

  it("explains a mirror folder id that is really a link, naming the mirror variable", () => {
    const error = mirrorErrorFrom({
      [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT),
      [MIRROR_FOLDER_VAR]: "https://drive.google.com/drive/folders/abc123",
    });
    expect(error.message).toContain(MIRROR_FOLDER_VAR);
  });

  it("names the mirror impersonation variable when it is not an email address", () => {
    const error = mirrorErrorFrom({ [JSON_VAR]: JSON.stringify(SERVICE_ACCOUNT), [MIRROR_FOLDER_VAR]: "f", [MIRROR_IMPERSONATE_VAR]: "dj" });
    expect(error.message).toContain(MIRROR_IMPERSONATE_VAR);
  });

  it("leaves the primary alone: the default prefix never reads a mirror variable", () => {
    expect(getDriveConfig({ [MIRROR_JSON_VAR]: JSON.stringify(MIRROR_ACCOUNT), [MIRROR_FOLDER_VAR]: "mirror-folder" })).toBeNull();
    expect(getDriveConfig({ [MIRROR_JSON_VAR]: JSON.stringify(MIRROR_ACCOUNT), [MIRROR_FOLDER_VAR]: "mirror-folder" }, "GOOGLE_DRIVE")).toBeNull();
  });
});
