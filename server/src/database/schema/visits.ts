import {
  bigint,
  boolean,
  date,
  datetime,
  decimal,
  index,
  int,
  mysqlTable,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

/**
 * Museum visit bookings (migration 0028) — the "Plan Visit" form on the
 * public site. A visitor books ahead and pays AT the museum: the row is
 * created CONFIRMED + UNPAID, and the front desk marks it PAID and/or
 * checks the party in from the admin bookings list.
 *
 * Money columns are SNAPSHOTS taken from the ticket.* settings at
 * booking time (unit price, guide fee, total): a later settings change
 * never alters an existing booking, mirroring the invoice-snapshot rule.
 *
 * `booking_code` is the public credential for the token PDF download:
 * 12 Crockford Base32 characters (60 bits, crypto-random), displayed as
 * PNM-XXXX-XXXX-XXXX. It is neither sequential nor the row id.
 *
 * `checked_in_by` deliberately carries no FK: front-desk history must
 * survive account deletion, like audit target ids.
 *
 * `pdf_storage_name` points at the visit-token PDF rendered at booking
 * time in the private upload storage (visits/<year>/<code>-<hash>.pdf),
 * attached to the visitor's confirmation email through the outbox.
 */
export const visitBookings = mysqlTable(
  'visit_bookings',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    bookingCode: varchar('booking_code', { length: 20 }).notNull(),
    // Calendar date of the visit (Asia/Kathmandu), stored as a DATE.
    visitDate: date('visit_date', { mode: 'string' }).notNull(),
    // INDIVIDUAL (visitor_count = 1) | GROUP (visitor_count 2..50).
    visitorType: varchar('visitor_type', { length: 16 }).notNull(),
    visitorCount: int('visitor_count', { unsigned: true }).notNull(),
    fullName: varchar('full_name', { length: 120 }).notNull(),
    // Nullable since migration 0029: desk (phone/walk-in) bookings may
    // have no email. The public form still requires one.
    email: varchar('email', { length: 254 }),
    // E.164 form (utils/phone.ts normalisation), as at signup.
    phone: varchar('phone', { length: 32 }).notNull(),
    guideRequested: boolean('guide_requested').notNull().default(false),
    // Price snapshots (DECIMAL strings, NPR) — see header.
    unitPrice: decimal('unit_price', { precision: 12, scale: 2, mode: 'string' }).notNull(),
    guideFee: decimal('guide_fee', { precision: 12, scale: 2, mode: 'string' }).notNull(),
    totalAmount: decimal('total_amount', { precision: 12, scale: 2, mode: 'string' }).notNull(),
    // CONFIRMED | CANCELLED | VOIDED (soft delete, migration 0029)
    bookingStatus: varchar('booking_status', { length: 16 }).notNull().default('CONFIRMED'),
    // UNPAID | PAID | WAIVED
    paymentStatus: varchar('payment_status', { length: 16 }).notNull().default('UNPAID'),
    checkedInAt: datetime('checked_in_at', { fsp: 3, mode: 'date' }),
    checkedInBy: bigint('checked_in_by', { mode: 'number', unsigned: true }),
    // Admin user who took a desk booking (migration 0029); NULL for
    // website bookings. No FK, same rationale as checkedInBy.
    createdBy: bigint('created_by', { mode: 'number', unsigned: true }),
    notes: text('notes'),
    pdfStorageName: varchar('pdf_storage_name', { length: 255 }),
    createdAt: datetime('created_at', { fsp: 3, mode: 'date' })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
    updatedAt: datetime('updated_at', { fsp: 3, mode: 'date' })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`)
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('uq_visit_bookings_code').on(table.bookingCode),
    index('idx_visit_bookings_date').on(table.visitDate),
    index('idx_visit_bookings_email').on(table.email),
    index('idx_visit_bookings_created').on(table.createdAt),
  ],
);
