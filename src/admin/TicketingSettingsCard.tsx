/**
 * Ticketing settings card (migration 0028) — the ticket.* keys on the
 * Settings screen, mirroring StoreSettingsCard.
 *
 * A holder of visits.settings.manage sees ONLY this card's keys: the
 * settings API scopes reads and writes to the ticketing allowlist
 * server-side (cms service TICKETING_SETTING_KEYS) — this card sends
 * just its own keys, so a scoped admin's save never touches global
 * or store settings. Values are validated here for instant feedback
 * and again (authoritatively) by the server on every settings write:
 * price/guide fee follow the store decimal rule; the notification
 * email must be valid; WhatsApp is stored as bare digits.
 */
import { useEffect, useState } from "react";
import { settingsApi } from "./api";
import type { Setting } from "./types";
import { Btn, ErrorBox, Field, Notice, Spinner, Switch, inputCls } from "./ui";

const DECIMAL_RE = /^\d+(\.\d{1,2})?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_MONEY = 100000;

function asText(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  if (typeof value === "number") return value !== 0;
  return fallback;
}

export default function TicketingSettingsCard() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [price, setPrice] = useState("200");
  const [guideFee, setGuideFee] = useState("0");
  const [bookingsEnabled, setBookingsEnabled] = useState(true);
  const [contactEmail, setContactEmail] = useState("info@bodhisattvainternational.com");
  const [whatsapp, setWhatsapp] = useState("");
  const [wechat, setWechat] = useState("");
  const [notifyEmail, setNotifyEmail] = useState("info@bodhisattvainternational.com");

  useEffect(() => {
    let alive = true;
    settingsApi
      .list()
      .then((data) => {
        if (!alive) return;
        const items: Setting[] = data.items;
        const byKey = new Map(items.map((s) => [s.key, s.value]));
        setPrice(asText(byKey.get("ticket.price_per_person"), "200"));
        setGuideFee(asText(byKey.get("ticket.guide_fee"), "0"));
        setBookingsEnabled(asBool(byKey.get("ticket.bookings_enabled"), true));
        setContactEmail(asText(byKey.get("ticket.contact_email"), "info@bodhisattvainternational.com"));
        setWhatsapp(asText(byKey.get("ticket.contact_whatsapp"), ""));
        setWechat(asText(byKey.get("ticket.contact_wechat"), ""));
        setNotifyEmail(asText(byKey.get("ticket.notify_email"), "info@bodhisattvainternational.com"));
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const save = async () => {
    const moneyIssue = (label: string, value: string) => {
      const v = value.trim();
      if (!DECIMAL_RE.test(v)) return `${label} must be a plain amount (digits, optional 2 decimals) — no commas or "Rs".`;
      if (Number(v) > MAX_MONEY) return `${label} is too large (max Rs ${MAX_MONEY.toLocaleString()}).`;
      return null;
    };
    const priceIssue = moneyIssue("Ticket price per person", price);
    if (priceIssue) return setError(new Error(priceIssue));
    const guideIssue = moneyIssue("Guide fee", guideFee);
    if (guideIssue) return setError(new Error(guideIssue));
    if (!EMAIL_RE.test(contactEmail.trim())) {
      return setError(new Error("Contact email must be a valid email address."));
    }
    if (!EMAIL_RE.test(notifyEmail.trim())) {
      return setError(new Error("Notification email must be a valid email address."));
    }
    const whatsappDigits = whatsapp.replace(/[\s+-]/g, "");
    if (whatsappDigits !== "" && !/^\d{7,15}$/.test(whatsappDigits)) {
      return setError(new Error("WhatsApp must be empty or a phone number in international form (digits only)."));
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await settingsApi.update([
        { key: "ticket.price_per_person", value: price.trim(), isPublic: true },
        { key: "ticket.guide_fee", value: guideFee.trim(), isPublic: true },
        { key: "ticket.bookings_enabled", value: bookingsEnabled, isPublic: true },
        { key: "ticket.contact_email", value: contactEmail.trim(), isPublic: true },
        { key: "ticket.contact_whatsapp", value: whatsappDigits, isPublic: true },
        { key: "ticket.contact_wechat", value: wechat.trim(), isPublic: true },
        { key: "ticket.notify_email", value: notifyEmail.trim(), isPublic: false },
      ]);
      setWhatsapp(whatsappDigits);
      setNotice("Ticketing settings saved. New bookings use the saved price and contacts.");
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="rounded-sm border border-border bg-card p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-lg">Ticketing (Plan Visit)</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Prices and contact channels for the museum visit booking form. The price is
            snapshotted onto each booking at booking time — changing it never alters
            existing bookings.
          </p>
        </div>
        <Btn variant="primary" className="shrink-0 whitespace-nowrap" onClick={() => void save()} disabled={saving || loading}>
          {saving ? "Saving…" : "Save ticketing"}
        </Btn>
      </div>
      {error ? (
        <div className="mt-4">
          <ErrorBox error={error} />
        </div>
      ) : null}
      {notice ? (
        <div className="mt-4">
          <Notice>{notice}</Notice>
        </div>
      ) : null}
      {loading ? (
        <div className="mt-4">
          <Spinner label="Loading ticketing settings…" />
        </div>
      ) : (
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <Field label="Ticket price per person (Rs)" hint="Total = price × people, plus the guide fee when a guide is requested.">
            <input
              className={inputCls}
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder="200"
            />
          </Field>
          <Field label="Guide fee (Rs, per group)" hint="Charged once per booking when the visitor asks for a guide. 0 = free.">
            <input
              className={inputCls}
              inputMode="decimal"
              value={guideFee}
              onChange={(e) => setGuideFee(e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label="Online bookings">
            <div className="flex items-center gap-3 pt-1">
              <Switch checked={bookingsEnabled} onChange={setBookingsEnabled} label="Bookings enabled" />
              <span className="text-sm">{bookingsEnabled ? "Visitors can book online" : "Booking form is closed"}</span>
            </div>
          </Field>
          <Field label="Notification email" hint="Every new booking is emailed here.">
            <input
              className={inputCls}
              type="email"
              value={notifyEmail}
              onChange={(e) => setNotifyEmail(e.target.value)}
              placeholder="info@bodhisattvainternational.com"
            />
          </Field>
          <Field label="Contact email (public)" hint="Shown on the booking form and the visit token.">
            <input
              className={inputCls}
              type="email"
              value={contactEmail}
              onChange={(e) => setContactEmail(e.target.value)}
              placeholder="info@bodhisattvainternational.com"
            />
          </Field>
          <Field label="WhatsApp (public)" hint="International form, digits only — e.g. 9779818882876.">
            <input
              className={inputCls}
              inputMode="tel"
              value={whatsapp}
              onChange={(e) => setWhatsapp(e.target.value)}
              placeholder="9779818882876"
            />
          </Field>
          <Field label="WeChat (public)" hint="A WeChat ID (visitors copy it) or a full https:// link.">
            <input
              className={inputCls}
              value={wechat}
              onChange={(e) => setWechat(e.target.value)}
              placeholder="WeChat ID or https://…"
            />
          </Field>
        </div>
      )}
    </section>
  );
}
