import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeCloseDrift } from "../src/engine";
import { detectColumns, normalizeRows, parseCsvText, parseSpreadsheetFile } from "../src/parser";
import { SAMPLE_CLOSE_CSV } from "../src/sample";
import {
  accountsFromFinding,
  addCalendarMonths,
  computeDatasetKey,
  evaluateSignOff,
  exportAuditCsv,
  exportAuditJson,
  loadSignOffs,
  listFileSetSignOffs,
  listRememberedCompanies,
  loadSignOffsForBooks,
  matchSignOff,
  moveFileSetSignOffsToCompany,
  removeSignOff,
  removeSignOffForBooks,
  saveSignOff,
  saveSignOffForBooks,
  type SignOffRecord,
} from "../src/signoff";
import type { DriftFinding } from "../src/engine";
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
        accounts: ["1200"],
      }),
      record({
        fingerprint: "signflip:194000",
        kind: "sign_flip",
        amountCents: 194000,
        reviewerName: "Ada",
        reviewedAt: "2027-01-02",
        note: "Still bouncing",
        accounts: ["1100"],
      }),
    ];
    const parsed = JSON.parse(exportAuditJson(report, signOffs, "2027-01-15"));
    expect(parsed.filteredBelowThresholdCount).toBe(2);
    expect(parsed.findings).toHaveLength(4);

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
      signOffStatus: "active",
      reaskReason: "",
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
      signOffStatus: "unreviewed",
      reaskReason: "",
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
      signOffStatus: "active",
      reaskReason: "",
      reviewerName: "Ada",
      reviewedAt: "2027-01-02",
      note: "Still bouncing",
    });

    expect(
      parsed.findings.some(
        (f: { fingerprint: string }) => f.fingerprint === "exact:194000",
      ),
    ).toBe(false);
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
        accounts: ["1100"],
      }),
    ];
    const csv = exportAuditCsv(report, signOffs, "2027-01-15");
    const rows = parseCsvText(csv);
    const header = rows[0]!;
    expect(header).toEqual([
      "company",
      "fingerprint",
      "finding_type",
      "status",
      "amount",
      "net_sum",
      "months",
      "labels",
      "account",
      "acknowledged",
      "sign_off_status",
      "reask_reason",
      "reviewer_name",
      "review_date",
      "note",
    ]);
    expect(rows).toHaveLength(5);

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
    expect(brad[index.sign_off_status!]).toBe("unreviewed");
    expect(brad[index.reask_reason!]).toBe("");
    expect(brad[index.reviewer_name!]).toBe("");

    const fee = byFp.get("exact:-3500")!;
    expect(fee[index.amount!]).toBe("-$35.00");
    expect(fee[index.net_sum!]).toBe("");
    expect(fee[index.acknowledged!]).toBe("no");
    expect(fee[index.sign_off_status!]).toBe("unreviewed");

    const resolved = byFp.get("signflip:285000")!;
    expect(resolved[index.status!]).toBe("likely_resolved");
    expect(resolved[index.net_sum!]).toBe("$0.00");
    expect(resolved[index.acknowledged!]).toBe("no");
    expect(resolved[index.sign_off_status!]).toBe("unreviewed");

    const bouncing = byFp.get("signflip:194000")!;
    expect(bouncing[index.status!]).toBe("bouncing");
    expect(bouncing[index.amount!]).toBe("$1,940.00");
    expect(bouncing[index.net_sum!]).toBe("+$1,940.00");
    expect(bouncing[index.acknowledged!]).toBe("yes");
    expect(bouncing[index.sign_off_status!]).toBe("active");
    expect(bouncing[index.reask_reason!]).toBe("");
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
      const csv = exportAuditCsv(
        report,
        [
          record({
            fingerprint,
            reviewerName: `${prefix}reviewer`,
            note: `${prefix}note, with "quotes"\nand newline`,
            accounts: ["+cmd|' /C calc'!A0"],
          }),
        ],
        "2026-12-31",
      );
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
      const csv = exportAuditCsv(
        report,
        [
          record({
            fingerprint: finding.fingerprint,
            reviewerName: "Reviewer",
            reviewedAt: payload,
            note: "Note",
            accounts: ["1200"],
          }),
        ],
        "2026-12-31",
      );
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
    const csv = exportAuditCsv(
      report,
      [
        record({
          fingerprint: "signflip:1000",
          reviewerName: 'Quote "Name"',
          note: "Line 1\nLine 2, with comma",
        }),
      ],
      "2026-12-31",
    );
    const parsed = parseCsvText(csv);
    const header = parsed[0]!;
    const data = parsed[1]!;
    expect(data[header.indexOf("labels")]).toBe("line, comma");
    expect(data[header.indexOf("reviewer_name")]).toBe('Quote "Name"');
    expect(data[header.indexOf("note")]).toBe("Line 1\nLine 2, with comma");
  });
});

function exactFinding(
  labels: string[],
  fingerprint = "exact:431200",
): DriftFinding {
  return {
    kind: "exact_repeat",
    fingerprint,
    amountCents: 431200,
    occurrences: [],
    distinctPeriodCount: 3,
    distinctLabels: labels,
    labelChanged: labels.length > 1,
  };
}

describe("sign-off expiration and re-ask rules", () => {
  it("adds three calendar months and clamps month-end dates", () => {
    expect(addCalendarMonths("2026-01-15", 3)).toBe("2026-04-15");
    expect(addCalendarMonths("2026-01-31", 3)).toBe("2026-04-30");
    expect(addCalendarMonths("2026-11-30", 3)).toBe("2027-02-28");
    expect(addCalendarMonths("2024-11-30", 3)).toBe("2025-02-28");
    expect(addCalendarMonths("2023-11-30", 3)).toBe("2024-02-29");
  });

  it("keeps a sign-off active the day before the 3-month boundary and expires on the boundary", () => {
    const finding = exactFinding(["timing"]);
    const signOff = record({
      reviewedAt: "2026-09-28",
      labels: ["timing"],
    });

    expect(evaluateSignOff(signOff, finding, "2026-12-27")).toMatchObject({
      status: "active",
      reaskReasons: [],
    });
    expect(evaluateSignOff(signOff, finding, "2026-12-28")).toMatchObject({
      status: "expired",
      reaskReasons: ["expired_after_3_months"],
    });
    expect(
      evaluateSignOff(signOff, finding, new Date(2026, 11, 27)).status,
    ).toBe("active");
    expect(
      evaluateSignOff(signOff, finding, new Date(2026, 11, 28)).status,
    ).toBe("expired");
  });

  it("re-asks when a new or altered label appears after sign-off", () => {
    const signOff = record({
      reviewedAt: "2026-12-01",
      labels: ["timing", "deposits in transit"],
    });
    expect(
      evaluateSignOff(
        signOff,
        exactFinding(["timing", "deposits in transit"]),
        "2026-12-15",
      ).status,
    ).toBe("active");
    expect(
      evaluateSignOff(
        signOff,
        exactFinding(["timing", "deposits in transit", "bank fees to research"]),
        "2026-12-15",
      ),
    ).toMatchObject({
      status: "expired",
      reaskReasons: ["label_changed"],
    });
    expect(
      evaluateSignOff(
        signOff,
        exactFinding(["timing", "bank fees to research"]),
        "2026-12-15",
      ).reaskReasons,
    ).toEqual(["label_changed"]);
  });

  it("does not re-ask when an older label simply drops out of the rolling window", () => {
    const signOff = record({
      reviewedAt: "2026-12-01",
      labels: ["timing", "deposits in transit", "bank fees to research"],
    });
    expect(
      evaluateSignOff(
        signOff,
        exactFinding(["deposits in transit", "bank fees to research"]),
        "2026-12-15",
      ),
    ).toMatchObject({
      status: "active",
      reaskReasons: [],
    });
  });

  it("reports both re-ask reasons when the sign-off is old and the labels changed", () => {
    const evaluation = evaluateSignOff(
      record({
        reviewedAt: "2026-09-01",
        labels: ["timing"],
      }),
      exactFinding(["bank fees to research"]),
      "2026-12-01",
    );
    expect(evaluation.status).toBe("expired");
    expect(evaluation.reaskReasons).toEqual([
      "expired_after_3_months",
      "label_changed",
    ]);
  });

  it("treats missing sign-offs as unreviewed", () => {
    expect(
      evaluateSignOff(undefined, exactFinding(["timing"]), "2026-12-28"),
    ).toEqual({
      status: "unreviewed",
      record: null,
      reaskReasons: [],
    });
  });

  it("loads v1 localStorage records without labels and expires them only by date", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);
    const datasetKey = "v1-dataset";
    storage.setItem(
      `recon-drift:signoffs:${datasetKey}`,
      JSON.stringify([
        {
          fingerprint: "exact:431200",
          kind: "exact_repeat",
          amountCents: 431200,
          reviewerName: "Brad",
          reviewedAt: "2026-10-15",
          note: "Known timing item",
        },
      ]),
    );

    const loaded = loadSignOffs(datasetKey);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.labels).toBeUndefined();
    expect(loaded[0]?.reviewerName).toBe("Brad");

    const finding = exactFinding(["timing", "deposits in transit"]);
    expect(evaluateSignOff(loaded[0], finding, "2026-12-28").status).toBe(
      "active",
    );
    expect(evaluateSignOff(loaded[0], finding, "2027-01-15")).toMatchObject({
      status: "expired",
      reaskReasons: ["expired_after_3_months"],
    });
  });

  it("re-confirms an expired sign-off with a fresh reviewer, date, and label snapshot", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);
    const datasetKey = "reconfirm";
    const original = record({
      reviewedAt: "2026-09-01",
      labels: ["timing"],
      reviewerName: "Brad",
    });
    expect(saveSignOff(original, datasetKey)).toEqual({ ok: true });

    const changed = exactFinding(["timing", "bank fees to research"]);
    expect(
      evaluateSignOff(loadSignOffs(datasetKey)[0], changed, "2026-12-15").status,
    ).toBe("expired");

    expect(
      saveSignOff(
        record({
          reviewerName: "Casey",
          reviewedAt: "2026-12-15",
          note: "Reconfirmed after label change",
          labels: ["timing", "bank fees to research"],
        }),
        datasetKey,
      ),
    ).toEqual({ ok: true });

    const refreshed = loadSignOffs(datasetKey);
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]?.reviewerName).toBe("Casey");
    expect(refreshed[0]?.labels).toEqual([
      "bank fees to research",
      "timing",
    ]);
    expect(evaluateSignOff(refreshed[0], changed, "2026-12-15").status).toBe(
      "active",
    );
  });

  it("exports expired sign-off status, re-ask reason, and prior reviewer context", async () => {
    const file = new File([SAMPLE_CLOSE_CSV], "sample.csv", { type: "text/csv" });
    const sheet = await parseSpreadsheetFile(file);
    const parsed = normalizeRows([sheet], detectColumns(sheet.headers));
    const report = analyzeCloseDrift(parsed.rows);
    const signOffs = [
      record({
        fingerprint: "exact:431200",
        reviewedAt: "2026-09-01",
        reviewerName: "Brad",
        note: "Old sign-off",
        labels: ["timing"],
        accounts: ["1200"],
      }),
      record({
        fingerprint: "signflip:194000",
        kind: "sign_flip",
        amountCents: 194000,
        reviewedAt: "2026-12-01",
        reviewerName: "Ada",
        note: "Watching bounce",
        labels: ["deposit timing"],
        accounts: ["1100"],
      }),
    ];

    const json = JSON.parse(exportAuditJson(report, signOffs, "2026-12-15"));
    const brad = json.findings.find(
      (f: { fingerprint: string }) => f.fingerprint === "exact:431200",
    );
    expect(brad).toMatchObject({
      acknowledged: false,
      signOffStatus: "expired",
      reaskReason: "expired_after_3_months; label_changed",
      reviewerName: "Brad",
      reviewedAt: "2026-09-01",
      note: "Old sign-off",
    });
    const bouncing = json.findings.find(
      (f: { fingerprint: string }) => f.fingerprint === "signflip:194000",
    );
    expect(bouncing).toMatchObject({
      acknowledged: true,
      signOffStatus: "active",
      reaskReason: "",
      reviewerName: "Ada",
    });
    expect(
      json.findings.filter(
        (f: { signOffStatus: string }) => f.signOffStatus === "active",
      ),
    ).toHaveLength(1);

    const csv = exportAuditCsv(report, signOffs, "2026-12-15");
    const rows = parseCsvText(csv);
    const header = rows[0]!;
    const byFp = new Map(
      rows.slice(1).map((row) => [row[header.indexOf("fingerprint")], row]),
    );
    const bradCsv = byFp.get("exact:431200")!;
    expect(bradCsv[header.indexOf("acknowledged")]).toBe("no");
    expect(bradCsv[header.indexOf("sign_off_status")]).toBe("expired");
    expect(bradCsv[header.indexOf("reask_reason")]).toBe(
      "expired_after_3_months; label_changed",
    );
    expect(bradCsv[header.indexOf("reviewer_name")]).toBe("Brad");
    expect(byFp.has("exact:194000")).toBe(false);
  });

  it("neutralizes formula payloads in the new sign-off status export columns", () => {
    const report = {
      exactRepeats: [
        {
          kind: "exact_repeat" as const,
          fingerprint: "exact:10000",
          amountCents: 10000,
          occurrences: [],
          distinctPeriodCount: 2,
          distinctLabels: ["rent"],
          labelChanged: false,
        },
      ],
      signFlips: [],
      roundingMatches: [],
      filteredBelowThresholdCount: 0,
    };
    const csv = exportAuditCsv(
      report,
      [
        record({
          fingerprint: "exact:10000",
          reviewerName: "=cmd",
          reviewedAt: "2026-12-01",
          note: "@note",
          labels: ["rent"],
        }),
      ],
      "2026-12-15",
    );
    const parsed = parseCsvText(csv);
    const header = parsed[0]!;
    const data = parsed[1]!;
    expect(data[header.indexOf("reviewer_name")]).toBe("'=cmd");
    expect(data[header.indexOf("note")]).toBe("'@note");
    expect(data[header.indexOf("sign_off_status")]).toBe("active");
    expect(data[header.indexOf("reask_reason")]).toBe("");
  });
});

function closeRow(
  period: string,
  amountCents: number,
  label: string,
  account: string,
  rowNumber: number,
): CloseRow {
  return {
    id: `close.csv:${rowNumber}`,
    period,
    periodKey: period,
    periodSortKey: `${period}-00`,
    amountCents,
    label,
    account,
    sourceFile: "close.csv",
    rowNumber,
  };
}

function rollingWindowRows(
  periods: string[],
  extras: Array<{
    period: string;
    amountCents: number;
    label: string;
    account: string;
  }> = [],
): CloseRow[] {
  const rows: CloseRow[] = [];
  let rowNumber = 1;
  for (const period of periods) {
    rows.push(
      closeRow(
        period,
        -3500,
        "Monthly bank maintenance fee",
        "6100",
        rowNumber++,
      ),
    );
  }
  for (const extra of extras) {
    rows.push(
      closeRow(
        extra.period,
        extra.amountCents,
        extra.label,
        extra.account,
        rowNumber++,
      ),
    );
  }
  return rows;
}

describe("month-to-month sign-off carry-over", () => {
  it("keeps a saved sign-off after the same books roll forward one month", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows(
      ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"],
      [
        { period: "2026-04", amountCents: 431200, label: "timing", account: "1200" },
        {
          period: "2026-05",
          amountCents: 431200,
          label: "deposits in transit",
          account: "1200",
        },
        {
          period: "2026-06",
          amountCents: 431200,
          label: "bank fees to research",
          account: "1200",
        },
      ],
    );
    const febJul = rollingWindowRows(
      ["2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07"],
      [
        { period: "2026-04", amountCents: 431200, label: "timing", account: "1200" },
        {
          period: "2026-05",
          amountCents: 431200,
          label: "deposits in transit",
          account: "1200",
        },
        {
          period: "2026-06",
          amountCents: 431200,
          label: "bank fees to research",
          account: "1200",
        },
        {
          period: "2026-07",
          amountCents: 431200,
          label: "bank fees to research",
          account: "1200",
        },
      ],
    );

    const janJunReport = analyzeCloseDrift(janJun);
    const fee = janJunReport.exactRepeats.find((finding) => finding.amountCents === -3500)!;
    expect(fee).toBeTruthy();

    expect(computeDatasetKey(janJun)).not.toBe(computeDatasetKey(febJul));

    expect(
      saveSignOffForBooks(
        record({
          fingerprint: fee.fingerprint,
          amountCents: fee.amountCents,
          labels: [...fee.distinctLabels],
          accounts: ["6100"],
        }),
        "files",
        janJun,
        "Northwind",
      ),
    ).toEqual({ ok: true });

    const febJulReport = analyzeCloseDrift(febJul);
    const carried = loadSignOffsForBooks(
      "files",
      febJul,
      [
        ...febJulReport.exactRepeats,
        ...febJulReport.signFlips,
        ...febJulReport.roundingMatches,
      ],
      "Northwind",
    );
    const rolledFee = febJulReport.exactRepeats.find(
      (finding) => finding.fingerprint === fee.fingerprint,
    )!;
    expect(matchSignOff(carried, rolledFee)?.reviewerName).toBe("Brad");
    expect(
      evaluateSignOff(matchSignOff(carried, rolledFee), rolledFee, "2026-12-31")
        .status,
    ).toBe("active");
  });

  it("re-asks with the prior reviewer when a rolled-forward item picks up a new label", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows(
      ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"],
      [
        { period: "2026-05", amountCents: 431200, label: "timing", account: "1200" },
        {
          period: "2026-06",
          amountCents: 431200,
          label: "deposits in transit",
          account: "1200",
        },
      ],
    );
    const febJul = rollingWindowRows(
      ["2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07"],
      [
        { period: "2026-05", amountCents: 431200, label: "timing", account: "1200" },
        {
          period: "2026-06",
          amountCents: 431200,
          label: "deposits in transit",
          account: "1200",
        },
        {
          period: "2026-07",
          amountCents: 431200,
          label: "unapplied cash",
          account: "1200",
        },
      ],
    );

    const original = analyzeCloseDrift(janJun).exactRepeats.find(
      (finding) => finding.amountCents === 431200,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: original.fingerprint,
        amountCents: original.amountCents,
        reviewerName: "Brad",
        reviewedAt: "2026-12-10",
        labels: [...original.distinctLabels],
        accounts: ["1200"],
      }),
      "files",
      janJun,
      "Northwind",
    );

    const rolledReport = analyzeCloseDrift(febJul);
    const rolled = rolledReport.exactRepeats.find(
      (finding) => finding.amountCents === 431200,
    )!;
    const carried = loadSignOffsForBooks("files", febJul, [
      ...rolledReport.exactRepeats,
      ...rolledReport.signFlips,
    ], "Northwind");
    const evaluation = evaluateSignOff(
      matchSignOff(carried, rolled),
      rolled,
      "2026-12-20",
    );
    expect(evaluation.status).toBe("expired");
    expect(evaluation.reaskReasons).toEqual(["label_changed"]);
    expect(evaluation.record?.reviewerName).toBe("Brad");
    expect(evaluation.record?.reviewedAt).toBe("2026-12-10");
  });

  it("keeps a rolled-forward sign-off active when an older label drops out of the window", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows(
      ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"],
      [
        { period: "2026-01", amountCents: 431200, label: "timing", account: "1200" },
        {
          period: "2026-05",
          amountCents: 431200,
          label: "deposits in transit",
          account: "1200",
        },
        {
          period: "2026-06",
          amountCents: 431200,
          label: "bank fees to research",
          account: "1200",
        },
      ],
    );
    const febJul = rollingWindowRows(
      ["2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07"],
      [
        {
          period: "2026-05",
          amountCents: 431200,
          label: "deposits in transit",
          account: "1200",
        },
        {
          period: "2026-06",
          amountCents: 431200,
          label: "bank fees to research",
          account: "1200",
        },
        {
          period: "2026-07",
          amountCents: 431200,
          label: "bank fees to research",
          account: "1200",
        },
      ],
    );

    const original = analyzeCloseDrift(janJun).exactRepeats.find(
      (finding) => finding.amountCents === 431200,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: original.fingerprint,
        amountCents: original.amountCents,
        reviewedAt: "2026-12-10",
        labels: [...original.distinctLabels],
        accounts: ["1200"],
      }),
      "files",
      janJun,
      "Northwind",
    );

    const rolledReport = analyzeCloseDrift(febJul);
    const rolled = rolledReport.exactRepeats.find(
      (finding) => finding.amountCents === 431200,
    )!;
    expect(rolled.distinctLabels).toEqual([
      "bank fees to research",
      "deposits in transit",
    ]);
    const carried = loadSignOffsForBooks("files", febJul, rolledReport.exactRepeats, "Northwind");
    expect(
      evaluateSignOff(matchSignOff(carried, rolled), rolled, "2026-12-20").status,
    ).toBe("active");
  });

  it("shows the expiry re-ask after 3 months on a rolled-forward load", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
    ]);
    const febJul = rollingWindowRows([
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
    const fee = analyzeCloseDrift(janJun).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Brad",
        reviewedAt: "2026-09-01",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      janJun,
      "Northwind",
    );

    const rolledReport = analyzeCloseDrift(febJul);
    const rolledFee = rolledReport.exactRepeats.find(
      (finding) => finding.fingerprint === fee.fingerprint,
    )!;
    const carried = loadSignOffsForBooks(
      "files",
      febJul,
      rolledReport.exactRepeats,
      "Northwind",
    );
    expect(
      evaluateSignOff(matchSignOff(carried, rolledFee), rolledFee, "2026-12-01"),
    ).toMatchObject({
      status: "expired",
      reaskReasons: ["expired_after_3_months"],
      record: { reviewerName: "Brad", reviewedAt: "2026-09-01" },
    });
  });

  it("does not share a sign-off across two companies with the same amount, account, and label", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const companyA = [
      closeRow("2026-01", -3500, "Monthly bank maintenance fee", "6100", 1),
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "6100", 2),
      closeRow("2026-01", 88000, "Company A prepaid rent", "1400", 3),
      closeRow("2026-02", 88000, "Company A prepaid rent", "1400", 4),
    ];
    const companyB = [
      closeRow("2026-01", -3500, "Monthly bank maintenance fee", "6100", 1),
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "6100", 2),
      closeRow("2026-01", 125000, "Company B prepaid insurance", "1410", 3),
      closeRow("2026-02", 125000, "Company B prepaid insurance", "1410", 4),
    ];
    const fee = analyzeCloseDrift(companyA).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Brad",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      companyA,
      "Company A",
    );

    const feeB = analyzeCloseDrift(companyB).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    const companyBLoad = loadSignOffsForBooks("files", companyB, [feeB], "Company B");
    expect(matchSignOff(companyBLoad, feeB)).toBeUndefined();
    const companyAReload = loadSignOffsForBooks("files", companyA, [fee], "Company A");
    expect(matchSignOff(companyAReload, fee)?.reviewerName).toBe("Brad");
  });

  it("does not attach a sign-off to the same amount on a different account", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const booksA = rollingWindowRows(
      ["2026-01", "2026-02"],
      [
        { period: "2026-01", amountCents: 431200, label: "timing", account: "1200" },
        { period: "2026-02", amountCents: 431200, label: "timing", account: "1200" },
      ],
    );
    const booksB = [
      closeRow("2026-01", 431200, "timing", "4500", 1),
      closeRow("2026-02", 431200, "timing", "4500", 2),
    ];
    const findingA = analyzeCloseDrift(booksA).exactRepeats.find(
      (finding) => finding.amountCents === 431200,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: findingA.fingerprint,
        amountCents: 431200,
        labels: [...findingA.distinctLabels],
        accounts: ["1200"],
      }),
      "files",
      booksA,
      "Northwind",
    );

    const reportB = analyzeCloseDrift(booksB);
    const findingB = reportB.exactRepeats[0]!;
    const loadedB = loadSignOffsForBooks("files", booksB, reportB.exactRepeats, "Northwind");
    expect(matchSignOff(loadedB, findingB)).toBeUndefined();
    expect(evaluateSignOff(matchSignOff(loadedB, findingB), findingB).status).toBe(
      "unreviewed",
    );
  });

  it("keeps built-in sample sign-offs separate from uploaded files", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const fee = analyzeCloseDrift(rows).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "sample",
      rows,
    );

    const fileLoad = loadSignOffsForBooks("files", rows, [fee]);
    expect(matchSignOff(fileLoad, fee)).toBeUndefined();
    const sampleLoad = loadSignOffsForBooks("sample", rows, [fee]);
    expect(matchSignOff(sampleLoad, fee)?.reviewerName).toBe("Brad");
  });

  it("loads v1/v2 dataset-key sign-offs for the same files without assigning them to a company", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
    ]);
    const febJul = rollingWindowRows([
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
    const janReport = analyzeCloseDrift(janJun);
    const fee = janReport.exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    storage.setItem(
      `recon-drift:signoffs:${computeDatasetKey(janJun)}`,
      JSON.stringify([
        {
          fingerprint: fee.fingerprint,
          kind: "exact_repeat",
          amountCents: fee.amountCents,
          reviewerName: "Brad",
          reviewedAt: "2026-12-01",
          note: "Known fee",
        },
      ]),
    );

    const sameFiles = loadSignOffsForBooks("files", janJun, janReport.exactRepeats);
    expect(matchSignOff(sameFiles, fee)?.reviewerName).toBe("Brad");

    const namedCompany = loadSignOffsForBooks(
      "files",
      janJun,
      janReport.exactRepeats,
      "Northwind",
    );
    expect(matchSignOff(namedCompany, fee)).toBeUndefined();

    const rolledReport = analyzeCloseDrift(febJul);
    const rolledFee = rolledReport.exactRepeats.find(
      (finding) => finding.fingerprint === fee.fingerprint,
    )!;
    const rolled = loadSignOffsForBooks(
      "files",
      febJul,
      rolledReport.exactRepeats,
    );
    expect(matchSignOff(rolled, rolledFee)).toBeUndefined();
  });

  it("does not silently reuse a v1/v2 sign-off after the files roll forward unless the original dataset was opened", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
    ]);
    const febJul = rollingWindowRows([
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
    const fee = analyzeCloseDrift(janJun).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    storage.setItem(
      `recon-drift:signoffs:${computeDatasetKey(janJun)}`,
      JSON.stringify([
        record({
          fingerprint: fee.fingerprint,
          amountCents: fee.amountCents,
          labels: [...fee.distinctLabels],
        }),
      ]),
    );

    const rolledReport = analyzeCloseDrift(febJul);
    const rolledFee = rolledReport.exactRepeats.find(
      (finding) => finding.fingerprint === fee.fingerprint,
    )!;
    const rolled = loadSignOffsForBooks(
      "files",
      febJul,
      rolledReport.exactRepeats,
    );
    expect(matchSignOff(rolled, rolledFee)).toBeUndefined();
  });

  it("re-confirms, undoes, and exports a carried-over sign-off", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
    ]);
    const febJul = rollingWindowRows([
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
    const fee = analyzeCloseDrift(janJun).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Brad",
        reviewedAt: "2026-09-01",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      janJun,
      "Northwind",
    );

    const rolledReport = analyzeCloseDrift(febJul);
    const rolledFee = rolledReport.exactRepeats.find(
      (finding) => finding.fingerprint === fee.fingerprint,
    )!;
    let carried = loadSignOffsForBooks("files", febJul, rolledReport.exactRepeats, "Northwind");
    expect(
      evaluateSignOff(matchSignOff(carried, rolledFee), rolledFee, "2026-12-15")
        .status,
    ).toBe("expired");

    expect(
      saveSignOffForBooks(
        record({
          fingerprint: rolledFee.fingerprint,
          amountCents: rolledFee.amountCents,
          reviewerName: "Casey",
          reviewedAt: "2026-12-15",
          note: "Reconfirmed",
          labels: [...rolledFee.distinctLabels],
          accounts: ["6100"],
        }),
        "files",
        febJul,
        "Northwind",
      ),
    ).toEqual({ ok: true });
    carried = loadSignOffsForBooks("files", febJul, rolledReport.exactRepeats, "Northwind");
    expect(
      evaluateSignOff(matchSignOff(carried, rolledFee), rolledFee, "2026-12-15")
        .status,
    ).toBe("active");

    const json = JSON.parse(
      exportAuditJson(rolledReport, carried, "2026-12-15", "Northwind"),
    );
    const exported = json.findings.find(
      (finding: { fingerprint: string }) =>
        finding.fingerprint === rolledFee.fingerprint,
    );
    expect(json.company).toBe("Northwind");
    expect(exported).toMatchObject({
      company: "Northwind",
      acknowledged: true,
      signOffStatus: "active",
      reviewerName: "Casey",
    });
    expect(
      json.findings.filter(
        (finding: { signOffStatus: string }) => finding.signOffStatus === "active",
      ),
    ).toHaveLength(1);

    const csv = exportAuditCsv(rolledReport, carried, "2026-12-15", "Northwind");
    expect(csv).toContain("Casey");
    expect(csv).toContain("Northwind");
    expect(csv).toContain("active");

    expect(
      removeSignOffForBooks(rolledFee.fingerprint, ["6100"], "files", febJul, "Northwind"),
    ).toEqual({ ok: true });
    carried = loadSignOffsForBooks("files", febJul, rolledReport.exactRepeats, "Northwind");
    expect(matchSignOff(carried, rolledFee)).toBeUndefined();
  });

  it("does not carry account-less sign-offs across a rolled-forward load", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = [
      closeRow("2026-01", -3500, "Monthly bank maintenance fee", "", 1),
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "", 2),
    ];
    const febMar = [
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "", 1),
      closeRow("2026-03", -3500, "Monthly bank maintenance fee", "", 2),
    ];
    const fee = analyzeCloseDrift(janJun).exactRepeats[0]!;
    expect(
      saveSignOffForBooks(
        record({
          fingerprint: fee.fingerprint,
          amountCents: fee.amountCents,
          labels: [...fee.distinctLabels],
          accounts: [],
        }),
        "files",
        janJun,
      ),
    ).toEqual({ ok: true });

    const sameLoad = loadSignOffsForBooks("files", janJun, [fee]);
    expect(matchSignOff(sameLoad, fee)?.reviewerName).toBe("Brad");

    const rolledReport = analyzeCloseDrift(febMar);
    const rolledFee = rolledReport.exactRepeats[0]!;
    const rolled = loadSignOffsForBooks("files", febMar, [rolledFee]);
    expect(matchSignOff(rolled, rolledFee)).toBeUndefined();
  });

  it("does not carry unnamed sign-offs across a different file set", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = rollingWindowRows([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
    ]);
    const febJul = rollingWindowRows([
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
    const fee = analyzeCloseDrift(janJun).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      janJun,
    );

    const sameLoad = loadSignOffsForBooks("files", janJun, [fee]);
    expect(matchSignOff(sameLoad, fee)?.reviewerName).toBe("Brad");

    const rolledReport = analyzeCloseDrift(febJul);
    const rolledFee = rolledReport.exactRepeats.find(
      (finding) => finding.fingerprint === fee.fingerprint,
    )!;
    const rolled = loadSignOffsForBooks("files", febJul, [rolledFee]);
    expect(matchSignOff(rolled, rolledFee)).toBeUndefined();
  });

  it("carries account-less sign-offs across months once a company is named", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const janJun = [
      closeRow("2026-01", -3500, "Monthly bank maintenance fee", "", 1),
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "", 2),
    ];
    const febMar = [
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "", 1),
      closeRow("2026-03", -3500, "Monthly bank maintenance fee", "", 2),
    ];
    const fee = analyzeCloseDrift(janJun).exactRepeats[0]!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        labels: [...fee.distinctLabels],
        accounts: [],
      }),
      "files",
      janJun,
      "Northwind",
    );

    const rolledReport = analyzeCloseDrift(febMar);
    const rolledFee = rolledReport.exactRepeats[0]!;
    const rolled = loadSignOffsForBooks(
      "files",
      febMar,
      [rolledFee],
      "Northwind",
    );
    expect(matchSignOff(rolled, rolledFee)?.reviewerName).toBe("Brad");
    expect(listRememberedCompanies()).toEqual(["Northwind"]);
  });

  it("keeps save, re-confirm, and undo isolated between companies", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const rows = [
      closeRow("2026-01", -3500, "Monthly bank maintenance fee", "6100", 1),
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "6100", 2),
    ];
    const fee = analyzeCloseDrift(rows).exactRepeats[0]!;
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Brad",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      rows,
      "Company A",
    );
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Ada",
        reviewedAt: "2026-12-20",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      rows,
      "Company B",
    );

    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Company A"),
        fee,
      )?.reviewerName,
    ).toBe("Brad");
    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Company B"),
        fee,
      )?.reviewerName,
    ).toBe("Ada");

    removeSignOffForBooks(fee.fingerprint, ["6100"], "files", rows, "Company A");
    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Company A"),
        fee,
      ),
    ).toBeUndefined();
    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Company B"),
        fee,
      )?.reviewerName,
    ).toBe("Ada");
    expect(listRememberedCompanies()).toEqual(["Company A", "Company B"]);
  });

  it("includes the company in audit exports and neutralizes formula payloads", () => {
    const rows = [
      closeRow("2026-01", -3500, "Monthly bank maintenance fee", "6100", 1),
      closeRow("2026-02", -3500, "Monthly bank maintenance fee", "6100", 2),
    ];
    const report = analyzeCloseDrift(rows);
    const json = JSON.parse(
      exportAuditJson(report, [], "2026-12-15", "=Northwind"),
    );
    expect(json.company).toBe("=Northwind");
    expect(json.findings[0]?.company).toBe("=Northwind");

    const csv = exportAuditCsv(report, [], "2026-12-15", "=Northwind");
    const parsed = parseCsvText(csv);
    const header = parsed[0]!;
    expect(header[0]).toBe("company");
    expect(parsed[1]![0]).toBe("'=Northwind");
  });

  it("moves unnamed and v1/v2 file-set sign-offs into a named company without overwriting", () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const report = analyzeCloseDrift(rows);
    const fee = report.exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;

    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Brad",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      rows,
    );
    expect(
      matchSignOff(loadSignOffsForBooks("files", rows, [fee]), fee)?.reviewerName,
    ).toBe("Brad");
    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Northwind"),
        fee,
      ),
    ).toBeUndefined();
    expect(listFileSetSignOffs(rows)).toHaveLength(1);

    expect(
      moveFileSetSignOffsToCompany(rows, report.exactRepeats, "Northwind"),
    ).toEqual({ ok: true });
    expect(listFileSetSignOffs(rows)).toEqual([]);
    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Northwind"),
        fee,
      )?.reviewerName,
    ).toBe("Brad");

    storage.setItem(
      `recon-drift:signoffs:${computeDatasetKey(rows)}`,
      JSON.stringify([
        {
          fingerprint: fee.fingerprint,
          kind: "exact_repeat",
          amountCents: fee.amountCents,
          reviewerName: "Legacy Reviewer",
          reviewedAt: "2026-11-01",
          note: "v1 record",
        },
      ]),
    );
    saveSignOffForBooks(
      record({
        fingerprint: fee.fingerprint,
        amountCents: fee.amountCents,
        reviewerName: "Casey",
        reviewedAt: "2026-12-20",
        labels: [...fee.distinctLabels],
        accounts: ["6100"],
      }),
      "files",
      rows,
      "Northwind",
    );
    expect(
      moveFileSetSignOffsToCompany(rows, report.exactRepeats, "Northwind"),
    ).toEqual({ ok: true });
    expect(
      matchSignOff(
        loadSignOffsForBooks("files", rows, [fee], "Northwind"),
        fee,
      )?.reviewerName,
    ).toBe("Casey");
    expect(listFileSetSignOffs(rows)[0]?.reviewerName).toBe("Legacy Reviewer");
  });

  it("migrates v1/v2 sample sign-offs into the sample store and keeps undo from restoring them", async () => {
    const storage = makeStorage();
    vi.stubGlobal("localStorage", storage);

    const file = new File([SAMPLE_CLOSE_CSV], "brad-6-month-sample-close.csv", {
      type: "text/csv",
    });
    const sheet = await parseSpreadsheetFile(file);
    const parsed = normalizeRows([sheet], detectColumns(sheet.headers));
    const report = analyzeCloseDrift(parsed.rows);
    const fee = report.exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;

    storage.setItem(
      `recon-drift:signoffs:${computeDatasetKey(parsed.rows)}`,
      JSON.stringify([
        {
          fingerprint: fee.fingerprint,
          kind: "exact_repeat",
          amountCents: fee.amountCents,
          reviewerName: "Brad",
          reviewedAt: "2026-12-01",
          note: "Sample v1 sign-off",
        },
      ]),
    );

    const migrated = loadSignOffsForBooks(
      "sample",
      parsed.rows,
      report.exactRepeats,
    );
    expect(matchSignOff(migrated, fee)?.reviewerName).toBe("Brad");
    expect(listFileSetSignOffs(parsed.rows)).toEqual([]);
    expect(
      storage.getItem(`recon-drift:signoffs:v3:sample`),
    ).toContain("Brad");

    expect(
      removeSignOffForBooks(
        fee.fingerprint,
        ["6100"],
        "sample",
        parsed.rows,
      ),
    ).toEqual({ ok: true });
    const afterUndo = loadSignOffsForBooks(
      "sample",
      parsed.rows,
      report.exactRepeats,
    );
    expect(matchSignOff(afterUndo, fee)).toBeUndefined();
    expect(listFileSetSignOffs(parsed.rows)).toEqual([]);
  });
});

describe("exact account matching for sign-offs", () => {
  let storage: Storage;
  const company = "Northwind";
  const fixedDate = "2027-01-15";
  const label = "Monthly bank maintenance fee";

  beforeEach(() => {
    storage = makeStorage();
    vi.stubGlobal("localStorage", storage);
  });

  function feeFinding(rows: CloseRow[]): DriftFinding {
    return analyzeCloseDrift(rows).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
  }

  function accountRows(periods: string[], account: string): CloseRow[] {
    return periods.map((period, index) =>
      closeRow(period, -3500, label, account, index + 1),
    );
  }

  function saveFromFinding(finding: DriftFinding, rows: CloseRow[]) {
    return saveSignOffForBooks(
      record({
        fingerprint: finding.fingerprint,
        kind: finding.kind,
        amountCents: finding.amountCents,
        labels: [...finding.distinctLabels],
        accounts: accountsFromFinding(finding),
      }),
      "files",
      rows,
      company,
    );
  }

  it("does not carry an account-less company sign-off onto an account", () => {
    const sourceRows = accountRows(["2026-01", "2026-02"], "");
    expect(saveFromFinding(feeFinding(sourceRows), sourceRows)).toEqual({
      ok: true,
    });

    for (const rows of [
      rollingWindowRows(["2026-02", "2026-03"]),
      accountRows(["2026-03", "2026-04"], "4500"),
    ]) {
      const finding = feeFinding(rows);
      const loaded = loadSignOffsForBooks("files", rows, [finding], company);
      expect(matchSignOff(loaded, finding)).toBeUndefined();
      expect(
        evaluateSignOff(matchSignOff(loaded, finding), finding, fixedDate).status,
      ).toBe("unreviewed");
    }
  });

  it("treats a stored company sign-off with no accounts field like an empty list", () => {
    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const finding = feeFinding(rows);
    expect(
      saveSignOffForBooks(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
        }),
        "files",
        rows,
        company,
      ),
    ).toEqual({ ok: true });

    const loaded = loadSignOffsForBooks("files", rows, [finding], company);
    expect(matchSignOff(loaded, finding)).toBeUndefined();
    expect(
      evaluateSignOff(matchSignOff(loaded, finding), finding, fixedDate).status,
    ).toBe("unreviewed");
  });

  it("leaves an item unreviewed after undo when an account-less company sign-off exists", () => {
    const accountlessRows = accountRows(["2026-01", "2026-02"], "");
    const accountless = feeFinding(accountlessRows);
    const accountRows6100 = rollingWindowRows(["2026-01", "2026-02"]);
    const finding = feeFinding(accountRows6100);
    expect(saveFromFinding(accountless, accountlessRows)).toEqual({ ok: true });
    expect(saveFromFinding(finding, accountRows6100)).toEqual({ ok: true });

    expect(
      removeSignOffForBooks(
        finding.fingerprint,
        ["6100"],
        "files",
        accountRows6100,
        company,
      ),
    ).toEqual({ ok: true });

    const afterUndo = loadSignOffsForBooks(
      "files",
      accountRows6100,
      [finding],
      company,
    );
    expect(matchSignOff(afterUndo, finding)).toBeUndefined();
    expect(
      evaluateSignOff(matchSignOff(afterUndo, finding), finding, fixedDate).status,
    ).toBe("unreviewed");

    const accountlessLoaded = loadSignOffsForBooks(
      "files",
      accountlessRows,
      [accountless],
      company,
    );
    expect(matchSignOff(accountlessLoaded, accountless)?.reviewerName).toBe(
      "Brad",
    );
    expect(
      evaluateSignOff(
        matchSignOff(accountlessLoaded, accountless),
        accountless,
        fixedDate,
      ).status,
    ).toBe("active");
  });

  it("exports an account-less company sign-off as unreviewed on an account", () => {
    const accountlessRows = accountRows(["2026-01", "2026-02"], "");
    expect(saveFromFinding(feeFinding(accountlessRows), accountlessRows)).toEqual({
      ok: true,
    });

    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const report = analyzeCloseDrift(rows);
    const finding = report.exactRepeats.find(
      (item) => item.amountCents === -3500,
    )!;
    const signOffs = loadSignOffsForBooks("files", rows, [finding], company);
    const json = JSON.parse(exportAuditJson(report, signOffs, fixedDate, company));
    const exported = json.findings.find(
      (item: { fingerprint: string }) => item.fingerprint === finding.fingerprint,
    );
    expect(exported).toMatchObject({
      signOffStatus: "unreviewed",
      acknowledged: false,
    });
  });

  it("still matches a legacy sign-off on its own file set", () => {
    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const finding = feeFinding(rows);
    expect(
      saveSignOff(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    const loaded = loadSignOffsForBooks("files", rows, [finding]);
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");
    expect(
      evaluateSignOff(matchSignOff(loaded, finding), finding, fixedDate).status,
    ).toBe("active");
  });

  it("keeps sample sign-offs separate per account list", () => {
    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const finding = feeFinding(rows);
    const sampleRecord = (reviewerName: string, accounts: string[]) =>
      record({
        fingerprint: finding.fingerprint,
        kind: finding.kind,
        amountCents: finding.amountCents,
        labels: [...finding.distinctLabels],
        reviewerName,
        accounts,
      });
    expect(
      saveSignOffForBooks(sampleRecord("Brad", ["6100"]), "sample", rows),
    ).toEqual({ ok: true });
    expect(
      saveSignOffForBooks(sampleRecord("Ada", []), "sample", rows),
    ).toEqual({ ok: true });

    let loaded = loadSignOffsForBooks("sample", rows, [finding]);
    expect(loaded).toHaveLength(2);
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");
    expect(
      matchSignOff(
        loaded.filter((item) => (item.accounts ?? []).length === 0),
        finding,
      ),
    ).toBeUndefined();

    expect(
      removeSignOffForBooks(finding.fingerprint, [], "sample", rows),
    ).toEqual({ ok: true });
    loaded = loadSignOffsForBooks("sample", rows, [finding]);
    expect(loaded.map((item) => item.accounts)).toEqual([["6100"]]);
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");
  });

  it("still matches and undoes a legacy sample sign-off hidden at migration", async () => {
    const file = new File([SAMPLE_CLOSE_CSV], "sample.csv", { type: "text/csv" });
    const sheet = await parseSpreadsheetFile(file);
    const parsed = normalizeRows([sheet], detectColumns(sheet.headers));
    const reportOn = analyzeCloseDrift(parsed.rows, { includeRounding: true });
    const rounding = reportOn.roundingMatches[0]!;

    expect(
      saveSignOff(
        record({
          fingerprint: rounding.fingerprint,
          kind: rounding.kind,
          amountCents: rounding.amountCents,
          labels: [...rounding.distinctLabels],
          accounts: accountsFromFinding(rounding),
        }),
        computeDatasetKey(parsed.rows),
      ),
    ).toEqual({ ok: true });

    const reportOff = analyzeCloseDrift(parsed.rows);
    loadSignOffsForBooks("sample", parsed.rows, [
      ...reportOff.exactRepeats,
      ...reportOff.signFlips,
      ...reportOff.roundingMatches,
    ]);
    const loaded = loadSignOffsForBooks("sample", parsed.rows, [
      ...reportOn.exactRepeats,
      ...reportOn.signFlips,
      ...reportOn.roundingMatches,
    ]);
    expect(matchSignOff(loaded, rounding)?.reviewerName).toBe("Brad");
    expect(
      evaluateSignOff(matchSignOff(loaded, rounding), rounding, fixedDate).status,
    ).toBe("active");

    expect(
      removeSignOffForBooks(
        rounding.fingerprint,
        accountsFromFinding(rounding),
        "sample",
        parsed.rows,
      ),
    ).toEqual({ ok: true });
    const afterUndo = loadSignOffsForBooks("sample", parsed.rows, [
      ...reportOn.exactRepeats,
      ...reportOn.signFlips,
      ...reportOn.roundingMatches,
    ]);
    expect(matchSignOff(afterUndo, rounding)).toBeUndefined();
  });
});

describe("moving sign-offs into a company", () => {
  let storage: Storage;
  const company = "Northwind";

  beforeEach(() => {
    storage = makeStorage();
    vi.stubGlobal("localStorage", storage);
  });

  function feeFinding(rows: CloseRow[]): DriftFinding {
    return analyzeCloseDrift(rows).exactRepeats.find(
      (finding) => finding.amountCents === -3500,
    )!;
  }

  function accountRows(periods: string[], account: string): CloseRow[] {
    return periods.map((period, index) =>
      closeRow(
        period,
        -3500,
        "Monthly bank maintenance fee",
        account,
        index + 1,
      ),
    );
  }

  it("keeps the account of a hidden legacy sign-off", () => {
    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const finding = feeFinding(rows);
    expect(
      saveSignOff(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    expect(moveFileSetSignOffsToCompany(rows, [], company)).toEqual({ ok: true });

    const stored = loadSignOffsForBooks("files", rows, [], company);
    expect(
      stored.find((item) => item.fingerprint === finding.fingerprint)?.accounts,
    ).toEqual(["6100"]);
    const loaded = loadSignOffsForBooks("files", rows, [finding], company);
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");
  });

  it("keeps the account of a hidden rounding sign-off", () => {
    const rows = [
      closeRow("2026-01", 84200, "FX settlement rounding", "6100", 1),
      closeRow("2026-02", 84245, "FX settlement rounding", "6100", 2),
    ];
    const finding = analyzeCloseDrift(rows, { includeRounding: true })
      .roundingMatches[0]!;
    expect(
      saveSignOff(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    expect(moveFileSetSignOffsToCompany(rows, [], company)).toEqual({ ok: true });

    const stored = loadSignOffsForBooks("files", rows, [], company);
    expect(
      stored.find((item) => item.fingerprint === finding.fingerprint)?.accounts,
    ).toEqual(["6100"]);
    const report = analyzeCloseDrift(rows, { includeRounding: true });
    const loaded = loadSignOffsForBooks(
      "files",
      rows,
      [
        ...report.exactRepeats,
        ...report.signFlips,
        ...report.roundingMatches,
      ],
      company,
    );
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");

    const otherRows = [
      closeRow("2026-01", 84200, "FX settlement rounding", "4500", 1),
      closeRow("2026-02", 84245, "FX settlement rounding", "4500", 2),
    ];
    const otherFinding = analyzeCloseDrift(otherRows, {
      includeRounding: true,
    }).roundingMatches[0]!;
    expect(otherFinding.fingerprint).toBe(finding.fingerprint);
    const otherLoaded = loadSignOffsForBooks(
      "files",
      otherRows,
      [otherFinding],
      company,
    );
    expect(matchSignOff(otherLoaded, otherFinding)).toBeUndefined();
  });

  it("resolves a hidden rounding sign-off using its fingerprint bounds", () => {
    const rows = [
      closeRow("2026-01", 2450, "FX settlement rounding", "6100", 1),
      closeRow("2026-02", 2500, "FX settlement rounding", "6100", 2),
      closeRow("2026-03", 2550, "FX settlement rounding", "6100", 3),
      closeRow("2026-04", 2590, "FX settlement rounding", "6100", 4),
    ];
    const report = analyzeCloseDrift(rows, { includeRounding: true });
    expect(report.roundingMatches.map((item) => item.fingerprint)).toEqual([
      "rounding:2500:2590",
    ]);
    const finding = report.roundingMatches[0]!;
    expect(
      saveSignOff(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    expect(moveFileSetSignOffsToCompany(rows, [], company)).toEqual({ ok: true });

    const stored = loadSignOffsForBooks("files", rows, [], company);
    expect(
      stored.find((item) => item.fingerprint === finding.fingerprint)?.accounts,
    ).toEqual(["6100"]);
  });

  it("leaves an unresolvable legacy sign-off on its file set", () => {
    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    expect(
      saveSignOff(
        record({
          fingerprint: "exact:999900",
          amountCents: 999900,
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    expect(moveFileSetSignOffsToCompany(rows, [], company)).toEqual({ ok: true });

    expect(listFileSetSignOffs(rows)).toMatchObject([
      { fingerprint: "exact:999900" },
    ]);
    expect(loadSignOffsForBooks("files", rows, [], company)).toEqual([]);
  });

  it("does not treat an account-less company sign-off as a conflict", () => {
    const rows = rollingWindowRows(["2026-01", "2026-02"]);
    const finding = feeFinding(rows);
    expect(
      saveSignOffForBooks(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          reviewerName: "Ada",
          labels: [...finding.distinctLabels],
          accounts: [],
        }),
        "files",
        rows,
        company,
      ),
    ).toEqual({ ok: true });
    expect(
      saveSignOff(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
          accounts: ["6100"],
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    expect(moveFileSetSignOffsToCompany(rows, [finding], company)).toEqual({
      ok: true,
    });

    expect(listFileSetSignOffs(rows)).toEqual([]);
    const loaded = loadSignOffsForBooks("files", rows, [finding], company);
    expect(loaded).toHaveLength(2);
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");

    const accountlessRows = accountRows(["2026-01", "2026-02"], "");
    const accountless = feeFinding(accountlessRows);
    const loadedAccountless = loadSignOffsForBooks(
      "files",
      accountlessRows,
      [accountless],
      company,
    );
    expect(matchSignOff(loadedAccountless, accountless)?.reviewerName).toBe(
      "Ada",
    );
  });

  it("still moves a hidden legacy sign-off when the data has no accounts", () => {
    const rows = accountRows(["2026-01", "2026-02"], "");
    const finding = feeFinding(rows);
    expect(
      saveSignOff(
        record({
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          labels: [...finding.distinctLabels],
        }),
        computeDatasetKey(rows),
      ),
    ).toEqual({ ok: true });

    expect(moveFileSetSignOffsToCompany(rows, [], company)).toEqual({ ok: true });

    expect(listFileSetSignOffs(rows)).toEqual([]);
    const loaded = loadSignOffsForBooks("files", rows, [finding], company);
    expect(matchSignOff(loaded, finding)?.reviewerName).toBe("Brad");
  });
});
