"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Check, Folder, FolderPlus, Layers, Pencil, Trash2, X } from "lucide-react";

import { ANNOTATION_COLORS } from "@/lib/asset-annotation";
import { TruncateTooltip } from "@/components/ui/truncate-tooltip";
import { cn } from "@/lib/utils";

type FolderItem = { id: string; name: string; color: string | null; count: number };

/**
 * Left sidebar for the Planning tab's "Ideas" view — "All ideas" plus the
 * client's own folders, mirroring AssetFolderSidebar's URL-driven selection
 * (?folderId=...) so it composes cleanly with the tab (?tab=) and filter
 * params already on the URL. Simpler than AssetFolderSidebar: no mobile
 * drawer overlay — it just stacks above the list on small screens.
 */
export function PlanningFolderSidebar({
  clientId,
  folders,
  allCount,
  canManage,
}: {
  clientId: string;
  folders: FolderItem[];
  allCount: number;
  canManage: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const currentFolderId = searchParams.get("folderId");

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function hrefFor(folderId: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("folderId");
    if (folderId) params.set("folderId", folderId);
    const query = params.toString();
    return query ? `${pathname}?${query}` : pathname;
  }

  async function createFolder() {
    if (!newName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/clients/${clientId}/planning-folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName.trim(), color: newColor }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Failed to create folder");
      setNewName("");
      setNewColor(null);
      setCreating(false);
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitRename() {
    if (!renamingId || !renameValue.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/planning-folders/${renamingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: renameValue.trim() }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Failed to rename folder");
      setRenamingId(null);
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteFolder(folder: FolderItem) {
    if (!window.confirm(`Delete the "${folder.name}" folder? Its ideas will move to "All ideas" — nothing is deleted.`)) return;
    setBusy(true);
    try {
      await fetch(`/api/planning-folders/${folder.id}`, { method: "DELETE" });
      if (currentFolderId === folder.id) router.push(hrefFor(null));
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="flex w-full shrink-0 flex-col gap-0.5 md:w-[200px]">
      <Link
        href={hrefFor(null)}
        className={cn(
          "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors hover:bg-accent",
          !currentFolderId && "bg-accent"
        )}
      >
        <Layers className="size-4 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">All ideas</span>
        <span className="text-xs text-muted-foreground">{allCount}</span>
      </Link>

      {folders.length > 0 ? <div className="my-2 h-px bg-border" /> : null}

      {folders.map((folder) => {
        const active = currentFolderId === folder.id;
        const isRenaming = renamingId === folder.id;
        return (
          <div key={folder.id} className="group/folder flex items-center gap-1">
            {isRenaming ? (
              <div className="flex flex-1 items-center gap-1 px-1">
                <input
                  autoFocus
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitRename();
                    if (e.key === "Escape") setRenamingId(null);
                  }}
                  className="min-w-0 flex-1 rounded-md border bg-background px-1.5 py-1 text-sm outline-none focus:ring-2 focus:ring-ring"
                />
                <button onClick={submitRename} disabled={busy} aria-label="Save name" className="text-muted-foreground hover:text-foreground">
                  <Check className="size-3.5" />
                </button>
                <button onClick={() => setRenamingId(null)} aria-label="Cancel rename" className="text-muted-foreground hover:text-foreground">
                  <X className="size-3.5" />
                </button>
              </div>
            ) : (
              <>
                <Link
                  href={hrefFor(folder.id)}
                  className={cn(
                    "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors hover:bg-accent",
                    active && "bg-accent"
                  )}
                >
                  <Folder className="size-3.5 shrink-0" style={{ color: folder.color ?? "var(--muted-foreground)" }} />
                  <TruncateTooltip text={folder.name} className="min-w-0 flex-1" />
                  <span className="text-xs text-muted-foreground">{folder.count}</span>
                </Link>
                {canManage ? (
                  <div className="hidden shrink-0 items-center gap-0.5 group-hover/folder:flex">
                    <button
                      onClick={() => {
                        setRenamingId(folder.id);
                        setRenameValue(folder.name);
                      }}
                      title="Rename folder"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button onClick={() => deleteFolder(folder)} disabled={busy} title="Delete folder" className="text-muted-foreground hover:text-destructive">
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        );
      })}

      {canManage ? (
        creating ? (
          <div className="mt-1 space-y-1.5 rounded-md border bg-muted/30 p-2">
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") createFolder();
                if (e.key === "Escape") setCreating(false);
              }}
              placeholder="Folder name"
              className="w-full rounded-md border bg-background px-1.5 py-1 text-sm outline-none focus:ring-2 focus:ring-ring"
            />
            <div className="flex items-center gap-1">
              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c.value}
                  onClick={() => setNewColor((prev) => (prev === c.value ? null : c.value))}
                  title={c.name}
                  className={cn("size-4 rounded-full ring-offset-1", newColor === c.value && "ring-2 ring-ring")}
                  style={{ backgroundColor: c.value }}
                />
              ))}
            </div>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-1.5">
              <button onClick={() => setCreating(false)} className="text-xs text-muted-foreground hover:text-foreground">
                Cancel
              </button>
              <button
                onClick={createFolder}
                disabled={busy || !newName.trim()}
                className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                {busy ? "Creating…" : "Create"}
              </button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => setCreating(true)}
            className="mt-1 flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <FolderPlus className="size-4" />
            New folder
          </button>
        )
      ) : null}
    </aside>
  );
}
