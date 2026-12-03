import { describe, expect, it } from "vitest";

import { README_FILE, README_TEXT } from "@/lib/drive/backup-readme";

describe("the vault README", () => {
  it("has the agreed file name", () => {
    expect(README_FILE).toBe("README-HOW-TO-READ-THIS-BACKUP.txt");
  });

  it("explains the folders, the key kept outside Drive, how to open a .json.gz and where the runbook is", () => {
    for (const folder of ["daily/", "monthly/", "blobs/", "vault-key.json", "manifest.json"]) expect(README_TEXT).toContain(folder);
    expect(README_TEXT).toContain("BACKUP_ENCRYPTION_KEY");
    expect(README_TEXT).toMatch(/OUTSIDE Drive/);
    expect(README_TEXT).toContain(".json.gz");
    expect(README_TEXT).toContain("docs/backup-restore-runbook.md");
  });

  it("does not promise that every file is copied: oversize or unreadable files are listed as skipped", () => {
    expect(README_TEXT).not.toMatch(/every file/i);
    expect(README_TEXT).toMatch(/skipped/);
    expect(README_TEXT).toMatch(/too big/);
  });

  it("is plain ASCII with no em or en dashes", () => {
    expect(README_TEXT).toMatch(/^[\x00-\x7F]*$/);
    for (const code of [0x2013, 0x2014]) expect(README_TEXT).not.toContain(String.fromCharCode(code));
  });
});
