// Splits plain note text into text and http(s) link parts, so the panel can
// render real links without ever putting note text in as HTML. Trailing
// punctuation is left out of the link ("see https://x.com/a." links x.com/a).

export type LinkPart = { type: "text"; text: string } | { type: "link"; text: string; href: string };

const URL_PATTERN = /https?:\/\/[^\s<>"]+/g;
const TRAILING = /[.,;:!?)\]}'"]+$/;

export function linkifyParts(text: string): LinkPart[] {
  const parts: LinkPart[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index;
    const url = match[0].replace(TRAILING, "");
    // Nothing after the scheme: not a link.
    if (!/^https?:\/\/[^/\s]/.test(url)) continue;
    if (start > last) parts.push({ type: "text", text: text.slice(last, start) });
    parts.push({ type: "link", text: url, href: url });
    last = start + url.length;
  }
  if (last < text.length) parts.push({ type: "text", text: text.slice(last) });
  return parts;
}
