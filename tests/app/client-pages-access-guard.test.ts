import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// Guard: the clients/[clientId] layout is not enough to protect a tab. Next.js
// renders each page apart from its layout, and skips the layout when someone
// moves between tabs, so every page there has to check client access itself,
// before it reads anything.

const ROOT = join(process.cwd(), "src", "app", "(app)", "clients", "[clientId]");

function pageFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return pageFiles(path);
    return entry.name === "page.tsx" ? [path] : [];
  });
}

const GUARD = /if \(!\(await canAccessClient\(clientId\)\)\) notFound\(\);|await requireClientAccess\(clientId\)/;

describe("every client page checks client access itself", () => {
  const pages = pageFiles(ROOT);

  it("finds the pages", () => {
    expect(pages.length).toBeGreaterThan(10);
  });

  it.each(pages.map((file) => [relative(ROOT, file).split(sep).join("/"), file]))("%s", (_name, file) => {
    const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    const body = source.slice(source.indexOf("export default"));
    const guard = body.search(GUARD);
    expect(guard, "no client access check in this page").toBeGreaterThan(-1);
    // Nothing but the route params may be awaited ahead of the check.
    const before = body.slice(0, guard).replace(/await (params|searchParams)\b/g, "");
    expect(before).not.toMatch(/\bawait\b|prisma\./);
  });
});
