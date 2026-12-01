import { describe, expect, it } from "vitest";

import { htmlToPlainText } from "@/lib/sales/pipedrive/map";

const t = (html: string) => htmlToPlainText(html).text;

describe("htmlToPlainText keeps links", () => {
  it("leaves bare URLs in text unchanged", () => {
    expect(t("See https://example.com/a?b=1&amp;c=2 now")).toBe("See https://example.com/a?b=1&c=2 now");
  });

  it("emits just the href when the visible text is the href", () => {
    expect(t('<a href="https://example.com/x">https://example.com/x</a>')).toBe("https://example.com/x");
  });

  it("emits 'text (href)' when the visible text differs", () => {
    expect(t('<a href="https://example.com/x">Our site</a>')).toBe("Our site (https://example.com/x)");
  });

  it("handles several anchors in one note", () => {
    expect(t('<p><a href="https://a.com">A</a> and <a href=\'https://b.com\'>https://b.com</a></p>')).toBe(
      "A (https://a.com) and https://b.com",
    );
  });

  it("handles tags nested around and inside an anchor", () => {
    expect(t('<div><strong><a href="https://a.com/z"><em>Docs</em></a></strong></div>')).toBe("Docs (https://a.com/z)");
  });

  it("removes script tags with their contents", () => {
    expect(t('Hi<script>alert("x")</script> <a href="https://a.com">https://a.com</a>')).toBe("Hi https://a.com");
  });

  it("decodes entities, including in hrefs", () => {
    expect(t('<a href="https://a.com/?x=1&amp;y=2">A &amp; B</a> &lt;ok&gt; &quot;q&quot; it&apos;s&nbsp;fine')).toBe(
      'A & B (https://a.com/?x=1&y=2) <ok> "q" it\'s fine',
    );
  });

  it("keeps line breaks from br, p and div", () => {
    expect(t("<p>one<br>two</p><div>three</div>")).toBe("one\ntwo\nthree");
  });

  it("does not emit a javascript or empty link target", () => {
    expect(t('<a href="javascript:void(0)">Click</a> <a>plain</a>')).toBe("Click plain");
  });

  it("does not hang on many unclosed anchors", () => {
    const start = Date.now();
    htmlToPlainText('<a href="https://a.com">x'.repeat(20_000));
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("parses a realistic multi-line note with a Drive folders link", () => {
    const html =
      "<p><strong>Onboarding docs</strong></p>" +
      '<p>Shared folder: <a href="https://drive.google.com/drive/folders/1AbCdEfGhIjK?usp=sharing">https://drive.google.com/drive/folders/1AbCdEfGhIjK?usp=sharing</a></p>' +
      "<p>Status: waiting on signature</p>";
    expect(t(html)).toBe(
      "Onboarding docs\nShared folder: https://drive.google.com/drive/folders/1AbCdEfGhIjK?usp=sharing\nStatus: waiting on signature",
    );
  });
});
