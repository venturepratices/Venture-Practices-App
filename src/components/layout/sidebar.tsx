"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { Activity, Archive, ChevronRight, CircleAlert, DatabaseBackup, GitBranch, LayoutDashboard, LayoutList, LayoutTemplate, ListChecks, Mountain, Phone, Settings, Users, Building2, X } from "lucide-react";

import { cn, initialsOf } from "@/lib/utils";
import { useMobileSidebar } from "@/components/layout/mobile-sidebar-context";
import { ChangePasswordDialog } from "@/components/layout/change-password-dialog";
import { NAV_LINK, NAV_LINK_ACTIVE, NAV_LINK_IDLE, SidebarGroupLink } from "@/components/layout/sidebar-group-link";
import { TruncateTooltip } from "@/components/ui/truncate-tooltip";

type SidebarClient = {
  id: string;
  name: string;
};

/**
 * A labelled group of links that the server layout hands in as data, for an
 * area only some people may see. Deliberately generic: this file ships to
 * every signed-in person, so it names nothing about any such area (no path,
 * label or prop name, all of which survive minification). The layout passes
 * null to people without access, and nothing renders. Each link names a
 * neutral icon key, and a count comes with its own screen-reader words
 * (`countLabel`), so this file holds none of them.
 */
export type SidebarNavGroup = {
  title: string;
  badge: string | null;
  links: {
    href: string;
    label: string;
    icon: "board" | "calendar" | "home" | "inbox" | "mail" | "people" | "chart" | "settings" | "sync" | "flame";
    count: number;
    countLabel: string;
  }[];
};

const AGENCY_LINKS = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/clients", label: "All Clients", icon: Building2 },
  { href: "/tasks", label: "All Tasks", icon: LayoutList },
  { href: "/my-tasks", label: "My Tasks", icon: ListChecks },
  { href: "/workflows", label: "Projects", icon: GitBranch, needs: "canViewWorkflows" as const },
  { href: "/calls", label: "Calls", icon: Phone, needs: "canViewConversations" as const },
  { href: "/team", label: "Team", icon: Users },
  { href: "/activity", label: "Activity", icon: Activity, needs: "canViewActivity" as const },
  { href: "/archive", label: "Archive", icon: Archive, needs: "canViewArchive" as const },
];

// Every kind of reusable template, folded under one "Templates" item so the
// menu doesn't grow a new top-level link each time a template type is added.
// Each still needs its own capability, so someone may see only some of them.
const TEMPLATE_LINKS = [
  { href: "/settings/workflow-templates", label: "Project", needs: "canManageWorkflows" as const },
  { href: "/settings/direct-mail-templates", label: "Direct Mail", needs: "canManageDirectMail" as const },
  { href: "/settings/order-templates", label: "Order", needs: "canManageOrders" as const },
];

// EOS leadership tools — their own small group, shown only to people with the
// Leadership permission (or admins). Enforced server-side too.
const LEADERSHIP_LINKS = [
  { href: "/issues", label: "Issues List", icon: CircleAlert },
  { href: "/rocks", label: "Rocks", icon: Mountain },
];

export function Sidebar({
  clients,
  userName,
  userEmail,
  isAdmin = false,
  canViewActivity = false,
  canViewArchive = false,
  canViewConversations = false,
  canManageDirectMail = false,
  canViewWorkflows = false,
  canManageWorkflows = false,
  canManageOrders = false,
  canUseLeadership = false,
  navGroups = [],
}: {
  clients: SidebarClient[];
  userName?: string | null;
  userEmail?: string | null;
  isAdmin?: boolean;
  canViewActivity?: boolean;
  canViewArchive?: boolean;
  canViewConversations?: boolean;
  canManageDirectMail?: boolean;
  canViewWorkflows?: boolean;
  canManageWorkflows?: boolean;
  canManageOrders?: boolean;
  canUseLeadership?: boolean;
  /**
   * Optional sidebar groups the current user may see (admin-gated areas like
   * Marketing and Revenue Team). The server layout filters by permissions
   * before handing them in, so the sidebar renders every group it receives.
   */
  navGroups?: SidebarNavGroup[];
}) {
  const pathname = usePathname();
  const navGroupsLabelBase = useId();
  const [clientsOpen, setClientsOpen] = useState(true);
  const onTemplatePage = TEMPLATE_LINKS.some((link) => pathname === link.href);
  const [templatesOpen, setTemplatesOpen] = useState(onTemplatePage);
  // Landing on a template page (from a link, the back button, anywhere) opens
  // the group so the current page is visible; it never forces it shut.
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    if (onTemplatePage) setTemplatesOpen(true);
  }
  const { isOpen, close } = useMobileSidebar();

  // Hide nav items the viewer can't use — Activity/Archive/Projects and each
  // kind of template need their own specific capability. (These are also
  // enforced server-side; hiding is just so people don't see dead links.)
  const links = AGENCY_LINKS.filter((link) => {
    if ("needs" in link && link.needs === "canViewActivity") return isAdmin || canViewActivity;
    if ("needs" in link && link.needs === "canViewArchive") return isAdmin || canViewArchive;
    if ("needs" in link && link.needs === "canViewConversations") return isAdmin || canViewConversations;
    if ("needs" in link && link.needs === "canViewWorkflows") return isAdmin || canViewWorkflows || canManageWorkflows;
    return true;
  });
  const templateLinks = TEMPLATE_LINKS.filter((link) => {
    if (link.needs === "canManageWorkflows") return isAdmin || canManageWorkflows;
    if (link.needs === "canManageDirectMail") return isAdmin || canManageDirectMail;
    return isAdmin || canManageOrders;
  });

  // Auto-close the mobile drawer whenever the route changes, instead of closing
  // on the Link's own click — closing synchronously inside a Link's onClick can
  // hide the anchor (display:none) before the browser follows its href, which
  // cancels the navigation.
  useEffect(() => {
    close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return (
    <>
      {isOpen ? (
        <button
          type="button"
          aria-label="Close menu"
          onClick={close}
          className="fixed inset-0 z-40 bg-black/50 md:hidden"
        />
      ) : null}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex h-full w-64 shrink-0 flex-col bg-sidebar text-sidebar-foreground transition-transform duration-200 md:static md:z-auto md:translate-x-0",
          isOpen ? "translate-x-0" : "-translate-x-full pointer-events-none md:pointer-events-auto"
        )}
      >
        <div className="flex h-14 items-center gap-2 border-b border-sidebar-border px-4">
          <Image src="/logo.png" alt="Venture Practices" width={216} height={140} className="h-9 w-auto shrink-0" priority />
          <button
            type="button"
            aria-label="Close menu"
            onClick={close}
            className="ml-auto rounded-md p-1 text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground md:hidden"
          >
            <X className="size-4" />
          </button>
        </div>
        <nav className="flex-1 space-y-1 overflow-y-auto p-3">
        {links.map(({ href, label, icon: Icon }) => {
          const active = pathname === href;
          return (
            <Link key={href} href={href} className={cn(NAV_LINK, active ? NAV_LINK_ACTIVE : NAV_LINK_IDLE)}>
              <Icon className="size-4" />
              {label}
            </Link>
          );
        })}

        {templateLinks.length > 0 ? (
          <>
            <button
              type="button"
              aria-expanded={templatesOpen}
              onClick={() => setTemplatesOpen((open) => !open)}
              className={cn(
                NAV_LINK,
                "w-full",
                onTemplatePage && !templatesOpen ? NAV_LINK_ACTIVE : NAV_LINK_IDLE,
                onTemplatePage && templatesOpen && "text-sidebar-foreground"
              )}
            >
              <LayoutTemplate className="size-4" />
              Templates
              <ChevronRight className={cn("ml-auto size-3.5 transition-transform", templatesOpen && "rotate-90")} />
            </button>
            {templatesOpen
              ? templateLinks.map(({ href, label }) => (
                  <Link
                    key={href}
                    href={href}
                    className={cn(NAV_LINK, "pl-9", pathname === href ? NAV_LINK_ACTIVE : NAV_LINK_IDLE)}
                  >
                    {label}
                  </Link>
                ))
              : null}
          </>
        ) : null}

        {isAdmin ? (
          <>
            <Link href="/settings" className={cn(NAV_LINK, pathname === "/settings" ? NAV_LINK_ACTIVE : NAV_LINK_IDLE)}>
              <Settings className="size-4" />
              Settings
            </Link>
            <Link href="/ops/backups" className={cn(NAV_LINK, pathname.startsWith("/ops/backups") ? NAV_LINK_ACTIVE : NAV_LINK_IDLE)}>
              <DatabaseBackup className="size-4" />
              Backups
            </Link>
          </>
        ) : null}

        {navGroups.map((group, index) => {
          const labelId = `${navGroupsLabelBase}-${index}`;
          return (
            <div key={labelId} role="group" aria-labelledby={labelId} className="space-y-1 pt-4">
              <p
                id={labelId}
                className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-sidebar-foreground/50"
              >
                {group.title}
                {group.badge ? (
                  <span className="rounded-full bg-secondary-accent px-1.5 text-[9px] leading-4 font-semibold tracking-wider text-secondary-accent-foreground uppercase">
                    {group.badge}
                  </span>
                ) : null}
              </p>
              {group.links.map((link) => (
                <SidebarGroupLink key={link.href} link={link} active={pathname.startsWith(link.href)} />
              ))}
            </div>
          );
        })}

        {isAdmin || canUseLeadership ? (
          <div className="space-y-1 pt-4">
            <p className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-sidebar-foreground/50">
              Leadership
            </p>
            {LEADERSHIP_LINKS.map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                href={href}
                className={cn(NAV_LINK, pathname === href ? NAV_LINK_ACTIVE : NAV_LINK_IDLE)}
              >
                <Icon className="size-4" />
                {label}
              </Link>
            ))}
          </div>
        ) : null}

        <div className="pt-4">
          <button
            type="button"
            onClick={() => setClientsOpen((open) => !open)}
            className="flex w-full items-center gap-1 rounded-md px-3 py-2 text-xs font-semibold uppercase tracking-wide text-sidebar-foreground/50 hover:bg-sidebar-accent hover:text-sidebar-foreground"
          >
            <ChevronRight className={cn("size-3.5 transition-transform", clientsOpen && "rotate-90")} />
            Clients
          </button>
          {clientsOpen ? (
            <div className="mt-1 space-y-1">
              {clients.length === 0 ? (
                <p className="px-3 py-1.5 text-sm text-sidebar-foreground/50">No clients yet</p>
              ) : (
                clients.map((client) => {
                  const href = `/clients/${client.id}`;
                  const active = pathname.startsWith(`/clients/${client.id}`);
                  return (
                    <Link
                      key={client.id}
                      href={href}
                      className={cn(
                        "block rounded-md px-3 py-1.5 text-sm transition-colors",
                        active
                          ? "bg-sidebar-primary text-sidebar-primary-foreground"
                          : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground"
                      )}
                    >
                      <TruncateTooltip text={client.name} className="block" />
                    </Link>
                  );
                })
              )}
            </div>
          ) : null}
        </div>
        </nav>
        <ChangePasswordDialog
          trigger={
            <button
              type="button"
              aria-label="Change password"
              title="Change password"
              className="flex items-center gap-2.5 border-t border-sidebar-border p-3 text-left transition-colors hover:bg-sidebar-accent"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sidebar-primary text-xs font-semibold text-sidebar-primary-foreground">
                {userName ? initialsOf(userName) : "?"}
              </span>
              <span className="min-w-0 flex-1">
                <TruncateTooltip
                  text={userName ?? "Team member"}
                  className="block text-sm font-medium text-sidebar-foreground"
                />
                <TruncateTooltip text={userEmail ?? ""} className="block text-xs text-sidebar-foreground/60" />
              </span>
            </button>
          }
        />
      </aside>
    </>
  );
}
