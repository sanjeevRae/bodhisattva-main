/**
 * Ticketing admin (migrations 0028 + 0029) — visits.read.
 *
 * The front-desk working view for Plan Visit bookings: headline stats
 * (expected today, checked in, unpaid, next 7 days, all-time), search
 * by booking code / name / phone / email, date/status filters, a
 * detail view with every field, and the desk actions — Mark Paid /
 * Check In (atomic server-side) / Cancel, plus desk Create (phone and
 * walk-in bookings), Edit, Delete (a server-side VOID: the record is
 * kept for audit and the token stops working) and Resend Token, all
 * with visits.manage.
 *
 * The QR code on a visitor's token points at
 * /admin/visits?code=<code>: the code is picked up from the URL and
 * pre-fills the search so the desk lands on the booking directly.
 */
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import {
  CheckCircle2,
  Download,
  Mail,
  Pencil,
  Plus,
  Search,
  Trash2,
  XCircle,
} from "lucide-react";
import { visitsApi } from "../api";
import { useAuth } from "../AdminApp";
import type { VisitBooking, VisitBookingInput, VisitBookingPatch, VisitStats } from "../types";
import {
  Badge,
  Btn,
  ConfirmDialog,
  ErrorBox,
  Field,
  Modal,
  Notice,
  Spinner,
  formatDateTime,
  inputCls,
} from "../ui";
import { formatRsDecimal } from "./module-shared";

const formatRs = formatRsDecimal;

const PAGE_SIZE = 50;

// ---- Kathmandu date helpers (mirror the server rules) --------------------

function kathmanduToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function weekdayOf(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Why a date breaks the public rules, or null when it is bookable. */
function dateWarning(dateStr: string): string | null {
  if (!dateStr) return null;
  if (dateStr < kathmanduToday()) return "This date is in the past.";
  if (weekdayOf(dateStr) === 1) return "This date is a Monday — the museum is closed on Mondays.";
  return null;
}

// ---- Booking form (shared by desk create + edit) ---------------------------

interface BookingFormValues {
  fullName: string;
  phone: string;
  email: string;
  visitDate: string;
  visitorType: "INDIVIDUAL" | "GROUP";
  visitorCount: number;
  guideRequested: boolean;
  notes: string;
  paymentStatus: "UNPAID" | "PAID" | "WAIVED";
  sendEmail: boolean;
  allowDateOverride: boolean;
}

function BookingForm({
  values,
  onChange,
  mode,
  visitLockedReason,
}: {
  values: BookingFormValues;
  onChange: (next: BookingFormValues) => void;
  mode: "create" | "edit";
  /** When set (edit only), the visit fields are disabled. */
  visitLockedReason?: string | null;
}) {
  const set = <K extends keyof BookingFormValues>(key: K, value: BookingFormValues[K]) =>
    onChange({ ...values, [key]: value });
  const locked = Boolean(visitLockedReason);
  const warning = dateWarning(values.visitDate);
  return (
    <div className="space-y-4">
      {visitLockedReason ? (
        <Notice tone="warn">
          Visit details (date, party, guide) are locked: {visitLockedReason} Contact details can
          still be corrected.
        </Notice>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Full name">
          <input
            className={inputCls}
            value={values.fullName}
            onChange={(e) => set("fullName", e.target.value)}
            placeholder="Visitor name"
          />
        </Field>
        <Field label="Phone">
          <input
            className={inputCls}
            value={values.phone}
            onChange={(e) => set("phone", e.target.value)}
            placeholder="+977 98…"
          />
        </Field>
        <Field label={mode === "create" ? "Email (optional)" : "Email"}>
          <input
            className={inputCls}
            value={values.email}
            onChange={(e) => set("email", e.target.value)}
            placeholder="visitor@example.com"
          />
        </Field>
        <Field label="Visit date">
          <input
            className={inputCls}
            type="date"
            value={values.visitDate}
            disabled={locked}
            onChange={(e) => set("visitDate", e.target.value)}
          />
        </Field>
        <Field label="Party">
          <select
            className={inputCls}
            value={values.visitorType}
            disabled={locked}
            onChange={(e) => {
              const type = e.target.value as BookingFormValues["visitorType"];
              onChange({
                ...values,
                visitorType: type,
                visitorCount: type === "INDIVIDUAL" ? 1 : Math.max(2, values.visitorCount),
              });
            }}
          >
            <option value="INDIVIDUAL">Individual</option>
            <option value="GROUP">Group</option>
          </select>
        </Field>
        <Field label="People">
          <input
            className={inputCls}
            type="number"
            min={1}
            max={50}
            value={values.visitorCount}
            disabled={locked || values.visitorType === "INDIVIDUAL"}
            onChange={(e) => set("visitorCount", Number(e.target.value))}
          />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={values.guideRequested}
          disabled={locked}
          onChange={(e) => set("guideRequested", e.target.checked)}
        />
        Guide requested
      </label>
      <Field label="Notes (optional)">
        <textarea
          className={inputCls}
          rows={3}
          value={values.notes}
          onChange={(e) => set("notes", e.target.value)}
        />
      </Field>
      {warning && !locked ? (
        <div className="space-y-2 rounded-sm border border-border bg-muted/40 p-3">
          <p className="text-sm text-amber-700 dark:text-amber-400">{warning}</p>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={values.allowDateOverride}
              onChange={(e) => set("allowDateOverride", e.target.checked)}
            />
            Book it anyway (override — this is recorded in the audit log)
          </label>
        </div>
      ) : null}
      {mode === "create" ? (
        <>
          <Field label="Payment status">
            <select
              className={inputCls}
              value={values.paymentStatus}
              onChange={(e) => set("paymentStatus", e.target.value as BookingFormValues["paymentStatus"])}
            >
              <option value="UNPAID">Unpaid — pays at the museum</option>
              <option value="PAID">Paid — paying at the desk now</option>
              <option value="WAIVED">Waived — no charge</option>
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={values.sendEmail && Boolean(values.email.trim())}
              disabled={!values.email.trim()}
              onChange={(e) => set("sendEmail", e.target.checked)}
            />
            Email the visitor their token PDF
            {!values.email.trim() ? (
              <span className="text-muted-foreground">(needs an email address)</span>
            ) : null}
          </label>
        </>
      ) : null}
    </div>
  );
}

// ---- Screen -----------------------------------------------------------------

export default function VisitBookingsScreen() {
  const { hasPermission } = useAuth();
  const canManage = hasPermission("visits.manage");
  const [searchParams] = useSearchParams();
  const initialCode = searchParams.get("code") ?? "";

  const [search, setSearch] = useState(initialCode);
  const [visitDate, setVisitDate] = useState("");
  const [bookingStatus, setBookingStatus] = useState("");
  const [paymentStatus, setPaymentStatus] = useState("");
  const [items, setItems] = useState<VisitBooking[] | null>(null);
  const [total, setTotal] = useState(0);
  const [totalPeople, setTotalPeople] = useState(0);
  const [page, setPage] = useState(1);
  const [stats, setStats] = useState<VisitStats | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<VisitBooking | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [formValues, setFormValues] = useState<BookingFormValues | null>(null);
  const [formError, setFormError] = useState<unknown>(null);
  const [formBusy, setFormBusy] = useState(false);

  const load = useCallback(
    async (pageNo: number) => {
      try {
        const data = await visitsApi.list({
          page: pageNo,
          pageSize: PAGE_SIZE,
          search: search.trim() || undefined,
          visitDate: visitDate || undefined,
          bookingStatus: bookingStatus || undefined,
          paymentStatus: paymentStatus || undefined,
        });
        setItems(data.items);
        setTotal(data.meta.total);
        setTotalPeople(data.meta.totalPeople ?? 0);
        setPage(pageNo);
        setError(null);
      } catch (err) {
        setError(err);
      }
    },
    [search, visitDate, bookingStatus, paymentStatus],
  );

  const loadStats = useCallback(async () => {
    try {
      setStats(await visitsApi.stats());
    } catch {
      // Stats are decorative here; the list below still works.
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(1), 250);
    return () => clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  const refresh = async () => {
    await load(page);
    await loadStats();
  };

  const runAction = async (booking: VisitBooking, action: "mark-paid" | "check-in" | "cancel") => {
    setActionBusy(true);
    setActionError(null);
    try {
      const updated = await visitsApi.action(booking.id, action);
      setSelected(updated);
      setNotice(
        action === "mark-paid"
          ? `${updated.bookingCode} marked PAID.`
          : action === "check-in"
            ? `${updated.bookingCode} checked in.`
            : `${updated.bookingCode} cancelled.`,
      );
      await refresh();
    } catch (err) {
      setActionError(err);
    } finally {
      setActionBusy(false);
    }
  };

  const runResend = async (booking: VisitBooking) => {
    setActionBusy(true);
    setActionError(null);
    try {
      await visitsApi.resendToken(booking.id);
      setNotice(`Token for ${booking.bookingCode} re-sent to ${booking.email}.`);
    } catch (err) {
      setActionError(err);
    } finally {
      setActionBusy(false);
    }
  };

  const runDelete = async (booking: VisitBooking) => {
    setActionBusy(true);
    setActionError(null);
    try {
      const updated = await visitsApi.voidBooking(booking.id);
      setConfirmingDelete(false);
      setSelected(updated);
      setNotice(`${updated.bookingCode} deleted (voided). The token no longer works.`);
      await refresh();
    } catch (err) {
      setConfirmingDelete(false);
      setActionError(err);
    } finally {
      setActionBusy(false);
    }
  };

  const openCreate = () => {
    setFormValues({
      fullName: "",
      phone: "",
      email: "",
      visitDate: kathmanduToday(),
      visitorType: "INDIVIDUAL",
      visitorCount: 1,
      guideRequested: false,
      notes: "",
      paymentStatus: "UNPAID",
      sendEmail: true,
      allowDateOverride: false,
    });
    setFormError(null);
    setCreating(true);
  };

  const openEdit = (booking: VisitBooking) => {
    setFormValues({
      fullName: booking.fullName,
      phone: booking.phone,
      email: booking.email ?? "",
      visitDate: booking.visitDate,
      visitorType: booking.visitorType === "GROUP" ? "GROUP" : "INDIVIDUAL",
      visitorCount: booking.visitorCount,
      guideRequested: booking.guideRequested,
      notes: booking.notes ?? "",
      paymentStatus: "UNPAID",
      sendEmail: false,
      allowDateOverride: false,
    });
    setFormError(null);
    setEditing(true);
  };

  const submitCreate = async () => {
    if (!formValues) return;
    setFormBusy(true);
    setFormError(null);
    try {
      const input: VisitBookingInput = {
        fullName: formValues.fullName.trim(),
        phone: formValues.phone.trim(),
        email: formValues.email.trim() || undefined,
        visitDate: formValues.visitDate,
        visitorType: formValues.visitorType,
        visitorCount: formValues.visitorCount,
        guideRequested: formValues.guideRequested,
        notes: formValues.notes.trim() || undefined,
        paymentStatus: formValues.paymentStatus,
        sendEmail: formValues.sendEmail,
        allowDateOverride: formValues.allowDateOverride,
      };
      const { booking } = await visitsApi.create(input);
      setCreating(false);
      setNotice(`Booking ${booking.bookingCode} created (${formatRs(booking.totalAmount)}).`);
      setSelected(booking);
      await refresh();
    } catch (err) {
      setFormError(err);
    } finally {
      setFormBusy(false);
    }
  };

  const submitEdit = async () => {
    if (!formValues || !selected) return;
    setFormBusy(true);
    setFormError(null);
    try {
      const patch: VisitBookingPatch = {
        fullName: formValues.fullName.trim(),
        phone: formValues.phone.trim(),
        email: formValues.email.trim(),
        notes: formValues.notes.trim(),
        visitDate: formValues.visitDate,
        visitorType: formValues.visitorType,
        visitorCount: formValues.visitorCount,
        guideRequested: formValues.guideRequested,
        allowDateOverride: formValues.allowDateOverride,
      };
      const updated = await visitsApi.update(selected.id, patch);
      setEditing(false);
      setSelected(updated);
      setNotice(`${updated.bookingCode} updated.`);
      await refresh();
    } catch (err) {
      setFormError(err);
    } finally {
      setFormBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const deleteEligible =
    selected !== null &&
    selected.paymentStatus === "UNPAID" &&
    !selected.checkedInAt &&
    selected.bookingStatus !== "VOIDED";
  const deleteBlockedReason =
    selected === null || selected.bookingStatus === "VOIDED"
      ? null
      : selected.paymentStatus !== "UNPAID"
        ? `This booking is ${selected.paymentStatus} — only unpaid bookings can be deleted.`
        : selected.checkedInAt
          ? "This booking has been checked in — it cannot be deleted."
          : null;
  const visitLockedReason =
    selected === null
      ? null
      : selected.paymentStatus === "PAID" || selected.paymentStatus === "WAIVED"
        ? `the booking is marked ${selected.paymentStatus}. Cancel and rebook to change the visit.`
        : selected.checkedInAt
          ? "the party has already checked in. Cancel and rebook to change the visit."
          : selected.bookingStatus === "CANCELLED"
            ? "the booking is cancelled. Create a new booking to change the visit."
            : null;

  const statCards = stats
    ? [
        { label: "Expected today", value: `${stats.expectedToday.people} people`, sub: `${stats.expectedToday.bookings} booking(s)` },
        { label: "Checked in today", value: `${stats.checkedInToday.people} people`, sub: `${stats.checkedInToday.bookings} booking(s)` },
        { label: "Unpaid today", value: `${stats.unpaidToday.people} people`, sub: formatRs(stats.unpaidToday.amount) },
        { label: "Next 7 days", value: `${stats.next7Days.people} people`, sub: `${stats.next7Days.bookings} booking(s)` },
        { label: "All-time bookings", value: String(stats.allTime.bookings), sub: "excluding voided" },
        { label: "All-time people", value: String(stats.allTime.people), sub: "confirmed bookings" },
      ]
    : [];

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl tracking-wide">Ticketing</h1>
          <p className="text-sm text-muted-foreground">
            Plan Visit bookings. Visitors pay at the museum — mark them paid and check them in
            here. Phone and walk-in bookings can be added with New booking.
          </p>
        </div>
        {canManage ? (
          <Btn variant="accent" onClick={openCreate}>
            <Plus size={14} /> New booking
          </Btn>
        ) : null}
      </div>

      {error ? <ErrorBox error={error} /> : null}
      {notice ? <Notice>{notice}</Notice> : null}

      {stats ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          {statCards.map((card) => (
            <div key={card.label} className="rounded-sm border border-border bg-card p-4">
              <p className="text-xs uppercase tracking-wider text-muted-foreground">{card.label}</p>
              <p className="mt-1 font-display text-2xl">{card.value}</p>
              <p className="text-xs text-muted-foreground">{card.sub}</p>
            </div>
          ))}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Search">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              className={`${inputCls} pl-8`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Token code, name, phone, email"
            />
          </div>
        </Field>
        <Field label="Visit date">
          <input
            className={inputCls}
            type="date"
            value={visitDate}
            onChange={(e) => setVisitDate(e.target.value)}
          />
        </Field>
        <Field label="Booking status">
          <select className={inputCls} value={bookingStatus} onChange={(e) => setBookingStatus(e.target.value)}>
            <option value="">All</option>
            <option value="CONFIRMED">Confirmed</option>
            <option value="CANCELLED">Cancelled</option>
            <option value="VOIDED">Voided (deleted)</option>
          </select>
        </Field>
        <Field label="Payment status">
          <select className={inputCls} value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value)}>
            <option value="">All</option>
            <option value="UNPAID">Unpaid</option>
            <option value="PAID">Paid</option>
            <option value="WAIVED">Waived</option>
          </select>
        </Field>
      </div>

      {items === null ? (
        <Spinner label="Loading bookings…" />
      ) : items.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          No bookings match these filters.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-sm border border-border bg-card">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-3 font-medium">Code</th>
                <th className="px-4 py-3 font-medium">Visit date</th>
                <th className="px-4 py-3 font-medium">Visitor</th>
                <th className="px-4 py-3 font-medium">Party</th>
                <th className="px-4 py-3 font-medium">Total</th>
                <th className="px-4 py-3 font-medium">Payment</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Checked in</th>
              </tr>
            </thead>
            <tbody>
              {items.map((booking) => (
                <tr
                  key={booking.id}
                  className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-muted/40"
                  onClick={() => {
                    setSelected(booking);
                    setActionError(null);
                  }}
                >
                  <td className="px-4 py-3 font-mono text-xs">{booking.bookingCode}</td>
                  <td className="px-4 py-3">{booking.visitDate}</td>
                  <td className="px-4 py-3">
                    <span className="block">{booking.fullName}</span>
                    <span className="block text-xs text-muted-foreground">{booking.phone}</span>
                  </td>
                  <td className="px-4 py-3">
                    {booking.visitorType === "GROUP" ? `Group · ${booking.visitorCount}` : "Individual"}
                    {booking.guideRequested ? " · guide" : ""}
                  </td>
                  <td className="px-4 py-3">{formatRs(booking.totalAmount)}</td>
                  <td className="px-4 py-3">
                    <Badge tone={booking.paymentStatus === "PAID" ? "accent" : "muted"}>
                      {booking.paymentStatus}
                    </Badge>
                  </td>
                  <td className="px-4 py-3">
                    {booking.bookingStatus === "VOIDED" ? (
                      <Badge tone="muted">VOIDED</Badge>
                    ) : (
                      <Badge tone={booking.bookingStatus === "CONFIRMED" ? "dark" : "muted"}>
                        {booking.bookingStatus}
                      </Badge>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {booking.checkedInAt ? formatDateTime(booking.checkedInAt) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {items !== null && items.length > 0 && (
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted-foreground">
            {total} booking(s) · {totalPeople} people in current view · page {page} of {totalPages}
          </span>
          {totalPages > 1 && (
            <div className="flex gap-2">
              <Btn disabled={page <= 1} onClick={() => void load(page - 1)}>
                Previous
              </Btn>
              <Btn disabled={page >= totalPages} onClick={() => void load(page + 1)}>
                Next
              </Btn>
            </div>
          )}
        </div>
      )}

      {selected && (
        <Modal open title={`Booking ${selected.bookingCode}`} onClose={() => setSelected(null)}>
          <div className="space-y-4">
            {actionError ? <ErrorBox error={actionError} /> : null}
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Booking ID</dt>
                <dd className="mt-0.5">{selected.id}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Source</dt>
                <dd className="mt-0.5">
                  {selected.createdBy ? `Admin desk (user #${selected.createdBy})` : "Website"}
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Visitor</dt>
                <dd className="mt-0.5">{selected.fullName}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Visit date</dt>
                <dd className="mt-0.5">{selected.visitDate}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Email</dt>
                <dd className="mt-0.5 break-all">{selected.email ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Phone</dt>
                <dd className="mt-0.5">{selected.phone}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Party</dt>
                <dd className="mt-0.5">
                  {selected.visitorType === "GROUP"
                    ? `Group of ${selected.visitorCount}`
                    : "Individual"}
                  {selected.guideRequested ? " · guide requested" : ""}
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Guide</dt>
                <dd className="mt-0.5">{selected.guideRequested ? "Yes" : "No"}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Per-person price</dt>
                <dd className="mt-0.5">{formatRs(selected.unitPrice)}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Guide fee</dt>
                <dd className="mt-0.5">{selected.guideRequested ? formatRs(selected.guideFee) : "—"}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Total</dt>
                <dd className="mt-0.5 font-semibold">{formatRs(selected.totalAmount)}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Payment</dt>
                <dd className="mt-0.5">{selected.paymentStatus}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Booking status</dt>
                <dd className="mt-0.5">
                  {selected.bookingStatus}
                  {selected.bookingStatus === "VOIDED" ? " (deleted)" : ""}
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Checked in</dt>
                <dd className="mt-0.5">
                  {selected.checkedInAt
                    ? `${formatDateTime(selected.checkedInAt)}${selected.checkedInBy ? ` · by user #${selected.checkedInBy}` : ""}`
                    : "Not yet"}
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Booked at</dt>
                <dd className="mt-0.5">{formatDateTime(selected.createdAt)}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Last updated</dt>
                <dd className="mt-0.5">{formatDateTime(selected.updatedAt)}</dd>
              </div>
              {selected.notes && (
                <div className="col-span-2">
                  <dt className="text-xs uppercase tracking-wider text-muted-foreground">Notes</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap">{selected.notes}</dd>
                </div>
              )}
            </dl>

            {deleteBlockedReason ? (
              <p className="text-xs text-muted-foreground">{deleteBlockedReason}</p>
            ) : null}

            <div className="flex flex-wrap gap-2 border-t border-border pt-4">
              <a href={visitsApi.pdfUrl(selected.id)} target="_blank" rel="noreferrer">
                <Btn>
                  <Download size={14} /> Token PDF
                </Btn>
              </a>
              {canManage && selected.bookingStatus !== "VOIDED" && (
                <Btn disabled={actionBusy} onClick={() => openEdit(selected)}>
                  <Pencil size={14} /> Edit
                </Btn>
              )}
              {canManage && selected.email && selected.bookingStatus === "CONFIRMED" && (
                <Btn disabled={actionBusy} onClick={() => void runResend(selected)}>
                  <Mail size={14} /> Resend Token
                </Btn>
              )}
              {canManage && selected.paymentStatus !== "PAID" && selected.bookingStatus === "CONFIRMED" && (
                <Btn disabled={actionBusy} onClick={() => void runAction(selected, "mark-paid")}>
                  Mark Paid
                </Btn>
              )}
              {canManage && !selected.checkedInAt && selected.bookingStatus === "CONFIRMED" && (
                <Btn disabled={actionBusy} onClick={() => void runAction(selected, "check-in")}>
                  <CheckCircle2 size={14} /> Check In
                </Btn>
              )}
              {canManage && selected.bookingStatus === "CONFIRMED" && !selected.checkedInAt && (
                <Btn disabled={actionBusy} onClick={() => void runAction(selected, "cancel")}>
                  <XCircle size={14} /> Cancel booking
                </Btn>
              )}
              {canManage && deleteEligible && (
                <Btn
                  variant="danger"
                  disabled={actionBusy}
                  onClick={() => setConfirmingDelete(true)}
                >
                  <Trash2 size={14} /> Delete
                </Btn>
              )}
            </div>
          </div>
        </Modal>
      )}

      {selected && (
        <ConfirmDialog
          open={confirmingDelete}
          title={`Delete booking ${selected.bookingCode}?`}
          danger
          busy={actionBusy}
          confirmLabel="Delete booking"
          body={
            <>
              This voids the booking: it disappears from the list and stats, and the
              visitor&apos;s token stops working (the PDF download returns &ldquo;not
              found&rdquo;). The record itself is kept for audit — nothing is erased.
            </>
          }
          onConfirm={() => void runDelete(selected)}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}

      {creating && formValues && (
        <Modal open title="New booking (front desk)" onClose={() => setCreating(false)}>
          <div className="space-y-4">
            {formError ? <ErrorBox error={formError} /> : null}
            <BookingForm values={formValues} onChange={setFormValues} mode="create" />
            <div className="flex justify-end gap-2 border-t border-border pt-4">
              <Btn onClick={() => setCreating(false)} disabled={formBusy}>
                Cancel
              </Btn>
              <Btn variant="accent" onClick={() => void submitCreate()} disabled={formBusy}>
                {formBusy ? "Creating…" : "Create booking"}
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {editing && formValues && selected && (
        <Modal open title={`Edit booking ${selected.bookingCode}`} onClose={() => setEditing(false)}>
          <div className="space-y-4">
            {formError ? <ErrorBox error={formError} /> : null}
            <BookingForm
              values={formValues}
              onChange={setFormValues}
              mode="edit"
              visitLockedReason={visitLockedReason}
            />
            <div className="flex justify-end gap-2 border-t border-border pt-4">
              <Btn onClick={() => setEditing(false)} disabled={formBusy}>
                Cancel
              </Btn>
              <Btn variant="accent" onClick={() => void submitEdit()} disabled={formBusy}>
                {formBusy ? "Saving…" : "Save changes"}
              </Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
