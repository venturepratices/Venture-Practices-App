import { describe, expect, it } from "vitest";

import { addLabel, copiedMessage, organizationCardRows, personCardRows, planSave, recordContactRows } from "@/lib/sales/contact-card";

// The Contact card at the top of the lead, deal, person and practice panels:
// which lines it shows, which are real links, and which the viewer can fill in
// or change on the spot. The values come from the same stored text the panel
// already reads; the links go through the same checks as the Details rows did
// (contact-links.ts), so an odd value is shown as text and never as a link.

describe("personCardRows", () => {
  const all = { email: "amy@brightsmiles.example", phone: "(954) 555-0142", practicePhone: "(954) 555-0100", canEdit: true };

  it("shows Email, Phone and the practice's phone, in that order, as real links", () => {
    const rows = personCardRows(all);

    expect(rows.map((row) => row.key)).toEqual(["email", "phone", "practicePhone"]);
    expect(rows.map((row) => row.href)).toEqual([
      "mailto:amy@brightsmiles.example",
      "tel:9545550142",
      "tel:9545550100",
    ]);
    expect(rows.map((row) => row.label)).toEqual(["Email", "Phone", "Practice phone"]);
  });

  it("keeps the practice phone smaller and read only, whoever is looking", () => {
    const [, , practice] = personCardRows(all);

    expect(practice.secondary).toBe(true);
    expect(practice.field).toBeNull();
  });

  it("lets the contact's owner or an admin save Email and Phone from the card", () => {
    const [email, phone] = personCardRows(all);

    expect([email.field, phone.field]).toEqual(["email", "phone"]);
    expect([email.inputType, phone.inputType]).toEqual(["email", "tel"]);
  });

  it("gives nobody else an editor", () => {
    const rows = personCardRows({ ...all, canEdit: false });

    expect(rows.map((row) => row.field)).toEqual([null, null, null]);
  });

  it("keeps a row for a missing phone, with no link, so the card can offer Add phone", () => {
    const [email, phone] = personCardRows({ ...all, phone: null });

    expect(email.value).toBe("amy@brightsmiles.example");
    expect(phone).toMatchObject({ key: "phone", value: null, href: null, field: "phone" });
  });

  it("treats blank text as missing", () => {
    const [email, phone] = personCardRows({ ...all, email: "   ", phone: "" });

    expect(email.value).toBeNull();
    expect(phone.value).toBeNull();
  });

  it("drops the practice phone line when the practice has none", () => {
    expect(personCardRows({ ...all, practicePhone: null }).map((row) => row.key)).toEqual(["email", "phone"]);
    expect(personCardRows({ ...all, practicePhone: "  " }).map((row) => row.key)).toEqual(["email", "phone"]);
  });

  it("shows an odd email or a short number as plain text, never as a link", () => {
    const [email, phone] = personCardRows({ ...all, email: "not an email", phone: "12345" });

    expect(email).toMatchObject({ value: "not an email", href: null });
    expect(phone).toMatchObject({ value: "12345", href: null });
  });
});

describe("organizationCardRows", () => {
  const all = { phone: "(954) 555-0100", website: "https://testdummydental.example", address: "1200 Test Ave, Fort Lauderdale, FL", canEdit: true };

  it("shows Phone, Website and Address, with the address smaller", () => {
    const rows = organizationCardRows(all);

    expect(rows.map((row) => row.key)).toEqual(["phone", "website", "address"]);
    expect(rows.map((row) => row.secondary)).toEqual([false, false, true]);
    expect(rows[0].href).toBe("tel:9545550100");
    expect(rows[2].href).toBeNull();
  });

  it("opens the website in a new tab, and refuses a script address as a link", () => {
    const [, site] = organizationCardRows(all);
    expect(site).toMatchObject({ href: "https://testdummydental.example/", external: true });

    const [, bad] = organizationCardRows({ ...all, website: "javascript:alert(1)" });
    expect(bad).toMatchObject({ value: "javascript:alert(1)", href: null });
  });

  it("keeps all three rows when empty, for an editor to fill in", () => {
    const rows = organizationCardRows({ phone: null, website: null, address: null, canEdit: true });

    expect(rows.map((row) => [row.key, row.value, row.field])).toEqual([
      ["phone", null, "phone"],
      ["website", null, "website"],
      ["address", null, "address"],
    ]);
    expect(rows.map((row) => row.inputType)).toEqual(["tel", "url", "text"]);
  });

  it("gives a reader no editor", () => {
    expect(organizationCardRows({ ...all, canEdit: false }).map((row) => row.field)).toEqual([null, null, null]);
  });
});

describe("words on the card", () => {
  const [email, phone, practice] = personCardRows({
    email: "a@b.example",
    phone: "(954) 555-0142",
    practicePhone: "(954) 555-0100",
    canEdit: true,
  });

  it("names what was copied", () => {
    expect(copiedMessage(email)).toBe("Email copied.");
    expect(copiedMessage(phone)).toBe("Phone copied.");
    expect(copiedMessage(practice)).toBe("Practice phone copied.");
  });

  it("offers Add phone, Add email and so on", () => {
    expect(addLabel(email)).toBe("Add email");
    expect(addLabel(phone)).toBe("Add phone");
    expect(addLabel(organizationCardRows({ phone: null, website: null, address: null, canEdit: true })[1])).toBe("Add website");
  });
});

describe("planSave", () => {
  it("saves what was typed, without the spaces around it", () => {
    expect(planSave(null, "  (954) 555-0142 ")).toEqual({ kind: "save", value: "(954) 555-0142" });
    expect(planSave("(954) 555-0100", "(954) 555-0142")).toEqual({ kind: "save", value: "(954) 555-0142" });
  });

  it("saves nothing when nothing changed, so leaving the box never makes a history row", () => {
    expect(planSave("a@b.example", "a@b.example")).toEqual({ kind: "skip" });
    expect(planSave("a@b.example", "  a@b.example  ")).toEqual({ kind: "skip" });
    expect(planSave(null, "")).toEqual({ kind: "skip" });
    expect(planSave(null, "   ")).toEqual({ kind: "skip" });
  });

  it("clears the value when the box is emptied", () => {
    expect(planSave("a@b.example", "")).toEqual({ kind: "save", value: null });
    expect(planSave("a@b.example", "  ")).toEqual({ kind: "save", value: null });
  });
});

describe("recordContactRows (a lead or deal)", () => {
  it("shows the person's lines and the practice's phone when the record has a person", () => {
    const rows = recordContactRows({
      person: { email: "amy@brightsmiles.example", phone: null, canEdit: true },
      practicePhone: "(954) 555-0100",
    });

    expect(rows.map((row) => [row.key, row.value, row.field])).toEqual([
      ["email", "amy@brightsmiles.example", "email"],
      ["phone", null, "phone"],
      ["practicePhone", "(954) 555-0100", null],
    ]);
  });

  it("shows only the practice's phone when there is no person", () => {
    const rows = recordContactRows({ person: null, practicePhone: "(954) 555-0100" });

    expect(rows.map((row) => row.key)).toEqual(["practicePhone"]);
  });

  it("shows nothing when there is neither a person nor a practice phone", () => {
    expect(recordContactRows({ person: null, practicePhone: null })).toEqual([]);
  });
});
