"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { BookmarkPlus, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/**
 * Save-this-project-as-a-new-template dialog. The live project stays as it is;
 * the template lands in the template library (Settings → Project Templates).
 *
 * Fields: name (required), description (optional), library folder (optional).
 * What actually gets copied is in src/lib/save-as-template.ts and the API
 * route — the dialog is deliberately simple: no "what to copy" toggles yet.
 */
export function SaveAsTemplateDialog({
  instanceId,
  instanceName,
  templateFolders,
}: {
  instanceId: string;
  instanceName: string;
  templateFolders: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [folderId, setFolderId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Pre-fill the name with the project's name + " template" the first time the
  // dialog opens. If the user clears or changes it, we don't overwrite again.
  function handleOpenChange(next: boolean) {
    if (next && !name) {
      setName(`${instanceName} template`);
    }
    if (!next) {
      // Reset error on close so a stale "name taken" never flashes on reopen.
      setError(null);
    }
    setOpen(next);
  }

  async function handleSubmit() {
    if (!name.trim()) return;
    setError(null);
    setIsSaving(true);
    const response = await fetch(`/api/workflows/${instanceId}/save-as-template`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.trim(),
        description: description.trim() || null,
        folderId: folderId || null,
      }),
    });
    setIsSaving(false);

    if (response.ok) {
      setOpen(false);
      setName("");
      setDescription("");
      setFolderId("");
      router.refresh();
    } else {
      const data = await response.json().catch(() => null);
      setError(data?.error ?? "Couldn't save that as a template.");
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={
          <Button type="button" size="sm" variant="outline">
            <BookmarkPlus className="size-4" />
            Save as template
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save this project as a template</DialogTitle>
          <DialogDescription>
            Makes a reusable starting point for the next client. The live project stays as it is.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="save-as-template-name">Template name</Label>
            <Input
              id="save-as-template-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Practice Mailers v4"
              required
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="save-as-template-description">
              What is this template for? <span className="text-xs text-muted-foreground">(optional)</span>
            </Label>
            <Textarea
              id="save-as-template-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="One line the team sees when picking a template."
              rows={2}
            />
          </div>

          {templateFolders.length > 0 ? (
            <div className="space-y-2">
              <Label htmlFor="save-as-template-folder">Save it in</Label>
              <select
                id="save-as-template-folder"
                value={folderId}
                onChange={(e) => setFolderId(e.target.value)}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="">All templates</option>
                {templateFolders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
            <strong>Copied:</strong> stages, tasks, descriptions, default assignees, reference links.
            <br />
            <strong>Not copied:</strong> old dates, comments, uploaded files, who finished what.
            Templates start clean.
          </p>

          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={isSaving}>
            Cancel
          </Button>
          <Button type="button" onClick={handleSubmit} disabled={isSaving || !name.trim()}>
            {isSaving ? <Loader2 className="size-4 animate-spin" /> : null}
            {isSaving ? "Saving..." : "Save template"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
