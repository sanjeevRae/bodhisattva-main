/**
 * Plan Visit unit tests (migration 0028): booking-code generation,
 * price math, Kathmandu date rules, the booking DTO shape rules, and
 * the ticketing settings validator. Pure functions only — the API
 * behaviour is covered by visits.integration.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  computeTotalAmount,
  generateBookingCode,
  kathmanduToday,
  visitDateIssue,
  weekdayOf,
} from "../src/modules/visits/service.js";
import { createVisitBookingSchema } from "../src/modules/visits/schemas.js";
import { validateTicketingSettingEntries } from "../src/modules/cms/service.js";

describe("generateBookingCode", () => {
  it("produces PNM-XXXX-XXXX-XXXX in the Crockford alphabet", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateBookingCode()).toMatch(
        /^PNM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
      );
    }
  });

  it("maps bytes uniformly (0 → '0', 255 → 'Z')", () => {
    expect(generateBookingCode(() => Buffer.alloc(12, 0))).toBe("PNM-0000-0000-0000");
    expect(generateBookingCode(() => Buffer.alloc(12, 255))).toBe("PNM-ZZZZ-ZZZZ-ZZZZ");
  });

  it("does not repeat in a 2000-code sample", () => {
    const codes = new Set(Array.from({ length: 2000 }, () => generateBookingCode()));
    expect(codes.size).toBe(2000);
  });
});

describe("computeTotalAmount", () => {
  it("multiplies the per-person price by the party size", () => {
    expect(computeTotalAmount("200.00", 1, false, "0.00")).toBe("200.00");
    expect(computeTotalAmount("200.00", 5, false, "500.00")).toBe("1000.00");
  });

  it("adds the guide fee once, only when a guide is requested", () => {
    expect(computeTotalAmount("200.00", 5, true, "500.00")).toBe("1500.00");
    expect(computeTotalAmount("200.00", 5, false, "500.00")).toBe("1000.00");
    expect(computeTotalAmount("200.00", 2, true, "0.00")).toBe("400.00");
  });
});

describe("visit date rules (Asia/Kathmandu)", () => {
  // 2026-12-09 is a Wednesday; 2026-12-14 is a Monday.
  const today = "2026-12-09";

  it("accepts a near-future non-Monday", () => {
    expect(visitDateIssue("2026-12-10", today)).toBeNull();
    expect(visitDateIssue("2026-12-09", today)).toBeNull(); // same day is fine
  });

  it("rejects a past date", () => {
    expect(visitDateIssue("2026-12-08", today)).toMatch(/past/);
  });

  it("rejects a Monday (museum closed)", () => {
    expect(weekdayOf("2026-12-14")).toBe(1);
    expect(visitDateIssue("2026-12-14", today)).toMatch(/Monday/);
  });

  it("rejects dates beyond the 90-day window, accepts the boundary", () => {
    // 2026-12-09 + 90 days = 2027-03-09 (a Tuesday).
    expect(visitDateIssue("2027-03-09", today)).toBeNull();
    expect(visitDateIssue("2027-03-10", today)).toMatch(/90 days/);
  });

  it("computes Kathmandu today across the UTC boundary", () => {
    // 18:14:59Z = 23:59:59 NPT (still the 7th); 18:15:00Z = 00:00 NPT (8th).
    expect(kathmanduToday(new Date("2026-12-07T18:14:59Z"))).toBe("2026-12-07");
    expect(kathmanduToday(new Date("2026-12-07T18:15:00Z"))).toBe("2026-12-08");
  });
});

describe("createVisitBookingSchema", () => {
  const base = {
    visitDate: "2026-12-20",
    fullName: "Asha Sharma",
    email: "asha@example.com",
    phone: "9812345678",
  };

  it("accepts an individual booking for 1 and a group of 2–50", () => {
    expect(
      createVisitBookingSchema.safeParse({ ...base, visitorType: "INDIVIDUAL", visitorCount: 1 })
        .success,
    ).toBe(true);
    expect(
      createVisitBookingSchema.safeParse({ ...base, visitorType: "GROUP", visitorCount: 50 })
        .success,
    ).toBe(true);
  });

  it("rejects an individual booking for more than 1 and a group of 1 or 51", () => {
    expect(
      createVisitBookingSchema.safeParse({ ...base, visitorType: "INDIVIDUAL", visitorCount: 2 })
        .success,
    ).toBe(false);
    expect(
      createVisitBookingSchema.safeParse({ ...base, visitorType: "GROUP", visitorCount: 1 })
        .success,
    ).toBe(false);
    expect(
      createVisitBookingSchema.safeParse({ ...base, visitorType: "GROUP", visitorCount: 51 })
        .success,
    ).toBe(false);
  });

  it("rejects a bad email, a control-char name and unknown keys", () => {
    expect(
      createVisitBookingSchema.safeParse({
        ...base, visitorType: "INDIVIDUAL", visitorCount: 1, email: "not-an-email",
      }).success,
    ).toBe(false);
    expect(
      createVisitBookingSchema.safeParse({
        ...base, visitorType: "INDIVIDUAL", visitorCount: 1, fullName: "Asha\r\nBcc: x@y.z",
      }).success,
    ).toBe(false);
    expect(
      createVisitBookingSchema.safeParse({
        ...base, visitorType: "INDIVIDUAL", visitorCount: 1, totalAmount: "1.00",
      }).success,
    ).toBe(false);
  });
});

describe("validateTicketingSettingEntries", () => {
  const ok = (entries: Array<{ key: string; value: unknown }>) =>
    expect(() => validateTicketingSettingEntries(entries)).not.toThrow();
  const bad = (entries: Array<{ key: string; value: unknown }>) =>
    expect(() => validateTicketingSettingEntries(entries)).toThrow();

  it("accepts the seeded defaults and valid values", () => {
    ok([
      { key: "ticket.price_per_person", value: "200" },
      { key: "ticket.guide_fee", value: "0" },
      { key: "ticket.bookings_enabled", value: true },
      { key: "ticket.contact_email", value: "info@bodhisattvainternational.com" },
      { key: "ticket.contact_whatsapp", value: "+977 9818882876" },
      { key: "ticket.contact_wechat", value: "" },
      { key: "ticket.notify_email", value: "info@bodhisattvainternational.com" },
    ]);
  });

  it("rejects a non-decimal price, a bad email and a junk WhatsApp", () => {
    bad([{ key: "ticket.price_per_person", value: "Rs 200" }]);
    bad([{ key: "ticket.guide_fee", value: "1,000" }]);
    bad([{ key: "ticket.price_per_person", value: "100001" }]);
    bad([{ key: "ticket.notify_email", value: "not-an-email" }]);
    bad([{ key: "ticket.contact_whatsapp", value: "call-me" }]);
    bad([{ key: "ticket.bookings_enabled", value: "yes" }]);
  });

  it("ignores non-ticketing keys (the store validator owns those)", () => {
    ok([{ key: "store_shipping_fee", value: "anything" }]);
  });
});
