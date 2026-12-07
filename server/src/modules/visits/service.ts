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
import { and, count, desc, eq, gte, inArray, like, or, sql } from "drizzle-orm";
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
import type { CreateVisitBookingInput, VisitListQuery } from "./schemas.js";

const ONE_HOUR_SECONDS = 3600;
const HOURLY_IP_MAX = 10;
const HOURLY_EMAIL_MAX = 5;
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
  email: string;
  phone: string;
  guideRequested: boolean;
  unitPrice: string;
  guideFee: string;
  totalAmount: string;
  bookingStatus: string;
  paymentStatus: string;
  checkedInAt: string | null;
  checkedInBy: number | null;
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
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function snapshotOf(
  row: VisitBookingRow,
  ticketing: TicketingConfig,
  appUrl: string,
): VisitTokenSnapshot {
  return {
    bookingCode: row.bookingCode,
    fullName: row.fullName,
    email: row.email,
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

    // 2. Rate limits.
    const ip = meta.ipAddress ?? "unknown";
    const shortWindowSeconds = Math.max(
      1,
      Math.round(config.contact.rateLimitWindowMs / 1000),
    );
    await enforceLimit("visits:ip", ip, config.contact.rateLimitMax, shortWindowSeconds);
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

    // 6. Price snapshot (server-side only).
    const unitPrice = ticketing.pricePerPerson;
    const guideFee = input.guideRequested ? ticketing.guideFee : "0.00";
    const totalAmount = computeTotalAmount(
      unitPrice,
      input.visitorCount,
      input.guideRequested,
      ticketing.guideFee,
    );

    // 7. Insert + enqueue, retrying the code on a unique collision.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
      const code = generateBookingCode();
      const now = new Date();
      const draftRow: VisitBookingRow = {
        id: 0,
        bookingCode: code,
        visitDate: input.visitDate,
        visitorType: input.visitorType,
        visitorCount: input.visitorCount,
        fullName: input.fullName,
        email,
        phone,
        guideRequested: input.guideRequested,
        unitPrice,
        guideFee,
        totalAmount,
        bookingStatus: "CONFIRMED",
        paymentStatus: "UNPAID",
        checkedInAt: null,
        checkedInBy: null,
        notes: input.notes ? input.notes : null,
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
        const booking = await db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(visitBookings)
            .values({
              bookingCode: code,
              visitDate: input.visitDate,
              visitorType: input.visitorType,
              visitorCount: input.visitorCount,
              fullName: input.fullName,
              email,
              phone,
              guideRequested: input.guideRequested,
              unitPrice,
              guideFee,
              totalAmount,
              bookingStatus: "CONFIRMED",
              paymentStatus: "UNPAID",
              notes: input.notes ? input.notes : null,
              pdfStorageName: storageName,
            })
            .$returningId();
          const [row] = await tx
            .select()
            .from(visitBookings)
            .where(eq(visitBookings.id, inserted.id))
            .limit(1);

          const visitorMail = buildVisitorEmail(ticketing, row);
          await enqueueEmail(tx, {
            type: "VISIT_BOOKING",
            recipientEmail: row.email,
            subject: visitorMail.subject,
            text: visitorMail.text,
            html: visitorMail.html,
            attachmentStorageName: storageName,
            relatedType: "visit_booking",
            relatedId: row.id,
          });
          const adminMail = buildAdminEmail(ticketing, row);
          await enqueueEmail(tx, {
            type: "VISIT_BOOKING_ADMIN",
            recipientEmail: ticketing.notifyEmail,
            subject: adminMail.subject,
            text: adminMail.text,
            html: adminMail.html,
            relatedType: "visit_booking",
            relatedId: row.id,
          });
          return row;
        });
        drainOutboxSoon({ db, config });
        return { booking: toVisitBookingView(booking), created: true };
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

  /** Token PDF for the public download (the stored booking-time file). */
  async function getPublicVisitPdf(code: string): Promise<Buffer | null> {
    const row = await getBookingByCode(code);
    if (!row || !row.pdfStorageName) return null;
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
  ): Promise<{ items: VisitBookingView[]; total: number }> {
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
    }
    if (query.paymentStatus) {
      conditions.push(eq(visitBookings.paymentStatus, query.paymentStatus));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const [totalRow] = await db
      .select({ total: count() })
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
    ["Payment", "Unpaid — pay at the museum"],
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
    ["Email", row.email],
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
