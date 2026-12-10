import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { organizationCardRows, personCardRows } from "@/lib/sales/contact-card";
import { ContactCard } from "@/components/sales/contact-card";

// The Contact card, server-rendered: what a person sees the moment a panel
// opens. Click behavior (Copy, the editor, Add person) is checked in the
// running app; here the markup is held to what the mockup DJ approved:
// big real links, a Copy button on every line, an "Add phone" tap target in
// place of a missing number, and 44px tap targets on touch screens.

const FULL = { email: "amy@brightsmiles.example", phone: "(954) 555-0142", practicePhone: "(954) 555-0100" };

function render(rows: ReturnType<typeof personCardRows>, props: Partial<Parameters<typeof ContactCard>[0]> = {}) {
  return renderToString(createElement(ContactCard, { rows, save: vi.fn(), onSaved: vi.fn(), ...props }));
}

const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("ContactCard", () => {
  it("shows the email and phone as real links, each with a Copy button, and the practice phone under them", () => {
    const html = render(personCardRows({ ...FULL, canEdit: false }));

    expect(html).toContain('aria-label="Contact"');
    expect(html).toContain('href="mailto:amy@brightsmiles.example"');
    expect(html).toContain('href="tel:9545550142"');
    expect(html).toContain('href="tel:9545550100"');
    expect(html).toContain('aria-label="Copy email"');
    expect(html).toContain('aria-label="Copy phone"');
    expect(html).toContain('aria-label="Copy practice phone"');
    const text = words(html);
    expect(text.indexOf("Email")).toBeLessThan(text.indexOf("Phone"));
    expect(text.indexOf("Phone")).toBeLessThan(text.indexOf("Practice phone"));
  });

  it("puts an Add phone tap target where a missing number would be (Abbie Vogel: email, no phone)", () => {
    const html = render(personCardRows({ ...FULL, phone: null, practicePhone: null, canEdit: true }));

    expect(html).toContain('href="mailto:amy@brightsmiles.example"');
    expect(html).toContain('aria-label="Add phone"');
    expect(words(html)).toContain("No phone on file");
    // No empty link, and nothing to copy.
    expect(html).not.toContain('href="tel:');
    expect(html).not.toContain('aria-label="Copy phone"');
  });

  it("says Not on file, with no Add button, to someone who cannot change the contact", () => {
    const html = render(personCardRows({ ...FULL, phone: null, canEdit: false }));

    expect(words(html)).toContain("Not on file");
    expect(html).not.toContain("Add phone");
  });

  it("offers a pencil beside a value already there only where the panel asks for it", () => {
    const rows = personCardRows({ ...FULL, canEdit: true });

    expect(render(rows)).not.toContain('aria-label="Edit email"');
    expect(render(rows, { allowEditExisting: true })).toContain('aria-label="Edit email"');
    expect(render(rows, { allowEditExisting: true })).toContain('aria-label="Edit phone"');
    // The practice's phone is changed on the practice, never from here.
    expect(render(rows, { allowEditExisting: true })).not.toContain('aria-label="Edit practice phone"');
  });

  it("shows an odd email as plain text, never as a mail link", () => {
    const html = render(personCardRows({ ...FULL, email: "not an email", canEdit: false }));

    expect(html).toContain("not an email");
    expect(html).not.toContain('href="mailto:');
  });

  it("opens a practice's website in a new tab, with the safe rel", () => {
    const html = render(
      organizationCardRows({ phone: "(954) 555-0100", website: "https://testdummydental.example", address: "1200 Test Ave", canEdit: false }),
    );

    expect(html).toMatch(/<a [^>]*href="https:\/\/testdummydental\.example\/"[^>]*target="_blank"|<a [^>]*target="_blank"[^>]*href="https:\/\/testdummydental\.example\/"/);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Copy address"');
  });

  it("says when a lead or deal has no person yet, and lets its owner add one", () => {
    const owner = render([], { missingPerson: { noun: "lead", canAdd: true } });
    expect(words(owner)).toContain("No person on this lead yet");
    expect(owner).toContain('aria-label="Add person"');

    const reader = render([], { missingPerson: { noun: "deal", canAdd: false } });
    expect(words(reader)).toContain("No person on this deal yet");
    expect(reader).not.toContain('aria-label="Add person"');
  });

  it("keeps the practice's phone when the lead has a practice but no person", () => {
    const html = render(personCardRows({ email: null, phone: null, practicePhone: "(954) 555-0100", canEdit: false }).slice(2), {
      missingPerson: { noun: "lead", canAdd: false },
    });

    expect(words(html)).toContain("No person on this lead yet");
    expect(html).toContain('href="tel:9545550100"');
  });

  it("makes every button at least 44px on a touch screen", () => {
    const html = render(personCardRows({ ...FULL, phone: null, canEdit: true }), { allowEditExisting: true });

    for (const label of ["Copy email", "Edit email"]) {
      const button = new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(html)?.[0] ?? "";
      expect(button, label).toMatch(/pointer-coarse:size-11|pointer-coarse:min-h-11/);
    }
    const add = /<button[^>]*aria-label="Add phone"[^>]*>/.exec(html)?.[0] ?? "";
    expect(add).toMatch(/pointer-coarse:min-h-11/);
  });
});
