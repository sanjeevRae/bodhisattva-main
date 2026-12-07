/**
 * Visit-token PDF (migration 0028) — the small downloadable token a
 * Plan Visit booking produces. Follows the invoice-pdf.ts patterns:
 * a pure renderer over a snapshot built from the booking row, PDF
 * metadata dates pinned to the booking time, uncompressed streams.
 *
 * The snapshot carries the booking's price fields AS STORED (they are
 * themselves snapshots of the ticket.* settings at booking time), so
 * re-rendering a token can never pick up a later price change. The
 * payment line is the one live field: it prints the booking's CURRENT
 * payment status, so an admin re-download after mark-paid says PAID.
 *
 * Files live at `<uploadDirectory>/visits/<yyyy>/<CODE>-<hash>.pdf` —
 * private storage, served only through the token/admin endpoints.
 * The hash covers every rendered field, so a state change (mark-paid)
 * yields a fresh file instead of serving stale bytes.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatMoney } from "@bodhisattva/shared/money";
import PDFDocument from "pdfkit";
import type { AppConfig } from "../../config/env.js";
import { formatSnapshotDate } from "../orders/invoice-pdf.js";

export interface VisitTokenSnapshot {
  bookingCode: string;
  fullName: string;
  email: string;
  phone: string;
  /** YYYY-MM-DD (Asia/Kathmandu calendar date). */
  visitDate: string;
  visitorType: "INDIVIDUAL" | "GROUP";
  visitorCount: number;
  guideRequested: boolean;
  /** Money strings (DECIMAL), exactly as stored on the booking. */
  unitPrice: string;
  guideFee: string;
  totalAmount: string;
  paymentStatus: "UNPAID" | "PAID" | "WAIVED";
  museumName: string;
  museumAddress: string;
  museumPhone: string | null;
  museumEmail: string | null;
  openingHours: string | null;
  /** Absolute admin bookings URL (with ?code=) the QR code encodes. */
  adminUrl: string;
  /** ISO timestamp of the booking (pins the PDF info dates). */
  bookedAt: string;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** '2026-12-14' → 'Monday, 14 Dec 2026' (calendar math in UTC). */
export function formatVisitDate(visitDate: string): string {
  const [y, m, d] = visitDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return `${WEEKDAYS[date.getUTCDay()]}, ${d} ${MONTHS[m - 1]} ${y}`;
}

const INK = "#1F2937";
const MUTED = "#6B7280";
const RULE = "#D1D5DB";
const ACCENT = "#173A1B";

export function renderVisitTokenPdf(
  snapshot: VisitTokenSnapshot,
  options: { qrImage?: Buffer | null } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const booked = new Date(snapshot.bookedAt);
    const doc = new PDFDocument({
      size: "A4",
      margin: 50,
      compress: false,
      info: {
        Title: `Visit token ${snapshot.bookingCode}`,
        Author: snapshot.museumName,
        CreationDate: booked,
        ModDate: booked,
      },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const right = left + width;

    // ---- Museum header -------------------------------------------------
    doc
      .fillColor(ACCENT)
      .font("Helvetica-Bold")
      .fontSize(20)
      .text(snapshot.museumName, left, 50, { width });
    doc.fillColor(MUTED).font("Helvetica").fontSize(9.5);
    for (const line of snapshot.museumAddress.split("\n")) {
      doc.text(line, { width });
    }
    if (snapshot.museumPhone) doc.text(`Phone: ${snapshot.museumPhone}`, { width });
    if (snapshot.museumEmail) doc.text(`Email: ${snapshot.museumEmail}`, { width });
    if (snapshot.openingHours) doc.text(`Open: ${snapshot.openingHours}`, { width });
    doc.moveDown(0.4);
    doc.strokeColor(RULE).lineWidth(1.2).moveTo(left, doc.y).lineTo(right, doc.y).stroke();
    doc.moveDown(0.9);

    // ---- Title + booking code ------------------------------------------
    doc.fillColor(ACCENT).font("Helvetica-Bold").fontSize(15).text("VISIT TOKEN", { width });
    doc.moveDown(0.3);
    doc
      .fillColor(INK)
      .font("Helvetica-Bold")
      .fontSize(30)
      .text(snapshot.bookingCode, { width: width - 170, characterSpacing: 1.5 });

    // QR code at the right of the code block (front-desk scan target).
    if (options.qrImage) {
      try {
        doc.image(options.qrImage, right - 130, 168, { fit: [130, 130] });
      } catch {
        // Undecodable bytes: the printed code still works on its own.
      }
    }
    doc.moveDown(0.6);

    // ---- Payment line ----------------------------------------------------
    const paymentLine =
      snapshot.paymentStatus === "PAID"
        ? "PAID"
        : snapshot.paymentStatus === "WAIVED"
          ? "NO CHARGE (WAIVED)"
          : "UNPAID — pay at the museum";
    doc
      .font("Helvetica-Bold")
      .fontSize(13)
      .fillColor(snapshot.paymentStatus === "UNPAID" ? "#B45309" : ACCENT)
      .text(paymentLine, { width });
    doc.moveDown(0.8);

    // ---- Details ----------------------------------------------------------
    const rows: Array<[string, string]> = [
      ["Visitor", snapshot.fullName],
      ["Visit date", formatVisitDate(snapshot.visitDate)],
      [
        "Party",
        snapshot.visitorType === "GROUP"
          ? `Group of ${snapshot.visitorCount}`
          : "Individual (1 person)",
      ],
      ["Guide", snapshot.guideRequested ? "Yes" : "No"],
      ["Per-person price", formatMoney(snapshot.unitPrice)],
    ];
    if (snapshot.guideRequested) {
      rows.push(["Guide fee", formatMoney(snapshot.guideFee)]);
    }
    doc.fontSize(11);
    for (const [label, value] of rows) {
      const y = doc.y;
      doc.font("Helvetica").fillColor(MUTED).text(label, left, y, { width: 150 });
      doc.font("Helvetica-Bold").fillColor(INK).text(value, left + 160, y, { width: width - 160 });
      doc.moveDown(0.55);
    }
    doc.moveDown(0.3);
    doc.strokeColor(RULE).lineWidth(1).moveTo(left, doc.y).lineTo(right, doc.y).stroke();
    doc.moveDown(0.6);
    const totalY = doc.y;
    doc.font("Helvetica").fillColor(MUTED).fontSize(11).text("TOTAL", left, totalY, { width: 150 });
    doc
      .font("Helvetica-Bold")
      .fillColor(INK)
      .fontSize(16)
      .text(formatMoney(snapshot.totalAmount), left + 160, totalY - 3, { width: width - 160 });
    doc.moveDown(1.4);

    // ---- Footer -----------------------------------------------------------
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor(MUTED)
      .text(
        "Please show this token at the museum entrance — printed or on your phone. " +
          "Payment is made at the museum unless this token says PAID. " +
          `Booked on ${formatSnapshotDate(snapshot.bookedAt)} for ${snapshot.email} / ${snapshot.phone}.`,
        left,
        doc.y,
        { width },
      );
    doc.end();
  });
}

// ---------------------------------------------------------------------------
// Storage (private upload directory, invoice-files.ts pattern)
// ---------------------------------------------------------------------------

const STORAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.pdf$/;

function snapshotHash(snapshot: VisitTokenSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify(snapshot))
    .digest("hex")
    .slice(0, 8);
}

/** Deterministic storage name for a booking state: code + snapshot hash. */
export function visitPdfStorageName(snapshot: VisitTokenSnapshot): string {
  const year = snapshot.bookedAt.slice(0, 4);
  return `${year}/${snapshot.bookingCode}-${snapshotHash(snapshot)}.pdf`;
}

/** Absolute path for a stored name, or null if the name is malformed. */
export function visitPdfAbsolutePath(
  config: AppConfig,
  storageName: string,
): string | null {
  const parts = storageName.split("/");
  if (parts.length !== 2) return null;
  const [year, file] = parts;
  if (!/^\d{4}$/.test(year) || !STORAGE_NAME_PATTERN.test(file)) return null;
  const base = path.resolve(config.uploadDirectory, "visits");
  const resolved = path.resolve(base, year, file);
  return resolved.startsWith(base + path.sep) ? resolved : null;
}

/** Read a stored token PDF; null when absent (callers regenerate). */
export async function readVisitPdf(
  config: AppConfig,
  storageName: string,
): Promise<Buffer | null> {
  const absolute = visitPdfAbsolutePath(config, storageName);
  if (!absolute) return null;
  try {
    return await readFile(absolute);
  } catch {
    return null;
  }
}

/**
 * Return the PDF bytes for a booking state, rendering + caching them
 * under the state's deterministic storage name when missing.
 */
export async function ensureVisitPdf(
  config: AppConfig,
  storageName: string,
  snapshot: VisitTokenSnapshot,
  qrImage?: Buffer | null,
): Promise<Buffer> {
  const existing = await readVisitPdf(config, storageName);
  if (existing) return existing;
  const buffer = await renderVisitTokenPdf(snapshot, { qrImage });
  const absolute = visitPdfAbsolutePath(config, storageName);
  if (absolute) {
    try {
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, buffer, { flag: "w" });
    } catch {
      // Best-effort cache: the bytes are in hand either way.
    }
  }
  return buffer;
}
