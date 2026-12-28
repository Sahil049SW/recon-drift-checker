import { describe, expect, it } from "vitest";
import { analyzeCloseDrift } from "../src/engine";
import { formatCents } from "../src/money";
import { detectColumns, normalizeRows, parsePeriodSortKey, parseSpreadsheetFile } from "../src/parser";
import { SAMPLE_CLOSE_CSV } from "../src/sample";
import type { CloseRow } from "../src/types";

function row(
  period: string,
  amountCents: number,
  label = "Item",
  account = "",
  rowNumber = 1,
): CloseRow {
  const periodSortKey = parsePeriodSortKey(period);
  return {
    id: `file.csv:${rowNumber}`,
    period,
    periodKey: periodSortKey.slice(0, 7),
    periodSortKey,
    amountCents,
    label,
    account,
    sourceFile: "file.csv",
    rowNumber,
  };
}

async function sampleRows() {
  const file = new File([SAMPLE_CLOSE_CSV], "sample-close.csv", { type: "text/csv" });
  const sheet = await parseSpreadsheetFile(file);
  const parsed = normalizeRows([sheet], detectColumns(sheet.headers));
  return parsed;
}

describe("analyzeCloseDrift thresholds and zero handling", () => {
  it("ignores zero rows and filters below threshold by default", () => {
    const rows = [
      row("2026-01", 0, "Zero"),
      row("2026-01", 2499, "Below"),
      row("2026-01", 2500, "At floor"),
      row("2026-02", -2500, "At floor opposite"),
    ];
    const report = analyzeCloseDrift(rows);
    expect(report.filteredBelowThresholdCount).toBe(1);
    expect(report.signFlips).toHaveLength(1);
    expect(report.signFlips[0]?.absCents).toBe(2500);
  });

  it("supports minThresholdCents: 0 and still ignores zero rows", () => {
    const rows = [
      row("2026-01", 0, "Zero"),
      row("2026-01", 600, "Small", "file.csv", 2),
      row("2026-02", 600, "Small", "file.csv", 3),
    ];
    const report = analyzeCloseDrift(rows, { minThresholdCents: 0 });
    expect(report.filteredBelowThresholdCount).toBe(0);
    expect(report.exactRepeats).toHaveLength(1);
    expect(report.exactRepeats[0]?.amountCents).toBe(600);
  });

  it("honors custom thresholds", () => {
    const rows = [
      row("2026-01", 600, "A"),
      row("2026-02", 600, "A"),
      row("2026-01", 2600, "B"),
      row("2026-02", 2600, "B"),
    ];
    const report = analyzeCloseDrift(rows, { minThresholdCents: 1000 });
    expect(report.filteredBelowThresholdCount).toBe(2);
    expect(report.exactRepeats.map((f) => f.amountCents)).toEqual([2600]);
  });
});

describe("Rule 1: exact amount repeats", () => {
  it("groups by exact signed amount across 2+ distinct periods and sorts occurrences chronologically", () => {
    const rows = [
      row("2026-12", 431200, "bank fees to research", "1200", 3),
      row("2026-10", 431200, "timing", "1200", 4),
      row("2026-11", 431200, "  deposits   in transit ", "1200", 5),
      row("2026-07", -3500, "Monthly Bank Fee", "6100", 6),
      row("2026-08", -3500, " monthly bank fee ", "6100", 7),
      row("2026-07", 10000, "One period A", "", 8),
      row("2026-07", 10000, "One period B", "", 9),
    ];
    const report = analyzeCloseDrift(rows);
    expect(report.exactRepeats.map((f) => f.amountCents)).toEqual([431200, -3500]);

    const big = report.exactRepeats[0]!;
    expect(big.kind).toBe("exact_repeat");
    expect(big.fingerprint).toBe("exact:431200");
    expect(big.distinctPeriodCount).toBe(3);
    expect(big.labelChanged).toBe(true);
    expect(big.distinctLabels).toEqual([
      "bank fees to research",
      "deposits in transit",
      "timing",
    ]);
    expect(big.occurrences.map((o) => o.period)).toEqual([
      "2026-10",
      "2026-11",
      "2026-12",
    ]);
    expect(big.occurrences.map((o) => o.label)).toEqual([
      "timing",
      "  deposits   in transit ",
      "bank fees to research",
    ]);

    const fee = report.exactRepeats[1]!;
    expect(fee.fingerprint).toBe("exact:-3500");
    expect(fee.distinctPeriodCount).toBe(2);
    expect(fee.labelChanged).toBe(false);
    expect(fee.distinctLabels).toEqual(["monthly bank fee"]);
    expect(fee.occurrences.map((o) => o.period)).toEqual(["2026-07", "2026-08"]);
  });

  it("counts equivalent period formats and daily dates as one distinct period", () => {
    const rows = [
      { ...row("2026-10-05", 10000, "Rent"), periodKey: "2026-10" },
      { ...row("2026-10-28", 10000, "Rent"), periodKey: "2026-10", periodSortKey: "2026-10-28" },
      { ...row("Oct 2026", 10000, "Rent"), periodKey: "2026-10" },
    ];
    const report = analyzeCloseDrift(rows);
    expect(report.exactRepeats).toEqual([]);
  });

  it("does not flag a single period or positive/negative opposites as exact repeats", () => {
    const rows = [
      row("2026-10", 285000, "Payroll"),
      row("2026-10", 285000, "Payroll"),
      row("2026-11", -285000, "Payroll"),
    ];
    const report = analyzeCloseDrift(rows);
    expect(report.exactRepeats).toEqual([]);
    expect(report.signFlips).toHaveLength(1);
  });
});

describe("Rule 2: sign-flip and bounce detection", () => {
  it("classifies a clean reversal as likely_resolved with exact net zero", () => {
    const report = analyzeCloseDrift([
      row("2026-08", 285000, "Payroll clearing"),
      row("2026-09", -285000, "Payroll clearing"),
    ]);
    expect(report.signFlips).toHaveLength(1);
    const finding = report.signFlips[0]!;
    expect(finding.kind).toBe("sign_flip");
    expect(finding.fingerprint).toBe("signflip:285000");
    expect(finding.absCents).toBe(285000);
    expect(finding.amountCents).toBe(285000);
    expect(finding.netSumCents).toBe(0);
    expect(finding.status).toBe("likely_resolved");
  });

  it("resolves when the running sum reaches zero only at the final period", () => {
    const report = analyzeCloseDrift([
      row("2026-10", 70000, "Settlement"),
      row("2026-11", 70000, "Settlement"),
      row("2026-12", -70000, "Settlement"),
      row("2026-12", -70000, "Settlement"),
    ]);
    expect(report.signFlips[0]?.netSumCents).toBe(0);
    expect(report.signFlips[0]?.status).toBe("likely_resolved");
  });

  it("classifies + - + bouncing with non-zero net", () => {
    const report = analyzeCloseDrift([
      row("2026-09", 194000, "Deposit timing"),
      row("2026-10", -194000, "Deposit timing"),
      row("2026-11", 194000, "Deposit timing"),
    ]);
    const finding = report.signFlips[0]!;
    expect(finding.netSumCents).toBe(194000);
    expect(finding.status).toBe("bouncing");
    expect(finding.occurrences.map((o) => o.period)).toEqual([
      "2026-09",
      "2026-10",
      "2026-11",
    ]);
  });

  it("classifies 4-month + - + - with zero net as bouncing because it returns after zero", () => {
    const report = analyzeCloseDrift([
      row("2026-10", 100000, "Revolving"),
      row("2026-11", -100000, "Revolving"),
      row("2026-12", 100000, "Revolving"),
      row("2027-01", -100000, "Revolving"),
    ]);
    const finding = report.signFlips[0]!;
    expect(finding.netSumCents).toBe(0);
    expect(finding.status).toBe("bouncing");
    expect(finding.distinctPeriodCount).toBe(4);
  });

  it("requires both signs and 2+ distinct periods", () => {
    const report = analyzeCloseDrift([
      row("2026-10", 50000, "Same period plus"),
      row("2026-10", -50000, "Same period minus"),
    ]);
    expect(report.signFlips).toEqual([]);
  });

  it("groups sign-flip running sums by canonical periodKey", () => {
    const report = analyzeCloseDrift([
      { ...row("2026-10-01", 50000, "Timing"), periodKey: "2026-10" },
      { ...row("Oct 2026", -50000, "Timing"), periodKey: "2026-10" },
      { ...row("2026-11", 50000, "Timing"), periodKey: "2026-11" },
    ]);
    const finding = report.signFlips[0]!;
    expect(finding.distinctPeriodCount).toBe(2);
    expect(finding.netSumCents).toBe(50000);
    expect(finding.status).toBe("bouncing");
  });

  it("treats opposite signs with non-zero net as bouncing", () => {
    const report = analyzeCloseDrift([
      row("2026-10", 10000, "Partial"),
      row("2026-11", -10000, "Partial"),
      row("2026-12", -10000, "Partial"),
    ]);
    const finding = report.signFlips[0]!;
    expect(finding.netSumCents).toBe(-10000);
    expect(finding.status).toBe("bouncing");
  });

  it("clamps extreme aggregate net sums so formatting cannot throw", () => {
    const huge = 10_000_000_000_000;
    const rows = [
      ...Array.from({ length: 902 }, (_, index) =>
        row("2026-10", huge, "Huge", "", index + 1),
      ),
      row("2026-11", -huge, "Huge", "", 1000),
    ];
    const finding = analyzeCloseDrift(rows).signFlips[0]!;
    expect(finding.netSumCents).toBe(Number.MAX_SAFE_INTEGER);
    expect(() =>
      formatCents(finding.netSumCents, { showPlus: true }),
    ).not.toThrow();
  });
});

describe("Rule 3: rounding matches", () => {
  const rows = [
    row("2026-07", 10000, "Three month cluster", "2000", 1),
    row("2026-08", 10045, "Three month cluster", "2000", 2),
    row("2026-09", 10090, "Three month cluster", "2000", 3),
    row("2026-10", -20000, "Negative cluster", "2000", 4),
    row("2026-11", -19950, "Negative cluster", "2000", 5),
    row("2026-12", 30000, "Opposite sign one", "2000", 6),
    row("2027-01", -30050, "Opposite sign two", "2000", 7),
    row("2026-02", 40000, "Outside tolerance", "2000", 8),
    row("2026-03", 40150, "Outside tolerance", "2000", 9),
    row("2026-04", 50000, "Exact same", "2000", 10),
    row("2026-05", 50000, "Exact same", "2000", 11),
  ];

  it("is off by default", () => {
    const report = analyzeCloseDrift(rows);
    expect(report.roundingMatches).toEqual([]);
    expect(analyzeCloseDrift(rows, { includeRounding: false }).roundingMatches).toEqual([]);
  });

  it("clusters 3+ months into one finding and respects sign and tolerance", () => {
    const report = analyzeCloseDrift(rows, { includeRounding: true });
    expect(report.roundingMatches).toHaveLength(2);

    const positive = report.roundingMatches.find((m) => m.minCents === 10000)!;
    expect(positive.kind).toBe("rounding");
    expect(positive.fingerprint).toBe("rounding:10000:10090");
    expect(positive.minCents).toBe(10000);
    expect(positive.maxCents).toBe(10090);
    expect(positive.spreadCents).toBe(90);
    expect(positive.occurrences).toHaveLength(3);
    expect(positive.distinctPeriodCount).toBe(3);
    expect(positive.occurrences.map((o) => o.period)).toEqual([
      "2026-07",
      "2026-08",
      "2026-09",
    ]);

    const negative = report.roundingMatches.find((m) => m.minCents === -20000)!;
    expect(negative.maxCents).toBe(-19950);
    expect(negative.spreadCents).toBe(50);
    expect(negative.fingerprint).toBe("rounding:-20000:-19950");
    expect(negative.occurrences.map((o) => o.period)).toEqual(["2026-10", "2026-11"]);

    expect(report.roundingMatches.some((m) => Math.abs(m.minCents) === 30000)).toBe(false);
    expect(report.roundingMatches.some((m) => Math.abs(m.minCents) === 40000)).toBe(false);
    expect(report.roundingMatches.some((m) => Math.abs(m.minCents) === 50000)).toBe(false);
  });

  it("respects roundingToleranceCents", () => {
    const report = analyzeCloseDrift(rows, {
      includeRounding: true,
      roundingToleranceCents: 200,
    });
    expect(report.roundingMatches.some((m) => m.minCents === 40000)).toBe(true);
    expect(report.roundingMatches.find((m) => m.minCents === 40000)?.spreadCents).toBe(150);

    const tight = analyzeCloseDrift(rows, {
      includeRounding: true,
      roundingToleranceCents: 10,
    });
    expect(tight.roundingMatches).toEqual([]);
  });
});

describe("deterministic sorting", () => {
  it("sorts largest absolute dollar impact first and highlights label changes", () => {
    const rows = [
      row("2026-01", -1800, "Same"),
      row("2026-02", -1800, "Same"),
      row("2026-01", 2000, "First label"),
      row("2026-02", 2000, "Second label"),
      row("2026-01", 500, "Tiny"),
      row("2026-02", 500, "Tiny"),
    ];
    const report = analyzeCloseDrift(rows, { minThresholdCents: 0 });
    expect(report.exactRepeats.map((f) => f.amountCents)).toEqual([2000, -1800, 500]);
    expect(report.exactRepeats[0]?.labelChanged).toBe(true);
    expect(report.exactRepeats[1]?.labelChanged).toBe(false);

    expect(analyzeCloseDrift(rows, { minThresholdCents: 0 })).toEqual(report);
  });
});

describe("built-in 6-month sample dataset", () => {
  it("has 6 chronological months from 2026-07 through 2026-12", async () => {
    const parsed = await sampleRows();
    expect(parsed.periods).toEqual([
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
      "2026-12",
    ]);
    expect(parsed.rows).toHaveLength(18);
    expect(parsed.warnings).toEqual([]);
  });

  it("finds Brad's exact repeats and hides the $6 noise below $25", async () => {
    const parsed = await sampleRows();
    const report = analyzeCloseDrift(parsed.rows);

    expect(report.filteredBelowThresholdCount).toBe(2);
    expect(report.exactRepeats.map((f) => f.amountCents)).toEqual([431200, -3500]);

    const brad = report.exactRepeats[0]!;
    expect(brad.fingerprint).toBe("exact:431200");
    expect(brad.labelChanged).toBe(true);
    expect(brad.distinctPeriodCount).toBe(3);
    expect(brad.distinctLabels).toEqual([
      "bank fees to research",
      "deposits in transit",
      "timing",
    ]);
    expect(brad.occurrences.map((o) => o.period)).toEqual([
      "2026-10",
      "2026-11",
      "2026-12",
    ]);

    const fee = report.exactRepeats.find((f) => f.amountCents === -3500)!;
    expect(fee.distinctPeriodCount).toBe(6);
    expect(fee.labelChanged).toBe(false);
    expect(fee.distinctLabels).toEqual(["monthly bank maintenance fee"]);
    expect(fee.occurrences.map((o) => o.period)).toEqual([
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
      "2026-12",
    ]);

    expect(report.exactRepeats.some((f) => f.amountCents === 600)).toBe(false);
    expect(report.exactRepeats.some((f) => f.amountCents === 194000)).toBe(false);
    expect(report.exactRepeats.length).toBe(2);
  });

  it("finds the resolved and bouncing sign-flips", async () => {
    const parsed = await sampleRows();
    const report = analyzeCloseDrift(parsed.rows);

    expect(report.signFlips).toHaveLength(2);
    expect(report.signFlips.map((f) => f.absCents)).toEqual([285000, 194000]);

    const resolved = report.signFlips[0]!;
    expect(resolved.fingerprint).toBe("signflip:285000");
    expect(resolved.netSumCents).toBe(0);
    expect(resolved.status).toBe("likely_resolved");
    expect(resolved.occurrences.map((o) => [o.period, o.amountCents])).toEqual([
      ["2026-08", 285000],
      ["2026-09", -285000],
    ]);

    const bouncing = report.signFlips[1]!;
    expect(bouncing.fingerprint).toBe("signflip:194000");
    expect(bouncing.netSumCents).toBe(194000);
    expect(bouncing.status).toBe("bouncing");
    expect(bouncing.occurrences.map((o) => [o.period, o.amountCents])).toEqual([
      ["2026-09", 194000],
      ["2026-10", -194000],
      ["2026-11", 194000],
    ]);
  });

  it("rounding matches are OFF by default and ON with includeRounding", async () => {
    const parsed = await sampleRows();
    expect(analyzeCloseDrift(parsed.rows).roundingMatches).toEqual([]);

    const withRounding = analyzeCloseDrift(parsed.rows, { includeRounding: true });
    expect(withRounding.roundingMatches).toHaveLength(1);
    const match = withRounding.roundingMatches[0]!;
    expect(match.fingerprint).toBe("rounding:84200:84245");
    expect(match.minCents).toBe(84200);
    expect(match.maxCents).toBe(84245);
    expect(match.spreadCents).toBe(45);
    expect(match.distinctLabels).toEqual(["fx settlement rounding"]);
    expect(match.occurrences.map((o) => [o.period, o.amountCents])).toEqual([
      ["2026-10", 84200],
      ["2026-11", 84245],
    ]);
  });

  it("threshold $0 reveals the $6 petty cash repeat", async () => {
    const parsed = await sampleRows();
    const report = analyzeCloseDrift(parsed.rows, { minThresholdCents: 0 });
    expect(report.filteredBelowThresholdCount).toBe(0);

    const petty = report.exactRepeats.find((f) => f.amountCents === 600)!;
    expect(petty).toBeDefined();
    expect(petty.fingerprint).toBe("exact:600");
    expect(petty.distinctPeriodCount).toBe(2);
    expect(petty.distinctLabels).toEqual(["petty cash variance"]);
    expect(petty.occurrences.map((o) => o.period)).toEqual(["2026-10", "2026-11"]);
    expect(report.exactRepeats.some((f) => Math.abs(f.amountCents) === 194000)).toBe(
      false,
    );
  });
});

describe("sign-flip / exact-repeat deduplication", () => {
  it("lists the sample $1,940 item only under bouncing sign-flips", async () => {
    const parsed = await sampleRows();
    const report = analyzeCloseDrift(parsed.rows);

    expect(report.exactRepeats.map((f) => f.fingerprint)).toEqual([
      "exact:431200",
      "exact:-3500",
    ]);
    expect(report.signFlips.map((f) => f.fingerprint)).toEqual([
      "signflip:285000",
      "signflip:194000",
    ]);
    expect(
      report.exactRepeats.filter((f) => Math.abs(f.amountCents) === 194000),
    ).toEqual([]);
    expect(report.signFlips.find((f) => f.absCents === 194000)?.status).toBe(
      "bouncing",
    );
  });

  it("removes both signed exact repeats when a bouncing amount repeats on either sign", () => {
    const report = analyzeCloseDrift([
      row("2026-09", 194000, "Deposit timing", "", 1),
      row("2026-10", -194000, "Deposit timing", "", 2),
      row("2026-11", 194000, "Deposit timing", "", 3),
      row("2026-12", -194000, "Deposit timing", "", 4),
    ]);
    expect(report.signFlips).toHaveLength(1);
    expect(report.signFlips[0]?.status).toBe("bouncing");
    expect(report.exactRepeats).toEqual([]);
  });

  it("also suppresses exact repeats that collide with a likely resolved reversal", () => {
    const report = analyzeCloseDrift([
      row("2026-10", 100000, "Settlement", "", 1),
      row("2026-11", 100000, "Settlement", "", 2),
      row("2026-12", -100000, "Settlement", "", 3),
      row("2026-12", -100000, "Settlement", "", 4),
    ]);
    expect(report.signFlips).toHaveLength(1);
    expect(report.signFlips[0]?.status).toBe("likely_resolved");
    expect(report.exactRepeats).toEqual([]);
  });

  it("keeps exact repeats whose absolute amount is not a sign-flip", () => {
    const report = analyzeCloseDrift([
      row("2026-10", 431200, "timing", "", 1),
      row("2026-11", 431200, "deposits in transit", "", 2),
      row("2026-08", 285000, "Payroll clearing", "", 3),
      row("2026-09", -285000, "Payroll clearing", "", 4),
    ]);
    expect(report.exactRepeats.map((f) => f.fingerprint)).toEqual(["exact:431200"]);
    expect(report.signFlips.map((f) => f.fingerprint)).toEqual(["signflip:285000"]);
  });

  it("does not let rounding clusters resurrect a deduplicated sign-flip amount", () => {
    const rows = [
      row("2026-09", 194000, "Deposit timing", "", 1),
      row("2026-10", -194000, "Deposit timing", "", 2),
      row("2026-11", 194000, "Deposit timing", "", 3),
      row("2026-10", 84200, "FX settlement rounding", "", 4),
      row("2026-11", 84245, "FX settlement rounding", "", 5),
    ];
    const report = analyzeCloseDrift(rows, { includeRounding: true });
    expect(report.exactRepeats).toEqual([]);
    expect(report.signFlips.map((f) => f.absCents)).toEqual([194000]);
    expect(report.roundingMatches.map((f) => f.fingerprint)).toEqual([
      "rounding:84200:84245",
    ]);
  });
});
