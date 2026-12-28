import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  cellToString,
  detectColumns,
  inferPeriodFromFilename,
  normalizeRows,
  parseCsvText,
  parsePeriodSortKey,
  parseSpreadsheetFile,
} from "../src/parser";
import type { ColumnMapping, ParsedSheet } from "../src/types";

describe("parseCsvText", () => {
  it("parses simple CSV with LF and CRLF line endings", () => {
    expect(parseCsvText("a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsvText("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("strips a UTF-8 BOM", () => {
    expect(parseCsvText("\ufeffPeriod,Amount\n2026-10,100")).toEqual([
      ["Period", "Amount"],
      ["2026-10", "100"],
    ]);
  });

  it("handles quoted commas, quotes, and newlines", () => {
    const text =
      'label,amount,note\r\n"Rent, office","$1,234.00","line 1\nline 2"\r\n"said ""hi""",10,ok';
    expect(parseCsvText(text)).toEqual([
      ["label", "amount", "note"],
      ["Rent, office", "$1,234.00", "line 1\nline 2"],
      ['said "hi"', "10", "ok"],
    ]);
  });

  it("handles empty fields, empty quoted fields, and trailing newlines", () => {
    expect(parseCsvText("a,,c\n,\"\",\n")).toEqual([
      ["a", "", "c"],
      ["", "", ""],
    ]);
    expect(parseCsvText("")).toEqual([]);
    expect(parseCsvText('""')).toEqual([[""]]);
  });

  it("rejects malformed quotes", () => {
    expect(() => parseCsvText('"unterminated')).toThrow(/unterminated/i);
    expect(() => parseCsvText('"a"b')).toThrow(/after closing quote/i);
    expect(() => parseCsvText('ab"c')).toThrow(/unquoted field/i);
  });
});

function makeXlsx(rows: (string | number)[][]): ArrayBuffer {
  const colName = (index: number): string => {
    let name = "";
    let n = index + 1;
    while (n > 0) {
      const rem = (n - 1) % 26;
      name = String.fromCharCode(65 + rem) + name;
      n = Math.floor((n - 1) / 26);
    }
    return name;
  };
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sheetRows = rows
    .map((row, r) => {
      const cells = row
        .map((value, c) => {
          const ref = `${colName(c)}${r + 1}`;
          if (typeof value === "number") {
            return `<c r="${ref}"><v>${value}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${escape(value)}</t></is></c>`;
        })
        .join("");
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join("");

  const files = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>${sheetRows}</sheetData>
</worksheet>`,
  };
  const zipped: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    zipped[name] = strToU8(content);
  }
  const bytes = zipSync(zipped);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

describe("parseSpreadsheetFile", () => {
  it("parses a CSV File into headers and body rows", async () => {
    const file = new File(
      ["Period,Amount,Description\r\n2026-10,\"$4,312.00\",Rent\r\n"],
      "2026-10-close.csv",
      { type: "text/csv" },
    );
    const sheet = await parseSpreadsheetFile(file);
    expect(sheet).toEqual({
      fileName: "2026-10-close.csv",
      inferredPeriod: "2026-10",
      headers: ["Period", "Amount", "Description"],
      rows: [["2026-10", "$4,312.00", "Rent"]],
    });
  });

  it("parses an XLSX File and converts cells to strings", async () => {
    const bytes = makeXlsx([
      ["Period", "Amount", "Description"],
      ["2026-10", 1234.5, "Software"],
    ]);
    const file = new File([bytes], "Oct_2026.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const sheet = await parseSpreadsheetFile(file);
    expect(sheet).toEqual({
      fileName: "Oct_2026.xlsx",
      inferredPeriod: "2026-10",
      headers: ["Period", "Amount", "Description"],
      rows: [["2026-10", "1234.5", "Software"]],
    });
  });

  it("formats UTC-midnight Excel dates without shifting in negative-offset timezones", () => {
    const nodeProcess = (
      globalThis as unknown as {
        process?: { env: Record<string, string | undefined> };
      }
    ).process;
    const originalTz = nodeProcess?.env.TZ;
    if (nodeProcess) nodeProcess.env.TZ = "America/Los_Angeles";
    try {
      const formatted = cellToString(new Date("2026-11-01T00:00:00Z"));
      expect(formatted).toBe("2026-11-01");
      const result = normalizeRows(
        [
          {
            fileName: "dates.csv",
            inferredPeriod: null,
            headers: ["Period", "Amount", "Description"],
            rows: [[formatted, "100", "November close"]],
          },
        ],
        { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
      );
      expect(result.rows[0]?.periodKey).toBe("2026-11");
    } finally {
      if (nodeProcess) {
        if (originalTz === undefined) delete nodeProcess.env.TZ;
        else nodeProcess.env.TZ = originalTz;
      }
    }
  });

  it("synthesizes headers for a headerless CSV and keeps the first row as data", async () => {
    const file = new File(
      ["2026-10,100,Rent\n2026-11,200,Refund\n"],
      "headerless.csv",
      { type: "text/csv" },
    );
    const sheet = await parseSpreadsheetFile(file);
    expect(sheet.headers).toEqual(["Column 1", "Column 2", "Column 3"]);
    expect(sheet.rows).toEqual([
      ["2026-10", "100", "Rent"],
      ["2026-11", "200", "Refund"],
    ]);
  });

  it("skips a title/preamble row before the real header row", async () => {
    const file = new File(
      ["Acme Close Report\nPeriod,Amount,Description\n2026-10,100,Rent\n"],
      "preamble.csv",
      { type: "text/csv" },
    );
    const sheet = await parseSpreadsheetFile(file);
    expect(sheet.headers).toEqual(["Period", "Amount", "Description"]);
    expect(sheet.rows).toEqual([["2026-10", "100", "Rent"]]);
  });

  it("rejects unsupported extensions with a clear message", async () => {
    const file = new File(["a,b"], "close.xls", { type: "application/vnd.ms-excel" });
    await expect(parseSpreadsheetFile(file)).rejects.toThrow(/\.csv.*\.xlsx/);
  });
});

describe("inferPeriodFromFilename", () => {
  it("infers year-month, month-year, and bare month names", () => {
    expect(inferPeriodFromFilename("2026-10-close.csv")).toBe("2026-10");
    expect(inferPeriodFromFilename("Oct_2026.xlsx")).toBe("2026-10");
    expect(inferPeriodFromFilename("October 2026.xlsx")).toBe("2026-10");
    expect(inferPeriodFromFilename("2026_03_balance.csv")).toBe("2026-03");
    expect(inferPeriodFromFilename("Nov-26.xlsx")).toBe("2026-11");
    expect(inferPeriodFromFilename("october.csv")).toBe("Oct");
    expect(inferPeriodFromFilename("nov.csv")).toBe("Nov");
    expect(inferPeriodFromFilename("December.xlsx")).toBe("Dec");
    expect(inferPeriodFromFilename("2026-Q4.xlsx")).toBe("2026-Q4");
    expect(inferPeriodFromFilename("March-2025-close.csv")).toBe("2025-03");
  });

  it("returns null when no period is present", () => {
    expect(inferPeriodFromFilename("close.csv")).toBeNull();
    expect(inferPeriodFromFilename("random.xlsx")).toBeNull();
    expect(inferPeriodFromFilename("2026.doc")).toBeNull();
  });
});

describe("parsePeriodSortKey", () => {
  it("normalizes supported period formats into sortable keys", () => {
    expect(parsePeriodSortKey("2026-10")).toBe("2026-10-00");
    expect(parsePeriodSortKey("2026-10-31")).toBe("2026-10-31");
    expect(parsePeriodSortKey("10/2026")).toBe("2026-10-00");
    expect(parsePeriodSortKey("Oct 2026")).toBe("2026-10-00");
    expect(parsePeriodSortKey("Oct-26")).toBe("2026-10-00");
    expect(parsePeriodSortKey("2026-Q4")).toBe("2026-12-00");
    expect(parsePeriodSortKey("Oct")).toBe("0000-10-00");
    expect(parsePeriodSortKey("october")).toBe("0000-10-00");
  });

  it("sorts periods chronologically", () => {
    const periods = [
      "Nov",
      "2026-Q4",
      "2025-12",
      "Oct",
      "Oct 2026",
      "2026-09-15",
      "2026-10-01",
      "10/2026",
      "2026-09",
      "Dec",
    ];
    const sorted = [...periods].sort((a, b) =>
      parsePeriodSortKey(a).localeCompare(parsePeriodSortKey(b)),
    );
    expect(sorted.slice(0, 3)).toEqual(["Oct", "Nov", "Dec"]);
    expect(sorted.slice(3)).toEqual([
      "2025-12",
      "2026-09",
      "2026-09-15",
      "Oct 2026",
      "10/2026",
      "2026-10-01",
      "2026-Q4",
    ]);
  });

  it("returns a deterministic fallback for unknown periods", () => {
    expect(parsePeriodSortKey("next quarter")).toBe("~NEXT QUARTER");
    expect(parsePeriodSortKey("2026-13")).toBe("~2026-13");
  });
});

describe("detectColumns", () => {
  it("detects columns case-insensitively from keyword aliases", () => {
    expect(detectColumns(["Close Period", "Variance ($)", "Explanation", "GL Account"])).toEqual({
      periodCol: 0,
      amountCol: 1,
      labelCol: 2,
      accountCol: 3,
    });
    expect(detectColumns(["MONTH", "BALANCE", "MEMO", "ACCOUNT"])).toEqual({
      periodCol: 0,
      amountCol: 1,
      labelCol: 2,
      accountCol: 3,
    });
    expect(detectColumns(["Date", "USD", "Notes"])).toEqual({
      periodCol: 0,
      amountCol: 1,
      labelCol: 2,
      accountCol: null,
    });
    expect(detectColumns(["period", "diff", "description"])).toEqual({
      periodCol: 0,
      amountCol: 1,
      labelCol: 2,
      accountCol: null,
    });
    expect(detectColumns(["Month", "Difference", "Reason", "GL"])).toEqual({
      periodCol: 0,
      amountCol: 1,
      labelCol: 2,
      accountCol: 3,
    });
    expect(detectColumns(["close_date", "amount_usd", "item", "gl_account"])).toEqual({
      periodCol: 0,
      amountCol: 1,
      labelCol: 2,
      accountCol: 3,
    });
  });

  it("returns nulls for unknown headers and does not reuse a column", () => {
    expect(detectColumns([])).toEqual({
      periodCol: null,
      amountCol: null,
      labelCol: null,
      accountCol: null,
    });
    expect(detectColumns(["Foo", "Bar"])).toEqual({
      periodCol: null,
      amountCol: null,
      labelCol: null,
      accountCol: null,
    });
    expect(detectColumns(["Account Balance"])).toEqual({
      periodCol: null,
      amountCol: 0,
      labelCol: null,
      accountCol: null,
    });
  });

  it("ranks strong aliases ahead of generic columns", () => {
    expect(
      detectColumns(["Period", "Account Balance", "Amount", "Description"]),
    ).toEqual({
      periodCol: 0,
      amountCol: 2,
      labelCol: 3,
      accountCol: 1,
    });
    expect(detectColumns(["Date", "Period", "Amount", "Memo"])).toEqual({
      periodCol: 1,
      amountCol: 2,
      labelCol: 3,
      accountCol: null,
    });
  });
});

describe("normalizeRows", () => {
  const mapping: ColumnMapping = {
    periodCol: 0,
    amountCol: 1,
    labelCol: 2,
    accountCol: 3,
  };

  it("normalizes parsed rows and warns on bad rows without throwing", () => {
    const sheet: ParsedSheet = {
      fileName: "2026-10-close.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description", "Account"],
      rows: [
        ["2026-10", "$4,312.00", "Rent", "1000"],
        ["", "", "", ""],
        ["2026-10", "TBD", "Bad amount", "1000"],
        ["2026-10", "100", "", "1000"],
        ["", "100", "Missing period", "1000"],
        ["2026-10", "($4,312.00)", "Negative", "1000"],
        ["2026-10", "4312.00-", "Trailing minus", ""],
      ],
    };
    const result = normalizeRows([sheet], mapping, 6);
    expect(result.periods).toEqual(["2026-10"]);
    expect(result.truncatedPeriods).toEqual([]);
    expect(result.rows).toEqual([
      {
        id: "2026-10-close.csv:2",
        period: "2026-10",
        periodKey: "2026-10",
        periodSortKey: "2026-10-00",
        amountCents: 431200,
        label: "Rent",
        account: "1000",
        sourceFile: "2026-10-close.csv",
        rowNumber: 2,
      },
      {
        id: "2026-10-close.csv:7",
        period: "2026-10",
        periodKey: "2026-10",
        periodSortKey: "2026-10-00",
        amountCents: -431200,
        label: "Negative",
        account: "1000",
        sourceFile: "2026-10-close.csv",
        rowNumber: 7,
      },
      {
        id: "2026-10-close.csv:8",
        period: "2026-10",
        periodKey: "2026-10",
        periodSortKey: "2026-10-00",
        amountCents: -431200,
        label: "Trailing minus",
        account: "",
        sourceFile: "2026-10-close.csv",
        rowNumber: 8,
      },
    ]);
    expect(result.warnings).toEqual([
      {
        sourceFile: "2026-10-close.csv",
        rowNumber: 4,
        reason: 'Invalid amount: "TBD"',
      },
      {
        sourceFile: "2026-10-close.csv",
        rowNumber: 5,
        reason: "Missing label",
      },
      {
        sourceFile: "2026-10-close.csv",
        rowNumber: 6,
        reason: "Missing period",
      },
    ]);
  });

  it("falls back to inferredPeriod for multi-file monthly uploads", () => {
    const noPeriodMapping: ColumnMapping = {
      periodCol: null,
      amountCol: 0,
      labelCol: 1,
      accountCol: null,
    };
    const sheets: ParsedSheet[] = [
      {
        fileName: "2026-08-close.csv",
        inferredPeriod: "2026-08",
        headers: ["Amount", "Description"],
        rows: [
          ["100.00", "August rent"],
          ["", ""],
        ],
      },
      {
        fileName: "2026-09.xlsx",
        inferredPeriod: "2026-09",
        headers: ["Amount", "Description"],
        rows: [["-25.50", "September refund"]],
      },
      {
        fileName: "2026-10-close.csv",
        inferredPeriod: "2026-10",
        headers: ["Amount", "Description"],
        rows: [["5.05", "October fee"]],
      },
    ];
    const result = normalizeRows(sheets, noPeriodMapping);
    expect(result.periods).toEqual(["2026-08", "2026-09", "2026-10"]);
    expect(result.rows.map((r) => [r.period, r.amountCents, r.label, r.sourceFile])).toEqual([
      ["2026-08", 10000, "August rent", "2026-08-close.csv"],
      ["2026-09", -2550, "September refund", "2026-09.xlsx"],
      ["2026-10", 505, "October fee", "2026-10-close.csv"],
    ]);
  });

  it("uses periodCol when present even if inferredPeriod differs", () => {
    const sheet: ParsedSheet = {
      fileName: "Oct_2026.xlsx",
      inferredPeriod: "2026-10",
      headers: ["Period", "Amount", "Description"],
      rows: [["2026-09", "10", "Uses cell period"]],
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
    );
    expect(result.periods).toEqual(["2026-09"]);
    expect(result.rows[0]?.period).toBe("2026-09");
  });

  it("sorts periods chronologically across mixed period formats", () => {
    const sheet: ParsedSheet = {
      fileName: "mixed.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: [
        ["Oct 2026", "1", "Oct"],
        ["2025-12", "1", "Dec 2025"],
        ["2026-Q4", "1", "Q4"],
        ["2026-09", "1", "Sep"],
        ["10/2026", "1", "Oct slash"],
      ],
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
    );
    expect(result.periods).toEqual(["2025-12", "2026-09", "2026-10", "2026-12"]);
    expect(result.rows).toHaveLength(5);
    const octRows = result.rows.filter((row) => row.periodKey === "2026-10");
    expect(octRows.map((row) => row.period)).toEqual(["Oct 2026", "10/2026"]);
  });

  it("canonicalizes daily dates and mixed month formats to one periodKey", () => {
    const sheet: ParsedSheet = {
      fileName: "daily.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: [
        ["2026-10-05", "1", "Day 5"],
        ["2026-10-28", "2", "Day 28"],
        ["Oct 2026", "3", "Month name"],
        ["10/2026", "4", "Slash"],
        ["2026-10", "5", "Year month"],
      ],
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
    );
    expect(result.periods).toEqual(["2026-10"]);
    expect(result.truncatedPeriods).toEqual([]);
    expect(result.rows).toHaveLength(5);
    expect(result.rows.every((row) => row.periodKey === "2026-10")).toBe(true);
  });

  it("warns and skips unparseable periods instead of treating them as newest", () => {
    const sheet: ParsedSheet = {
      fileName: "bad-period.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: [
        ["2026-09", "1", "Sep"],
        ["2026-10", "2", "Oct"],
        ["2026-1O", "3", "Typo period"],
      ],
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
    );
    expect(result.periods).toEqual(["2026-09", "2026-10"]);
    expect(result.rows.map((row) => row.period)).toEqual(["2026-09", "2026-10"]);
    expect(result.warnings).toEqual([
      {
        sourceFile: "bad-period.csv",
        rowNumber: 4,
        reason: 'Invalid period: "2026-1O"',
      },
    ]);
  });

  it("handles yearless month rollover so Jul..Jan keeps Jan and drops Jul", () => {
    const months = ["Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan"];
    const sheet: ParsedSheet = {
      fileName: "rollover.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: months.map((month, index) => [month, String(index + 1), month]),
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
    );
    expect(result.periods).toEqual(["Aug", "Sep", "Oct", "Nov", "Dec", "Jan"]);
    expect(result.truncatedPeriods).toEqual(["Jul"]);
    expect(result.rows.map((row) => row.period)).toEqual([
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
      "Jan",
    ]);
    const dec = result.rows.find((row) => row.period === "Dec")!;
    const jan = result.rows.find((row) => row.period === "Jan")!;
    expect(dec.periodKey < jan.periodKey).toBe(true);
  });

  it("resolves per-sheet column layouts from each file's own headers", () => {
    const fileOne: ParsedSheet = {
      fileName: "one.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: [["2026-10", "100", "Rent"]],
    };
    const fileTwo: ParsedSheet = {
      fileName: "two.csv",
      inferredPeriod: null,
      headers: ["Period", "Description", "Amount"],
      rows: [["2026-11", "Refund", "-25"]],
    };
    const mapping = detectColumns(fileOne.headers);
    const result = normalizeRows([fileOne, fileTwo], mapping);
    expect(
      result.rows.map((row) => [row.periodKey, row.amountCents, row.label]),
    ).toEqual([
      ["2026-10", 10000, "Rent"],
      ["2026-11", -2500, "Refund"],
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("keeps the latest 6 periods by default and records truncated periods", () => {
    const periods = [
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
    ];
    const sheet: ParsedSheet = {
      fileName: "history.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: periods.map((p, i) => [p, String(i + 1), `Row ${p}`]),
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
    );
    expect(result.periods).toEqual([
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
    ]);
    expect(result.truncatedPeriods).toEqual(["2026-01", "2026-02"]);
    expect(result.rows.map((r) => r.period)).toEqual([
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("supports a custom maxPeriods window", () => {
    const sheet: ParsedSheet = {
      fileName: "history.csv",
      inferredPeriod: null,
      headers: ["Period", "Amount", "Description"],
      rows: [
        ["2026-01", "1", "Jan"],
        ["2026-02", "1", "Feb"],
        ["2026-03", "1", "Mar"],
        ["2026-04", "1", "Apr"],
      ],
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: 0, amountCol: 1, labelCol: 2, accountCol: null },
      2,
    );
    expect(result.periods).toEqual(["2026-03", "2026-04"]);
    expect(result.truncatedPeriods).toEqual(["2026-01", "2026-02"]);
    expect(result.rows.map((r) => r.period)).toEqual(["2026-03", "2026-04"]);
  });

  it("warns on missing amount and missing label columns", () => {
    const sheet: ParsedSheet = {
      fileName: "bad.csv",
      inferredPeriod: "2026-10",
      headers: ["Description"],
      rows: [["No amount column"]],
    };
    const result = normalizeRows(
      [sheet],
      { periodCol: null, amountCol: null, labelCol: 0, accountCol: null },
    );
    expect(result.rows).toEqual([]);
    expect(result.warnings).toEqual([
      { sourceFile: "bad.csv", rowNumber: 2, reason: "Missing amount" },
    ]);
  });

  it("normalizes an end-to-end CSV upload", async () => {
    const csv =
      "Period,Amount,Description,Account\r\n" +
      "2026-10,\"$1,000.00\",Revenue,4000\r\n" +
      "2026-10,($200.00),Refund,4000\r\n";
    const file = new File([csv], "2026-10-close.csv", { type: "text/csv" });
    const sheet = await parseSpreadsheetFile(file);
    const mapping = detectColumns(sheet.headers);
    const result = normalizeRows([sheet], mapping);
    expect(result.periods).toEqual(["2026-10"]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]).toMatchObject({
      amountCents: -20000,
      label: "Refund",
      account: "4000",
    });
    expect(result.warnings).toEqual([]);
  });
});
