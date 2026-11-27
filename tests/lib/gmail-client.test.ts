import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildRfc2822, sanitizeEmailForQuery } from "@/lib/gmail/client";

describe("sanitizeEmailForQuery", () => {
  it("strips disallowed characters", () => {
    expect(sanitizeEmailForQuery("a!b#c$d%@x.com")).toBe("abcd@x.com");
  });

  it("lowercases", () => {
    expect(sanitizeEmailForQuery("Foo@BAR.com")).toBe("foo@bar.com");
  });

  it("blocks search operator injection", () => {
    const out = sanitizeEmailForQuery("foo@bar.com subject:hack");
    expect(out).toBe("foo@bar.comsubjecthack");
    expect(out).not.toMatch(/[\s:]/);
  });

  it("keeps valid email characters", () => {
    expect(sanitizeEmailForQuery("first.last-name_x+tag@sub.example.com")).toBe(
      "first.last-name_x+tag@sub.example.com"
    );
  });
});

const base = {
  from: "me@vp.com",
  to: "lead@x.com",
  subject: "Hello",
  bodyText: "Body here",
  inReplyTo: null,
  references: null,
};

describe("buildRfc2822", () => {
  it("includes the core headers and body", () => {
    const out = buildRfc2822(base);
    expect(out).toContain("From: me@vp.com");
    expect(out).toContain("To: lead@x.com");
    expect(out).toContain("Subject: Hello");
    expect(out).toContain("MIME-Version: 1.0");
    expect(out).toContain("Content-Type: text/plain");
    expect(out).toContain("Body here");
  });

  it("separates headers from body with a blank line", () => {
    const out = buildRfc2822(base);
    expect(out).toContain("\r\n\r\nBody here");
  });

  it("includes In-Reply-To when provided", () => {
    const out = buildRfc2822({ ...base, inReplyTo: "<abc@mail>" });
    expect(out).toContain("In-Reply-To: <abc@mail>");
  });

  it("builds References from prior references plus inReplyTo", () => {
    const out = buildRfc2822({ ...base, inReplyTo: "<b@m>", references: "<a@m>" });
    expect(out).toContain("References: <a@m> <b@m>");
  });

  it("falls back to References: inReplyTo when no prior references", () => {
    const out = buildRfc2822({ ...base, inReplyTo: "<b@m>" });
    expect(out).toContain("References: <b@m>");
  });

  it("encodes non-ASCII subjects with RFC 2047 base64", () => {
    const out = buildRfc2822({ ...base, subject: "Café" });
    const b64 = Buffer.from("Café", "utf8").toString("base64");
    expect(out).toContain(`Subject: =?UTF-8?B?${b64}?=`);
  });

  it("keeps ASCII subjects as-is", () => {
    expect(buildRfc2822(base)).toContain("Subject: Hello\r\n");
  });

  it("uses CRLF line endings", () => {
    const out = buildRfc2822(base);
    expect(out).toContain("\r\n");
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
  });
});
