/**
 * Visit Bookings admin (migration 0028) — visits.read.
 *
 * The front-desk working view for Plan Visit bookings: search by
 * booking code / name / phone / email, filter by visit date and
 * statuses, open a booking for its details, and run the desk actions
 * (Mark Paid / Check In / Cancel) with visits.manage. Check-in is
 * atomic server-side — a second click on an already checked-in
 * booking comes back as a conflict and is shown as such.
 *
 * The QR code on a visitor's token points at
 * /admin/visits?code=<code>: the code is picked up from the URL and
 * pre-fills the search so the desk lands on the booking directly.
 */
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { CheckCircle2, Download, Search, XCircle } from "lucide-react";
import { visitsApi } from "../api";
import { useAuth } from "../AdminApp";
import type { VisitBooking } from "../types";
import { Badge, Btn, ErrorBox, Field, Modal, Notice, Spinner, formatDateTime, inputCls } from "../ui";
import { formatRsDecimal } from "./module-shared";

const formatRs = formatRsDecimal;

const PAGE_SIZE = 50;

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
  const [page, setPage] = useState(1);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<VisitBooking | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionBusy, setActionBusy] = useState(false);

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
        setPage(pageNo);
        setError(null);
      } catch (err) {
        setError(err);
      }
    },
    [search, visitDate, bookingStatus, paymentStatus],
  );

  useEffect(() => {
    const timer = setTimeout(() => void load(1), 250);
    return () => clearTimeout(timer);
  }, [load]);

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
      await load(page);
    } catch (err) {
      setActionError(err);
    } finally {
      setActionBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div>
        <h1 className="font-display text-3xl tracking-wide">Visit Bookings</h1>
        <p className="text-sm text-muted-foreground">
          Plan Visit bookings from the website. Visitors pay at the museum — mark them paid
          and check them in here.
        </p>
      </div>

      {error ? <ErrorBox error={error} /> : null}
      {notice ? <Notice>{notice}</Notice> : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Search">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              className={`${inputCls} pl-8`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Code, name, phone, email"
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
                    <Badge tone={booking.bookingStatus === "CONFIRMED" ? "dark" : "muted"}>
                      {booking.bookingStatus}
                    </Badge>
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

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted-foreground">
            {total} booking(s) · page {page} of {totalPages}
          </span>
          <div className="flex gap-2">
            <Btn disabled={page <= 1} onClick={() => void load(page - 1)}>
              Previous
            </Btn>
            <Btn disabled={page >= totalPages} onClick={() => void load(page + 1)}>
              Next
            </Btn>
          </div>
        </div>
      )}

      {selected && (
        <Modal open title={`Booking ${selected.bookingCode}`} onClose={() => setSelected(null)}>
          <div className="space-y-4">
            {actionError ? <ErrorBox error={actionError} /> : null}
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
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
                <dd className="mt-0.5 break-all">{selected.email}</dd>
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
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Booked at</dt>
                <dd className="mt-0.5">{formatDateTime(selected.createdAt)}</dd>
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
                <dd className="mt-0.5">{selected.bookingStatus}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-muted-foreground">Checked in</dt>
                <dd className="mt-0.5">
                  {selected.checkedInAt ? formatDateTime(selected.checkedInAt) : "Not yet"}
                </dd>
              </div>
              {selected.notes && (
                <div className="col-span-2">
                  <dt className="text-xs uppercase tracking-wider text-muted-foreground">Notes</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap">{selected.notes}</dd>
                </div>
              )}
            </dl>

            <div className="flex flex-wrap gap-2 border-t border-border pt-4">
              <a href={visitsApi.pdfUrl(selected.id)} target="_blank" rel="noreferrer">
                <Btn>
                  <Download size={14} /> Token PDF
                </Btn>
              </a>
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
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
