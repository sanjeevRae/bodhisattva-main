/**
 * Plan Visit booking service (migration 0028).
 *
 * Public flow (mirrors the contact form's defences, in order):
 *   1. Honeypot — a filled `website` field means a bot: answer with
 *      the success shape, store nothing, send nothing.
 *   2. Rate limits (MySQL-backed): per-IP short window + hourly,
 *      per-email hourly.
 *   3. Turnstile — only when TURNSTILE_SECRET_KEY is configured;
 *      any failure fails CLOSED.
 *   4. Ticketing settings: bookings must be enabled; the price is
 *      computed SERVER-SIDE from ticket.price_per_person /
 *      ticket.guide_fee and snapshotted onto the booking row.
 *   5. Visit-date rules (Asia/Kathmandu): required, not past, never a
 *      Monday (the museum is closed), at most 90 days ahead.
 *   6. Double-submit guard: an identical email+phone+visit_date
 *      booking created within the last 10 minutes is returned as-is
 *      instead of creating a duplicate.
 *   7. ONE transaction: insert the booking + enqueue the visitor's
 *      token email (PDF attached) + enqueue the admin notification.
 *      The PDF is rendered and stored before the transaction under
 *      its deterministic name, so the outbox attachment always
 *      resolves.
 *
 * Admin actions (mark-paid / check-in / cancel) are permission-gated
 * in the routes and audit-logged here; check-in is a single atomic
 * conditional UPDATE so two front-desk clicks can never both succeed.
 *
 * Ticketing delta (migration 0029): desk create / edit / void /
 * resend-token + stats live further down. Delete is a VOID — the row
 * stays for audit, the public token 404s, and stats and the default
 * list exclude it. Edits recompute totals from the booking's OWN
 * price snapshot and regenerate the stored token PDF.
 */
import { randomBytes } from "node:crypto";
import { AppError } from "@bodhisattva/shared/errors";
import {
  addMoney,
  minorUnitsToMoneyString,
  multiplyMoney,
  parseMoneyToMinorUnits,
} from "@bodhisattva/shared/money";
import type { PaginationParams } from "@bodhisattva/shared/pagination";
import { and, count, desc, eq, gte, gt, inArray, like, lte, ne, or, sql } from "drizzle-orm";
import type { Logger } from "pino";
import QRCode from "qrcode";
import type { AppConfig } from "../../config/env.js";
import type { Database } from "../../database/client.js";
import { siteSettings, visitBookings } from "../../database/schema/index.js";
import { createRateLimiter, type RateLimiter } from "../../security/rate-limit.js";
import { AUDIT_ACTIONS, writeAudit } from "../../services/audit.js";
import { normaliseEmail } from "../auth/schemas.js";
import { escapeHtml } from "../contact/service.js";
import { drainOutboxSoon, enqueueEmail } from "../orders/outbox.service.js";
import type { DbLike } from "../store/service.js";
import { normalizePhone } from "../../utils/phone.js";
import {
  ensureVisitPdf,
  visitPdfStorageName,
  type VisitTokenSnapshot,
} from "./pdf.js";
import type {
  AdminCreateVisitBookingInput,
  AdminUpdateVisitBookingInput,
  CreateVisitBookingInput,
  VisitListQuery,
} from "./schemas.js";

const ONE_HOUR_SECONDS = 3600;
// Booking rate limits are the visits module's OWN limits — deliberately
// looser than the contact form's (3 per 10 minutes), which a visitor
// testing the booking form hit after a few tries. Do not re-point these
// at config.contact.
const SHORT_WINDOW_SECONDS = 10 * 60;
const SHORT_WINDOW_IP_MAX = 10;
const HOURLY_IP_MAX = 60;
const HOURLY_EMAIL_MAX = 20;
const BOOKING_WINDOW_DAYS = 90;
const DOUBLE_SUBMIT_WINDOW_MS = 10 * 60 * 1000;
const CODE_ATTEMPTS = 5;
const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Crockford Base32 (no I, L, O, U) — unambiguous when read aloud. */
export const BOOKING_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Booking code: 12 crypto-random Crockford characters displayed as
 * PNM-XXXX-XXXX-XXXX (60 bits of entropy; the code is the credential
 * for the public PDF download, so it is neither sequential nor an id).
 * 256 = 8 × 32, so byte % 32 is uniform over the alphabet.
 */
export function generateBookingCode(
  random: (size: number) => Buffer = randomBytes,
): string {
  const bytes = random(12);
  let raw = "";
  for (const byte of bytes) raw += BOOKING_CODE_ALPHABET[byte % 32];
  return `PNM-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/** Today (YYYY-MM-DD) in Asia/Kathmandu for an instant. */
export function kathmanduToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Weekday (0=Sunday … 6=Saturday) of a YYYY-MM-DD calendar date. */
export function weekdayOf(visitDate: string): number {
  const [y, m, d] = visitDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Add days to a YYYY-MM-DD calendar date (UTC math, no DST). */
export function addDays(visitDate: string, days: number): string {
  const [y, m, d] = visitDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${date.getUTCFullYear()}-${mm}-${dd}`;
}

/**
 * Visit-date rules; returns the issue text or null when the date is
 * bookable. String comparison is safe for zero-padded YYYY-MM-DD.
 */
export function visitDateIssue(visitDate: string, today: string): string | null {
  if (visitDate < today) return "Visit date cannot be in the past";
  if (weekdayOf(visitDate) === 1) {
    return "The museum is closed on Mondays — please choose another day";
  }
  if (visitDate > addDays(today, BOOKING_WINDOW_DAYS)) {
    return `Visits can be booked at most ${BOOKING_WINDOW_DAYS} days ahead`;
  }
  return null;
}

/** Total for a booking: per-person × people, plus the guide fee once. */
export function computeTotalAmount(
  unitPrice: string,
  visitorCount: number,
  guideRequested: boolean,
  guideFee: string,
): string {
  const base = multiplyMoney(unitPrice, visitorCount);
  return guideRequested ? addMoney(base, guideFee) : base;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface TicketingConfig {
  pricePerPerson: string;
  guideFee: string;
  bookingsEnabled: boolean;
  contactEmail: string;
  notifyEmail: string;
  museumName: string;
  museumAddress: string;
  museumPhone: string | null;
  openingHours: string | null;
}

const TICKETING_SETTING_KEYS = [
  "ticket.price_per_person",
  "ticket.guide_fee",
  "ticket.bookings_enabled",
  "ticket.contact_email",
  "ticket.notify_email",
  "contact_address",
  "contact_phone",
  "opening_hours_summary",
  "site_name",
] as const;

function parseSettingValue(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function settingString(byKey: Map<string, unknown>, key: string, fallback: string): string {
  const value = byKey.get(key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

/** Lenient money parse for reads (writes are strictly validated in the
 * CMS service): a malformed stored value reads as the fallback. */
function settingMoney(byKey: Map<string, unknown>, key: string, fallback: string): string {
  const value = byKey.get(key);
  const raw =
    typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return fallback;
  return minorUnitsToMoneyString(parseMoneyToMinorUnits(raw));
}

function settingBool(byKey: Map<string, unknown>, key: string, fallback: boolean): boolean {
  const value = byKey.get(key);
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  if (typeof value === "number") return value !== 0;
  return fallback;
}

export async function getTicketingConfig(db: DbLike): Promise<TicketingConfig> {
  const rows = await db
    .select()
    .from(siteSettings)
    .where(inArray(siteSettings.settingKey, [...TICKETING_SETTING_KEYS]));
  const byKey = new Map(
    rows.map((row) => [row.settingKey, parseSettingValue(row.settingValue)]),
  );
  return {
    pricePerPerson: settingMoney(byKey, "ticket.price_per_person", "200.00"),
    guideFee: settingMoney(byKey, "ticket.guide_fee", "0.00"),
    bookingsEnabled: settingBool(byKey, "ticket.bookings_enabled", true),
    contactEmail: settingString(
      byKey,
      "ticket.contact_email",
      "info@bodhisattvainternational.com",
    ),
    notifyEmail: settingString(
      byKey,
      "ticket.notify_email",
      "info@bodhisattvainternational.com",
    ),
    museumName: settingString(byKey, "site_name", "Bodhisattva"),
    museumAddress: settingString(
      byKey,
      "contact_address",
      "House No. 91, Diamond Marg, Kupondole, Lalitpur, Nepal",
    ),
    museumPhone: settingString(byKey, "contact_phone", "") || null,
    openingHours: settingString(byKey, "opening_hours_summary", "") || null,
  };
}

// ---------------------------------------------------------------------------
// Turnstile (contact-service approach; action "plan-visit")
// ---------------------------------------------------------------------------

interface TurnstileResponse {
  success?: boolean;
  hostname?: string;
  action?: string;
}

async function verifyTurnstile(
  config: AppConfig,
  token: string | undefined,
  remoteIp: string | null,
): Promise<void> {
  const secret = config.turnstileSecretKey;
  if (!secret) return;
  const fail = (): never => {
    throw AppError.validation(
      [{ field: "turnstileToken", issue: "verification failed" }],
      "Verification failed. Please try again.",
    );
  };
  if (!token) return fail();
  let data: TurnstileResponse;
  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        secret,
        response: token,
        ...(remoteIp ? { remoteip: remoteIp } : {}),
      }),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    data = (await response.json()) as TurnstileResponse;
  } catch {
    return fail();
  }
  if (data.success !== true) return fail();
  let expected: string;
  try {
    expected = new URL(config.appUrl).hostname;
  } catch {
    return fail();
  }
  if (data.hostname !== expected) return fail();
  if (data.action !== "plan-visit") return fail();
}

// ---------------------------------------------------------------------------
// Views + snapshots
// ---------------------------------------------------------------------------

type VisitBookingRow = typeof visitBookings.$inferSelect;

export interface VisitBookingView {
  id: number;
  bookingCode: string;
  visitDate: string;
  visitorType: string;
  visitorCount: number;
  fullName: string;
  /** Null for desk bookings taken without an email address. */
  email: string | null;
  phone: string;
  guideRequested: boolean;
  unitPrice: string;
  guideFee: string;
  totalAmount: string;
  bookingStatus: string;
  paymentStatus: string;
  checkedInAt: string | null;
  checkedInBy: number | null;
  /** Admin who took a desk booking; null for website bookings. */
  createdBy: number | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toVisitBookingView(row: VisitBookingRow): VisitBookingView {
  return {
    id: row.id,
    bookingCode: row.bookingCode,
    visitDate: row.visitDate,
    visitorType: row.visitorType,
    visitorCount: row.visitorCount,
    fullName: row.fullName,
    email: row.email,
    phone: row.phone,
    guideRequested: row.guideRequested,
    unitPrice: row.unitPrice,
    guideFee: row.guideFee,
    totalAmount: row.totalAmount,
    bookingStatus: row.bookingStatus,
    paymentStatus: row.paymentStatus,
    checkedInAt: row.checkedInAt ? row.checkedInAt.toISOString() : null,
    checkedInBy: row.checkedInBy,
    createdBy: row.createdBy,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface VisitStats {
  /** Today (YYYY-MM-DD) in Asia/Kathmandu — the window anchor. */
  today: string;
  /** CONFIRMED bookings visiting today. */
  expectedToday: { bookings: number; people: number };
  /** Of today's confirmed bookings, those already checked in. */
  checkedInToday: { bookings: number; people: number };
  /** Today's confirmed + still-UNPAID bookings, with the money owed. */
  unpaidToday: { bookings: number; people: number; amount: string };
  /** CONFIRMED bookings visiting in (today, today + 7 days]. */
  next7Days: { bookings: number; people: number };
  /**
   * All-time: bookings counts every non-VOIDED row (confirmed +
   * cancelled); people sums CONFIRMED bookings only.
   */
  allTime: { bookings: number; people: number };
}

function snapshotOf(
  row: VisitBookingRow,
  ticketing: TicketingConfig,
  appUrl: string,
): VisitTokenSnapshot {
  return {
    bookingCode: row.bookingCode,
    fullName: row.fullName,
    email: row.email ?? "",
    phone: row.phone,
    visitDate: row.visitDate,
    visitorType: row.visitorType === "GROUP" ? "GROUP" : "INDIVIDUAL",
    visitorCount: row.visitorCount,
    guideRequested: row.guideRequested,
    unitPrice: row.unitPrice,
    guideFee: row.guideFee,
    totalAmount: row.totalAmount,
    paymentStatus:
      row.paymentStatus === "PAID" || row.paymentStatus === "WAIVED"
        ? row.paymentStatus
        : "UNPAID",
    museumName:
      ticketing.museumName === "Bodhisattva"
        ? "Bodhisattva Museum & Art Gallery"
        : ticketing.museumName,
    museumAddress: ticketing.museumAddress,
    museumPhone: ticketing.museumPhone,
    museumEmail: ticketing.contactEmail,
    openingHours: ticketing.openingHours,
    adminUrl: `${appUrl.replace(/\/$/, "")}/admin/visits?code=${encodeURIComponent(row.bookingCode)}`,
    bookedAt: row.createdAt.toISOString(),
  };
}

async function qrPngFor(snapshot: VisitTokenSnapshot): Promise<Buffer | null> {
  try {
    return await QRCode.toBuffer(snapshot.adminUrl, {
      type: "png",
      width: 260,
      margin: 1,
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface VisitsDeps {
  db: Database;
  config: AppConfig;
  logger: Logger;
}

export interface VisitsActor {
  userId: number;
  email: string;
}

export interface RequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface CreateBookingResult {
  booking: VisitBookingView;
  /** False when the double-submit guard returned an existing booking. */
  created: boolean;
}

export function createVisitsService(deps: VisitsDeps) {
  const { db, config } = deps;
  const rateLimiter: RateLimiter = createRateLimiter({
    db,
    keySecret: config.secrets.otpHmacSecret,
  });

  async function enforceLimit(
    scope: string,
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<void> {
    const result = await rateLimiter.hitLimit(scope, key, limit, windowSeconds);
    if (!result.allowed) {
      throw new AppError("RATE_LIMITED", undefined, [
        { field: "retryAfter", issue: String(result.retryAfterSeconds) },
      ]);
    }
  }

  async function createBooking(
    input: CreateVisitBookingInput,
    meta: RequestMeta,
  ): Promise<CreateBookingResult | { honeypot: true }> {
    // 1. Honeypot: success shape, but nothing stored, sent or counted.
    if (input.website && input.website.trim().length > 0) {
      return { honeypot: true };
    }

    // 2. Rate limits (visits module's own limits, not the contact form's).
    const ip = meta.ipAddress ?? "unknown";
    await enforceLimit("visits:ip", ip, SHORT_WINDOW_IP_MAX, SHORT_WINDOW_SECONDS);
    await enforceLimit("visits:ip60", ip, HOURLY_IP_MAX, ONE_HOUR_SECONDS);
    await enforceLimit(
      "visits:email",
      normaliseEmail(input.email),
      HOURLY_EMAIL_MAX,
      ONE_HOUR_SECONDS,
    );

    // 3. Turnstile (only when configured; fails closed).
    await verifyTurnstile(config, input.turnstileToken, meta.ipAddress);

    // 4. Settings + date rules + phone normalisation.
    const ticketing = await getTicketingConfig(db);
    if (!ticketing.bookingsEnabled) {
      throw new AppError(
        "SERVICE_UNAVAILABLE",
        "Online visit booking is currently closed. Please contact the museum to arrange your visit.",
      );
    }
    const dateIssue = visitDateIssue(input.visitDate, kathmanduToday());
    if (dateIssue) {
      throw AppError.validation([{ field: "visitDate", issue: dateIssue }]);
    }
    const phone = normalizePhone(
      input.phone,
      input.phone.trim().startsWith("+") ? undefined : "NP",
    );
    const email = input.email.trim();

    // 5. Double-submit guard.
    const windowStart = new Date(Date.now() - DOUBLE_SUBMIT_WINDOW_MS);
    const [existing] = await db
      .select()
      .from(visitBookings)
      .where(
        and(
          sql`LOWER(${visitBookings.email}) = ${email.toLowerCase()}`,
          eq(visitBookings.phone, phone),
          eq(visitBookings.visitDate, input.visitDate),
          gte(visitBookings.createdAt, windowStart),
          sql`${visitBookings.bookingStatus} <> 'CANCELLED'`,
        ),
      )
      .orderBy(desc(visitBookings.id))
      .limit(1);
    if (existing) {
      return { booking: toVisitBookingView(existing), created: false };
    }

    // 6+7. Price snapshot, insert and both emails — shared with the
    // admin desk create (persistBooking below).
    const row = await persistBooking(
      {
        visitDate: input.visitDate,
        visitorType: input.visitorType,
        visitorCount: input.visitorCount,
        fullName: input.fullName,
        email,
        phone,
        guideRequested: input.guideRequested,
        notes: input.notes ? input.notes : null,
        paymentStatus: "UNPAID",
        createdBy: null,
        sendVisitorEmail: true,
        sendAdminEmail: true,
      },
      ticketing,
    );
    return { booking: toVisitBookingView(row), created: true };
  }

  interface PersistBookingDraft {
    visitDate: string;
    visitorType: "INDIVIDUAL" | "GROUP";
    visitorCount: number;
    fullName: string;
    email: string | null;
    phone: string;
    guideRequested: boolean;
    notes: string | null;
    paymentStatus: "UNPAID" | "PAID" | "WAIVED";
    createdBy: number | null;
    sendVisitorEmail: boolean;
    sendAdminEmail: boolean;
  }

  /**
   * Insert a booking with its price snapshot and stored token PDF,
   * enqueueing the requested emails in the SAME transaction. Retries
   * the booking code on a unique collision. Shared by the public form
   * and the admin desk create — the differences between the two flows
   * (guards, which emails, who created it) are the caller's job.
   */
  async function persistBooking(
    draft: PersistBookingDraft,
    ticketing: TicketingConfig,
  ): Promise<VisitBookingRow> {
    // Price snapshot (server-side only). The guide fee is snapshotted
    // at its settings value whether or not a guide was requested, so
    // an admin later switching the guide ON charges the fee that was
    // in force at booking time; the total includes it only when the
    // guide is requested (computeTotalAmount).
    const unitPrice = ticketing.pricePerPerson;
    const guideFee = ticketing.guideFee;
    const totalAmount = computeTotalAmount(
      unitPrice,
      draft.visitorCount,
      draft.guideRequested,
      guideFee,
    );

    let lastError: unknown = null;
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
      const code = generateBookingCode();
      const now = new Date();
      const draftRow: VisitBookingRow = {
        id: 0,
        bookingCode: code,
        visitDate: draft.visitDate,
        visitorType: draft.visitorType,
        visitorCount: draft.visitorCount,
        fullName: draft.fullName,
        email: draft.email,
        phone: draft.phone,
        guideRequested: draft.guideRequested,
        unitPrice,
        guideFee,
        totalAmount,
        bookingStatus: "CONFIRMED",
        paymentStatus: draft.paymentStatus,
        checkedInAt: null,
        checkedInBy: null,
        createdBy: draft.createdBy,
        notes: draft.notes,
        pdfStorageName: null,
        createdAt: now,
        updatedAt: now,
      };
      const snapshot = snapshotOf(draftRow, ticketing, config.appUrl);
      const storageName = visitPdfStorageName(snapshot);
      draftRow.pdfStorageName = storageName;
      const qr = await qrPngFor(snapshot);
      await ensureVisitPdf(config, storageName, snapshot, qr);

      try {
        const row = await db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(visitBookings)
            .values({
              bookingCode: code,
              visitDate: draft.visitDate,
              visitorType: draft.visitorType,
              visitorCount: draft.visitorCount,
              fullName: draft.fullName,
              email: draft.email,
              phone: draft.phone,
              guideRequested: draft.guideRequested,
              unitPrice,
              guideFee,
              totalAmount,
              bookingStatus: "CONFIRMED",
              paymentStatus: draft.paymentStatus,
              createdBy: draft.createdBy,
              notes: draft.notes,
              pdfStorageName: storageName,
            })
            .$returningId();
          const [insertedRow] = await tx
            .select()
            .from(visitBookings)
            .where(eq(visitBookings.id, inserted.id))
            .limit(1);

          if (draft.sendVisitorEmail && insertedRow.email) {
            const visitorMail = buildVisitorEmail(ticketing, insertedRow);
            await enqueueEmail(tx, {
              type: "VISIT_BOOKING",
              recipientEmail: insertedRow.email,
              subject: visitorMail.subject,
              text: visitorMail.text,
              html: visitorMail.html,
              attachmentStorageName: storageName,
              relatedType: "visit_booking",
              relatedId: insertedRow.id,
            });
          }
          if (draft.sendAdminEmail) {
            const adminMail = buildAdminEmail(ticketing, insertedRow);
            await enqueueEmail(tx, {
              type: "VISIT_BOOKING_ADMIN",
              recipientEmail: ticketing.notifyEmail,
              subject: adminMail.subject,
              text: adminMail.text,
              html: adminMail.html,
              relatedType: "visit_booking",
              relatedId: insertedRow.id,
            });
          }
          return insertedRow;
        });
        drainOutboxSoon({ db, config });
        return row;
      } catch (err) {
        lastError = err;
        if (!isDuplicateCodeError(err)) throw err;
        // Code collision (astronomically unlikely): mint a new code.
      }
    }
    throw lastError ?? AppError.internal();
  }

  async function getBookingByCode(code: string): Promise<VisitBookingRow | null> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.bookingCode, code.trim().toUpperCase()))
      .limit(1);
    return row ?? null;
  }

  /** Token PDF for the public download (the stored booking-time file).
   * A VOIDED booking's token is dead: 404, exactly like unknown codes. */
  async function getPublicVisitPdf(code: string): Promise<Buffer | null> {
    const row = await getBookingByCode(code);
    if (!row || !row.pdfStorageName || row.bookingStatus === "VOIDED") return null;
    const ticketing = await getTicketingConfig(db);
    const snapshot = snapshotOf(row, ticketing, config.appUrl);
    return ensureVisitPdf(config, row.pdfStorageName, snapshot, await qrPngFor(snapshot));
  }

  /** Token PDF for the admin download (re-rendered with live status). */
  async function getAdminVisitPdf(id: number): Promise<Buffer | null> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    if (!row) return null;
    const ticketing = await getTicketingConfig(db);
    const snapshot = snapshotOf(row, ticketing, config.appUrl);
    return ensureVisitPdf(
      config,
      visitPdfStorageName(snapshot),
      snapshot,
      await qrPngFor(snapshot),
    );
  }

  async function listAdminBookings(
    query: VisitListQuery,
    pagination: PaginationParams,
  ): Promise<{ items: VisitBookingView[]; total: number; totalPeople: number }> {
    const conditions = [];
    if (query.search) {
      const term = `%${query.search}%`;
      conditions.push(
        or(
          like(visitBookings.bookingCode, term),
          like(visitBookings.fullName, term),
          like(visitBookings.phone, term),
          like(visitBookings.email, term),
        ),
      );
    }
    if (query.visitDate) conditions.push(eq(visitBookings.visitDate, query.visitDate));
    if (query.bookingStatus) {
      conditions.push(eq(visitBookings.bookingStatus, query.bookingStatus));
    } else {
      // Voided bookings are soft-deleted: hidden unless asked for.
      conditions.push(ne(visitBookings.bookingStatus, "VOIDED"));
    }
    if (query.paymentStatus) {
      conditions.push(eq(visitBookings.paymentStatus, query.paymentStatus));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const [totalRow] = await db
      .select({
        total: count(),
        totalPeople: sql<number>`COALESCE(SUM(${visitBookings.visitorCount}), 0)`,
      })
      .from(visitBookings)
      .where(where);
    const rows = await db
      .select()
      .from(visitBookings)
      .where(where)
      .orderBy(desc(visitBookings.visitDate), desc(visitBookings.id))
      .limit(pagination.pageSize)
      .offset((pagination.page - 1) * pagination.pageSize);
    return {
      items: rows.map(toVisitBookingView),
      total: totalRow?.total ?? 0,
      totalPeople: Number(totalRow?.totalPeople ?? 0),
    };
  }

  async function getAdminBooking(id: number): Promise<VisitBookingView | null> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    return row ? toVisitBookingView(row) : null;
  }

  async function adminAction(
    id: number,
    action: "mark-paid" | "check-in" | "cancel",
    actor: VisitsActor,
    meta: RequestMeta,
  ): Promise<VisitBookingView> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    if (!row) throw AppError.notFound("Visit booking not found.");

    if (action === "mark-paid") {
      if (row.bookingStatus === "VOIDED") {
        throw AppError.conflict("A voided booking cannot be marked paid.");
      }
      if (row.bookingStatus === "CANCELLED") {
        throw AppError.conflict("A cancelled booking cannot be marked paid.");
      }
      if (row.paymentStatus === "PAID") {
        throw AppError.conflict("This booking is already marked PAID.");
      }
      await db
        .update(visitBookings)
        .set({ paymentStatus: "PAID" })
        .where(eq(visitBookings.id, id));
    } else if (action === "cancel") {
      if (row.bookingStatus === "VOIDED") {
        throw AppError.conflict("A voided booking cannot be cancelled.");
      }
      if (row.bookingStatus === "CANCELLED") {
        throw AppError.conflict("This booking is already cancelled.");
      }
      if (row.checkedInAt) {
        throw AppError.conflict("A checked-in booking cannot be cancelled.");
      }
      await db
        .update(visitBookings)
        .set({ bookingStatus: "CANCELLED" })
        .where(eq(visitBookings.id, id));
    } else {
      // Check-in is ATOMIC: the conditional UPDATE claims the booking
      // exactly once; a second click (or a cancelled booking) matches
      // 0 rows and fails cleanly instead of double-recording.
      const result = await db
        .update(visitBookings)
        .set({ checkedInAt: new Date(), checkedInBy: actor.userId })
        .where(
          and(
            eq(visitBookings.id, id),
            eq(visitBookings.bookingStatus, "CONFIRMED"),
            sql`${visitBookings.checkedInAt} IS NULL`,
          ),
        );
      if (affectedRowsOf(result) !== 1) {
        throw AppError.conflict(
          row.checkedInAt
            ? "This booking has already been checked in."
            : "This booking cannot be checked in.",
        );
      }
    }

    const updated = await getAdminBooking(id);
    await writeAudit(db, {
      actorId: actor.userId,
      actorType: "ADMIN",
      actorEmail: actor.email,
      action:
        action === "mark-paid"
          ? AUDIT_ACTIONS.visitsMarkPaid
          : action === "check-in"
            ? AUDIT_ACTIONS.visitsCheckIn
            : AUDIT_ACTIONS.visitsCancel,
      resourceType: "visit_booking",
      resourceId: id,
      result: "SUCCESS",
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      metadata: {
        bookingCode: row.bookingCode,
        bookingStatus: updated?.bookingStatus,
        paymentStatus: updated?.paymentStatus,
        checkedIn: Boolean(updated?.checkedInAt),
      },
    });
    return updated!;
  }

  // ---------------------------------------------------------------------
  // Ticketing admin delta (migration 0029): stats, desk create, edit,
  // void (soft delete) and token resend.
  // ---------------------------------------------------------------------

  async function aggregateBookings(
    conditions: Parameters<typeof and>,
  ): Promise<{ bookings: number; people: number }> {
    const [row] = await db
      .select({
        bookings: count(),
        people: sql<number>`COALESCE(SUM(${visitBookings.visitorCount}), 0)`,
      })
      .from(visitBookings)
      .where(and(...conditions));
    return {
      bookings: row?.bookings ?? 0,
      people: Number(row?.people ?? 0),
    };
  }

  /**
   * Front-desk numbers for the Ticketing section. All windows are
   * Asia/Kathmandu calendar dates. VOIDED bookings never count.
   * All-time bookings = every non-voided row (confirmed + cancelled);
   * all-time people = CONFIRMED bookings only (a cancelled party is
   * not "people who booked a visit" in any useful sense).
   */
  async function getStats(): Promise<VisitStats> {
    const today = kathmanduToday();
    const weekEnd = addDays(today, 7);
    const confirmed = eq(visitBookings.bookingStatus, "CONFIRMED");
    const onDate = (d: string) => eq(visitBookings.visitDate, d);

    const expectedToday = await aggregateBookings([confirmed, onDate(today)]);
    const checkedInToday = await aggregateBookings([
      confirmed,
      onDate(today),
      sql`${visitBookings.checkedInAt} IS NOT NULL`,
    ]);
    const unpaidAgg = await aggregateBookings([
      confirmed,
      onDate(today),
      eq(visitBookings.paymentStatus, "UNPAID"),
    ]);
    const [unpaidAmountRow] = await db
      .select({
        amount: sql<string>`CAST(COALESCE(SUM(${visitBookings.totalAmount}), 0) AS DECIMAL(12,2))`,
      })
      .from(visitBookings)
      .where(
        and(
          confirmed,
          onDate(today),
          eq(visitBookings.paymentStatus, "UNPAID"),
        ),
      );
    const next7Days = await aggregateBookings([
      confirmed,
      gt(visitBookings.visitDate, today),
      lte(visitBookings.visitDate, weekEnd),
    ]);
    const allTimeBookings = await aggregateBookings([
      ne(visitBookings.bookingStatus, "VOIDED"),
    ]);
    const allTimePeople = await aggregateBookings([confirmed]);

    return {
      today,
      expectedToday,
      checkedInToday,
      unpaidToday: {
        ...unpaidAgg,
        amount: minorUnitsToMoneyString(
          parseMoneyToMinorUnits(String(unpaidAmountRow?.amount ?? "0")),
        ),
      },
      next7Days,
      allTime: { bookings: allTimeBookings.bookings, people: allTimePeople.people },
    };
  }

  /**
   * Desk create (phone / walk-in). Deliberately NOT the public flow:
   * no honeypot, no rate limits, no Turnstile, no double-submit guard,
   * and the bookings_enabled switch does not apply (the desk can
   * always take a booking). The visitor token email goes out only
   * when an address exists and the desk did not untick it; the admin
   * notification NEVER fires for desk bookings.
   */
  async function createAdminBooking(
    input: AdminCreateVisitBookingInput,
    actor: VisitsActor,
    meta: RequestMeta,
  ): Promise<VisitBookingView> {
    if (!input.allowDateOverride) {
      const dateIssue = visitDateIssue(input.visitDate, kathmanduToday());
      if (dateIssue) {
        throw AppError.validation([{ field: "visitDate", issue: dateIssue }]);
      }
    }
    const phone = normalizePhone(
      input.phone,
      input.phone.trim().startsWith("+") ? undefined : "NP",
    );
    const email = input.email?.trim() ? input.email.trim() : null;
    const ticketing = await getTicketingConfig(db);
    const emailedToken = Boolean(email) && input.sendEmail !== false;
    const row = await persistBooking(
      {
        visitDate: input.visitDate,
        visitorType: input.visitorType,
        visitorCount: input.visitorCount,
        fullName: input.fullName,
        email,
        phone,
        guideRequested: input.guideRequested,
        notes: input.notes ? input.notes : null,
        paymentStatus: input.paymentStatus,
        createdBy: actor.userId,
        sendVisitorEmail: emailedToken,
        sendAdminEmail: false,
      },
      ticketing,
    );
    await writeAudit(db, {
      actorId: actor.userId,
      actorType: "ADMIN",
      actorEmail: actor.email,
      action: AUDIT_ACTIONS.visitsCreate,
      resourceType: "visit_booking",
      resourceId: row.id,
      result: "SUCCESS",
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      metadata: {
        bookingCode: row.bookingCode,
        visitDate: row.visitDate,
        visitorType: row.visitorType,
        visitorCount: row.visitorCount,
        guideRequested: row.guideRequested,
        paymentStatus: row.paymentStatus,
        totalAmount: row.totalAmount,
        dateOverride: input.allowDateOverride,
        emailedToken,
      },
    });
    return toVisitBookingView(row);
  }

  /**
   * Re-render the stored token PDF from the row's CURRENT state and
   * point the row at the fresh file. Best-effort by contract: callers
   * log a failure and keep the saved booking rather than failing.
   */
  async function regenerateStoredPdf(row: VisitBookingRow): Promise<void> {
    const ticketing = await getTicketingConfig(db);
    const snapshot = snapshotOf(row, ticketing, config.appUrl);
    const storageName = visitPdfStorageName(snapshot);
    await ensureVisitPdf(config, storageName, snapshot, await qrPngFor(snapshot));
    if (row.pdfStorageName !== storageName) {
      await db
        .update(visitBookings)
        .set({ pdfStorageName: storageName })
        .where(eq(visitBookings.id, row.id));
    }
  }

  async function updateBooking(
    id: number,
    input: AdminUpdateVisitBookingInput,
    actor: VisitsActor,
    meta: RequestMeta,
  ): Promise<VisitBookingView> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    if (!row) throw AppError.notFound("Visit booking not found.");
    if (row.bookingStatus === "VOIDED") {
      throw AppError.conflict("A voided booking cannot be edited.");
    }

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const patch: Partial<VisitBookingRow> = {};
    const track = <K extends keyof VisitBookingRow>(
      field: K,
      next: VisitBookingRow[K],
    ) => {
      if (row[field] !== next) {
        changes[field as string] = { from: row[field], to: next };
        patch[field] = next;
      }
    };

    // Contact fields — editable on CONFIRMED and CANCELLED bookings.
    if (input.fullName !== undefined) track("fullName", input.fullName);
    if (input.phone !== undefined) {
      track(
        "phone",
        normalizePhone(
          input.phone,
          input.phone.trim().startsWith("+") ? undefined : "NP",
        ),
      );
    }
    if (input.email !== undefined) {
      track("email", input.email.trim() ? input.email.trim() : null);
    }
    if (input.notes !== undefined) {
      track("notes", input.notes ? input.notes : null);
    }

    // Visit fields — locked once money or admission is settled.
    const visitFieldTouched =
      (input.visitDate !== undefined && input.visitDate !== row.visitDate) ||
      (input.visitorType !== undefined && input.visitorType !== row.visitorType) ||
      (input.visitorCount !== undefined && input.visitorCount !== row.visitorCount) ||
      (input.guideRequested !== undefined &&
        input.guideRequested !== row.guideRequested);
    if (visitFieldTouched) {
      const lockReason =
        row.paymentStatus === "PAID" || row.paymentStatus === "WAIVED"
          ? `it is marked ${row.paymentStatus}`
          : row.checkedInAt
            ? "the party has already checked in"
            : row.bookingStatus === "CANCELLED"
              ? "it is cancelled"
              : null;
      if (lockReason) {
        throw AppError.conflict(
          `Visit details are locked because ${lockReason}. Cancel and rebook to change them.`,
        );
      }
      const mergedType = input.visitorType ?? row.visitorType;
      const mergedCount = input.visitorCount ?? row.visitorCount;
      if (mergedType === "INDIVIDUAL" && mergedCount !== 1) {
        throw AppError.validation([
          { field: "visitorCount", issue: "An individual booking is for 1 person" },
        ]);
      }
      if (mergedType === "GROUP" && mergedCount < 2) {
        throw AppError.validation([
          { field: "visitorCount", issue: "A group booking needs at least 2 people" },
        ]);
      }
      const mergedDate = input.visitDate ?? row.visitDate;
      if (mergedDate !== row.visitDate && !input.allowDateOverride) {
        const dateIssue = visitDateIssue(mergedDate, kathmanduToday());
        if (dateIssue) {
          throw AppError.validation([{ field: "visitDate", issue: dateIssue }]);
        }
      }
      track("visitDate", mergedDate);
      track("visitorType", mergedType);
      track("visitorCount", mergedCount);
      if (input.guideRequested !== undefined) {
        track("guideRequested", input.guideRequested);
      }
      // Total recomputed from the booking's OWN price snapshot.
      const nextTotal = computeTotalAmount(
        row.unitPrice,
        mergedCount,
        patch.guideRequested ?? row.guideRequested,
        row.guideFee,
      );
      track("totalAmount", nextTotal);
    }

    if (Object.keys(patch).length === 0) {
      return toVisitBookingView(row);
    }

    await db.update(visitBookings).set(patch).where(eq(visitBookings.id, id));
    const [updated] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);

    // The public token download must never show stale visit facts.
    const pdfRelevant = ["visitDate", "visitorCount", "guideRequested", "totalAmount"].some(
      (field) => field in changes,
    );
    if (pdfRelevant && updated.bookingStatus !== "VOIDED") {
      try {
        await regenerateStoredPdf(updated);
      } catch (err) {
        deps.logger.error(
          { err, bookingId: id },
          "visit token PDF regeneration failed after edit",
        );
      }
    }

    await writeAudit(db, {
      actorId: actor.userId,
      actorType: "ADMIN",
      actorEmail: actor.email,
      action: AUDIT_ACTIONS.visitsUpdate,
      resourceType: "visit_booking",
      resourceId: id,
      result: "SUCCESS",
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      metadata: {
        bookingCode: row.bookingCode,
        changes,
        ...(input.allowDateOverride ? { dateOverride: true } : {}),
      },
    });
    const fresh = await getAdminBooking(id);
    return fresh!;
  }

  /**
   * Delete = VOID (soft delete). Only an UNPAID booking that has not
   * been checked in can be voided (a cancelled one too — it is already
   * dead weight in the list). The row stays for audit; the token PDF
   * endpoint 404s and stats/list exclude it.
   */
  async function voidBooking(
    id: number,
    actor: VisitsActor,
    meta: RequestMeta,
  ): Promise<VisitBookingView> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    if (!row) throw AppError.notFound("Visit booking not found.");
    if (row.bookingStatus === "VOIDED") {
      throw AppError.conflict("This booking is already voided.");
    }
    if (row.paymentStatus !== "UNPAID") {
      throw AppError.conflict(
        `A ${row.paymentStatus} booking cannot be deleted. Only unpaid bookings can be voided.`,
      );
    }
    if (row.checkedInAt) {
      throw AppError.conflict("A checked-in booking cannot be deleted.");
    }
    await db
      .update(visitBookings)
      .set({ bookingStatus: "VOIDED" })
      .where(eq(visitBookings.id, id));
    await writeAudit(db, {
      actorId: actor.userId,
      actorType: "ADMIN",
      actorEmail: actor.email,
      action: AUDIT_ACTIONS.visitsVoid,
      resourceType: "visit_booking",
      resourceId: id,
      result: "SUCCESS",
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      metadata: {
        bookingCode: row.bookingCode,
        previousStatus: row.bookingStatus,
        visitDate: row.visitDate,
        visitorCount: row.visitorCount,
        totalAmount: row.totalAmount,
      },
    });
    const updated = await getAdminBooking(id);
    return updated!;
  }

  /** Re-send the visitor their token email with the CURRENT PDF. */
  async function resendToken(
    id: number,
    actor: VisitsActor,
    meta: RequestMeta,
  ): Promise<VisitBookingView> {
    const [row] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    if (!row) throw AppError.notFound("Visit booking not found.");
    if (row.bookingStatus === "VOIDED" || row.bookingStatus === "CANCELLED") {
      throw AppError.conflict(
        `The token for a ${row.bookingStatus.toLowerCase()} booking cannot be resent.`,
      );
    }
    if (!row.email) {
      throw AppError.validation(
        [{ field: "email", issue: "This booking has no email address" }],
        "This booking has no email address to send the token to.",
      );
    }
    // Make sure the attachment is the current-state PDF.
    await regenerateStoredPdf(row);
    const [fresh] = await db
      .select()
      .from(visitBookings)
      .where(eq(visitBookings.id, id))
      .limit(1);
    const ticketing = await getTicketingConfig(db);
    const visitorMail = buildVisitorEmail(ticketing, fresh);
    await enqueueEmail(db, {
      type: "VISIT_BOOKING",
      recipientEmail: fresh.email!,
      subject: visitorMail.subject,
      text: visitorMail.text,
      html: visitorMail.html,
      attachmentStorageName: fresh.pdfStorageName,
      relatedType: "visit_booking",
      relatedId: fresh.id,
    });
    drainOutboxSoon({ db, config });
    await writeAudit(db, {
      actorId: actor.userId,
      actorType: "ADMIN",
      actorEmail: actor.email,
      action: AUDIT_ACTIONS.visitsResendToken,
      resourceType: "visit_booking",
      resourceId: id,
      result: "SUCCESS",
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      metadata: { bookingCode: row.bookingCode, recipientEmail: fresh.email },
    });
    return toVisitBookingView(fresh);
  }

  /** Rate limit for the public PDF download (code is the credential). */
  async function enforcePdfLimit(ipAddress: string | null): Promise<void> {
    await enforceLimit("visits:pdf", ipAddress ?? "unknown", 30, ONE_HOUR_SECONDS);
  }

  return {
    createBooking,
    getPublicVisitPdf,
    getAdminVisitPdf,
    listAdminBookings,
    getAdminBooking,
    adminAction,
    getStats,
    createAdminBooking,
    updateBooking,
    voidBooking,
    resendToken,
    enforcePdfLimit,
  };
}

export type VisitsService = ReturnType<typeof createVisitsService>;

function affectedRowsOf(result: unknown): number {
  const header = (result as [{ affectedRows?: unknown }] | null)?.[0];
  return typeof header?.affectedRows === "number" ? header.affectedRows : 0;
}

function isDuplicateCodeError(err: unknown): boolean {
  const e = err as { code?: unknown; errno?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (e.code === "ER_DUP_ENTRY" || e.errno === 1062) return true;
  return (
    typeof e.message === "string" &&
    e.message.includes("uq_visit_bookings_code")
  );
}

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------

function bookingFacts(row: VisitBookingRow): Array<[string, string]> {
  return [
    ["Booking code", row.bookingCode],
    ["Visit date", row.visitDate],
    ["Visitor", row.fullName],
    [
      "Party",
      row.visitorType === "GROUP" ? `Group of ${row.visitorCount}` : "Individual",
    ],
    ["Guide", row.guideRequested ? "Yes" : "No"],
    ["Total", `Rs. ${row.totalAmount}`],
    [
      "Payment",
      row.paymentStatus === "PAID"
        ? "Paid"
        : row.paymentStatus === "WAIVED"
          ? "No charge (waived)"
          : "Unpaid — pay at the museum",
    ],
  ];
}

function buildVisitorEmail(
  ticketing: TicketingConfig,
  row: VisitBookingRow,
): { subject: string; text: string; html: string } {
  const facts = bookingFacts(row);
  const text = [
    `Thank you — your museum visit is booked.`,
    ``,
    ...facts.map(([k, v]) => `${k}: ${v}`),
    ``,
    `Your visit token is attached as a PDF. Please show it at the entrance, printed or on your phone.`,
    ``,
    `${ticketing.museumName}`,
    ticketing.museumAddress,
    ...(ticketing.openingHours ? [`Open: ${ticketing.openingHours}`] : []),
  ].join("\n");
  const html = [
    `<h2 style="font-family: Georgia, serif; color: #173A1B;">Your museum visit is booked</h2>`,
    ...facts.map(
      ([k, v]) => `<p><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}</p>`,
    ),
    `<p>Your visit token is attached as a PDF. Please show it at the entrance, printed or on your phone.</p>`,
    `<hr>`,
    `<p style="color: #666; font-size: 12px;">${escapeHtml(ticketing.museumName)} — ${escapeHtml(ticketing.museumAddress)}</p>`,
  ].join("\n");
  return {
    subject: `Your museum visit token: ${row.bookingCode}`,
    text,
    html,
  };
}

function buildAdminEmail(
  ticketing: TicketingConfig,
  row: VisitBookingRow,
): { subject: string; text: string; html: string } {
  const facts: Array<[string, string]> = [
    ...bookingFacts(row),
    ...(row.email ? [["Email", row.email] as [string, string]] : []),
    ["Phone", row.phone],
    ...(row.notes ? [["Notes", row.notes] as [string, string]] : []),
  ];
  const text = [
    `A new Plan Visit booking was made on the website.`,
    ``,
    ...facts.map(([k, v]) => `${k}: ${v}`),
  ].join("\n");
  const html = [
    `<h2 style="font-family: Georgia, serif; color: #173A1B;">New visit booking</h2>`,
    ...facts.map(
      ([k, v]) => `<p><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}</p>`,
    ),
  ].join("\n");
  return {
    subject: `New visit booking ${row.bookingCode}: ${row.visitDate}`,
    text,
    html,
  };
}
