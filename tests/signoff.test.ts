import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeCloseDrift } from "../src/engine";
import { detectColumns, normalizeRows, parseCsvText, parseSpreadsheetFile } from "../src/parser";
import { SAMPLE_CLOSE_CSV } from "../src/sample";
import {
  computeDatasetKey,
  exportAuditCsv,
  exportAuditJson,
  loadSignOffs,
  removeSignOff,
  saveSignOff,
  type SignOffRecord,
} from "../src/signoff";
import type { CloseRow } from "../src/types";

function makeStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

function record(overrides: Partial<SignOffRecord> = {}): SignOffRecord {
  return {
    fingerprint: "exact:431200",
    kind: "exact_repeat",
    amountCents: 431200,
    reviewerName: "Brad",
    reviewedAt: "2026-12-31",
    note: "Reviewed with controller",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("localStorage sign-off persistence", () => {
  let storage: Storage;
  const datasetKey = "dataset-a";
  const storageKey = `recon-drift:signoffs:${datasetKey}`;
  beforeEach(() => {
    storage = makeStorage();
    vi.stubGlobal("localStorage", storage);
  });

  it("returns an empty list when storage is empty or missing", () => {
    expect(loadSignOffs(datasetKey)).toEqual([]);
    vi.stubGlobal("localStorage", undefined);
    expect(loadSignOffs(datasetKey)).toEqual([]);
    const saveResult = saveSignOff(record(), datasetKey);
    expect(saveResult.ok).toBe(false);
    expect(saveResult.error).toBeTruthy();
    const removeResult = removeSignOff("exact:431200", datasetKey);
    expect(removeResult.ok).toBe(false);
    expect(removeResult.error).toBeTruthy();
  });

  it("saves, loads, updates by fingerprint, and removes sign-offs", () => {
    expect(saveSignOff(record(), datasetKey)).toEqual({ ok: true });
    expect(
      saveSignOff(
        record({
          fingerprint: "signflip:194000",
          kind: "sign_flip",
          amountCents: 194000,
        }),
        datasetKey,
      ),
    ).toEqual({ ok: true });
    expect(loadSignOffs(datasetKey)).toHaveLength(2);

    saveSignOff(
      record({ reviewerName: "Updated Reviewer", note: "Updated" }),
      datasetKey,
    );
    const loaded = loadSignOffs(datasetKey);
    expect(loaded).toHaveLength(2);
    const updated = loaded.find((item) => item.fingerprint === "exact:431200")!;
    expect(updated.reviewerName).toBe("Updated Reviewer");
    expect(updated.note).toBe("Updated");

    expect(removeSignOff("exact:431200", datasetKey)).toEqual({ ok: true });
    expect(loadSignOffs(datasetKey).map((item) => item.fingerprint)).toEqual([
      "signflip:194000",
    ]);
    expect(removeSignOff("does-not-exist", datasetKey)).toEqual({ ok: true });
  });

  it("handles corrupted, non-array, and invalid stored data safely", () => {
    storage.setItem(storageKey, "{not-json");
    expect(loadSignOffs(datasetKey)).toEqual([]);
    expect(saveSignOff(record(), datasetKey)).toEqual({ ok: true });
    expect(loadSignOffs(datasetKey)).toHaveLength(1);

    storage.setItem(storageKey, JSON.stringify({ fingerprint: "wrong shape" }));
    expect(loadSignOffs(datasetKey)).toEqual([]);

    storage.setItem(
      storageKey,
      JSON.stringify([
        record(),
        { fingerprint: "bad", kind: "x", amountCents: "not a number" },
        null,
      ]),
    );
    expect(loadSignOffs(datasetKey)).toHaveLength(1);
  });

  it("deduplicates loaded sign-offs by fingerprint keeping the latest", () => {
    storage.setItem(
      storageKey,
      JSON.stringify([
        record({ note: "old" }),
        record({
          fingerprint: "signflip:194000",
          kind: "sign_flip",
          amountCents: 194000,
          note: "other",
        }),
        record({ note: "new" }),
      ]),
    );
    const loaded = loadSignOffs(datasetKey);
    expect(loaded.map((item) => item.fingerprint)).toEqual([
      "signflip:194000",
      "exact:431200",
    ]);
    expect(loaded.find((item) => item.fingerprint === "exact:431200")?.note).toBe(
      "new",
    );
  });

  it("scopes sign-offs to the loaded dataset key", () => {
    const rowsA = [
      sampleRow("2026-10", 10000, "Rent", "1200", 1),
      sampleRow("2026-11", 10000, "Rent", "1200", 2),
    ];
    const rowsB = [
      sampleRow("2026-10", 20000, "Rent", "1200", 1),
      sampleRow("2026-11", 20000, "Rent", "1200", 2),
    ];
    const keyA = computeDatasetKey(rowsA);
    const keyB = computeDatasetKey(rowsB);
    expect(keyA).not.toBe(keyB);
    expect(computeDatasetKey([...rowsA].reverse())).toBe(keyA);
    expect(computeDatasetKey([])).toBe("empty");

    saveSignOff(record(), keyA);
    expect(loadSignOffs(keyA)).toHaveLength(1);
    expect(loadSignOffs(keyB)).toEqual([]);
    expect(storage.getItem(`recon-drift:signoffs:${keyA}`)).not.toBeNull();
  });

  it("returns errors when storage operations fail", () => {
    vi.stubGlobal("localStorage", {
      ...makeStorage(),
      setItem() {
        throw new Error("quota exceeded");
      },
    });
    const saveResult = saveSignOff(record(), datasetKey);
    expect(saveResult.ok).toBe(false);
    expect(saveResult.error).toContain("quota exceeded");
    const removeResult = removeSignOff("exact:431200", datasetKey);
    expect(removeResult.ok).toBe(false);
    expect(removeResult.error).toContain("quota exceeded");

    vi.stubGlobal("localStorage", {
      ...makeStorage(),
      getItem() {
        throw new Error("blocked");
      },
    });
    expect(loadSignOffs(datasetKey)).toEqual([]);
    const blockedResult = saveSignOff(record(), datasetKey);
    expect(blockedResult.ok).toBe(false);
    expect(blockedResult.error).toContain("blocked");
  });
});

function sampleRow(
  period: string,
  amountCents: number,
  label: string,
  account = "1200",
  rowNumber = 1,
): CloseRow {
  return {
    id: `audit.csv:${rowNumber}`,
    period,
    periodKey: period,
    periodSortKey: `${period}-00`,
    amountCents,
    label,
    account,
    sourceFile: "audit.csv",
    rowNumber,
  };
}

describe("audit exports", () => {
  async function sampleReport() {
    const file = new File([SAMPLE_CLOSE_CSV], "sample.csv", { type: "text/csv" });
    const sheet = await parseSpreadsheetFile(file);
    const parsed = normalizeRows([sheet], detectColumns(sheet.headers));
    return analyzeCloseDrift(parsed.rows);
  }

  it("exports JSON with required audit fields and sign-off matching", async () => {
    const report = await sampleReport();
    const signOffs = [
      record({
        fingerprint: "exact:431200",
        kind: "exact_repeat",
        amountCents: 431200,
        reviewerName: "Brad",
        reviewedAt: "2026-12-31",
        note: "Confirmed timing difference",
      }),
      record({
        fingerprint: "signflip:194000",
        kind: "sign_flip",
        amountCents: 194000,
        reviewerName: "Ada",
        reviewedAt: "2027-01-02",
        note: "Still bouncing",
      }),
    ];
    const parsed = JSON.parse(exportAuditJson(report, signOffs));
    expect(parsed.filteredBelowThresholdCount).toBe(2);
    expect(parsed.findings).toHaveLength(5);

    const brad = parsed.findings.find(
      (f: { fingerprint: string }) => f.fingerprint === "exact:431200",
    );
    expect(brad).toMatchObject({
      kind: "exact_repeat",
      status: "label_changed",
      amountCents: 431200,
      amount: "$4,312.00",
      netSumCents: null,
      netSum: null,
      months: ["2026-10", "2026-11", "2026-12"],
      labels: ["bank fees to research", "deposits in transit", "timing"],
      account: "1200",
      acknowledged: true,
      reviewerName: "Brad",
      reviewedAt: "2026-12-31",
      note: "Confirmed timing difference",
    });

    const resolved = parsed.findings.find(
      (f: { fingerprint: string }) => f.fingerprint === "signflip:285000",
    );
    expect(resolved).toMatchObject({
      kind: "sign_flip",
      status: "likely_resolved",
      amountCents: 285000,
      amount: "$2,850.00",
      netSumCents: 0,
      netSum: "$0.00",
      acknowledged: false,
      reviewerName: "",
      reviewedAt: "",
      note: "",
    });

    const bouncing = parsed.findings.find(
      (f: { fingerprint: string }) => f.fingerprint === "signflip:194000",
    );
    expect(bouncing).toMatchObject({
      kind: "sign_flip",
      status: "bouncing",
      netSumCents: 194000,
      netSum: "+$1,940.00",
      acknowledged: true,
      reviewerName: "Ada",
      reviewedAt: "2027-01-02",
      note: "Still bouncing",
    });
  });

  it("exports RFC-4180 CSV with required columns, yes/no acknowledgement, and explicit sign-flip net sums", async () => {
    const report = await sampleReport();
    const signOffs = [
      record({
        fingerprint: "signflip:194000",
        kind: "sign_flip",
        amountCents: 194000,
        reviewerName: "Ada, Lovelace",
        reviewedAt: "2027-01-02",
        note: 'Still "bouncing"',
      }),
    ];
    const csv = exportAuditCsv(report, signOffs);
    const rows = parseCsvText(csv);
    const header = rows[0]!;
    expect(header).toEqual([
      "fingerprint",
      "finding_type",
      "status",
      "amount",
      "net_sum",
      "months",
      "labels",
      "account",
      "acknowledged",
      "reviewer_name",
      "review_date",
      "note",
    ]);
    expect(rows).toHaveLength(6);

    const index = Object.fromEntries(header.map((name, i) => [name, i]));
    const byFp = new Map(rows.slice(1).map((r) => [r[index.fingerprint!], r]));

    const brad = byFp.get("exact:431200")!;
    expect(brad[index.finding_type!]).toBe("exact_repeat");
    expect(brad[index.status!]).toBe("label_changed");
    expect(brad[index.amount!]).toBe("$4,312.00");
    expect(brad[index.net_sum!]).toBe("");
    expect(brad[index.months!]).toBe("2026-10; 2026-11; 2026-12");
    expect(brad[index.labels!]).toBe("bank fees to research; deposits in transit; timing");
    expect(brad[index.account!]).toBe("1200");
    expect(brad[index.acknowledged!]).toBe("no");
    expect(brad[index.reviewer_name!]).toBe("");

    const fee = byFp.get("exact:-3500")!;
    expect(fee[index.amount!]).toBe("-$35.00");
    expect(fee[index.net_sum!]).toBe("");
    expect(fee[index.acknowledged!]).toBe("no");

    const resolved = byFp.get("signflip:285000")!;
    expect(resolved[index.status!]).toBe("likely_resolved");
    expect(resolved[index.net_sum!]).toBe("$0.00");
    expect(resolved[index.acknowledged!]).toBe("no");

    const bouncing = byFp.get("signflip:194000")!;
    expect(bouncing[index.status!]).toBe("bouncing");
    expect(bouncing[index.amount!]).toBe("$1,940.00");
    expect(bouncing[index.net_sum!]).toBe("+$1,940.00");
    expect(bouncing[index.acknowledged!]).toBe("yes");
    expect(bouncing[index.reviewer_name!]).toBe("Ada, Lovelace");
    expect(bouncing[index.review_date!]).toBe("2027-01-02");
    expect(bouncing[index.note!]).toBe('Still "bouncing"');
  });

  it("neutralizes spreadsheet formula injection in untrusted text columns", () => {
    const rows = [
      sampleRow("2026-10", 10000, "=SUM(A1:A2)", "+cmd|' /C calc'!A0", 2),
      sampleRow("2026-11", 10000, "=SUM(A1:A2)", "+cmd|' /C calc'!A0", 3),
    ];
    const report = analyzeCloseDrift(rows);
    const fingerprint = report.exactRepeats[0]!.fingerprint;

    for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) {
      const csv = exportAuditCsv(report, [
        record({
          fingerprint,
          reviewerName: `${prefix}reviewer`,
          note: `${prefix}note, with "quotes"\nand newline`,
        }),
      ]);
      const parsed = parseCsvText(csv);
      const header = parsed[0]!;
      const data = parsed[1]!;
      const col = (name: string) => data[header.indexOf(name)]!;

      expect(col("labels").startsWith("'")).toBe(true);
      expect(col("account").startsWith("'")).toBe(true);
      expect(col("reviewer_name")).toBe(`'${prefix}reviewer`);
      expect(col("note")).toBe(`'${prefix}note, with "quotes"\nand newline`);
      expect(col("amount")).toBe("$100.00");
    }
  });

  it("neutralizes formula payloads in months, review dates, and leading whitespace/LF cases", () => {
    const payloads = ["=1+1", " =1+1", "\t+1+1", "\n@SUM(A1)", "\r\n-1+1"];
    for (const payload of payloads) {
      const rows = [
        sampleRow(`${payload} A`, 10000, "Rent", "1200", 2),
        sampleRow(`${payload} B`, 10000, "Rent", "1200", 3),
      ];
      const report = analyzeCloseDrift(rows);
      const finding = report.exactRepeats[0]!;
      const csv = exportAuditCsv(report, [
        record({
          fingerprint: finding.fingerprint,
          reviewerName: "Reviewer",
          reviewedAt: payload,
          note: "Note",
        }),
      ]);
      const parsed = parseCsvText(csv);
      const header = parsed[0]!;
      const data = parsed[1]!;
      const months = data[header.indexOf("months")]!;
      const reviewDate = data[header.indexOf("review_date")]!;
      expect(months.startsWith("'")).toBe(true);
      expect(months).toContain(payload);
      expect(reviewDate).toBe(`'${payload}`);
    }
  });

  it("uses RFC-4180 quoting for commas, quotes, and newlines in CSV", () => {
    const report = {
      exactRepeats: [],
      signFlips: [
        {
          kind: "sign_flip" as const,
          fingerprint: "signflip:1000",
          amountCents: 1000,
          absCents: 1000,
          netSumCents: 0,
          status: "likely_resolved" as const,
          occurrences: [],
          distinctPeriodCount: 2,
          distinctLabels: ["line, comma"],
          labelChanged: false,
        },
      ],
      roundingMatches: [],
      filteredBelowThresholdCount: 0,
    };
    const csv = exportAuditCsv(report, [
      record({
        fingerprint: "signflip:1000",
        reviewerName: 'Quote "Name"',
        note: "Line 1\nLine 2, with comma",
      }),
    ]);
    const parsed = parseCsvText(csv);
    const header = parsed[0]!;
    const data = parsed[1]!;
    expect(data[header.indexOf("labels")]).toBe("line, comma");
    expect(data[header.indexOf("reviewer_name")]).toBe('Quote "Name"');
    expect(data[header.indexOf("note")]).toBe("Line 1\nLine 2, with comma");
  });
});
