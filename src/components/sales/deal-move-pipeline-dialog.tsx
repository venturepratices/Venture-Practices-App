"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// Moves a deal to a stage of another pipeline. The pipelines and their open
// stages come from the move-pipeline route; the server checks everything again.

type PipelineOption = { id: string; name: string; stages: { id: string; name: string }[] };

const LOAD_ERROR = "Couldn't load the pipelines.";
const MOVE_ERROR = "Couldn't move the deal.";

async function errorOf(response: Response, fallback: string): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") return body.error;
  return fallback;
}

export function DealMovePipelineDialog({
  dealId,
  open,
  onOpenChange,
  onMoved,
}: {
  dealId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the deal moved: reload the panel and the page behind. */
  onMoved: () => void;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Move to another pipeline</DialogTitle>
          <DialogDescription>The deal starts in the stage you pick, as of now.</DialogDescription>
        </DialogHeader>
        {open ? (
          <MovePipelineBody
            key={dealId}
            dealId={dealId}
            saving={saving}
            onSavingChange={setSaving}
            onOpenChange={onOpenChange}
            onMoved={onMoved}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function MovePipelineBody({
  dealId,
  saving,
  onSavingChange,
  onOpenChange,
  onMoved,
}: {
  dealId: string;
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onOpenChange: (open: boolean) => void;
  onMoved: () => void;
}) {
  const [pipelines, setPipelines] = useState<PipelineOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pipelineId, setPipelineId] = useState("");
  const [stageId, setStageId] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/sales/deals/${dealId}/move-pipeline`);
        if (!response.ok) throw new Error(await errorOf(response, LOAD_ERROR));
        const body = (await response.json()) as { pipelines: PipelineOption[] };
        if (cancelled) return;
        setPipelines(body.pipelines);
        const first = body.pipelines[0];
        if (first) {
          setPipelineId(first.id);
          setStageId(first.stages[0]?.id ?? "");
        }
      } catch (error) {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : LOAD_ERROR);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dealId]);

  const selected = pipelines?.find((option) => option.id === pipelineId) ?? null;
  const pipelineItems = Object.fromEntries((pipelines ?? []).map((option) => [option.id, option.name]));
  const stageItems = Object.fromEntries((selected?.stages ?? []).map((stage) => [stage.id, stage.name]));

  function pickPipeline(next: unknown) {
    if (typeof next !== "string") return;
    setPipelineId(next);
    setStageId(pipelines?.find((option) => option.id === next)?.stages[0]?.id ?? "");
  }

  async function submit() {
    if (!selected || !stageId || saving) return;
    onSavingChange(true);
    try {
      const response = await fetch(`/api/sales/deals/${dealId}/move-pipeline`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pipelineId: selected.id, stageId }),
      });
      if (!response.ok) {
        toast.error(await errorOf(response, MOVE_ERROR));
        return;
      }
      toast(`Moved to ${selected.name}.`);
      onOpenChange(false);
      onMoved();
    } catch {
      toast.error(MOVE_ERROR);
    } finally {
      onSavingChange(false);
    }
  }

  return (
    <>
      {loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      ) : pipelines === null ? (
        <p className="text-sm text-muted-foreground">Loading pipelines...</p>
      ) : pipelines.length === 0 ? (
        <p className="text-sm text-muted-foreground">There is no other pipeline to move this deal to.</p>
      ) : (
        <div className="space-y-4 py-1">
          <div className="space-y-1.5">
            <Label id="move-pipeline-label">Pipeline</Label>
            <Select items={pipelineItems} value={pipelineId} onValueChange={pickPipeline}>
              <SelectTrigger aria-labelledby="move-pipeline-label" className="w-full pointer-coarse:h-10">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pipelines.map((option) => (
                  <SelectItem key={option.id} value={option.id} className="pointer-coarse:min-h-10">
                    {option.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label id="move-stage-label">Stage</Label>
            <Select items={stageItems} value={stageId} onValueChange={(next) => typeof next === "string" && setStageId(next)}>
              <SelectTrigger aria-labelledby="move-stage-label" className="w-full pointer-coarse:h-10">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(selected?.stages ?? []).map((stage) => (
                  <SelectItem key={stage.id} value={stage.id} className="pointer-coarse:min-h-10">
                    {stage.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      <DialogFooter>
        <Button variant="outline" disabled={saving} onClick={() => onOpenChange(false)} className="pointer-coarse:min-h-10">
          Cancel
        </Button>
        <Button disabled={saving || !selected || !stageId} onClick={() => void submit()} className="pointer-coarse:min-h-10">
          Move deal
        </Button>
      </DialogFooter>
    </>
  );
}
