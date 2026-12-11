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

  it("does not claim that everything in the vault is locked", () => {
    expect(README_TEXT).not.toMatch(/everything this vault holds is locked/i);
    expect(README_TEXT).not.toMatch(/nobody who gets into this Drive can read the backup/i);
  });

  it("says which files are locked and that files copied before the key was set stay readable until a new vault is started", () => {
    const flat = README_TEXT.replace(/\s+/g, " ");
    expect(flat).toMatch(/end in \.enc/);
    expect(flat).toMatch(/before the key was set/i);
    expect(flat).toMatch(/stay readable/i);
    expect(flat).toMatch(/until a new vault is started/i);
  });

  it("says that losing the key makes the locked backup unreadable", () => {
    const flat = README_TEXT.replace(/\s+/g, " ");
    expect(flat).toMatch(/without (the|that) key[^.]*cannot be (opened|read)/i);
  });

  it("says Drive keeps an older version of a replaced file for about 30 days", () => {
    const flat = README_TEXT.replace(/\s+/g, " ");
    expect(flat).toMatch(/keeps an older version of a replaced file for about 30 days/i);
    expect(flat).toMatch(/version history/i);
  });

  it("says locked uploaded files have meaningless names and locked skipped files show as hidden", () => {
    const flat = README_TEXT.replace(/\s+/g, " ");
    expect(flat).toMatch(/locked ones end in \.enc or \.enc\.e followed by 16 letters and digits, and have meaningless names/i);
    expect(flat).toMatch(/hidden:/);
  });

  it("names both locked shapes, .enc and .enc.e<16 hex> (M8)", () => {
    const flat = README_TEXT.replace(/\s+/g, " ");
    expect(flat).toMatch(/end in \.enc or \.enc\.e followed by 16 letters and digits/i);
  });

  it("says the 30-day version history also keeps a readable list of uploaded files replaced after a same-day key switch (M8)", () => {
    const flat = README_TEXT.replace(/\s+/g, " ");
    expect(flat).toMatch(/about 30 days/);
    expect(flat).toMatch(/list of uploaded files/i);
    expect(flat).toMatch(/same day/i);
  });

  it("is plain ASCII with no em or en dashes", () => {
    expect(README_TEXT).toMatch(/^[\x00-\x7F]*$/);
    for (const code of [0x2013, 0x2014]) expect(README_TEXT).not.toContain(String.fromCharCode(code));
  });
});
