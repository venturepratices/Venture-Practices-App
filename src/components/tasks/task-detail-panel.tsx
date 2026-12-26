"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CheckSquare, Copy, ExternalLink, Loader2, Lock, Pencil, Plus, Trash2, Users, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RichTextContent } from "@/components/ui/rich-text-content";
import { RichTextEditor } from "@/components/ui/rich-text-editor";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { TruncateTooltip } from "@/components/ui/truncate-tooltip";
import { KindPill } from "@/components/tasks/kind-pill";
import { PriorityPill } from "@/components/tasks/priority-pill";
import { ProjectPicker, type ProjectOption } from "@/components/tasks/project-picker";
import { StatusPill } from "@/components/tasks/status-pill";
import { TaskActivityDigest, TaskActivityTimeline } from "@/components/tasks/task-activity";
import { StagePill } from "@/components/programs/stage-pill";
import { TaskAssigneesPicker } from "@/components/tasks/task-assignees-picker";
import { sendChange } from "@/components/send-change";
import { NO_CAMPAIGN, draftWithClient, saveFailureMessage } from "@/components/tasks/task-draft";
import { CAMPAIGN_STAGE_LABELS, CAMPAIGN_STAGE_VALUES, campaignLabel } from "@/lib/campaign-stage";
import { stripHtml } from "@/lib/text-format";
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
import type { TaskActivityEvent } from "@/lib/task-activity";
import { cn, dateInputValue, deadlineFromDateInput, formatDateTime } from "@/lib/utils";
import type { TaskDetail } from "@/types/task";

const NO_CLIENT = "__none__";
const NO_PRIORITY = "__none__";

type CampaignOption = { id: string; sequenceNumber: number; name?: string | null; currentStage: string };

type Draft = {
  title: string;
  description: string;
  status: string;
  priorityLevelId: string;
  assigneeIds: string[];
  clientId: string;
  occurrence: string;
  customRecurrenceInterval: number;
  customRecurrenceUnit: string;
  deadline: string; // "YYYY-MM-DD" or ""
  campaignId: string;
  campaignStage: string;
  kind: string;
  workflowInstanceId: string | null;
  isPrivate: boolean;
};

function draftFromTask(task: TaskDetail): Draft {
  return {
    title: task.title,
    description: task.description ?? "",
    status: task.statusId,
    priorityLevelId: task.priorityLevelId ?? NO_PRIORITY,
    assigneeIds: task.assignees.map((a) => a.teamMemberId).sort(),
    clientId: task.clientId ?? NO_CLIENT,
    occurrence: task.occurrence,
    customRecurrenceInterval: task.customRecurrenceInterval ?? 1,
    customRecurrenceUnit: task.customRecurrenceUnit ?? "WEEK",
    deadline: task.deadline ? dateInputValue(task.deadline) : "",
    campaignId: task.campaignId ?? NO_CAMPAIGN,
    campaignStage: task.campaignStage ?? (task.campaign?.currentStage ?? "PLANNING"),
    kind: task.kind,
    workflowInstanceId: task.workflowInstanceId,
    isPrivate: task.isPrivate,
  };
}

type Props = {
  clients: { id: string; name: string }[];
  teamMembers: { id: string; name: string }[];
  currentUserId: string | null;
  statusOptions?: StatusOptionLite[];
  priorityLevelOptions?: PriorityLevelOptionLite[];
};

export function TaskDetailPanel({ clients, teamMembers, currentUserId, statusOptions = [], priorityLevelOptions = [] }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const taskId = searchParams.get("taskId");

  const [task, setTask] = useState<TaskDetail | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [commentBody, setCommentBody] = useState("");
  const [isPostingComment, setIsPostingComment] = useState(false);
  const [linkLabel, setLinkLabel] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [campaignState, setCampaignState] = useState<{ clientId: string; list: CampaignOption[] | null } | null>(null);
  const [projects, setProjects] = useState<ProjectOption[] | null>(null);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState("");
  const [isAddingSubtask, setIsAddingSubtask] = useState(false);
  const addingSubtaskRef = useRef(false);
  const [isPopulatingClients, setIsPopulatingClients] = useState(false);
  const [populateFeedback, setPopulateFeedback] = useState<string | null>(null);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [isDuplicating, setIsDuplicating] = useState(false);
  // Both keyed by the task they belong to, so opening a different task
  // falls back to the Details tab / "loading" on its own — no reset effect.
  const [tabState, setTabState] = useState<{ taskId: string | null; tab: "details" | "activity" }>({ taskId: null, tab: "details" });
  const [activityState, setActivityState] = useState<{ taskId: string; events: TaskActivityEvent[] } | null>(null);
  const [saveErrorState, setSaveErrorState] = useState<{ taskId: string | null; message: string } | null>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const tab = tabState.taskId === taskId ? tabState.tab : "details";
  const activity = activityState && activityState.taskId === taskId ? activityState.events : null;
  const saveError = saveErrorState && saveErrorState.taskId === taskId ? saveErrorState.message : null;
  // The client chosen in the panel (the saved one until the Client is
  // changed), whose campaigns the campaign select lists.
  const draftClientId = draft && draft.clientId !== NO_CLIENT ? draft.clientId : null;
  const campaigns = campaignState && campaignState.clientId === draftClientId ? campaignState.list : null;

  const clientNames = Object.fromEntries(clients.map((c) => [c.id, c.name]));

  const isDirty = Boolean(task && draft && JSON.stringify(draft) !== JSON.stringify(draftFromTask(task)));

  function refetchTask() {
    if (!taskId) return;
    fetch(`/api/tasks/${taskId}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: TaskDetail | null) => {
        // Refresh comments/links without clobbering in-progress field edits.
        if (data) setTask(data);
      });
  }

  useEffect(() => {
    if (!taskId) {
      // Clearing the panel's own state when it closes (taskId becomes null)
      // — not a prop-sync anti-pattern, just resetting local view state on
      // the way out, safe and intentional.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTask(null);
      setDraft(null);
      return;
    }
    setIsEditingTitle(false);
    let cancelled = false;
    fetch(`/api/tasks/${taskId}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: TaskDetail | null) => {
        if (!cancelled) {
          setTask(data);
          setDraft(data ? draftFromTask(data) : null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  // Direct Mail campaigns for the client chosen in the panel, since a task's
  // campaign must belong to its own client: changing the Client lists the new
  // client's campaigns, so one can be picked in the same save. Nothing is
  // fetched for a client-less (internal) task, which can't have a campaign.
  // Silently empty (not an error state) for a member without
  // canViewDirectMail: the route 403s and the section just doesn't render.
  useEffect(() => {
    if (!draftClientId) return;
    let cancelled = false;
    fetch(`/api/campaigns?clientId=${draftClientId}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: CampaignOption[] | null) => {
        if (!cancelled) setCampaignState({ clientId: draftClientId, list: data });
      });
    return () => {
      cancelled = true;
    };
  }, [draftClientId]);

  // Every project the current user can see, for the "which specific project"
  // search-picker — fetched once per opened task (not client-scoped, since a
  // project can be internal or belong to any client). Silently empty for a
  // member without canViewWorkflows, same pattern as the campaigns fetch.
  useEffect(() => {
    if (!taskId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resetting this section's own state on close, not a prop-sync
      setProjects(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/workflows`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { id: string; name: string; client: { name: string } | null }[] | null) => {
        if (!cancelled) setProjects(data ? data.map((w) => ({ id: w.id, name: w.name, clientName: w.client?.name ?? null })) : []);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  // Keyed on the `task` object itself so the log refreshes after every save,
  // comment, link or subtask change (each of those replaces `task`).
  useEffect(() => {
    if (!taskId || !task) return;
    let cancelled = false;
    fetch(`/api/tasks/${taskId}/activity`)
      .then((res) => (res.ok ? res.json() : { events: [] }))
      .then((data: { events: TaskActivityEvent[] }) => {
        if (!cancelled) setActivityState({ taskId, events: data.events });
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, task]);

  function openTab(next: "details" | "activity") {
    setTabState({ taskId, tab: next });
    // "See all" sits at the bottom of Details — bring the tabs back into view.
    requestAnimationFrame(() => tabStripRef.current?.scrollIntoView({ block: "nearest" }));
  }

  function close() {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("taskId");
    const query = params.toString();
    router.push(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  function setField<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  function discard() {
    if (task) setDraft(draftFromTask(task));
    showSaveError(null);
  }

  function showSaveError(message: string | null) {
    setSaveErrorState(message ? { taskId, message } : null);
  }

  async function save() {
    if (!taskId || !task || !draft) return;
    const base = draftFromTask(task);
    const fields: Record<string, unknown> = {};
    if (draft.title.trim() && draft.title.trim() !== base.title) fields.title = draft.title.trim();
    if (draft.description !== base.description) fields.description = draft.description.trim() || null;
    if (draft.status !== base.status) fields.status = draft.status;
    if (draft.priorityLevelId !== base.priorityLevelId) {
      fields.priorityLevelId = draft.priorityLevelId === NO_PRIORITY ? null : draft.priorityLevelId;
    }
    if (JSON.stringify(draft.assigneeIds) !== JSON.stringify(base.assigneeIds)) {
      fields.assigneeIds = draft.assigneeIds;
    }
    if (draft.clientId !== base.clientId) {
      fields.clientId = draft.clientId === NO_CLIENT ? null : draft.clientId;
    }
    if (draft.occurrence !== base.occurrence) fields.occurrence = draft.occurrence;
    if (draft.occurrence === "RECURRING_CUSTOM") {
      if (
        draft.occurrence !== base.occurrence ||
        draft.customRecurrenceInterval !== base.customRecurrenceInterval ||
        draft.customRecurrenceUnit !== base.customRecurrenceUnit
      ) {
        fields.customRecurrenceInterval = draft.customRecurrenceInterval;
        fields.customRecurrenceUnit = draft.customRecurrenceUnit;
      }
    } else if (base.occurrence === "RECURRING_CUSTOM" && draft.occurrence !== base.occurrence) {
      fields.customRecurrenceInterval = null;
      fields.customRecurrenceUnit = null;
    }
    if (draft.deadline !== base.deadline) {
      fields.deadline = draft.deadline ? deadlineFromDateInput(draft.deadline).toISOString() : null;
    }
    if (draft.campaignId !== base.campaignId) {
      fields.campaignId = draft.campaignId === NO_CAMPAIGN ? null : draft.campaignId;
    }
    if (draft.campaignId !== base.campaignId || draft.campaignStage !== base.campaignStage) {
      fields.campaignStage = draft.campaignId === NO_CAMPAIGN ? null : draft.campaignStage;
    }
    if (draft.kind !== base.kind) fields.kind = draft.kind;
    if (draft.workflowInstanceId !== base.workflowInstanceId) fields.workflowInstanceId = draft.workflowInstanceId;
    if (draft.isPrivate !== base.isPrivate) fields.isPrivate = draft.isPrivate;
    if (Object.keys(fields).length === 0) return;

    setIsSaving(true);
    showSaveError(null);
    try {
      const response = await fetch(`/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields),
      });
      // A refused save keeps the draft, so the person can fix it and try again.
      if (!response.ok) {
        showSaveError(await saveFailureMessage(response));
        return;
      }
      const updated = (await response.json()) as TaskDetail;
      setTask(updated);
      setDraft(draftFromTask(updated));
      router.refresh();
    } catch {
      showSaveError("Couldn't save your changes. Check your connection and try again.");
    } finally {
      setIsSaving(false);
    }
  }

  async function handleDelete() {
    if (!taskId) return;
    if (!window.confirm("Delete this task? It will be moved to the archive.")) return;
    const response = await fetch(`/api/tasks/${taskId}`, { method: "DELETE" });
    if (response.ok) {
      setDraft(null);
      const params = new URLSearchParams(searchParams.toString());
      params.delete("taskId");
      const query = params.toString();
      router.push(query ? `${pathname}?${query}` : pathname, { scroll: false });
      router.refresh();
    }
  }

  async function handleDuplicate() {
    if (!taskId) return;
    setIsDuplicating(true);
    const response = await fetch(`/api/tasks/${taskId}/duplicate`, { method: "POST" });
    setIsDuplicating(false);
    if (response.ok) {
      const created = (await response.json()) as TaskDetail;
      const params = new URLSearchParams(searchParams.toString());
      params.set("taskId", created.id);
      router.push(`${pathname}?${params.toString()}`, { scroll: false });
      router.refresh();
    }
  }

  async function submitComment() {
    if (!taskId || !stripHtml(commentBody).trim()) return;
    setIsPostingComment(true);
    const response = await fetch(`/api/tasks/${taskId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: commentBody.trim() }),
    });
    setIsPostingComment(false);
    if (response.ok) {
      setCommentBody("");
      refetchTask();
    }
  }

  async function submitLink() {
    if (!taskId || !linkLabel.trim() || !linkUrl.trim()) return;
    setLinkError(null);
    const response = await fetch(`/api/tasks/${taskId}/links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: linkLabel.trim(), url: linkUrl.trim() }),
    });
    if (response.ok) {
      setLinkLabel("");
      setLinkUrl("");
      refetchTask();
    } else {
      const data = await response.json().catch(() => null);
      setLinkError(data?.error ?? "Couldn't add that link.");
    }
  }

  async function deleteLink(linkId: string) {
    const response = await fetch(`/api/task-links/${linkId}`, { method: "DELETE" });
    if (response.ok) refetchTask();
  }

  async function submitSubtask() {
    if (!taskId || !newSubtaskTitle.trim() || addingSubtaskRef.current) return;
    addingSubtaskRef.current = true;
    setIsAddingSubtask(true);
    const { error } = await sendChange(
      `/api/tasks/${taskId}/subtasks`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newSubtaskTitle.trim() }),
      },
      "Couldn't add that subtask. Try again."
    );
    addingSubtaskRef.current = false;
    setIsAddingSubtask(false);
    if (error) {
      toast.error(error);
      return;
    }
    setNewSubtaskTitle("");
    refetchTask();
  }

  async function populateWithAllClients() {
    if (!taskId || isPopulatingClients) return;
    setIsPopulatingClients(true);
    setPopulateFeedback(null);
    const response = await fetch(`/api/tasks/${taskId}/subtasks/bulk-populate-clients`, { method: "POST" });
    setIsPopulatingClients(false);
    if (!response.ok) {
      setPopulateFeedback("Couldn't add clients. Try again in a moment.");
      return;
    }
    const result = (await response.json().catch(() => null)) as { addedCount?: number; skippedCount?: number } | null;
    const added = result?.addedCount ?? 0;
    const skipped = result?.skippedCount ?? 0;
    if (added === 0 && skipped === 0) {
      setPopulateFeedback("No active clients to add.");
    } else if (added === 0) {
      setPopulateFeedback(`Already up to date — ${skipped} client${skipped === 1 ? "" : "s"} already listed.`);
    } else {
      setPopulateFeedback(
        `Added ${added} client${added === 1 ? "" : "s"}${skipped > 0 ? ` (${skipped} already listed)` : ""}.`
      );
    }
    router.refresh();
  }

  async function toggleSubtask(subtaskId: string, completed: boolean) {
    const response = await fetch(`/api/task-subtasks/${subtaskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ completed }),
    });
    if (response.ok) refetchTask();
  }

  async function deleteSubtask(subtaskId: string) {
    const response = await fetch(`/api/task-subtasks/${subtaskId}`, { method: "DELETE" });
    if (response.ok) refetchTask();
  }

  return (
    <Dialog open={Boolean(taskId)} onOpenChange={(open) => !open && close()}>
      <DialogContent className="flex max-w-[calc(100%-2rem)] flex-col gap-6 sm:max-w-2xl">
        {task && draft ? (
          <>
            <DialogHeader className="p-0">
              <DialogTitle className="sr-only">Task details</DialogTitle>
              <div className="flex items-center gap-2">
                {isEditingTitle ? (
                  <Input
                    autoFocus
                    value={draft.title}
                    onChange={(event) => setField("title", event.target.value)}
                    onBlur={() => setIsEditingTitle(false)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === "Escape") {
                        event.preventDefault();
                        setIsEditingTitle(false);
                      }
                    }}
                    className="h-auto flex-1 px-2 py-1 text-xl font-bold tracking-tight"
                  />
                ) : (
                  <>
                    <TruncateTooltip
                      as="h2"
                      text={draft.title || "Untitled task"}
                      className="flex-1 text-xl font-bold tracking-tight"
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Edit title"
                      onClick={() => setIsEditingTitle(true)}
                    >
                      <Pencil className="size-4" />
                    </Button>
                  </>
                )}
              </div>
            </DialogHeader>

            <div ref={tabStripRef} role="tablist" aria-label="Task sections" className="-mt-3 flex gap-1 border-b">
              {(["details", "activity"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  onClick={() => openTab(key)}
                  className={cn(
                    "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors",
                    tab === key ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
                  )}
                >
                  {key === "details" ? "Details" : "Activity"}
                  {key === "activity" && activity && activity.length > 0 ? (
                    <span
                      className={cn(
                        "rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
                        tab === "activity" ? "bg-primary text-primary-foreground" : "bg-primary/10 text-primary"
                      )}
                    >
                      {activity.length}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>

            {tab === "activity" ? <TaskActivityTimeline key={taskId} events={activity} /> : null}

            {/* Details stays mounted (just hidden) while on Activity, so an
                unsaved edit or half-typed comment survives a tab switch. */}
            <div className={tab === "details" ? "flex flex-col gap-6" : "hidden"}>
            <div className="flex items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-700 dark:bg-amber-950/40">
              <span className="text-xs font-medium text-amber-800 dark:text-amber-300">
                {isDirty ? "You have unsaved changes" : "No unsaved changes"}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={discard} disabled={isSaving || !isDirty}>
                  Discard
                </Button>
                <Button size="sm" onClick={save} disabled={isSaving || !isDirty}>
                  {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
                  {isSaving ? "Saving..." : "Save changes"}
                </Button>
              </div>
            </div>
            {saveError ? (
              <p role="alert" className="-mt-3 text-sm text-destructive">
                {saveError}
              </p>
            ) : null}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="task-description">Description</Label>
                <RichTextEditor
                  content={draft.description}
                  onChange={(html) => setField("description", html)}
                  teamMembers={teamMembers}
                  placeholder="Add more detail about this task — what needs to happen, and any context the assignee should know."
                />
                <p className="text-xs text-muted-foreground">
                  Type <b>@</b> to mention someone. Links you type or paste go live automatically.
                </p>
              </div>

              <div className="space-y-1.5">
                <Label>Status</Label>
                <Select value={draft.status} onValueChange={(value) => value && setField("status", value)}>
                  <SelectTrigger className="w-full">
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

              <div className="space-y-1.5">
                <Label>Priority</Label>
                <Select value={draft.priorityLevelId} onValueChange={(value) => value && setField("priorityLevelId", value)}>
                  <SelectTrigger className="w-full">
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

              <div className="space-y-1.5">
                <Label>Related to</Label>
                <Select
                  value={draft.kind}
                  onValueChange={(value) => {
                    if (!value) return;
                    setDraft((prev) =>
                      prev ? { ...prev, kind: value, workflowInstanceId: value === "PROJECT" ? prev.workflowInstanceId : null } : prev
                    );
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{(kind: string) => <KindPill kind={kind} />}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {TASK_KIND_VALUES.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {TASK_KIND_LABELS[kind]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {draft.kind === "PROJECT" ? (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>Project</Label>
                  {projects ? (
                    <ProjectPicker
                      projects={projects}
                      value={draft.workflowInstanceId}
                      onChange={(id) => setField("workflowInstanceId", id)}
                    />
                  ) : (
                    <p className="text-xs text-muted-foreground">Loading projects...</p>
                  )}
                </div>
              ) : null}

              {task.createdById === null || task.createdById === currentUserId ? (
                <label className="flex cursor-pointer items-center gap-3 rounded-md border border-blue-300 bg-blue-50 p-3 text-sm sm:col-span-2 dark:border-blue-800 dark:bg-blue-950/30">
                  <Checkbox
                    checked={draft.isPrivate}
                    onCheckedChange={(checked) => setField("isPrivate", checked === true)}
                    className="size-5 border-2 border-blue-500"
                  />
                  <Lock className="size-4 shrink-0 text-muted-foreground" />
                  <span>
                    <span className="font-semibold">Private</span>
                    <span className="block text-xs font-normal text-muted-foreground">
                      Only you can see this task — turn this off to make it visible to everyone.
                    </span>
                  </span>
                </label>
              ) : draft.isPrivate ? (
                <div className="flex items-center gap-3 rounded-md border border-blue-300 bg-blue-50 p-3 text-sm sm:col-span-2 dark:border-blue-800 dark:bg-blue-950/30">
                  <Lock className="size-4 shrink-0 text-muted-foreground" />
                  <span>
                    <span className="font-semibold">Private</span>
                    <span className="block text-xs font-normal text-muted-foreground">
                      Only the task&apos;s creator can change this setting.
                    </span>
                  </span>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <Label>Assignees</Label>
                <TaskAssigneesPicker
                  teamMembers={teamMembers}
                  value={draft.assigneeIds}
                  onChange={(ids) => setField("assigneeIds", [...ids].sort())}
                />
              </div>

              <div className="space-y-1.5">
                <Label>Client</Label>
                <Select
                  value={draft.clientId}
                  onValueChange={(value) => {
                    if (!value) return;
                    setDraft((prev) => (prev ? draftWithClient(prev, value, draftFromTask(task)) : prev));
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{(value: string) => (value === NO_CLIENT ? "Internal / Agency" : clientNames[value])}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_CLIENT}>Internal / Agency</SelectItem>
                    {clients.map((client) => (
                      <SelectItem key={client.id} value={client.id}>
                        {client.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label>Occurrence</Label>
                <Select value={draft.occurrence} onValueChange={(value) => value && setField("occurrence", value)}>
                  <SelectTrigger className="w-full">
                    <SelectValue>{(occurrence: string) => TASK_OCCURRENCE_LABELS[occurrence]}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {TASK_OCCURRENCE_VALUES.map((occurrence) => (
                      <SelectItem key={occurrence} value={occurrence}>
                        {TASK_OCCURRENCE_LABELS[occurrence]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {draft.occurrence === "RECURRING_CUSTOM" ? (
                  <div className="flex items-center gap-1.5 rounded-md border border-dashed border-primary/40 bg-primary/5 px-2 py-1.5">
                    <span className="text-xs text-muted-foreground">Every</span>
                    <Input
                      type="number"
                      min={1}
                      max={365}
                      value={draft.customRecurrenceInterval}
                      onChange={(event) =>
                        setField("customRecurrenceInterval", Math.max(1, Number(event.target.value) || 1))
                      }
                      className="h-7 w-14 px-1.5 text-center text-xs"
                    />
                    <Select
                      value={draft.customRecurrenceUnit}
                      onValueChange={(value) => value && setField("customRecurrenceUnit", value)}
                    >
                      <SelectTrigger className="h-7 flex-1 text-xs">
                        <SelectValue>
                          {(unit: string) =>
                            draft.customRecurrenceInterval === 1
                              ? RECURRENCE_UNIT_LABELS[unit]?.singular
                              : RECURRENCE_UNIT_LABELS[unit]?.plural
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
                {draft.occurrence !== "NON_RECURRING" && draft.occurrence !== "PROJECT" ? (
                  <p className="text-xs text-muted-foreground">
                    Marking this Complete will automatically create the next occurrence.
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="deadline">Deadline</Label>
                <Input
                  id="deadline"
                  type="date"
                  value={draft.deadline}
                  onChange={(event) => setField("deadline", event.target.value)}
                />
              </div>

              {campaigns && campaigns.length > 0 ? (
                <div className="space-y-1.5">
                  <Label>Direct Mail campaign</Label>
                  <Select
                    value={draft.campaignId}
                    onValueChange={(value) => {
                      if (!value) return;
                      const campaign = campaigns.find((c) => c.id === value);
                      setDraft((prev) =>
                        prev
                          ? { ...prev, campaignId: value, campaignStage: campaign?.currentStage ?? prev.campaignStage }
                          : prev
                      );
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue>
                        {(value: string) => {
                          if (value === NO_CAMPAIGN) return "None";
                          const campaign = campaigns.find((c) => c.id === value);
                          return campaign ? campaignLabel(campaign) : value;
                        }}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_CAMPAIGN}>None</SelectItem>
                      {campaigns.map((campaign) => (
                        <SelectItem key={campaign.id} value={campaign.id}>
                          {campaignLabel(campaign)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              {draft.campaignId !== NO_CAMPAIGN ? (
                <div className="space-y-1.5">
                  <Label>Stage</Label>
                  <Select value={draft.campaignStage} onValueChange={(value) => value && setField("campaignStage", value)}>
                    <SelectTrigger className="w-full">
                      <SelectValue>{(stage: string) => <StagePill stage={stage} />}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {CAMPAIGN_STAGE_VALUES.map((stage) => (
                        <SelectItem key={stage} value={stage}>
                          {CAMPAIGN_STAGE_LABELS[stage]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
            </div>

            <Separator />

            <div className="space-y-2">
              <Label className="flex items-center gap-2">
                <CheckSquare className="size-4" />
                Subtasks
                {task.subtasks.length > 0 ? (
                  <span className="text-xs font-normal text-muted-foreground">
                    {task.subtasks.filter((s) => s.completed).length}/{task.subtasks.length}
                  </span>
                ) : null}
              </Label>
              {task.subtasks.length > 0 ? (
                <ul className="space-y-1">
                  {task.subtasks.map((subtask) => (
                    <li key={subtask.id} className="flex items-center gap-2.5 rounded-md px-1 py-1 text-sm hover:bg-muted/50">
                      <Checkbox
                        checked={subtask.completed}
                        onCheckedChange={(checked) => toggleSubtask(subtask.id, checked === true)}
                      />
                      <TruncateTooltip
                        text={subtask.title}
                        className={subtask.completed ? "flex-1 text-muted-foreground line-through" : "flex-1"}
                      />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove ${subtask.title}`}
                        onClick={() => deleteSubtask(subtask.id)}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  value={newSubtaskTitle}
                  onChange={(event) => setNewSubtaskTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      submitSubtask();
                    }
                  }}
                  placeholder="Add subtask..."
                  className="h-8 text-sm"
                />
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label="Add subtask"
                  disabled={isAddingSubtask || !newSubtaskTitle.trim()}
                  onClick={submitSubtask}
                >
                  <Plus className="size-4" />
                </Button>
              </div>
              <div className="flex flex-col gap-1.5 rounded-md border border-dashed border-primary/40 bg-primary/5 p-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 text-xs sm:text-sm">
                  <p className="font-medium text-primary">Add all clients as subtasks</p>
                  <p className="text-xs text-muted-foreground">
                    One checkbox per active client · skips ones already listed
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={populateWithAllClients}
                  disabled={isPopulatingClients}
                  className="w-full shrink-0 sm:w-auto"
                >
                  {isPopulatingClients ? (
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <Users className="mr-1.5 size-3.5" />
                  )}
                  {task.subtasks.length > 0 ? "Add missing clients" : "Add all clients"}
                </Button>
              </div>
              {populateFeedback ? (
                <p className="text-xs text-muted-foreground" role="status">
                  {populateFeedback}
                </p>
              ) : null}
            </div>

            <Separator />

            <div className="space-y-2">
              <Label>Links</Label>
              {task.links.length > 0 ? (
                <ul className="space-y-1.5">
                  {task.links.map((link) => (
                    <li key={link.id} className="flex items-center gap-2 text-sm">
                      <a
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex flex-1 min-w-0 items-center gap-1.5 truncate text-primary underline-offset-4 hover:underline"
                      >
                        <ExternalLink className="size-3.5 shrink-0" />
                        <TruncateTooltip text={link.label} />
                      </a>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove ${link.label}`}
                        onClick={() => deleteLink(link.id)}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  value={linkLabel}
                  onChange={(event) => setLinkLabel(event.target.value)}
                  placeholder="Label (e.g. Brief doc)"
                  className="h-8 text-sm"
                />
                <Input
                  value={linkUrl}
                  onChange={(event) => setLinkUrl(event.target.value)}
                  placeholder="https://..."
                  className="h-8 text-sm"
                />
                <Button variant="outline" size="icon-sm" aria-label="Add link" onClick={submitLink}>
                  <Plus className="size-4" />
                </Button>
              </div>
              {linkError ? <p className="text-sm text-destructive">{linkError}</p> : null}
            </div>

            <Separator />

            <div className="space-y-3">
              <Label>Comments</Label>
              {task.comments.length > 0 ? (
                <ul className="space-y-3">
                  {task.comments.map((comment) => (
                    <li key={comment.id} className="text-sm">
                      <div className="flex items-baseline gap-2">
                        <span className="font-medium">{comment.author?.name ?? "Former team member"}</span>
                        <span className="text-xs text-muted-foreground">
                          {formatDateTime(comment.createdAt)}
                        </span>
                      </div>
                      <RichTextContent html={comment.body} className="mt-0.5 whitespace-pre-wrap text-muted-foreground" />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">No comments yet.</p>
              )}
              <div className="space-y-2">
                <RichTextEditor
                  content={commentBody}
                  onChange={setCommentBody}
                  teamMembers={teamMembers}
                  placeholder="Leave a note for the team... type @ to mention someone"
                />
                <Button size="sm" disabled={isPostingComment || !stripHtml(commentBody).trim()} onClick={submitComment}>
                  {isPostingComment ? "Posting..." : "Add comment"}
                </Button>
              </div>
            </div>

            <TaskActivityDigest events={activity} onSeeAll={() => openTab("activity")} />

            <div className="mt-auto flex items-center gap-2 border-t pt-4">
              <Button variant="outline" onClick={handleDuplicate} disabled={isDuplicating}>
                {isDuplicating ? <Loader2 className="size-4 animate-spin" /> : <Copy className="size-4" />}
                {isDuplicating ? "Duplicating..." : "Duplicate"}
              </Button>
              <Button variant="destructive" onClick={handleDelete}>
                <Trash2 className="size-4" />
                Delete task
              </Button>
            </div>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Loading...</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
