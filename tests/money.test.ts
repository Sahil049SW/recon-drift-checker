import { describe, expect, it } from "vitest";
import { formatCents, parseAmountToCents } from "../src/money";

describe("parseAmountToCents", () => {
  it("parses plain and formatted positive strings", () => {
    expect(parseAmountToCents("4312")).toBe(431200);
    expect(parseAmountToCents("$4,312.00")).toBe(431200);
    expect(parseAmountToCents("4312.00")).toBe(431200);
    expect(parseAmountToCents("1,234,567.89")).toBe(123456789);
    expect(parseAmountToCents("0.1")).toBe(10);
    expect(parseAmountToCents("19.99")).toBe(1999);
    expect(parseAmountToCents(".5")).toBe(50);
    expect(parseAmountToCents("12.")).toBe(1200);
    expect(parseAmountToCents("12.340")).toBe(1234);
    expect(parseAmountToCents("12.3400")).toBe(1234);
  });

  it("handles whitespace and signs", () => {
    expect(parseAmountToCents("  $4,312.00  ")).toBe(431200);
    expect(parseAmountToCents(" $ 42.5 ")).toBe(4250);
    expect(parseAmountToCents("-4312.5")).toBe(-431250);
    expect(parseAmountToCents("+$4,312.10")).toBe(431210);
    expect(parseAmountToCents(" - $ 10 ")).toBe(-1000);
    expect(parseAmountToCents("-0")).toBe(0);
  });

  it("handles accounting parentheses and trailing minus", () => {
    expect(parseAmountToCents("($4,312.00)")).toBe(-431200);
    expect(parseAmountToCents("(4,312.00)")).toBe(-431200);
    expect(parseAmountToCents("($0.05)")).toBe(-5);
    expect(parseAmountToCents("4312.00-")).toBe(-431200);
    expect(parseAmountToCents("($1,234.56) ")).toBe(-123456);
  });

  it("parses finite numbers without float multiplication errors", () => {
    expect(parseAmountToCents(19.99)).toBe(1999);
    expect(parseAmountToCents(0.1)).toBe(10);
    expect(parseAmountToCents(0.29)).toBe(29);
    expect(parseAmountToCents(4312)).toBe(431200);
    expect(parseAmountToCents(-4312.5)).toBe(-431250);
    expect(parseAmountToCents(0)).toBe(0);
    expect(parseAmountToCents(-0)).toBe(0);
  });

  it("rejects non-finite numbers and nullish values", () => {
    expect(parseAmountToCents(Number.NaN)).toBeNull();
    expect(parseAmountToCents(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseAmountToCents(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(parseAmountToCents(null)).toBeNull();
    expect(parseAmountToCents(undefined)).toBeNull();
  });

  it("rejects invalid and ambiguous strings", () => {
    for (const bad of [
      "",
      "   ",
      "TBD",
      "abc",
      "$",
      "12.345",
      "0.001",
      "1.2.3",
      "12,34",
      "4,312,12",
      "4 312",
      "1e3",
      "-(4312)",
      "(-4312)",
      "(4312)-",
      "(4312",
      "4312)",
      "(4312))",
      "--5",
      "++5",
      "+-5",
      "-+5",
      "4312+",
      "$4312$",
      "$-4312",
      "4312-$",
      "NaN",
      "Infinity",
    ]) {
      expect(parseAmountToCents(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBeNull();
    }
  });

  it("rejects values outside the supported $100B cents bound", () => {
    expect(parseAmountToCents("100,000,000,000.00")).toBe(10_000_000_000_000);
    expect(parseAmountToCents("100,000,000,000.01")).toBeNull();
    expect(parseAmountToCents("90071992547409.91")).toBeNull();
    expect(parseAmountToCents("999999999999999999999")).toBeNull();
    expect(parseAmountToCents(90071992547409.92)).toBeNull();
    expect(parseAmountToCents(1e21)).toBeNull();
  });
});

describe("formatCents", () => {
  it("formats integer cents exactly", () => {
    expect(formatCents(431200)).toBe("$4,312.00");
    expect(formatCents(0)).toBe("$0.00");
    expect(formatCents(5)).toBe("$0.05");
    expect(formatCents(10)).toBe("$0.10");
    expect(formatCents(123456789)).toBe("$1,234,567.89");
    expect(formatCents(999)).toBe("$9.99");
    expect(formatCents(100000)).toBe("$1,000.00");
  });

  it("formats negatives and showPlus", () => {
    expect(formatCents(-431200)).toBe("-$4,312.00");
    expect(formatCents(-5)).toBe("-$0.05");
    expect(formatCents(431200, { showPlus: true })).toBe("+$4,312.00");
    expect(formatCents(-431200, { showPlus: true })).toBe("-$4,312.00");
    expect(formatCents(0, { showPlus: true })).toBe("$0.00");
    expect(formatCents(-0, { showPlus: true })).toBe("$0.00");
  });

  it("round-trips with parseAmountToCents", () => {
    for (const cents of [0, 1, -1, 10, -10, 1999, 431200, -431200, 123456789]) {
      expect(parseAmountToCents(formatCents(cents))).toBe(cents);
    }
  });

  it("rejects non-integer cents", () => {
    expect(() => formatCents(12.5)).toThrow(RangeError);
    expect(() => formatCents(Number.NaN)).toThrow(RangeError);
    expect(() => formatCents(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it("clamps unsafe integer cents instead of throwing during render/export", () => {
    expect(() => formatCents(Number.MAX_SAFE_INTEGER + 2)).not.toThrow();
    expect(() => formatCents(Number.MIN_SAFE_INTEGER - 2)).not.toThrow();
    expect(formatCents(Number.MAX_SAFE_INTEGER + 2)).toBe(
      "$90,071,992,547,409.91",
    );
  });
});
