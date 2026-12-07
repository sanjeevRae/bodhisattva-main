import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CheckCircle2, Copy, Download, Loader2, Mail, MessageCircle } from "lucide-react";
import { getSiteSettings, type SiteSettings } from "../lib/api";
import { ShopApiError, getShopCsrfToken, setShopCsrfToken, shopRequest } from "../lib/shop";
import { TurnstileWidget, TURNSTILE_SITE_KEY } from "../components/Turnstile";
import { authButtonCls, authInputCls, authLabelCls } from "./auth-shared";

/**
 * Plan Visit (migration 0028) — the public museum visit booking form.
 *
 * Prices and contact channels come from the PUBLIC ticket.* settings
 * (GET /api/site): the per-person price and guide fee drive the live
 * summary, but the server recomputes and snapshots the total at
 * booking time — this page's arithmetic is display only. Payment is
 * at the museum; a successful booking returns a token code and a PDF
 * download (the code is the download credential).
 */

interface BookingResult {
  bookingCode: string;
  visitDate: string;
  visitorCount: number;
  totalAmount: string;
  paymentStatus: string;
}

function settingText(settings: SiteSettings | null, key: string, fallback: string): string {
  const value = settings?.[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function money(value: string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return `Rs. ${value}`;
  return `Rs. ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** YYYY-MM-DD for a Date in local time (the museum is in Kathmandu;
 * visitors booking from elsewhere still pick a calendar date). */
function toDateInput(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isMonday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1;
}

export default function PlanVisitPage() {
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [visitorType, setVisitorType] = useState<"INDIVIDUAL" | "GROUP">("INDIVIDUAL");
  const [count, setCount] = useState(2);
  const [visitDate, setVisitDate] = useState("");
  const [guide, setGuide] = useState(false);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BookingResult | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileReset, setTurnstileReset] = useState(0);
  const [copied, setCopied] = useState(false);
  const submitLock = useRef(false);
  const turnstileEnabled = Boolean(TURNSTILE_SITE_KEY);

  useEffect(() => {
    let alive = true;
    getSiteSettings()
      .then((s) => alive && setSettings(s))
      .catch(() => alive && setSettings({}));
    return () => {
      alive = false;
    };
  }, []);

  const unitPrice = settingText(settings, "ticket.price_per_person", "200");
  const guideFee = settingText(settings, "ticket.guide_fee", "0");
  const bookingsEnabled = settingText(settings, "ticket.bookings_enabled", "true") !== "false";
  const contactEmail = settingText(settings, "ticket.contact_email", "info@bodhisattvainternational.com");
  const contactWhatsapp = settingText(settings, "ticket.contact_whatsapp", "").replace(/\D/g, "");
  const contactWechat = settingText(settings, "ticket.contact_wechat", "");
  const openingHours = settingText(settings, "opening_hours_summary", "");

  const people = visitorType === "INDIVIDUAL" ? 1 : count;
  const total = useMemo(() => {
    const base = (Number(unitPrice) || 0) * people;
    return base + (guide ? Number(guideFee) || 0 : 0);
  }, [unitPrice, guideFee, people, guide]);

  const today = toDateInput(new Date());
  const maxDate = toDateInput(new Date(Date.now() + 90 * 24 * 3600 * 1000));
  const mondayPicked = visitDate !== "" && isMonday(visitDate);

  const failWith = (message: string, errs: Record<string, string> = {}) => {
    submitLock.current = false;
    setFieldErrors(errs);
    setFormError(message);
    setTurnstileToken(null);
    setTurnstileReset((n) => n + 1);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitLock.current) return;
    submitLock.current = true;
    setFormError(null);
    const errs: Record<string, string> = {};
    if (!visitDate) errs.visitDate = "Please choose a visit date.";
    else if (visitDate < today) errs.visitDate = "The visit date cannot be in the past.";
    else if (mondayPicked) errs.visitDate = "The museum is closed on Mondays — please choose another day.";
    else if (visitDate > maxDate) errs.visitDate = "Visits can be booked at most 90 days ahead.";
    if (visitorType === "GROUP" && (count < 2 || count > 50)) {
      errs.visitorCount = "A group is 2 to 50 people.";
    }
    if (!fullName.trim()) errs.fullName = "Please enter your full name.";
    if (!phone.trim()) errs.phone = "Please enter your phone number.";
    if (!email.trim()) errs.email = "Please enter your email address.";
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      errs.email = "Please enter a valid email address.";
    }
    if (Object.keys(errs).length > 0) {
      submitLock.current = false;
      setFieldErrors(errs);
      setFormError("Please check the highlighted fields.");
      return;
    }
    if (turnstileEnabled && !turnstileToken) {
      submitLock.current = false;
      setFormError("Please complete the verification check below, then book again.");
      return;
    }
    setBusy(true);
    try {
      if (!getShopCsrfToken()) {
        try {
          const issued = await shopRequest<{ csrfToken?: string }>("/api/auth/csrf-token");
          if (issued?.csrfToken) setShopCsrfToken(issued.csrfToken);
        } catch {
          // Proceed anyway: /api/visits is CSRF-exempt like /api/contact.
        }
      }
      const data = await shopRequest<{
        booking: {
          bookingCode: string;
          visitDate: string;
          visitorCount: number;
          totalAmount: string;
          paymentStatus: string;
        };
      }>("/api/visits", {
        method: "POST",
        body: {
          visitDate,
          visitorType,
          visitorCount: people,
          fullName: fullName.trim(),
          email: email.trim(),
          phone: phone.trim(),
          guideRequested: guide,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
          website,
          ...(turnstileEnabled ? { turnstileToken } : {}),
        },
      });
      setResult({
        bookingCode: data.booking.bookingCode,
        visitDate: data.booking.visitDate,
        visitorCount: data.booking.visitorCount,
        totalAmount: data.booking.totalAmount,
        paymentStatus: data.booking.paymentStatus,
      });
    } catch (err) {
      if (err instanceof ShopApiError && err.code === "VALIDATION_FAILED") {
        const serverErrs: Record<string, string> = {};
        for (const d of err.details) {
          if (d && typeof d.field === "string" && typeof d.issue === "string") {
            serverErrs[d.field] = d.issue;
          }
        }
        failWith("Please check the highlighted fields.", serverErrs);
      } else if (err instanceof ShopApiError && (err.code === "RATE_LIMITED" || err.status === 429)) {
        failWith("Too many booking attempts — please wait a few minutes and try again.");
      } else if (err instanceof ShopApiError && err.message) {
        failWith(err.message);
      } else {
        failWith("Your booking could not be completed. Please try again.");
      }
    } finally {
      setBusy(false);
      submitLock.current = false;
    }
  };

  const fieldError = (name: string) =>
    fieldErrors[name] ? (
      <p className="mt-1.5 text-xs text-red-600" role="alert">
        {fieldErrors[name]}
      </p>
    ) : null;

  const contactRow = (
    <div className="flex flex-wrap gap-3">
      {contactWhatsapp && (
        <a
          href={`https://api.whatsapp.com/send/?phone=${contactWhatsapp}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-2 border border-border px-4 py-2.5 font-mono text-[0.62rem] uppercase tracking-widest hover:border-foreground transition-colors"
        >
          <MessageCircle size={14} /> WhatsApp
        </a>
      )}
      {contactWechat &&
        (/^https?:\/\//i.test(contactWechat) ? (
          <a
            href={contactWechat}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-2 border border-border px-4 py-2.5 font-mono text-[0.62rem] uppercase tracking-widest hover:border-foreground transition-colors"
          >
            <MessageCircle size={14} /> WeChat
          </a>
        ) : (
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(contactWechat).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              });
            }}
            className="inline-flex items-center gap-2 border border-border px-4 py-2.5 font-mono text-[0.62rem] uppercase tracking-widest hover:border-foreground transition-colors"
            title={`WeChat ID: ${contactWechat}`}
          >
            <Copy size={14} /> WeChat: {contactWechat}
            {copied ? " (copied)" : ""}
          </button>
        ))}
      <a
        href={`mailto:${contactEmail}`}
        className="inline-flex items-center gap-2 border border-border px-4 py-2.5 font-mono text-[0.62rem] uppercase tracking-widest hover:border-foreground transition-colors"
      >
        <Mail size={14} /> Email us
      </a>
    </div>
  );

  return (
    <div className="mx-auto max-w-screen-xl px-6 pt-28 pb-24 lg:px-10">
      <p className="font-mono text-[0.63rem] uppercase tracking-[0.25em] text-accent">Bodhisattva Museum</p>
      <h1 className="mt-3 font-display text-4xl font-medium">Plan Your Visit</h1>
      <p className="mt-3 max-w-xl font-sans text-sm font-light text-muted-foreground">
        Book ahead and pay at the museum. You will receive a visit token by email — show it at the
        entrance, printed or on your phone.
        {openingHours ? ` Open ${openingHours}; closed on Mondays.` : " Closed on Mondays."}
      </p>

      {result ? (
        <div className="mt-10 max-w-xl border border-accent/50 bg-accent/5 px-6 py-8" role="status">
          <CheckCircle2 size={30} className="mb-4 text-accent" />
          <p className="font-display text-xl font-medium">Your visit is booked.</p>
          <dl className="mt-5 space-y-2 font-sans text-sm">
            <div className="flex justify-between gap-6">
              <dt className="text-muted-foreground">Booking code</dt>
              <dd className="font-mono font-semibold tracking-wider">{result.bookingCode}</dd>
            </div>
            <div className="flex justify-between gap-6">
              <dt className="text-muted-foreground">Visit date</dt>
              <dd>{result.visitDate}</dd>
            </div>
            <div className="flex justify-between gap-6">
              <dt className="text-muted-foreground">People</dt>
              <dd>{result.visitorCount}</dd>
            </div>
            <div className="flex justify-between gap-6">
              <dt className="text-muted-foreground">Total</dt>
              <dd className="font-semibold">{money(result.totalAmount)}</dd>
            </div>
            <div className="flex justify-between gap-6">
              <dt className="text-muted-foreground">Payment</dt>
              <dd>Pay at the museum</dd>
            </div>
          </dl>
          <a
            href={`/api/visits/${encodeURIComponent(result.bookingCode)}/pdf`}
            className="mt-6 inline-flex items-center gap-2 bg-accent px-5 py-3 font-sans text-[0.7rem] uppercase tracking-[0.2em] text-accent-foreground hover:opacity-90 transition-opacity"
          >
            <Download size={14} /> Download visit token (PDF)
          </a>
          <p className="mt-4 font-sans text-xs text-muted-foreground">
            A copy has also been sent to your email address.
          </p>
          <div className="mt-6 border-t border-border pt-5">
            <p className="mb-3 font-mono text-[0.6rem] uppercase tracking-widest text-muted-foreground">
              Questions about your visit?
            </p>
            {contactRow}
          </div>
        </div>
      ) : !bookingsEnabled ? (
        <div className="mt-10 max-w-xl border border-border px-6 py-8" role="status">
          <p className="font-display text-xl font-medium">Online booking is closed right now.</p>
          <p className="mt-2 font-sans text-sm font-light text-muted-foreground">
            Please contact the museum to arrange your visit.
          </p>
          <div className="mt-5">{contactRow}</div>
        </div>
      ) : (
        <div className="mt-10 grid gap-12 lg:grid-cols-[1fr_360px]">
          <form className="max-w-xl space-y-6" onSubmit={submit} noValidate>
            {formError && (
              <div className="border border-red-300 bg-red-50 px-4 py-3" role="alert">
                <p className="font-sans text-sm text-red-700">{formError}</p>
              </div>
            )}

            <div>
              <span className={authLabelCls}>Who is visiting?</span>
              <div className="flex gap-3">
                {(["INDIVIDUAL", "GROUP"] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setVisitorType(type)}
                    className={`flex-1 border px-4 py-3 font-sans text-sm transition-colors ${
                      visitorType === type
                        ? "border-accent bg-accent text-accent-foreground"
                        : "border-border hover:border-foreground"
                    }`}
                    aria-pressed={visitorType === type}
                  >
                    {type === "INDIVIDUAL" ? "Individual" : "Group"}
                  </button>
                ))}
              </div>
            </div>

            {visitorType === "GROUP" && (
              <div>
                <label className={authLabelCls} htmlFor="visit-count">
                  Number of people
                </label>
                <div className="flex items-center gap-3">
                  <input
                    id="visit-count"
                    type="number"
                    min={2}
                    max={50}
                    className={authInputCls}
                    value={count}
                    onChange={(e) => setCount(Number(e.target.value))}
                  />
                  <div className="flex gap-2">
                    {[2, 5, 10].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setCount(n)}
                        className={`border px-3 py-2 font-mono text-xs transition-colors ${
                          count === n ? "border-accent bg-accent/10" : "border-border hover:border-foreground"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
                {fieldError("visitorCount")}
              </div>
            )}

            <div>
              <label className={authLabelCls} htmlFor="visit-date">
                Visit date
              </label>
              <input
                id="visit-date"
                type="date"
                min={today}
                max={maxDate}
                className={authInputCls}
                value={visitDate}
                onChange={(e) => setVisitDate(e.target.value)}
              />
              {mondayPicked && (
                <p className="mt-1.5 text-xs text-red-600" role="alert">
                  The museum is closed on Mondays — please choose another day.
                </p>
              )}
              {fieldError("visitDate")}
            </div>

            <div>
              <span className={authLabelCls}>Do you need a guide?</span>
              <div className="flex gap-3">
                {([
                  { value: true, label: `Yes${Number(guideFee) > 0 ? ` (${money(guideFee)} per group)` : ""}` },
                  { value: false, label: "No" },
                ] as const).map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    onClick={() => setGuide(option.value)}
                    className={`flex-1 border px-4 py-3 font-sans text-sm transition-colors ${
                      guide === option.value
                        ? "border-accent bg-accent text-accent-foreground"
                        : "border-border hover:border-foreground"
                    }`}
                    aria-pressed={guide === option.value}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className={authLabelCls} htmlFor="visit-name">
                Full name
              </label>
              <input
                id="visit-name"
                type="text"
                autoComplete="name"
                className={authInputCls}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Your full name"
              />
              {fieldError("fullName")}
            </div>
            <div className="grid gap-6 sm:grid-cols-2">
              <div>
                <label className={authLabelCls} htmlFor="visit-phone">
                  Phone number
                </label>
                <input
                  id="visit-phone"
                  type="tel"
                  autoComplete="tel"
                  className={authInputCls}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+977 98XXXXXXXX"
                />
                {fieldError("phone")}
              </div>
              <div>
                <label className={authLabelCls} htmlFor="visit-email">
                  Email
                </label>
                <input
                  id="visit-email"
                  type="email"
                  autoComplete="email"
                  className={authInputCls}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
                {fieldError("email")}
              </div>
            </div>
            <div>
              <label className={authLabelCls} htmlFor="visit-notes">
                Notes (optional)
              </label>
              <textarea
                id="visit-notes"
                rows={3}
                className={`${authInputCls} resize-none`}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Children, students, accessibility — anything we should know"
              />
              {fieldError("notes")}
            </div>

            {/* Honeypot: real visitors never see or fill this field. */}
            <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden opacity-0">
              <input
                type="text"
                name="website"
                tabIndex={-1}
                autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>

            {turnstileEnabled && (
              <TurnstileWidget onToken={setTurnstileToken} resetSignal={turnstileReset} action="plan-visit" />
            )}

            <button type="submit" disabled={busy} className={authButtonCls}>
              {busy ? (
                <span className="inline-flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin" /> Booking…
                </span>
              ) : (
                "Book a ticket"
              )}
            </button>
          </form>

          <aside className="h-fit border border-border bg-card px-6 py-6 lg:sticky lg:top-24">
            <h2 className="font-display text-lg font-medium">Booking summary</h2>
            <dl className="mt-4 space-y-2.5 font-sans text-sm">
              <div className="flex justify-between gap-6">
                <dt className="text-muted-foreground">Entry per person</dt>
                <dd>{money(unitPrice)}</dd>
              </div>
              <div className="flex justify-between gap-6">
                <dt className="text-muted-foreground">People</dt>
                <dd>{people}</dd>
              </div>
              {guide && (
                <div className="flex justify-between gap-6">
                  <dt className="text-muted-foreground">Guide fee</dt>
                  <dd>{money(guideFee)}</dd>
                </div>
              )}
              <div className="flex justify-between gap-6 border-t border-border pt-3">
                <dt className="font-medium">Total</dt>
                <dd className="font-semibold">{money(String(total))}</dd>
              </div>
            </dl>
            <p className="mt-3 font-sans text-xs text-muted-foreground">
              Pay at the museum on arrival. No online payment is taken.
            </p>
            <div className="mt-6 border-t border-border pt-5">
              <p className="mb-3 font-mono text-[0.6rem] uppercase tracking-widest text-muted-foreground">
                Contact the museum
              </p>
              {contactRow}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
