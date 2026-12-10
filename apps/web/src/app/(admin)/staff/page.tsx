"use client";

import { ChevronLeft, ChevronRight, FileUp, MoreHorizontal, UserCog, UserPlus } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ClassArmDto, PendingInvitationDto, UserListItemDto } from "@school-kit/types";

import { ListExportMenu } from "@/components/shared/list-export-menu";
import { PrintButton } from "@/components/shared/print-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { usePhotoUrls } from "@/lib/photos/use-photo-urls";
import { StaffInvitationDialog } from "@/components/staff/staff-invitation-dialog";
import { listClassArms } from "@/lib/class-arms/class-arms-api";
import { StaffAvatar } from "@/components/staff/staff-avatar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiError } from "@/lib/api-client";
import type { CsvColumn } from "@/lib/csv-export";
import { listStaff, listStaffInvitations, listTeacherProfiles } from "@/lib/staff/staff-api";

const PAGE_SIZE = 25;
type StatusFilter = "all" | "active" | "inactive" | "invited";

interface StaffRow {
  kind: "user" | "invitation";
  id: string;
  name: string;
  email: string;
  roleKeys: string[];
  roleLabel: string;
  // user-only:
  isActive?: boolean;
  hasProfile?: boolean;
  hasPhoto?: boolean;
  staffNumber?: string;
  classes?: ClassArmDto[];
  canEditProfile?: boolean;
}

// Every staff role the school can hold, in the order the Role filter lists
// them. Names match packages/db/src/seeds/system-roles.ts. The filter also
// offers any other role found on a loaded row, so a role added later still
// appears before this list catches up.
const STAFF_ROLES: { key: string; name: string }[] = [
  { key: "owner", name: "Owner" },
  { key: "admin", name: "Administrator" },
  { key: "principal", name: "Principal" },
  { key: "head_teacher", name: "Head teacher" },
  { key: "teacher", name: "Teacher" },
  { key: "bursar", name: "Bursar" },
  { key: "admission_officer", name: "Admissions officer" },
  { key: "inbox_officer", name: "Inbox officer" },
  { key: "health_officer", name: "Health officer" },
  { key: "librarian", name: "Librarian" },
  { key: "house_master", name: "House master" },
  { key: "storekeeper", name: "Storekeeper" },
];

const ROLE_NAMES: Record<string, string> = Object.fromEntries(
  STAFF_ROLES.map((r) => [r.key, r.name]),
);

function fullName(first: string | null, last: string | null): string {
  return [first, last].filter(Boolean).join(" ").trim() || "(no name)";
}

// Exports whatever rows are currently on screen (already-loaded, already
// filtered by search/role/status) — no extra fetch, same GET /users +
// /users/invitations reads the page already made.
const STAFF_EXPORT_COLUMNS: CsvColumn<StaffRow>[] = [
  { header: "Name", accessor: (r) => r.name },
  { header: "Email", accessor: (r) => r.email },
  { header: "Role", accessor: (r) => r.roleLabel },
  {
    header: "Status",
    accessor: (r) => (r.kind === "invitation" ? "Invited" : r.isActive ? "Active" : "Inactive"),
  },
  {
    header: "Profile",
    accessor: (r) => (r.kind === "invitation" ? "" : r.hasProfile ? "Has profile" : "Pending profile"),
  },
];

export default function StaffRosterPage() {
  const [users, setUsers] = useState<UserListItemDto[]>([]);
  const [invitations, setInvitations] = useState<PendingInvitationDto[]>([]);
  const [staffNumbers, setStaffNumbers] = useState<Map<string, string>>(new Map());
  const [classArms, setClassArms] = useState<ClassArmDto[]>([]);
  const [metadataError, setMetadataError] = useState(false);
  const [selectedInvitationId, setSelectedInvitationId] = useState<string | null>(null);
  const [classId, setClassId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { permissions } = useAuth();
  const canInvite = hasPermission(permissions, "user.invite");
  const canReadProfiles = hasPermission(permissions, "teacher-profile.read");
  const canReadClasses = hasPermission(permissions, "class-arm.read");
  const [page, setPage] = useState(1);
  const [reverse, setReverse] = useState(false);
  const [search, setSearch] = useState("");
  const [role, setRole] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [staff, invites] = await Promise.all([listStaff(), listStaffInvitations()]);
      setUsers(staff);
      setInvitations(invites);
      const [profiles, classes] = await Promise.allSettled([
        canReadProfiles && staff.some((user) => user.teacherProfileId)
          ? loadStaffNumbers()
          : Promise.resolve(new Map<string, string>()),
        canReadClasses ? listClassArms({ includeInactive: true }) : Promise.resolve([]),
      ]);
      setStaffNumbers(profiles.status === "fulfilled" ? profiles.value : new Map());
      setClassArms(classes.status === "fulfilled" ? classes.value : []);
      setMetadataError(profiles.status === "rejected" || classes.status === "rejected");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load staff.");
    } finally {
      setLoading(false);
    }
  }, [canReadProfiles, canReadClasses]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo<StaffRow[]>(() => {
    const userRows: StaffRow[] = users.map((u) => ({
      kind: "user",
      id: u.id,
      name: fullName(u.firstName, u.lastName),
      email: u.email ?? "",
      roleKeys: u.roles.map((r) => r.key),
      roleLabel:
        u.roles.length > 0 ? u.roles.map((r) => r.name).join(", ") : "—",
      isActive: u.isActive,
      hasProfile: u.teacherProfileId !== null,
      hasPhoto: u.hasPhoto,
      staffNumber: staffNumbers.get(u.id),
      classes: classArms.filter((arm) => arm.classTeacherId === u.id),
      canEditProfile: u.teacherProfileId
        ? hasPermission(permissions, "teacher-profile.update")
        : u.roles.some((r) => r.key === "teacher") && hasPermission(permissions, "teacher-profile.create"),
    }));
    const inviteRows: StaffRow[] = invitations.map((i) => ({
      kind: "invitation",
      id: i.id,
      name: fullName(i.firstName, i.lastName),
      email: i.email,
      roleKeys: [i.roleKey],
      roleLabel: ROLE_NAMES[i.roleKey] ?? i.roleKey,
    }));
    return [...userRows, ...inviteRows];
  }, [users, invitations, staffNumbers, classArms, permissions]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter === "active" && !r.isActive) return false;
      if (statusFilter === "inactive" && (r.kind !== "user" || r.isActive)) return false;
      if (statusFilter === "invited" && r.kind !== "invitation") return false;
      if (classId && !r.classes?.some((arm) => arm.id === classId)) return false;
      if (role && !r.roleKeys.includes(role)) return false;
      if (term) {
        const hay = `${r.name} ${r.email} ${r.staffNumber ?? ""}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    }).sort((a, b) => (reverse ? -1 : 1) * a.name.localeCompare(b.name));
  }, [rows, search, role, statusFilter, classId, reverse]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageStart = (currentPage - 1) * PAGE_SIZE;
  const visibleRows = filtered.slice(pageStart, pageStart + PAGE_SIZE);

  function resetFilters() {
    setSearch("");
    setRole("");
    setClassId("");
    setStatusFilter("all");
    setPage(1);
  }

  const hasFilters = Boolean(search || role || classId || statusFilter !== "all");

  const roleOptions = useMemo(() => {
    const options = [...STAFF_ROLES];
    const known = new Set(options.map((r) => r.key));
    for (const u of users) {
      for (const r of u.roles) {
        if (!known.has(r.key)) {
          known.add(r.key);
          options.push({ key: r.key, name: r.name });
        }
      }
    }
    return options;
  }, [users]);
  const totalStaff = rows.length;
  const selectedInvitation = invitations.find((invite) => invite.id === selectedInvitationId);

  return (
    <div className="schoolkit-workspace mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-6">
      <header className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">Staff</h1>
          <p className="text-sm text-muted-foreground print:hidden">
            Find staff, manage profiles and track invitations.
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap gap-2 print:hidden">
          <ListExportMenu
            title="Staff"
            csvFilename="staff.csv"
            columns={STAFF_EXPORT_COLUMNS}
            getRows={() => filtered}
            disabled={filtered.length === 0}
          />
          <PrintButton />
          {hasPermission(permissions, "teacher.import") && <Button asChild variant="outline">
            <Link href="/staff/import">
              <FileUp className="mr-1 h-4 w-4" />
              Import teachers (CSV)
            </Link>
          </Button>}
          {canInvite && <Button asChild>
            <Link href="/staff/invite">
              <UserPlus className="mr-1 h-4 w-4" />
              Add staff
            </Link>
          </Button>}
        </div>
      </header>

      {!loading && !error && (
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-4 print:hidden">
          {[
            ["Total staff", users.length],
            ["Active staff", users.filter((user) => user.isActive).length],
            ["Pending invitations", invitations.length],
            ["Inactive accounts", users.filter((user) => !user.isActive).length],
          ].map(([label, count]) => (
            <div key={label} className="min-w-0 bg-card px-4 py-3">
              <dt className="text-sm text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums">{count}</dd>
            </div>
          ))}
        </dl>
      )}
      <section aria-label="Directory filters" className="grid grid-cols-1 gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2 xl:grid-cols-3 xl:items-end print:hidden">
        <div className="flex flex-1 flex-col gap-1">
          <label htmlFor="staff-search" className="text-sm font-medium">
            Search
          </label>
          <input
            id="staff-search"
            type="search"
            placeholder="Name, email or staff ID"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            className="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="staff-role" className="text-sm font-medium">
            Role
          </label>
          <select
            id="staff-role"
            value={role}
            onChange={(e) => { setRole(e.target.value); setPage(1); }}
            className="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">All roles</option>
            {roleOptions.map((r) => (
              <option key={r.key} value={r.key}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="staff-status" className="text-sm font-medium">
            Account status
          </label>
          <select
            id="staff-status"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value as StatusFilter); setPage(1); }}
            className="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="all">All</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
            <option value="invited">Invited (pending)</option>
          </select>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor="staff-sort" className="text-sm font-medium">Sort by name</label>
          <select
            id="staff-sort"
            className="h-10 min-w-0 rounded-md border border-input bg-background px-3 text-sm"
            value={reverse ? "desc" : "asc"}
            onChange={(e) => { setReverse(e.target.value === "desc"); setPage(1); }}
          >
            <option value="asc">A to Z</option>
            <option value="desc">Z to A</option>
          </select>
        </div>
        {classArms.some((arm) => arm.classTeacherId) && (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="staff-class" className="text-sm font-medium">Class teacher for</label>
            <select id="staff-class" value={classId} onChange={(e) => { setClassId(e.target.value); setPage(1); }}
              className="h-10 min-w-0 rounded-md border border-input bg-background px-3 text-sm">
              <option value="">All classes</option>
              {classArms.filter((arm) => arm.classTeacherId).map((arm) => <option value={arm.id} key={arm.id}>{arm.name} ({arm.code})</option>)}
            </select>
          </div>
        )}
        {hasFilters && <Button variant="ghost" onClick={resetFilters}>Clear filters</Button>}
      </section>

      {!loading && !error && metadataError && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3">
          <p role="status" className="text-sm text-muted-foreground">Some staff IDs or class appointments could not be loaded.</p>
          <Button variant="outline" onClick={() => void load()}>Retry staff information</Button>
        </div>
      )}

      {loading ? (
        <div role="status" className="space-y-3 rounded-xl border bg-card p-4">
          <span className="sr-only">Loading staff</span>
          {[1, 2, 3].map((row) => (
            <div key={row} aria-hidden className="h-12 rounded-md bg-muted motion-safe:animate-pulse" />
          ))}
        </div>
      ) : error ? (
        <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/5 p-4">
          <p role="alert" className="text-sm text-destructive">{error}</p>
          <Button variant="outline" onClick={() => void load()}>Try again</Button>
        </div>
      ) : totalStaff === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-md border border-dashed bg-muted/30 p-8 text-center">
          <UserCog className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm font-medium">No staff yet.</p>
          <p className="text-sm text-muted-foreground">
            Invite a staff member, or bulk-invite your teachers from a CSV.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-md border border-dashed bg-muted/30 p-8 text-center">
          <p className="text-sm font-medium">No staff match those filters.</p>
          <p className="text-sm text-muted-foreground">
            Try clearing the search, role, or status filter.
          </p>
        </div>
      ) : (
        <>
          <div className="print:hidden"><StaffTable rows={visibleRows} onManageInvitation={canInvite ? setSelectedInvitationId : undefined} /></div>
          <div className="hidden print:block"><StaffTable rows={filtered} printOnly /></div>
          <nav aria-label="Staff pages" className="flex flex-wrap items-center justify-between gap-3 print:hidden">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {pageStart + 1}–{pageStart + visibleRows.length} of {filtered.length}
            </p>
            {pageCount > 1 && (
              <div className="flex items-center gap-2">
                <Button size="icon" variant="outline" aria-label="Previous page" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <span className="text-sm">Page {currentPage} of {pageCount}</span>
                <Button size="icon" variant="outline" aria-label="Next page" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)}>
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </nav>
        </>
      )}
      {canInvite && selectedInvitation && (
        <StaffInvitationDialog
          invitation={selectedInvitation}
          onClose={() => setSelectedInvitationId(null)}
          onResent={(oldId, next) => {
            setInvitations((items) => items.map((item) => item.id === oldId ? next : item));
            setSelectedInvitationId(next.id);
          }}
          onRevoked={(id) => {
            setInvitations((items) => items.filter((item) => item.id !== id));
            setSelectedInvitationId(null);
          }}
        />
      )}
    </div>
  );
}

async function loadStaffNumbers() {
  const numbers = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const page = await listTeacherProfiles({ limit: 200, cursor });
    for (const profile of page.data) numbers.set(profile.userId, profile.staffNumber);
    cursor = page.meta.cursor;
  } while (cursor);
  return numbers;
}

function StaffTable({ rows, printOnly = false, onManageInvitation }: {
  rows: StaffRow[];
  printOnly?: boolean;
  onManageInvitation?: (id: string) => void;
}) {
  const urls = usePhotoUrls("staff", printOnly ? [] : rows.filter((row) => row.hasPhoto).map((row) => row.id));
  return (
    <div className="overflow-hidden rounded-md border">
      <Table stackOnMobile>
        <TableHeader>
          <TableRow>
            <TableHead>Staff member</TableHead>
            <TableHead>Roles</TableHead>
            <TableHead>Account</TableHead>
            <TableHead className="w-14 print:hidden"><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={`${r.kind}:${r.id}`}>
              <TableCell className="min-w-0">
                <div className="flex min-w-0 items-start gap-2">
                  {!printOnly && <StaffAvatar name={r.name} url={urls[r.id]} />}
                  <div className="min-w-0 space-y-0.5">
                    {r.kind === "user" && !printOnly ? (
                      <Link className="break-words font-medium underline-offset-4 hover:underline" href={`/staff/${r.id}`}>{r.name}</Link>
                    ) : <span className="break-words font-medium">{r.name}</span>}
                    {r.email && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{r.email}</p>}
                    {r.staffNumber && <p className="break-words text-xs text-muted-foreground">{r.staffNumber}</p>}
                    {r.classes?.length ? <p className="break-words text-xs text-muted-foreground">{r.classes.map((arm) => arm.name).join(", ")}</p> : null}
                    {r.kind === "user" && !r.hasProfile && r.roleKeys.includes("teacher") && (
                      <p className="text-xs text-muted-foreground">Pending teacher profile</p>
                    )}
                  </div>
                </div>
              </TableCell>
              <TableCell className="[overflow-wrap:anywhere]">{r.roleLabel}</TableCell>
              <TableCell>
                {r.kind === "invitation" ? (
                  <Badge
                    variant="outline"
                    className="border-transparent bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300"
                    title="Invitation sent — awaiting acceptance. Manage it to make a new link or cancel it."
                  >
                    Invited
                  </Badge>
                ) : r.isActive ? (
                  <Badge variant="success">Active</Badge>
                ) : (
                  <Badge variant="muted">Inactive</Badge>
                )}
              </TableCell>
              <TableCell className="px-1 text-right print:hidden">
                {!printOnly && (r.kind === "user" || onManageInvitation) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" id={`staff-actions-${r.id}`} aria-label={`Actions for ${r.name}`} className="h-11 w-11">
                        <MoreHorizontal className="h-5 w-5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {r.kind === "user" ? (
                        <>
                          <DropdownMenuItem asChild><Link href={`/staff/${r.id}`}>View staff</Link></DropdownMenuItem>
                          {r.canEditProfile && <DropdownMenuItem asChild><Link href={`/staff/${r.id}/edit`}>{r.hasProfile ? "Edit profile" : "Create profile"}</Link></DropdownMenuItem>}
                        </>
                      ) : (
                        <DropdownMenuItem onSelect={() => onManageInvitation?.(r.id)}>Manage invitation</DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
