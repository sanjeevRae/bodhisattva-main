/**
 * Plan Visit integration suite (migration 0028). Runs the REAL app
 * against a REAL MariaDB (`bodhisattva_test_visits`) with the REAL
 * seed (ticket.* defaults: Rs 200/person, guide fee 0, bookings on)
 * and the REAL local mail sink (127.0.0.1:1025, files in /tmp/mailbox).
 *
 * Covers: the booking happy path (201, server-side price snapshot,
 * booking row + both outbox rows, token PDF endpoint bytes, visitor
 * mail delivered with the code); Monday / past-date / >90-day
 * rejections; group bounds; the double-submit guard; the price
 * snapshot surviving a later settings change; admin list + actions
 * (mark-paid, atomic check-in — the second check-in conflicts,
 * cancel rules); permission gating (CUSTOMER 403); and the scoped
 * settings split (an ADMIN — visits.settings.manage, no
 * settings.manage — writes ticket.* keys, is refused a global key,
 * and is refused an invalid ticket value).
 *
 * Dates are computed relative to TODAY in Asia/Kathmandu at runtime
 * so the suite is stable on any run date. Every test uses a distinct
 * X-Forwarded-For IP and unique emails/phones so the rate limits and
 * the double-submit guard never leak across tests (the rate-limit test
 * deliberately reuses one IP internally). Guarded by
 * INTEGRATION_DB=1 like the other suites.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authenticator } from "otplib";
import pino from "pino";
import request, { type Agent } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { createDatabase, type DatabaseHandle } from "../src/database/client.js";
import { hashPassword } from "../src/utils/password.js";
import { testEnv } from "./helpers.js";

const RUN = process.env.INTEGRATION_DB === "1";
const serverDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const UPLOADS = "/tmp/visits-test-uploads";
const MAILBOX = "/tmp/mailbox";
const DB_NAME = "bodhisattva_test_visits";
const DB_URL = `mysql://bodhisattva:bodhisattva_dev_pw@127.0.0.1:3306/${DB_NAME}`;
const runId = Date.now().toString(36);
const ADMIN_EMAIL = `visits-admin-${runId}@example.com`;
const CUST_EMAIL = `visits-cust-${runId}@example.com`;
const USER_PASS = "visits-user-pass-123";

// ---- Kathmandu-relative date helpers -------------------------------------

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

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${date.getUTCFullYear()}-${mm}-${dd}`;
}

function weekday(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** A bookable date: `offset` days out, nudged off a Monday. */
function bookableDate(offset: number): string {
  let date = addDays(kathmanduToday(), offset);
  while (weekday(date) === 1) date = addDays(date, 1);
  return date;
}

/** The next Monday at least `offset` days out. */
function nextMonday(offset: number): string {
  let date = addDays(kathmanduToday(), offset);
  while (weekday(date) !== 1) date = addDays(date, 1);
  return date;
}

function decodeQuotedPrintable(text: string): string {
  return text
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
}

function mailboxTexts(): string[] {
  try {
    return readdirSync(MAILBOX)
      .filter((f) => f.endsWith(".eml"))
      .sort()
      .map((f) => decodeQuotedPrintable(readFileSync(path.join(MAILBOX, f), "utf8")));
  } catch {
    return [];
  }
}

async function waitForMail(
  predicate: (text: string) => boolean,
  timeoutMs = 20000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = mailboxTexts().find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("timed out waiting for expected mail in /tmp/mailbox");
}

describe.runIf(RUN)("plan visit bookings (integration)", () => {
  let config: AppConfig;
  let handle: DatabaseHandle;
  let app: ReturnType<typeof createApp>;
  let ipCounter = 40;
  let seq = 0;
  let admin: { agent: Agent; csrf: string };
  let customer: { agent: Agent; csrf: string };

  const pool = () => handle.pool;
  const nextIp = () => `203.0.113.${ipCounter++}`;

  function payload(overrides: Record<string, unknown> = {}) {
    seq += 1;
    return {
      visitDate: bookableDate(7),
      visitorType: "GROUP",
      visitorCount: 4,
      fullName: "Asha Sharma",
      email: `visitor-${runId}-${seq}@example.com`,
      phone: `98123456${String(seq).padStart(2, "0")}`,
      guideRequested: false,
      ...overrides,
    };
  }

  function postVisit(body: unknown, ip = nextIp()) {
    return request(app)
      .post("/api/visits")
      .set("X-Forwarded-For", ip)
      .send(body as Record<string, unknown>);
  }

  async function insertUser(email: string, roleCode: string): Promise<void> {
    const hash = await hashPassword(USER_PASS);
    const [res] = await pool().query(
      "INSERT INTO users (full_name, email, email_normalized, phone, password_hash, email_verified_at, status) VALUES (?, ?, ?, '+9779812345678', ?, NOW(), 'ACTIVE')",
      [email, email, email.toLowerCase(), hash],
    );
    const userId = (res as { insertId: number }).insertId;
    await pool().query(
      "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?",
      [userId, roleCode],
    );
    if (roleCode !== "CUSTOMER") {
      await pool().query(
        "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = 'CUSTOMER'",
        [userId],
      );
    }
  }

  async function enrolAgent(email: string): Promise<{ agent: Agent; csrf: string }> {
    const agent = request.agent(app);
    const login = await agent.post("/api/auth/login").send({ email, password: USER_PASS });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const csrf = login.body.csrfToken as string;
    if (login.body.authLevel === "full") return { agent, csrf };
    const enrol = await agent
      .post("/api/auth/mfa/enrol")
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(enrol.status, JSON.stringify(enrol.body)).toBe(200);
    const confirm = await agent
      .post("/api/auth/mfa/confirm")
      .set("X-CSRF-Token", csrf)
      .send({ code: authenticator.generate(enrol.body.secret as string) });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
    return { agent, csrf };
  }

  async function bookingRows() {
    const [rows] = await pool().query(
      "SELECT id, booking_code, visit_date, visitor_count, unit_price, guide_fee, total_amount, booking_status, payment_status, checked_in_at FROM visit_bookings ORDER BY id",
    );
    return rows as Array<Record<string, unknown>>;
  }

  beforeAll(async () => {
    rmSync(UPLOADS, { recursive: true, force: true });
    mkdirSync(UPLOADS, { recursive: true });
    const env = testEnv({
      NODE_ENV: "test",
      DB_HOST: process.env.DB_HOST ?? "127.0.0.1",
      DB_PORT: process.env.DB_PORT ?? "3306",
      DB_NAME,
      DB_USER: process.env.DB_USER,
      DB_PASSWORD: process.env.DB_PASSWORD,
      DATABASE_URL: DB_URL,
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: "1025",
      APP_URL: "http://localhost:5173",
      UPLOAD_DIRECTORY: UPLOADS,
    });
    config = loadConfig(env);
    handle = createDatabase(config);
    await handle.ping();
    execFileSync("npx", ["tsx", "src/database/migrate.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: "utf8",
    });
    const p = handle.pool;
    const wipeTables = [
      "visit_bookings",
      "contact_submissions",
      "news_preview_tokens", "news_attachments", "news_article_tags", "news_tags",
      "credit_notes", "invoices", "email_outbox",
      "invoice_template_versions", "invoice_templates",
      "inventory_movements", "order_status_history", "order_items",
      "orders", "cart_items", "carts", "customer_addresses",
      "invoice_sequences", "product_images", "product_variants",
      "products", "product_categories", "gallery_items", "exhibitions",
      "collections", "news_articles", "news_categories",
      "foundation_programs", "testimonials", "page_sections",
      "page_revisions", "pages", "menu_items", "menus", "site_settings",
      "media_assets", "media_folders", "user_roles", "user_sessions",
      "email_verification_codes", "password_reset_tokens", "invitations",
      "mfa_recovery_codes", "mfa_credentials", "audit_logs",
      "rate_limits", "users",
    ];
    await p.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of wipeTables) {
      await p.query(`DELETE FROM \`${table}\``);
    }
    await p.query("SET FOREIGN_KEY_CHECKS = 1");
    execFileSync("npx", ["tsx", "src/database/seed.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: "utf8",
    });
    app = createApp({ config, database: handle, logger: pino({ level: "silent" }) });
    await insertUser(ADMIN_EMAIL, "ADMIN");
    await insertUser(CUST_EMAIL, "CUSTOMER");
    admin = await enrolAgent(ADMIN_EMAIL);
    customer = await enrolAgent(CUST_EMAIL);
  }, 240000);

  afterAll(async () => {
    await handle.close();
  });

  it("migration 0028 state: visit_bookings exists and the seed granted ADMIN the visits permissions", async () => {
    const [rows] = await pool().query(
      `SELECT p.code FROM role_permissions rp
       JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
       WHERE r.code = 'ADMIN' AND p.code LIKE 'visits%' ORDER BY p.code`,
    );
    expect((rows as { code: string }[]).map((r) => r.code)).toEqual([
      "visits.manage",
      "visits.read",
      "visits.settings.manage",
    ]);
    const [setting] = await pool().query(
      "SELECT setting_value FROM site_settings WHERE setting_key = 'ticket.price_per_person'",
    );
    expect((setting as { setting_value: string }[])[0].setting_value).toBe('"200"');
  });

  it("happy path: 201 with server-side price snapshot, outbox rows, PDF bytes and delivered mail", async () => {
    const body = payload({ guideRequested: true });
    const res = await postVisit(body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const booking = res.body.data.booking;
    expect(booking.bookingCode).toMatch(/^PNM-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/);
    // Seeded price Rs 200 × 4 people; seeded guide fee is 0.
    expect(booking.unitPrice).toBe("200.00");
    expect(booking.guideFee).toBe("0.00");
    expect(booking.totalAmount).toBe("800.00");
    expect(booking.paymentStatus).toBe("UNPAID");
    expect(booking.bookingStatus).toBe("CONFIRMED");
    expect(res.body.data.created).toBe(true);

    const rows = await bookingRows();
    const row = rows.find((r) => r.booking_code === booking.bookingCode);
    expect(row).toBeTruthy();
    expect(String(row!.total_amount)).toBe("800.00");

    const [outbox] = await pool().query(
      "SELECT type, recipient_email, attachment_storage_name, related_type FROM email_outbox WHERE related_id = ? ORDER BY id",
      [row!.id],
    );
    const outboxRows = outbox as Array<Record<string, unknown>>;
    expect(outboxRows).toHaveLength(2);
    expect(outboxRows[0]).toMatchObject({
      type: "VISIT_BOOKING",
      recipient_email: body.email,
      related_type: "visit_booking",
    });
    expect(outboxRows[0].attachment_storage_name).toBeTruthy();
    expect(outboxRows[1]).toMatchObject({
      type: "VISIT_BOOKING_ADMIN",
      recipient_email: "info@bodhisattvainternational.com",
    });

    // The token PDF downloads with the code as the only credential.
    const pdfRes = await request(app)
      .get(`/api/visits/${booking.bookingCode}/pdf`)
      .set("X-Forwarded-For", nextIp())
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(pdfRes.status).toBe(200);
    expect((pdfRes.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");

    const unknown = await request(app)
      .get("/api/visits/PNM-0000-0000-0000/pdf")
      .set("X-Forwarded-For", nextIp());
    expect(unknown.status).toBe(404);

    // The visitor email actually left through the mail sink, with
    // the token PDF attached.
    const mail = await waitForMail((text) => text.includes(booking.bookingCode));
    expect(mail).toContain("Your museum visit token");
    expect(mail).toContain("application/pdf");
    expect(mail).toContain(`${booking.bookingCode}.pdf`);
  });

  it("rejects a Monday, a past date and a date beyond 90 days", async () => {
    const monday = await postVisit(payload({ visitDate: nextMonday(3) }));
    expect(monday.status).toBe(400);
    expect(JSON.stringify(monday.body)).toMatch(/Monday/);

    const past = await postVisit(payload({ visitDate: addDays(kathmanduToday(), -1) }));
    expect(past.status).toBe(400);
    expect(JSON.stringify(past.body)).toMatch(/past/);

    const far = await postVisit(payload({ visitDate: bookableDate(120) }));
    expect(far.status).toBe(400);
    expect(JSON.stringify(far.body)).toMatch(/90 days/);
  });

  it("rejects out-of-shape parties (group of 1, group of 51, individual of 2)", async () => {
    for (const overrides of [
      { visitorType: "GROUP", visitorCount: 1 },
      { visitorType: "GROUP", visitorCount: 51 },
      { visitorType: "INDIVIDUAL", visitorCount: 2 },
    ]) {
      const res = await postVisit(payload(overrides));
      expect(res.status, JSON.stringify(overrides)).toBe(400);
    }
  });

  it("double-submit guard: an identical repeat returns the same booking", async () => {
    const body = payload();
    const first = await postVisit(body);
    expect(first.status).toBe(201);
    const second = await postVisit(body);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data.created).toBe(false);
    expect(second.body.data.booking.bookingCode).toBe(first.body.data.booking.bookingCode);
    const rows = await bookingRows();
    expect(rows.filter((r) => r.booking_code === first.body.data.booking.bookingCode)).toHaveLength(1);
  });

  it("rate limits: 10 bookings per IP per 10 minutes pass, the 11th is refused", async () => {
    // The visits module has its own limits (10 / 10 min per IP, 60 / hour
    // per IP, 20 / hour per email) — NOT the contact form's 3-per-window
    // cap, which real visitors hit while testing the booking form.
    const ip = nextIp();
    for (let i = 0; i < 10; i++) {
      const res = await postVisit(payload(), ip);
      expect(res.status, `booking ${i + 1}: ${JSON.stringify(res.body)}`).toBe(201);
    }
    const eleventh = await postVisit(payload(), ip);
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.error.code).toBe("RATE_LIMITED");
    // The limit is per IP: a different IP still books.
    const otherIp = await postVisit(payload());
    expect(otherIp.status).toBe(201);
  }, 120000);

  it("price snapshot: a later settings change does not alter an existing booking", async () => {
    const before = await postVisit(payload());
    expect(before.body.data.booking.unitPrice).toBe("200.00");

    const put = await admin.agent
      .put("/api/admin/settings")
      .set("X-CSRF-Token", admin.csrf)
      .send({ settings: [{ key: "ticket.price_per_person", value: "350" }] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    try {
      const after = await postVisit(payload());
      expect(after.body.data.booking.unitPrice).toBe("350.00");
      expect(after.body.data.booking.totalAmount).toBe("1400.00");
      const rows = await bookingRows();
      const old = rows.find((r) => r.booking_code === before.body.data.booking.bookingCode);
      expect(String(old!.unit_price)).toBe("200.00");
      expect(String(old!.total_amount)).toBe("800.00");
    } finally {
      const reset = await admin.agent
        .put("/api/admin/settings")
        .set("X-CSRF-Token", admin.csrf)
        .send({ settings: [{ key: "ticket.price_per_person", value: "200" }] });
      expect(reset.status).toBe(200);
    }
  });

  it("admin actions: mark-paid, atomic check-in, cancel rules", async () => {
    const created = await postVisit(payload());
    const id = created.body.data.booking.id as number;
    const code = created.body.data.booking.bookingCode as string;

    const list = await admin.agent
      .get(`/api/admin/visits?search=${encodeURIComponent(code)}`)
      .set("X-CSRF-Token", admin.csrf);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].bookingCode).toBe(code);

    const paid = await admin.agent
      .post(`/api/admin/visits/${id}/mark-paid`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data.paymentStatus).toBe("PAID");

    const checkedIn = await admin.agent
      .post(`/api/admin/visits/${id}/check-in`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(checkedIn.status, JSON.stringify(checkedIn.body)).toBe(200);
    expect(checkedIn.body.data.checkedInAt).toBeTruthy();

    const secondCheckIn = await admin.agent
      .post(`/api/admin/visits/${id}/check-in`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(secondCheckIn.status).toBe(409);

    const cancelCheckedIn = await admin.agent
      .post(`/api/admin/visits/${id}/cancel`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(cancelCheckedIn.status).toBe(409);

    // A fresh booking cancels cleanly, and a cancelled one stays put.
    const other = await postVisit(payload());
    const otherId = other.body.data.booking.id as number;
    const cancelled = await admin.agent
      .post(`/api/admin/visits/${otherId}/cancel`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.bookingStatus).toBe("CANCELLED");
    const cancelAgain = await admin.agent
      .post(`/api/admin/visits/${otherId}/cancel`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(cancelAgain.status).toBe(409);

    // The admin token PDF re-renders with the PAID line.
    const pdfRes = await admin.agent
      .get(`/api/admin/visits/${id}/pdf`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(pdfRes.status).toBe(200);
    expect((pdfRes.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("permission gating: a CUSTOMER cannot read or act on bookings", async () => {
    const list = await customer.agent.get("/api/admin/visits");
    expect(list.status).toBe(403);
    const rows = await bookingRows();
    const action = await customer.agent
      .post(`/api/admin/visits/${rows[0].id}/mark-paid`)
      .set("X-CSRF-Token", customer.csrf)
      .send({});
    expect(action.status).toBe(403);
  });

  it("scoped settings: ADMIN writes ticket.* keys only; invalid values are refused", async () => {
    const scoped = await admin.agent.get("/api/admin/settings");
    expect(scoped.status).toBe(200);
    const keys = (scoped.body.items as Array<{ key: string }>).map((i) => i.key);
    expect(keys).toContain("ticket.price_per_person");
    expect(keys).not.toContain("site_name");

    const foreign = await admin.agent
      .put("/api/admin/settings")
      .set("X-CSRF-Token", admin.csrf)
      .send({ settings: [{ key: "site_name", value: "Nope" }] });
    expect(foreign.status).toBe(403);

    const invalid = await admin.agent
      .put("/api/admin/settings")
      .set("X-CSRF-Token", admin.csrf)
      .send({ settings: [{ key: "ticket.guide_fee", value: "Rs 500" }] });
    expect(invalid.status).toBe(400);

    const whatsapp = await admin.agent
      .put("/api/admin/settings")
      .set("X-CSRF-Token", admin.csrf)
      .send({ settings: [{ key: "ticket.contact_whatsapp", value: "+977 9818882876" }] });
    expect(whatsapp.status, JSON.stringify(whatsapp.body)).toBe(200);
    const [stored] = await pool().query(
      "SELECT setting_value FROM site_settings WHERE setting_key = 'ticket.contact_whatsapp'",
    );
    // Stored normalized to bare digits for the wa.me link form.
    expect((stored as { setting_value: string }[])[0].setting_value).toBe('"9779818882876"');
  });

  it("bookings can be switched off from settings", async () => {
    const off = await admin.agent
      .put("/api/admin/settings")
      .set("X-CSRF-Token", admin.csrf)
      .send({ settings: [{ key: "ticket.bookings_enabled", value: false }] });
    expect(off.status).toBe(200);
    try {
      const res = await postVisit(payload());
      expect(res.status).toBe(503);
    } finally {
      const on = await admin.agent
        .put("/api/admin/settings")
        .set("X-CSRF-Token", admin.csrf)
        .send({ settings: [{ key: "ticket.bookings_enabled", value: true }] });
      expect(on.status).toBe(200);
    }
  });

  // ---------------------------------------------------------------------
  // Ticketing admin delta (migration 0029): stats, desk create, edit,
  // void, resend.
  // ---------------------------------------------------------------------

  function deskPayload(overrides: Record<string, unknown> = {}) {
    seq += 1;
    return {
      visitDate: bookableDate(9),
      visitorType: "GROUP",
      visitorCount: 3,
      fullName: "Desk Visitor",
      email: `desk-${runId}-${seq}@example.com`,
      phone: `98123457${String(seq).padStart(2, "0")}`,
      guideRequested: false,
      ...overrides,
    };
  }

  function deskCreate(body: unknown) {
    return admin.agent
      .post("/api/admin/visits")
      .set("X-CSRF-Token", admin.csrf)
      .send(body as Record<string, unknown>);
  }

  function deskPatch(id: number, body: unknown) {
    return admin.agent
      .patch(`/api/admin/visits/${id}`)
      .set("X-CSRF-Token", admin.csrf)
      .send(body as Record<string, unknown>);
  }

  async function getStats() {
    const res = await admin.agent.get("/api/admin/visits/stats");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as {
      today: string;
      expectedToday: { bookings: number; people: number };
      checkedInToday: { bookings: number; people: number };
      unpaidToday: { bookings: number; people: number; amount: string };
      next7Days: { bookings: number; people: number };
      allTime: { bookings: number; people: number };
    };
  }

  async function publicPdf(code: string): Promise<{ status: number; body: Buffer }> {
    const res = await request(app)
      .get(`/api/visits/${code}/pdf`)
      .set("X-Forwarded-For", nextIp())
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    return { status: res.status, body: res.body as Buffer };
  }

  it("stats: deltas over directly seeded bookings; voided excluded everywhere", async () => {
    const before = await getStats();
    const today = kathmanduToday();
    const seedRows: Array<[string, string, string, string, number, string, string | null]> = [
      // code, visit_date, booking_status, payment_status, count, total, checked_in_at
      ["TEST-STAT-01", today, "CONFIRMED", "UNPAID", 3, "600.00", null],
      ["TEST-STAT-02", today, "CONFIRMED", "PAID", 2, "400.00", "2026-01-01 00:00:00"],
      ["TEST-STAT-03", today, "CANCELLED", "UNPAID", 5, "1000.00", null],
      ["TEST-STAT-04", addDays(today, 3), "CONFIRMED", "UNPAID", 4, "800.00", null],
      ["TEST-STAT-05", addDays(today, 10), "CONFIRMED", "UNPAID", 7, "1400.00", null],
      ["TEST-STAT-06", today, "VOIDED", "UNPAID", 9, "1800.00", null],
      ["TEST-STAT-07", addDays(today, 30), "CONFIRMED", "UNPAID", 1, "200.00", null],
    ];
    for (const [code, date, bStatus, pStatus, count, total, checkedIn] of seedRows) {
      await pool().query(
        `INSERT INTO visit_bookings
           (booking_code, visit_date, visitor_type, visitor_count, full_name, email, phone,
            guide_requested, unit_price, guide_fee, total_amount, booking_status, payment_status, checked_in_at)
         VALUES (?, ?, 'GROUP', ?, 'Stats Seed', ?, '9812345678', 0, '200.00', '0.00', ?, ?, ?, ?)`,
        [code, date, count, `${code.toLowerCase()}@example.com`, total, bStatus, pStatus, checkedIn],
      );
    }
    const after = await getStats();
    expect(after.today).toBe(today);
    // Today: A(3) + B(2) confirmed; C cancelled and F voided excluded.
    expect(after.expectedToday.people - before.expectedToday.people).toBe(5);
    expect(after.expectedToday.bookings - before.expectedToday.bookings).toBe(2);
    expect(after.checkedInToday.people - before.checkedInToday.people).toBe(2);
    expect(after.unpaidToday.people - before.unpaidToday.people).toBe(3);
    expect(
      parseFloat(after.unpaidToday.amount) - parseFloat(before.unpaidToday.amount),
    ).toBeCloseTo(600, 2);
    // Next 7 days: only D (+3 days). E (+10) and G (+30) are outside.
    expect(after.next7Days.people - before.next7Days.people).toBe(4);
    expect(after.next7Days.bookings - before.next7Days.bookings).toBe(1);
    // All-time bookings counts every non-voided row (incl. cancelled C):
    // +6. All-time people sums CONFIRMED only: 3+2+4+7+1 = +17.
    expect(after.allTime.bookings - before.allTime.bookings).toBe(6);
    expect(after.allTime.people - before.allTime.people).toBe(17);

    // The list meta carries the people total for the filtered set.
    const list = await admin.agent.get("/api/admin/visits?search=TEST-STAT-01");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.meta.totalPeople).toBe(3);
  });

  it("admin create: snapshot from settings, PAID at creation, visitor email only, created_by set", async () => {
    const [adminRow] = await pool().query("SELECT id FROM users WHERE email = ?", [ADMIN_EMAIL]);
    const adminId = (adminRow as { id: number }[])[0].id;

    const res = await deskCreate(deskPayload({ paymentStatus: "PAID" }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const booking = res.body.data.booking;
    expect(booking.unitPrice).toBe("200.00");
    expect(booking.totalAmount).toBe("600.00");
    expect(booking.paymentStatus).toBe("PAID");
    expect(booking.createdBy).toBe(adminId);

    const [dbRow] = await pool().query(
      "SELECT created_by FROM visit_bookings WHERE id = ?",
      [booking.id],
    );
    expect((dbRow as { created_by: number }[])[0].created_by).toBe(adminId);

    // Exactly ONE outbox row: the visitor token. No admin notification.
    const [outbox] = await pool().query(
      "SELECT type, recipient_email FROM email_outbox WHERE related_id = ? ORDER BY id",
      [booking.id],
    );
    const outboxRows = outbox as Array<Record<string, unknown>>;
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]).toMatchObject({ type: "VISIT_BOOKING" });

    // No email address: booking still created, nothing enqueued.
    const noEmailBody = deskPayload();
    delete (noEmailBody as Record<string, unknown>).email;
    const noEmail = await deskCreate(noEmailBody);
    expect(noEmail.status, JSON.stringify(noEmail.body)).toBe(201);
    expect(noEmail.body.data.booking.email).toBeNull();
    const [none] = await pool().query(
      "SELECT COUNT(*) AS n FROM email_outbox WHERE related_id = ?",
      [noEmail.body.data.booking.id],
    );
    expect((none as { n: number }[])[0].n).toBe(0);

    // sendEmail explicitly off: no visitor email either.
    const silent = await deskCreate(deskPayload({ sendEmail: false }));
    expect(silent.status).toBe(201);
    const [silentRows] = await pool().query(
      "SELECT COUNT(*) AS n FROM email_outbox WHERE related_id = ?",
      [silent.body.data.booking.id],
    );
    expect((silentRows as { n: number }[])[0].n).toBe(0);
  });

  it("admin create: a Monday is rejected without the override and accepted with it (audited)", async () => {
    const monday = nextMonday(10);
    const refused = await deskCreate(deskPayload({ visitDate: monday }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(JSON.stringify(refused.body)).toMatch(/Monday/);

    const past = await deskCreate(deskPayload({ visitDate: addDays(kathmanduToday(), -2) }));
    expect(past.status).toBe(400);

    const accepted = await deskCreate(
      deskPayload({ visitDate: monday, allowDateOverride: true }),
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(accepted.body.data.booking.visitDate).toBe(monday);

    const [audit] = await pool().query(
      "SELECT metadata FROM audit_logs WHERE action = 'visits.create' AND target_id = ?",
      [accepted.body.data.booking.id],
    );
    const auditRows = audit as { metadata: unknown }[];
    expect(auditRows).toHaveLength(1);
    expect(JSON.stringify(auditRows[0].metadata)).toContain('"dateOverride":true');
  });

  it("edit: totals recompute from the booking's OWN snapshot after settings change", async () => {
    const put = (key: string, value: string) =>
      admin.agent
        .put("/api/admin/settings")
        .set("X-CSRF-Token", admin.csrf)
        .send({ settings: [{ key, value }] });
    expect((await put("ticket.guide_fee", "100")).status).toBe(200);
    try {
      // Booked with guide fee 100 in force (snapshot), guide OFF.
      const created = await postVisit(payload({ guideRequested: false }));
      expect(created.status).toBe(201);
      const id = created.body.data.booking.id as number;
      expect(created.body.data.booking.totalAmount).toBe("800.00");

      expect((await put("ticket.price_per_person", "350")).status).toBe(200);
      try {
        // Switching the guide ON charges the SNAPSHOT fee (100), and
        // the per-person price stays the snapshot 200 — not 350.
        const guided = await deskPatch(id, { guideRequested: true });
        expect(guided.status, JSON.stringify(guided.body)).toBe(200);
        expect(guided.body.data.unitPrice).toBe("200.00");
        expect(guided.body.data.totalAmount).toBe("900.00");
        const smaller = await deskPatch(id, { visitorCount: 2 });
        expect(smaller.status).toBe(200);
        expect(smaller.body.data.totalAmount).toBe("500.00");
      } finally {
        expect((await put("ticket.price_per_person", "200")).status).toBe(200);
      }
    } finally {
      expect((await put("ticket.guide_fee", "0")).status).toBe(200);
    }
  });

  it("edit: visit fields are locked on a PAID booking; contact fields still save", async () => {
    const created = await deskCreate(deskPayload({ paymentStatus: "PAID" }));
    const id = created.body.data.booking.id as number;

    const dateChange = await deskPatch(id, { visitDate: bookableDate(12) });
    expect(dateChange.status, JSON.stringify(dateChange.body)).toBe(409);
    expect(JSON.stringify(dateChange.body)).toMatch(/locked/);
    const countChange = await deskPatch(id, { visitorCount: 5 });
    expect(countChange.status).toBe(409);

    const contact = await deskPatch(id, {
      fullName: "Corrected Name",
      notes: "Called to confirm",
    });
    expect(contact.status, JSON.stringify(contact.body)).toBe(200);
    expect(contact.body.data.fullName).toBe("Corrected Name");
    expect(contact.body.data.notes).toBe("Called to confirm");
  });

  it("edit: the stored token PDF is regenerated (public download reflects the edit)", async () => {
    const created = await postVisit(payload({ visitorCount: 4 }));
    const booking = created.body.data.booking;
    const id = booking.id as number;
    const code = booking.bookingCode as string;

    const [rowBefore] = await pool().query(
      "SELECT pdf_storage_name FROM visit_bookings WHERE id = ?",
      [id],
    );
    const nameBefore = (rowBefore as { pdf_storage_name: string }[])[0].pdf_storage_name;
    const pdfBefore = await publicPdf(code);
    expect(pdfBefore.status).toBe(200);

    const edited = await deskPatch(id, { visitorCount: 2 });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data.totalAmount).toBe("400.00");

    const [rowAfter] = await pool().query(
      "SELECT pdf_storage_name FROM visit_bookings WHERE id = ?",
      [id],
    );
    const nameAfter = (rowAfter as { pdf_storage_name: string }[])[0].pdf_storage_name;
    expect(nameAfter).not.toBe(nameBefore);

    const pdfAfter = await publicPdf(code);
    expect(pdfAfter.status).toBe(200);
    expect(pdfAfter.body.equals(pdfBefore.body)).toBe(false);
    // The download serves exactly the regenerated stored file.
    const stored = readFileSync(path.join(UPLOADS, "visits", nameAfter));
    expect(pdfAfter.body.equals(stored)).toBe(true);
  });

  it("void: eligibility, token 404 afterwards, hidden by default, visible when filtered", async () => {
    const created = await postVisit(payload());
    const booking = created.body.data.booking;
    const id = booking.id as number;
    const code = booking.bookingCode as string;

    const voided = await admin.agent
      .post(`/api/admin/visits/${id}/void`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(voided.body.data.bookingStatus).toBe("VOIDED");

    const pdf = await publicPdf(code);
    expect(pdf.status).toBe(404);

    const checkIn = await admin.agent
      .post(`/api/admin/visits/${id}/check-in`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(checkIn.status).toBe(409);

    const editVoided = await deskPatch(id, { fullName: "Nobody" });
    expect(editVoided.status).toBe(409);

    const voidAgain = await admin.agent
      .post(`/api/admin/visits/${id}/void`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(voidAgain.status).toBe(409);

    const defaultList = await admin.agent.get(
      `/api/admin/visits?search=${encodeURIComponent(code)}`,
    );
    expect(defaultList.body.data).toHaveLength(0);
    const voidedList = await admin.agent.get(
      `/api/admin/visits?search=${encodeURIComponent(code)}&bookingStatus=VOIDED`,
    );
    expect(voidedList.body.data).toHaveLength(1);
    expect(voidedList.body.data[0].bookingStatus).toBe("VOIDED");

    // A PAID booking cannot be voided.
    const paid = await deskCreate(deskPayload({ paymentStatus: "PAID" }));
    const voidPaid = await admin.agent
      .post(`/api/admin/visits/${paid.body.data.booking.id}/void`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(voidPaid.status).toBe(409);

    // A checked-in booking cannot be voided.
    const walkIn = await postVisit(payload());
    const walkInId = walkIn.body.data.booking.id as number;
    const checked = await admin.agent
      .post(`/api/admin/visits/${walkInId}/check-in`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(checked.status).toBe(200);
    const voidChecked = await admin.agent
      .post(`/api/admin/visits/${walkInId}/void`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(voidChecked.status).toBe(409);

    // A CANCELLED unpaid booking CAN be voided.
    const toCancel = await postVisit(payload());
    const cancelId = toCancel.body.data.booking.id as number;
    await admin.agent
      .post(`/api/admin/visits/${cancelId}/cancel`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    const voidCancelled = await admin.agent
      .post(`/api/admin/visits/${cancelId}/void`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(voidCancelled.status).toBe(200);
    expect(voidCancelled.body.data.bookingStatus).toBe("VOIDED");
  });

  it("resend-token: enqueues a second visitor email; rejected without an email or when cancelled", async () => {
    const created = await postVisit(payload());
    const id = created.body.data.booking.id as number;
    const countVisitorMails = async () => {
      const [rows] = await pool().query(
        "SELECT COUNT(*) AS n FROM email_outbox WHERE related_id = ? AND type = 'VISIT_BOOKING'",
        [id],
      );
      return (rows as { n: number }[])[0].n;
    };
    expect(await countVisitorMails()).toBe(1);
    const resent = await admin.agent
      .post(`/api/admin/visits/${id}/resend-token`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(resent.status, JSON.stringify(resent.body)).toBe(200);
    expect(await countVisitorMails()).toBe(2);

    const noEmailBody = deskPayload();
    delete (noEmailBody as Record<string, unknown>).email;
    const noEmail = await deskCreate(noEmailBody);
    const noEmailResend = await admin.agent
      .post(`/api/admin/visits/${noEmail.body.data.booking.id}/resend-token`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(noEmailResend.status).toBe(400);

    const other = await postVisit(payload());
    const otherId = other.body.data.booking.id as number;
    await admin.agent
      .post(`/api/admin/visits/${otherId}/cancel`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    const cancelledResend = await admin.agent
      .post(`/api/admin/visits/${otherId}/resend-token`)
      .set("X-CSRF-Token", admin.csrf)
      .send({});
    expect(cancelledResend.status).toBe(409);
  });

  it("permission gating: a CUSTOMER gets 403 on stats, create, update and void", async () => {
    const stats = await customer.agent.get("/api/admin/visits/stats");
    expect(stats.status).toBe(403);
    const create = await customer.agent
      .post("/api/admin/visits")
      .set("X-CSRF-Token", customer.csrf)
      .send(deskPayload());
    expect(create.status).toBe(403);
    const rows = await bookingRows();
    const update = await customer.agent
      .patch(`/api/admin/visits/${rows[0].id}`)
      .set("X-CSRF-Token", customer.csrf)
      .send({ fullName: "Nope" });
    expect(update.status).toBe(403);
    const voidAttempt = await customer.agent
      .post(`/api/admin/visits/${rows[0].id}/void`)
      .set("X-CSRF-Token", customer.csrf)
      .send({});
    expect(voidAttempt.status).toBe(403);
  });
});
