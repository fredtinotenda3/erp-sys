import { describe, expect, it } from "vitest";
import { Prisma } from "../../../../generated/prisma/client";
import { agingBucket, daysBetween, daysOverdue, fitsCurrency, lineTotal, parseIsoDate, paymentState } from "../ar-math";

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const D = (v: string | number) => new Prisma.Decimal(v);

describe("lineTotal", () => {
  it("rounds half-up to the currency's minor units, once", () => {
    expect(lineTotal("6", "12.3456", 2).toString()).toBe("74.07");
    expect(lineTotal("1", "0.005", 2).toString()).toBe("0.01"); // half-up, not banker's
    expect(lineTotal("1", "0.0049", 2).toString()).toBe("0");
    expect(lineTotal("3", "1.1111", 0).toString()).toBe("3"); // a zero-decimal currency
    expect(lineTotal("0.3333", "3", 2).toString()).toBe("1");
  });
});

describe("fitsCurrency", () => {
  it("accepts amounts within the currency's decimals only", () => {
    expect(fitsCurrency(10.5, 2)).toBe(true);
    expect(fitsCurrency("10.50", 2)).toBe(true);
    expect(fitsCurrency(10.005, 2)).toBe(false);
    expect(fitsCurrency(10.5, 0)).toBe(false);
  });
});

describe("paymentState", () => {
  it("is derived from total and paid", () => {
    expect(paymentState(D(100), D(0))).toBe("unpaid");
    expect(paymentState(D(100), D(30))).toBe("partially_paid");
    expect(paymentState(D(100), D(100))).toBe("paid");
    expect(paymentState(D(0), D(0))).toBe("paid"); // a zero-value invoice owes nothing
  });
});

describe("aging", () => {
  it("buckets by days past due, with exact boundaries", () => {
    const asOf = d("2026-12-09");
    expect(agingBucket(d("2026-12-09"), asOf)).toBe("current"); // due today is not overdue
    expect(agingBucket(d("2026-12-31"), asOf)).toBe("current");
    expect(agingBucket(d("2026-12-08"), asOf)).toBe("d1_30");
    expect(agingBucket(d("2026-11-09"), asOf)).toBe("d1_30"); // 30 days
    expect(agingBucket(d("2026-11-08"), asOf)).toBe("d31_60"); // 31 days
    expect(agingBucket(d("2026-10-10"), asOf)).toBe("d31_60"); // 60
    expect(agingBucket(d("2026-10-09"), asOf)).toBe("d61_90"); // 61
    expect(agingBucket(d("2026-09-10"), asOf)).toBe("d61_90"); // 90
    expect(agingBucket(d("2026-09-09"), asOf)).toBe("d90_plus"); // 91
  });

  it("counts calendar days across month and year ends", () => {
    expect(daysBetween(d("2026-12-31"), d("2027-01-01"))).toBe(1);
    expect(daysBetween(d("2026-02-28"), d("2026-03-01"))).toBe(1);
    expect(daysOverdue(d("2026-12-10"), d("2026-12-09"))).toBe(0);
    expect(daysOverdue(d("2026-12-01"), d("2026-12-09"))).toBe(8);
  });
});

describe("parseIsoDate", () => {
  it("accepts only real calendar dates", () => {
    expect(parseIsoDate("2026-12-09")?.toISOString()).toBe("2026-12-09T00:00:00.000Z");
    expect(parseIsoDate("2026-02-30")).toBeNull();
    expect(parseIsoDate("2026-13-01")).toBeNull();
    expect(parseIsoDate("09/12/2026")).toBeNull();
    expect(parseIsoDate("2026-12-9")).toBeNull();
  });
});
