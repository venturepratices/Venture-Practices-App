"use client";

import { useActionState, useState } from "react";
import { Eye, EyeOff, Loader2, Wand2 } from "lucide-react";

import {
  createTeamMemberAction,
  updateTeamMemberAction,
  type TeamMemberFormState,
} from "@/lib/actions/team-members";
import { BASIC_MEMBER_CAPABILITIES, PERMISSION_GROUPS, type Capability } from "@/lib/permission-catalog";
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

const initialState: TeamMemberFormState = { error: null };

const ALL_FALSE_CAPS: Record<Capability, boolean> = Object.fromEntries(
  PERMISSION_GROUPS.flatMap((g) => g.items.map((i) => [i.key, false]))
) as Record<Capability, boolean>;

type ClientOption = { id: string; name: string };

type EditDefaults = {
  memberId: string;
  defaultName: string;
  defaultEmail: string;
  defaultIsAdmin: boolean;
  defaultAllClientsAccess: boolean;
  defaultSalesSeesAllDeals: boolean;
  defaultCaps: Record<Capability, boolean>;
  defaultClientIds: string[];
  defaultSlackUserId: string | null;
  defaultGhlUserId: string | null;
};

type Props = (
  | ({ mode: "create"; trigger: React.ReactElement; clients: ClientOption[] })
  | ({ mode: "edit"; trigger: React.ReactElement; clients: ClientOption[] } & EditDefaults)
) & {
  /** Open as soon as it mounts: its button was clicked while it was still loading (team-member-form-dialog-lazy.tsx). */
  defaultOpen?: boolean;
};

export function TeamMemberFormDialog(props: Props) {
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const action = props.mode === "create" ? createTeamMemberAction : updateTeamMemberAction.bind(null, props.memberId);
  const [state, formAction, isPending] = useActionState(action, initialState);

  const isEdit = props.mode === "edit";
  const [isAdmin, setIsAdmin] = useState(isEdit ? props.defaultIsAdmin : false);
  const [allClients, setAllClients] = useState(isEdit ? props.defaultAllClientsAccess : false);
  const [caps, setCaps] = useState<Record<Capability, boolean>>(isEdit ? props.defaultCaps : ALL_FALSE_CAPS);
  const [salesSeesAll, setSalesSeesAll] = useState(isEdit ? props.defaultSalesSeesAllDeals : true);
  const defaultClientIds = isEdit ? props.defaultClientIds : [];
  const [showPassword, setShowPassword] = useState(false);

  function toggleCap(key: Capability, checked: boolean) {
    setCaps((prev) => ({ ...prev, [key]: checked }));
  }

  function applyBasicMemberPreset() {
    setCaps((prev) => {
      const next = { ...prev };
      for (const key of BASIC_MEMBER_CAPABILITIES) next[key] = true;
      return next;
    });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={props.trigger} />
      <DialogContent>
        <form
          action={async (formData) => {
            await formAction(formData);
            setOpen(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.mode === "create" ? "New team member" : "Edit team member"}</DialogTitle>
            <DialogDescription>
              {props.mode === "create"
                ? "Create a login and check exactly what this person can access."
                : "Update details and access, or leave password blank to keep it unchanged."}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[65vh] space-y-4 overflow-y-auto py-4 pr-1">
            <div className="space-y-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" name="name" required defaultValue={isEdit ? props.defaultName : undefined} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input id="email" name="email" type="email" required defaultValue={isEdit ? props.defaultEmail : undefined} />
            </div>
            <SlackMemberIdField defaultValue={isEdit ? (props.defaultSlackUserId ?? undefined) : undefined} />
            <div className="space-y-2">
              <Label htmlFor="ghlUserId">HighLevel user ID (optional)</Label>
              <Input
                id="ghlUserId"
                name="ghlUserId"
                defaultValue={isEdit ? (props.defaultGhlUserId ?? undefined) : undefined}
              />
              <p className="text-xs text-muted-foreground">GHL user id for sync assignedTo (optional)</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">{props.mode === "create" ? "Temporary password" : "Temporary password (reset)"}</Label>
              <div className="relative">
                <Input
                  id="password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  // Anything a browser fills in here on save resets this person's password.
                  autoComplete="new-password"
                  placeholder={isEdit ? "Leave blank to keep current password" : undefined}
                  required={props.mode === "create"}
                  className="pr-9"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {isEdit ? (
                <p className="text-xs text-muted-foreground">
                  Setting this forces them to choose their own new password on next login.
                </p>
              ) : null}
            </div>

            <div className="space-y-3 rounded-lg border p-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  name="isAdmin"
                  checked={isAdmin}
                  onChange={(e) => setIsAdmin(e.target.checked)}
                  className="size-4 rounded border-input"
                />
                Administrator — full access to everything, manages the team
              </label>
              {/* Always submitted (even when the permission list is hidden for an admin) so promoting someone never resets it. */}
              <input type="hidden" name="salesSeesAllDeals" value={salesSeesAll ? "true" : "false"} />

              {!isAdmin ? (
                <div className="space-y-4 border-t pt-3">
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Clients</p>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        name="allClientsAccess"
                        checked={allClients}
                        onChange={(e) => setAllClients(e.target.checked)}
                        className="size-4 rounded border-input"
                      />
                      All clients
                    </label>
                    {!allClients ? (
                      <div className="mt-1 max-h-32 space-y-1.5 overflow-y-auto rounded-md border p-2">
                        {props.clients.length === 0 ? (
                          <p className="text-xs text-muted-foreground">No clients yet.</p>
                        ) : (
                          props.clients.map((client) => (
                            <label key={client.id} className="flex items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                name="clientIds"
                                value={client.id}
                                defaultChecked={defaultClientIds.includes(client.id)}
                                className="size-4 rounded border-input"
                              />
                              {client.name}
                            </label>
                          ))
                        )}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-between border-t pt-3">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Permissions</p>
                    <Button type="button" variant="outline" size="sm" onClick={applyBasicMemberPreset}>
                      <Wand2 className="mr-1.5 size-3.5" />
                      Full member access
                    </Button>
                  </div>
                  <div className="space-y-3">
                    {PERMISSION_GROUPS.map((group) => (
                      <div key={group.title} className="space-y-1">
                        <p className="text-xs font-semibold text-muted-foreground">{group.title}</p>
                        <div className="space-y-1 pl-1">
                          {group.items.map((item) => (
                            <label key={item.key} className="flex items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                name={item.key}
                                checked={caps[item.key]}
                                onChange={(e) => toggleCap(item.key, e.target.checked)}
                                className="size-4 rounded border-input"
                              />
                              {item.label}
                            </label>
                          ))}
                          {group.title === "Sales" && caps.canUseSales ? (
                            <label className="flex items-center gap-2 pl-6 text-sm">
                              <input
                                type="checkbox"
                                checked={salesSeesAll}
                                onChange={(e) => setSalesSeesAll(e.target.checked)}
                                className="size-4 rounded border-input"
                              />
                              Can see everyone&apos;s deals (off = only their own)
                            </label>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            {state?.error ? <p className="text-sm text-destructive">{state.error}</p> : null}
          </div>
          <DialogFooter>
            <Button type="submit" disabled={isPending}>
              {isPending ? <Loader2 className="size-4 animate-spin" /> : null}
              {isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Where this person's Slack notifications go. Admins can set any member or
 * channel ID here; a member can only set their own member ID from Settings,
 * and only when Slack says its email matches theirs (old audit #13).
 */
export function SlackMemberIdField({ defaultValue }: { defaultValue: string | undefined }) {
  return (
    <div className="space-y-2">
      <Label htmlFor="slackUserId">Slack member ID or channel ID (optional)</Label>
      <Input
        id="slackUserId"
        name="slackUserId"
        placeholder="Auto-matched by email. Only set this if that doesn't work"
        defaultValue={defaultValue}
      />
      <p className="text-xs text-muted-foreground">
        Notifications DM this person on Slack automatically by matching their email. If their Slack account uses a
        different email, paste their Slack member ID here, or paste a channel ID to send their notifications to that
        channel instead (their Slack profile or the channel name, then &quot;...&quot;, then &quot;Copy member ID&quot;
        or &quot;Copy channel ID&quot;). They can set their own Slack member ID under Settings, Notifications, but only
        when that Slack account&apos;s email matches theirs. A different email or a channel needs an admin here.
      </p>
    </div>
  );
}
