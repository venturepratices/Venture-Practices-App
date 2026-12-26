"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Lock, Plus, Users } from "lucide-react";
import { toast } from "sonner";

import { sendChange } from "@/components/send-change";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { KindPill } from "@/components/tasks/kind-pill";
import { PriorityPill } from "@/components/tasks/priority-pill";
import { ProjectPicker, type ProjectOption } from "@/components/tasks/project-picker";
import { StatusPill } from "@/components/tasks/status-pill";
import { TaskAssigneesPicker } from "@/components/tasks/task-assignees-picker";
import { deadlineFromDateInput } from "@/lib/utils";
import {
  RECURRENCE_UNIT_LABELS,
  RECURRENCE_UNIT_VALUES,
  TASK_KIND_LABELS,
  TASK_KIND_VALUES,
  TASK_OCCURRENCE_LABELS,
  TASK_OCCURRENCE_VALUES,
} from "@/lib/validations/task";
import type { PriorityLevelOptionLite, StatusOptionLite } from "@/lib/task-status-utils";
import { resolvePriorityLevelOption, resolveStatusOption } from "@/lib/task-status-utils";

const NO_CLIENT = "__none__";
const NO_PRIORITY = "__none__";

type Props = {
  clientId?: string | null;
  assigneeId?: string | null;
  lockClient?: boolean;
  clients?: { id: string; name: string }[];
  teamMembers?: { id: string; name: string }[];
  campaignId?: string | null;
  campaignStage?: string | null;
  workflowInstanceId?: string | null;
  workflowStageNumber?: number | null;
  statusOptions?: StatusOptionLite[];
  priorityLevelOptions?: PriorityLevelOptionLite[];
};

export function NewTaskInput({
  clientId,
  assigneeId,
  lockClient,
  clients = [],
  teamMembers = [],
  campaignId,
  campaignStage,
  workflowInstanceId,
  workflowStageNumber,
  statusOptions = [],
  priorityLevelOptions = [],
}: Props) {
  const [isAdding, setIsAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("NEXT_UP");
  const [priorityLevelId, setPriorityLevelId] = useState(NO_PRIORITY);
  const [occurrence, setOccurrence] = useState("NON_RECURRING");
  const [customRecurrenceInterval, setCustomRecurrenceInterval] = useState(1);
  const [customRecurrenceUnit, setCustomRecurrenceUnit] = useState("WEEK");
  const [kind, setKind] = useState("TASK");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectOption[] | null>(null);
  const [isPrivate, setIsPrivate] = useState(false);
  const [populateWithClients, setPopulateWithClients] = useState(false);
  const [assigneeIds, setAssigneeIds] = useState<string[]>(assigneeId ? [assigneeId] : []);
  const [client, setClient] = useState(clientId ?? NO_CLIENT);
  const [deadline, setDeadline] = useState("");
  const [isPending, startTransition] = useTransition();
  // The ref blocks a second Enter before the re-render; the state disables the form.
  const submittingRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isBusy = isPending || isSubmitting;
  const router = useRouter();

  function resetFields() {
    setTitle("");
    setDescription("");
    setStatus("NEXT_UP");
    setPriorityLevelId(NO_PRIORITY);
    setOccurrence("NON_RECURRING");
    setCustomRecurrenceInterval(1);
    setCustomRecurrenceUnit("WEEK");
    setKind("TASK");
    setSelectedProjectId(null);
    setIsPrivate(false);
    setPopulateWithClients(false);
    setAssigneeIds(assigneeId ? [assigneeId] : []);
    setClient(clientId ?? NO_CLIENT);
    setDeadline("");
  }

  // Loaded lazily, once, the first time Kind is set to "Project" — avoids a
  // fetch for the common case where a quick-added task is never a project.
  useEffect(() => {
    if (kind !== "PROJECT" || projects !== null) return;
    let cancelled = false;
    fetch(`/api/workflows`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { id: string; name: string; client: { name: string } | null }[] | null) => {
        if (!cancelled) setProjects(data ? data.map((w) => ({ id: w.id, name: w.name, clientName: w.client?.name ?? null })) : []);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, projects]);

  async function submit() {
    const trimmed = title.trim();
    if (!trimmed || submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);

    const { response, error } = await sendChange("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: trimmed,
        description: description.trim() || null,
        clientId: lockClient ? clientId ?? null : client === NO_CLIENT ? null : client,
        assigneeIds,
        status,
        priorityLevelId: priorityLevelId === NO_PRIORITY ? null : priorityLevelId,
        occurrence,
        ...(occurrence === "RECURRING_CUSTOM" ? { customRecurrenceInterval, customRecurrenceUnit } : {}),
        kind,
        isPrivate,
        deadline: deadline ? deadlineFromDateInput(deadline).toISOString() : null,
        ...(campaignId !== undefined ? { campaignId } : {}),
        ...(campaignStage !== undefined ? { campaignStage } : {}),
        ...(workflowInstanceId !== undefined
          ? { workflowInstanceId }
          : kind === "PROJECT"
            ? { workflowInstanceId: selectedProjectId }
            : {}),
        ...(workflowStageNumber !== undefined ? { workflowStageNumber } : {}),
      }),
    }, "Couldn't add that task. Try again.");

    if (response) {
      // If the "populate with all clients" box was ticked, fire the bulk-populate
      // endpoint against the newly-created task before refreshing the list.
      // Never blocks the create — a failure here just leaves the task with no
      // subtasks (same graceful degradation as every other optional side effect
      // in this codebase).
      if (populateWithClients) {
        const created = (await response.json().catch(() => null)) as { id?: string } | null;
        if (created?.id) {
          await fetch(`/api/tasks/${created.id}/subtasks/bulk-populate-clients`, { method: "POST" }).catch(() => null);
        }
      }
      resetFields();
      startTransition(() => router.refresh());
    } else {
      toast.error(error);
    }
    submittingRef.current = false;
    setIsSubmitting(false);
  }

  function cancel() {
    setIsAdding(false);
    resetFields();
  }

  if (!isAdding) {
    return (
      <Button type="button" size="sm" className="gap-1.5" onClick={() => setIsAdding(true)}>
        <Plus className="size-4" />
        Add task
      </Button>
    );
  }

  return (
    <form
      className="space-y-3 rounded-md border bg-muted/30 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Input
        autoFocus
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") cancel();
        }}
        placeholder="Task title..."
        disabled={isBusy}
      />

      <Textarea
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        placeholder="Description (optional)..."
        disabled={isBusy}
        className="min-h-16 text-sm"
      />

      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Status</Label>
          <Select value={status} onValueChange={(value) => value && setStatus(value)}>
            <SelectTrigger className="w-[150px]">
              <SelectValue>{(value: string) => <StatusPill option={resolveStatusOption(statusOptions, value)} />}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {statusOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  <StatusPill option={option} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Priority</Label>
          <Select value={priorityLevelId} onValueChange={(value) => value && setPriorityLevelId(value)}>
            <SelectTrigger className="w-[150px]">
              <SelectValue>
                {(value: string) =>
                  value === NO_PRIORITY ? (
                    "No priority"
                  ) : (
                    <PriorityPill option={resolvePriorityLevelOption(priorityLevelOptions, value) ?? { label: value, color: "#71717a" }} />
                  )
                }
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_PRIORITY}>No priority</SelectItem>
              {priorityLevelOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  <PriorityPill option={option} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Assignees</Label>
          <TaskAssigneesPicker teamMembers={teamMembers} value={assigneeIds} onChange={setAssigneeIds} triggerClassName="w-[160px]" />
        </div>

        {lockClient ? null : (
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Client</Label>
            <Select value={client} onValueChange={(value) => value && setClient(value)}>
              <SelectTrigger className="w-[160px]">
                <SelectValue>
                  {(value: string) => (value === NO_CLIENT ? "Internal / Agency" : clients.find((c) => c.id === value)?.name ?? value)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_CLIENT}>Internal / Agency</SelectItem>
                {clients.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Occurrence</Label>
          <Select value={occurrence} onValueChange={(value) => value && setOccurrence(value)}>
            <SelectTrigger className="w-[170px]">
              <SelectValue>{(value: string) => TASK_OCCURRENCE_LABELS[value]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {TASK_OCCURRENCE_VALUES.map((o) => (
                <SelectItem key={o} value={o}>
                  {TASK_OCCURRENCE_LABELS[o]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {occurrence === "RECURRING_CUSTOM" ? (
            <div className="flex items-center gap-1.5 rounded-md border border-dashed border-primary/40 bg-primary/5 px-2 py-1.5">
              <span className="text-xs text-muted-foreground">Every</span>
              <Input
                type="number"
                min={1}
                max={365}
                value={customRecurrenceInterval}
                onChange={(event) => setCustomRecurrenceInterval(Math.max(1, Number(event.target.value) || 1))}
                className="h-7 w-14 px-1.5 text-center text-xs"
              />
              <Select value={customRecurrenceUnit} onValueChange={(value) => value && setCustomRecurrenceUnit(value)}>
                <SelectTrigger className="h-7 flex-1 text-xs">
                  <SelectValue>
                    {(unit: string) =>
                      customRecurrenceInterval === 1 ? RECURRENCE_UNIT_LABELS[unit]?.singular : RECURRENCE_UNIT_LABELS[unit]?.plural
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {RECURRENCE_UNIT_VALUES.map((unit) => (
                    <SelectItem key={unit} value={unit}>
                      {RECURRENCE_UNIT_LABELS[unit].plural}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>

        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Deadline</Label>
          <Input
            type="date"
            value={deadline}
            onChange={(event) => setDeadline(event.target.value)}
            className="h-8 w-[150px]"
          />
        </div>

        {workflowInstanceId === undefined ? (
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Related to</Label>
            <Select
              value={kind}
              onValueChange={(value) => {
                if (!value) return;
                setKind(value);
                if (value !== "PROJECT") setSelectedProjectId(null);
              }}
            >
              <SelectTrigger className="w-[150px]">
                <SelectValue>{(value: string) => <KindPill kind={value} />}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {TASK_KIND_VALUES.map((k) => (
                  <SelectItem key={k} value={k}>
                    {TASK_KIND_LABELS[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>

      {workflowInstanceId === undefined && kind === "PROJECT" ? (
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Project</Label>
          {projects ? (
            <ProjectPicker projects={projects} value={selectedProjectId} onChange={setSelectedProjectId} />
          ) : (
            <p className="text-xs text-muted-foreground">Loading projects...</p>
          )}
        </div>
      ) : null}

      <label className="flex cursor-pointer items-start gap-3 rounded-md border border-secondary-accent/60 bg-secondary-accent/5 p-2.5 text-sm">
        <Checkbox
          checked={populateWithClients}
          onCheckedChange={(checked) => setPopulateWithClients(checked === true)}
          className="mt-0.5 size-5 border-2 border-secondary-accent"
        />
        <Users className="mt-0.5 size-4 shrink-0 text-secondary-accent" />
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-secondary-accent">Add every client as a subtask</span>
          <span className="block text-xs text-muted-foreground">
            One checkbox per active client — skips ones already listed
          </span>
        </span>
      </label>

      <label className="flex cursor-pointer items-center gap-3 rounded-md border border-blue-300 bg-blue-50 p-2.5 text-sm dark:border-blue-800 dark:bg-blue-950/30">
        <Checkbox
          checked={isPrivate}
          onCheckedChange={(checked) => setIsPrivate(checked === true)}
          className="size-5 border-2 border-blue-500"
        />
        <Lock className="size-4 shrink-0 text-muted-foreground" />
        <span className="font-medium">Private — only you can see this task</span>
      </label>

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={cancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={isBusy || !title.trim()}>
          Add task
        </Button>
      </div>
    </form>
  );
}
