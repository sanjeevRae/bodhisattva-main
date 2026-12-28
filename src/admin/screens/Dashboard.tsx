/**
 * Dashboard — live counts from the admin APIs and quick
 * links. Each card fails independently (shows "—") so one broken module
 * never blanks the landing screen.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { Pencil, FileText, Images, Menu as MenuIcon, ScrollText, Settings as SettingsIcon, Ticket, Users as UsersIcon } from "lucide-react";
import { mediaApi, menusApi, pagesApi, policiesApi, settingsApi, usersApi, visitsApi } from "../api";
import { useAuth } from "../AdminApp";
import type { PageAdmin, VisitStats } from "../types";

interface Counts {
  pages?: number;
  shortcuts?: PageAdmin[];
  media?: number;
  menus?: number;
  settings?: number;
  users?: number;
  pendingInvitations?: number;
  policies?: number;
  ticketing?: VisitStats;
}

export default function Dashboard() {
  const { user, hasPermission } = useAuth();
  const [counts, setCounts] = useState<Counts>({});

  useEffect(() => {
    let alive = true;
    setCounts({});
    const collect = (patch: Partial<Counts>) => {
      if (alive) setCounts((prev) => ({ ...prev, ...patch }));
    };
    if (hasPermission("cms.pages.read")) {
      pagesApi.list().then((d) => collect({ pages: d.items.length, shortcuts: d.items })).catch(() => undefined);
    }
    if (hasPermission("media.read")) {
      mediaApi.list({ page: 1, pageSize: 1 }).then((d) => collect({ media: d.meta.total })).catch(() => undefined);
    }
    if (hasPermission("cms.menus.manage")) {
      menusApi.list().then((d) => collect({ menus: d.items.length })).catch(() => undefined);
    }
    if (hasPermission("settings.manage")) {
      settingsApi.list().then((d) => collect({ settings: d.items.length })).catch(() => undefined);
    }
    if (hasPermission("policy.manage")) {
      policiesApi.list().then((d) => collect({ policies: d.items.length })).catch(() => undefined);
    }
    if (hasPermission("roles.read")) {
      usersApi.list(1, 1).then((d) => collect({ users: d.meta.total })).catch(() => undefined);
      usersApi
        .listInvitations(1, 100)
        .then((d) => collect({ pendingInvitations: d.items.filter((i) => i.status === "PENDING").length }))
        .catch(() => undefined);
    }
    if (hasPermission("visits.read")) {
      visitsApi.stats().then((d) => collect({ ticketing: d })).catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [hasPermission]);

  const cards = [
    { permission: "cms.pages.read", to: "/admin/pages", label: "Pages", icon: <FileText size={22} />, value: counts.pages, hint: "Edit site pages in the visual builder" },
    { permission: "media.read", to: "/admin/media", label: "Media assets", icon: <Images size={22} />, value: counts.media, hint: "Upload and organise images" },
    { permission: "cms.menus.manage", to: "/admin/menus", label: "Menus", icon: <MenuIcon size={22} />, value: counts.menus, hint: "Header and footer navigation" },
    { permission: "settings.manage", to: "/admin/settings", label: "Settings", icon: <SettingsIcon size={22} />, value: counts.settings, hint: "Site-wide values and contact details" },
    {
      permission: "roles.read", to: "/admin/users",
      label: "Users",
      icon: <UsersIcon size={22} />,
      value: counts.users,
      hint: counts.pendingInvitations ? `${counts.pendingInvitations} invitation(s) pending` : "Accounts, roles and invitations",
    },
    {
      permission: "policy.manage", to: "/admin/policies",
      label: "Policy Pages",
      icon: <ScrollText size={22} />,
      value: counts.policies,
      hint: "Privacy policy, terms of use and accessibility",
    },
    {
      permission: "visits.read",
      to: "/admin/visits",
      label: "Ticketing",
      icon: <Ticket size={22} />,
      value: counts.ticketing?.allTime.people,
      hint: counts.ticketing
        ? `${counts.ticketing.allTime.bookings} bookings in total · ${counts.ticketing.expectedToday.people} expected today`
        : "Plan Visit bookings and tokens",
    },
  ].filter((card) => hasPermission(card.permission));
  const shortcuts = [...(counts.shortcuts ?? [])].sort((a, b) =>
    Number(b.slug === "home") - Number(a.slug === "home") ||
    Number(b.hasUnpublishedChanges) - Number(a.hasUnpublishedChanges) ||
    b.updatedAt.localeCompare(a.updatedAt)
  ).slice(0, 4);

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div>
        <h1 className="font-display text-3xl tracking-wide">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          Welcome{user ? `, ${user.name}` : ""}. Everything published on the site is managed from here.
        </p>
      </div>
      {hasPermission("cms.pages.update") && shortcuts.length > 0 && (
        <section className="rounded-xl border border-border bg-secondary/50 p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-xl">Edit a page</h2>
            <Link to="/admin/pages" className="text-sm underline underline-offset-4">All pages</Link>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {shortcuts.map((page) => (
              <Link key={page.id} to={`/admin/pages/${page.id}/edit`}
                className="flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 hover:border-accent">
                <Pencil size={16} className="shrink-0 text-accent" />
                <span className="truncate font-medium">{page.title}</span>
                {page.hasUnpublishedChanges && <span className="ml-auto text-xs text-muted-foreground">Draft</span>}
              </Link>
            ))}
          </div>
        </section>
      )}
      {cards.length === 0 ? (
        <p>Use the navigation menu to open your available tools.</p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {cards.map((card) => (
            <Link
              key={card.to}
              to={card.to}
              className="group rounded-sm border border-border bg-card p-5 transition-colors hover:border-accent/60"
            >
              <div className="flex items-start justify-between">
                <span className="text-accent">{card.icon}</span>
                <span className="font-display text-4xl">{card.value ?? "—"}</span>
              </div>
              <p className="mt-3 font-medium">{card.label}</p>
              <p className="text-sm text-muted-foreground">{card.hint}</p>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
