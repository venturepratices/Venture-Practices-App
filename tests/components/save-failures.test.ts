import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { PageError } from "@/components/page-error";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const read = (file: string) => readFileSync(resolve(process.cwd(), "src", file), "utf8").replace(/\r\n/g, "\n");

/** The source of one function inside a component. */
function body(file: string, signature: string): string {
  const source = read(file);
  const start = source.indexOf(signature);
  expect(start, `${signature} in ${file}`).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf("\n  }\n", start));
}

// There is no browser test setup, so these read each component's source to
// check that a refused save is noticed and told to the person.
describe("saves that used to fail silently", () => {
  it.each([
    ["components/workflows/workflow-template-dialog.tsx", "async function save()"],
    ["components/tasks/new-task-input.tsx", "async function submit()"],
    ["components/tasks/task-detail-panel.tsx", "async function submitSubtask()"],
    ["components/tasks/task-list.tsx", "async function archiveSelected()"],
    ["components/planning/planning-item-detail-panel.tsx", "async function patch("],
    ["components/tasks/task-row.tsx", "async function updateStatus("],
    ["components/tasks/task-row.tsx", "async function updatePriority("],
    ["components/planning/planning-item-row.tsx", "async function setStatus("],
    ["components/planning/planning-item-row.tsx", "async function setFolder("],
    ["components/leadership/issue-card.tsx", "async function patch("],
    ["components/leadership/issue-card.tsx", "async function setDecision("],
    ["components/clients/client-note-item.tsx", "async function save()"],
  ])("%s %s shows the error", (file, signature) => {
    const source = body(file, signature);
    expect(source).toContain("sendChange(");
    expect(source).toContain("toast.error(");
    expect(source).not.toContain("await fetch(`/api/tasks/${task");
  });

  it.each([
    ["async function toggleArchived()", "setHeaderError(error)"],
    ["async function moveFolder(", "setHeaderError(error)"],
    ["async function toggleResolved(", "setResolveError(error)"],
  ])("the asset viewer, which guests use without a toaster, shows it inline: %s", (signature, setter) => {
    const source = body("components/assets/asset-viewer.tsx", signature);
    expect(source).toContain("sendChange(");
    expect(source).toContain(setter);
  });

  // With no connection, router.refresh() reloads the whole page and loses the
  // message and anything typed, so a failed save must not refresh.
  it.each([
    ["components/assets/asset-viewer.tsx", "async function toggleArchived()"],
    ["components/assets/asset-viewer.tsx", "async function moveFolder("],
    ["components/assets/asset-viewer.tsx", "async function toggleResolved("],
    ["components/tasks/task-row.tsx", "async function updateStatus("],
    ["components/tasks/task-row.tsx", "async function updatePriority("],
    ["components/planning/planning-item-row.tsx", "async function setStatus("],
    ["components/planning/planning-item-row.tsx", "async function setFolder("],
  ])("%s %s refreshes only after a successful save", (file, signature) => {
    const source = body(file, signature);
    expect(source).toContain("else router.refresh();");
    expect(source.match(/router\.refresh\(\)/g)).toHaveLength(1);
  });

  it("refreshes after archiving only if at least one task was archived", () => {
    const source = body("components/tasks/task-list.tsx", "async function archiveSelected()");
    expect(source).toContain("if (failed.length < results.length) router.refresh();");
    expect(source.match(/router\.refresh\(\)/g)).toHaveLength(1);
  });

  it("blocks a second press while a task or subtask is being added", () => {
    const task = body("components/tasks/new-task-input.tsx", "async function submit()");
    expect(task).toContain("if (!trimmed || submittingRef.current) return;");
    const subtask = body("components/tasks/task-detail-panel.tsx", "async function submitSubtask()");
    expect(subtask).toContain("addingSubtaskRef.current) return;");
  });

  it("keeps the typed text when a save is refused", () => {
    const task = body("components/tasks/new-task-input.tsx", "async function submit()");
    expect(task.indexOf("resetFields()")).toBeLessThan(task.indexOf("toast.error(error)"));
    const issue = read("components/leadership/issue-card.tsx");
    expect(issue).toContain("!(await patch({ title: title.trim() }))) return;");
  });
});

describe("icon-only buttons", () => {
  it.each([
    "components/assets/asset-folder-sidebar.tsx",
    "components/planning/planning-folder-sidebar.tsx",
    "components/workflows/workflow-folder-sidebar.tsx",
  ])("%s names its rename buttons", (file) => {
    const source = read(file);
    expect(source).toContain('aria-label="Save name"');
    expect(source).toContain('aria-label="Cancel rename"');
  });

  it("names the clear-timecode button", () => {
    expect(read("components/assets/asset-viewer.tsx")).toContain('aria-label="Clear timecode"');
  });
});

describe("page error screen", () => {
  it("offers Try again and never prints the error", () => {
    const error = Object.assign(new Error("db password leaked"), { digest: "abc123" });
    const html = renderToString(createElement(PageError, { error, unstable_retry: vi.fn() }));

    expect(html).toContain("Try again");
    expect(html).not.toContain("db password");
    expect(html).not.toContain("abc123");
  });

  it.each(["app/(app)/error.tsx", "app/portal/error.tsx", "app/review/[token]/error.tsx"])("%s uses it", (file) => {
    expect(read(file)).toContain('export { PageError as default } from "@/components/page-error";');
  });
});
