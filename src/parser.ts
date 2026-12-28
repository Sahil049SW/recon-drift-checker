import readXlsxFile from "read-excel-file";
import { parseAmountToCents } from "./money";
import type {
  CloseRow,
  ColumnMapping,
  ParseResult,
  ParseWarning,
  ParsedSheet,
} from "./types";

const MONTH_NAMES: Record<string, string> = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
};

const MONTH_CANONICAL: Record<string, string> = {
  "01": "Jan",
  "02": "Feb",
  "03": "Mar",
  "04": "Apr",
  "05": "May",
  "06": "Jun",
  "07": "Jul",
  "08": "Aug",
  "09": "Sep",
  "10": "Oct",
  "11": "Nov",
  "12": "Dec",
};

function pad2(n: string | number): string {
  return String(n).padStart(2, "0");
}

function monthNumber(name: string): string | null {
  return MONTH_NAMES[name.toLowerCase()] ?? null;
}

function normalizeYear(year: string): string {
  return year.length === 2 ? `20${year}` : year;
}

export function parseCsvText(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let afterQuote = false;

  const endRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
    afterQuote = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (afterQuote) {
      if (ch === ",") {
        row.push(field);
        field = "";
        afterQuote = false;
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && input[i + 1] === "\n") i++;
        endRow();
      } else {
        throw new Error("Invalid CSV: unexpected character after closing quote");
      }
      continue;
    }

    if (ch === '"') {
      if (field !== "") {
        throw new Error("Invalid CSV: quote inside unquoted field");
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      endRow();
    } else {
      field += ch;
    }
  }

  if (inQuotes) throw new Error("Invalid CSV: unterminated quoted field");
  if (field !== "" || row.length > 0 || afterQuote) endRow();
  return rows;
}

export function cellToString(cell: unknown): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) {
    return `${cell.getUTCFullYear()}-${pad2(cell.getUTCMonth() + 1)}-${pad2(cell.getUTCDate())}`;
  }
  return String(cell);
}

function isHeaderRow(row: string[]): boolean {
  const mapping = detectColumns(row.map((h) => h.trim()));
  return (
    [
      mapping.periodCol,
      mapping.amountCol,
      mapping.labelCol,
      mapping.accountCol,
    ].filter((column) => column !== null).length >= 2
  );
}

function looksLikeDataRow(row: string[]): boolean {
  return row.some((cell) => {
    const value = cell.trim();
    return (
      value !== "" &&
      (parseAmountToCents(value) !== null || parsePeriodParts(value) !== null)
    );
  });
}

function splitSheetRows(rawRows: string[][]): {
  headers: string[];
  rows: string[][];
} {
  const firstIndex = rawRows.findIndex((row) =>
    row.some((cell) => cell.trim() !== ""),
  );
  if (firstIndex === -1) return { headers: [], rows: [] };

  const firstRow = rawRows[firstIndex] ?? [];
  if (isHeaderRow(firstRow)) {
    return {
      headers: firstRow.map((h) => h.trim()),
      rows: rawRows.slice(firstIndex + 1),
    };
  }

  const firstPopulatedCount = firstRow.filter(
    (cell) => cell.trim() !== "",
  ).length;
  if (firstPopulatedCount >= 2 && looksLikeDataRow(firstRow)) {
    const width = Math.max(...rawRows.map((row) => row.length));
    return {
      headers: Array.from({ length: width }, (_, index) => `Column ${index + 1}`),
      rows: rawRows.slice(firstIndex),
    };
  }

  const headerIndex = rawRows.findIndex(
    (row, index) => index > firstIndex && isHeaderRow(row),
  );
  if (headerIndex !== -1) {
    return {
      headers: rawRows[headerIndex]!.map((h) => h.trim()),
      rows: rawRows.slice(headerIndex + 1),
    };
  }

  return {
    headers: firstRow.map((h) => h.trim()),
    rows: rawRows.slice(firstIndex + 1),
  };
}

export async function parseSpreadsheetFile(file: File): Promise<ParsedSheet> {
  const lower = file.name.toLowerCase();
  let rawRows: string[][];

  if (lower.endsWith(".csv")) {
    rawRows = parseCsvText(await file.text());
  } else if (lower.endsWith(".xlsx")) {
    let rows: unknown[][];
    if (typeof DOMParser === "undefined") {
      const { default: readXlsxFileNode } = await import(
        /* @vite-ignore */ "read-excel-file/node"
      );
      const NodeBuffer = (
        globalThis as unknown as {
          Buffer: {
            from(data: Uint8Array): Parameters<typeof readXlsxFileNode>[0];
          };
        }
      ).Buffer;
      rows = await readXlsxFileNode(
        NodeBuffer.from(new Uint8Array(await file.arrayBuffer())),
      );
    } else {
      rows = await readXlsxFile(file);
    }
    rawRows = rows.map((row) => row.map(cellToString));
  } else {
    throw new Error(
      `Unsupported file type for "${file.name}". Expected a .csv or .xlsx file.`,
    );
  }

  const { headers, rows } = splitSheetRows(rawRows);
  return {
    fileName: file.name,
    inferredPeriod: inferPeriodFromFilename(file.name),
    headers,
    rows,
  };
}

export function inferPeriodFromFilename(fileName: string): string | null {
  const base = fileName.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");
  let match: RegExpMatchArray | null;

  if ((match = base.match(/(?:^|[^0-9])((?:19|20)\d{2})[-_.\s]+(0?[1-9]|1[0-2])(?![0-9])/))) {
    return `${match[1]}-${pad2(match[2]!)}`;
  }
  if ((match = base.match(/(?:^|[^0-9])(0?[1-9]|1[0-2])\/((?:19|20)\d{2})(?![0-9])/))) {
    return `${match[2]}-${pad2(match[1]!)}`;
  }
  if ((match = base.match(/(?:^|[^0-9])((?:19|20)\d{2})[-_.\s]*[Qq]([1-4])(?![0-9])/))) {
    return `${match[1]}-Q${match[2]}`;
  }

  const monthPattern =
    "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

  if (
    (match = base.match(
      new RegExp(
        `(?:^|[^a-z])${monthPattern}[\\s_.-]+((?:19|20)\\d{2}|\\d{2})(?![0-9a-z])`,
        "i",
      ),
    ))
  ) {
    const mm = monthNumber(match[1]!)!;
    return `${normalizeYear(match[2]!)}-${mm}`;
  }
  if (
    (match = base.match(
      new RegExp(
        `(?:^|[^0-9])((?:19|20)\\d{2})[\\s_.-]*${monthPattern}(?![a-z])`,
        "i",
      ),
    ))
  ) {
    const mm = monthNumber(match[2]!)!;
    return `${match[1]}-${mm}`;
  }
  if (
    (match = base.match(
      new RegExp(`(?:^|[^a-z])${monthPattern}(?![a-z])`, "i"),
    ))
  ) {
    const mm = monthNumber(match[1]!)!;
    return MONTH_CANONICAL[mm]!;
  }
  return null;
}

interface PeriodParts {
  year: string | null;
  month: string;
  day: string;
}

function parsePeriodParts(period: string): PeriodParts | null {
  const s = period.trim();
  let match: RegExpMatchArray | null;

  if ((match = s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/))) {
    const month = Number(match[2]);
    if (month < 1 || month > 12) return null;
    return {
      year: match[1]!,
      month: pad2(month),
      day: match[3] ? pad2(match[3]) : "",
    };
  }
  if ((match = s.match(/^(\d{1,2})\/(\d{4})$/))) {
    const month = Number(match[1]);
    if (month < 1 || month > 12) return null;
    return { year: match[2]!, month: pad2(month), day: "" };
  }
  if ((match = s.match(/^(\d{4})[-\s]*[Qq]([1-4])$/))) {
    return { year: match[1]!, month: pad2(Number(match[2]) * 3), day: "" };
  }
  if ((match = s.match(/^([A-Za-z]+)[\s-]+(\d{4}|\d{2})$/))) {
    const month = monthNumber(match[1]!);
    if (!month) return null;
    return { year: normalizeYear(match[2]!), month, day: "" };
  }
  if ((match = s.match(/^(\d{4})[\s-]+([A-Za-z]+)$/))) {
    const month = monthNumber(match[2]!);
    if (!month) return null;
    return { year: match[1]!, month, day: "" };
  }
  const bare = monthNumber(s);
  if (bare) return { year: null, month: bare, day: "" };
  return null;
}

export function parsePeriodSortKey(period: string): string {
  const s = period.trim();
  const parts = parsePeriodParts(s);
  if (!parts) return `~${s.toUpperCase()}`;
  return `${parts.year ?? "0000"}-${parts.month}-${parts.day || "00"}`;
}

const COLUMN_KEYWORDS: {
  field: keyof ColumnMapping;
  keywords: string[];
}[] = [
  { field: "periodCol", keywords: ["period", "month", "close", "date"] },
  {
    field: "amountCol",
    keywords: ["amount", "difference", "variance", "diff", "balance", "usd"],
  },
  {
    field: "labelCol",
    keywords: [
      "label",
      "description",
      "explanation",
      "memo",
      "notes",
      "reason",
      "item",
    ],
  },
  { field: "accountCol", keywords: ["account", "gl", "gl account"] },
];

function headerMatches(header: string, keyword: string): boolean {
  const h = header.toLowerCase().trim();
  if (h === keyword) return true;
  if (keyword.includes(" ")) return h.includes(keyword);
  const tokens = h.split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.includes(keyword);
}

export function detectColumns(headers: string[]): ColumnMapping {
  const used = new Set<number>();
  const mapping: ColumnMapping = {
    periodCol: null,
    amountCol: null,
    labelCol: null,
    accountCol: null,
  };

  for (const { field, keywords } of COLUMN_KEYWORDS) {
    search: for (const keyword of keywords) {
      for (let i = 0; i < headers.length; i++) {
        if (used.has(i)) continue;
        const header = headers[i] ?? "";
        if (headerMatches(header, keyword)) {
          mapping[field] = i;
          used.add(i);
          break search;
        }
      }
    }
  }
  return mapping;
}

const MAPPING_FIELDS: (keyof ColumnMapping)[] = [
  "periodCol",
  "amountCol",
  "labelCol",
  "accountCol",
];

function resolveSheetMapping(
  sheet: ParsedSheet,
  baseHeaders: string[],
  mapping: ColumnMapping,
): ColumnMapping {
  const headers = sheet.headers.map((header) => header.trim().toLowerCase());
  const detected = detectColumns(sheet.headers);
  const used = new Set<number>();
  const resolved: ColumnMapping = {
    periodCol: null,
    amountCol: null,
    labelCol: null,
    accountCol: null,
  };

  for (const field of MAPPING_FIELDS) {
    const baseIndex = mapping[field];
    if (baseIndex === null) continue;

    const baseHeader = (baseHeaders[baseIndex] ?? "").trim().toLowerCase();
    let match = baseHeader
      ? headers.findIndex(
          (header, index) => header === baseHeader && !used.has(index),
        )
      : -1;
    if (match === -1) {
      const detectedIndex = detected[field];
      if (detectedIndex !== null && !used.has(detectedIndex)) {
        match = detectedIndex;
      }
    }
    if (match !== -1) {
      resolved[field] = match;
      used.add(match);
    }
  }

  return resolved;
}

function shiftYear(year: string, delta: number): string {
  return String(Number(year) + delta).padStart(4, "0");
}

export function normalizeRows(
  sheets: ParsedSheet[],
  mapping: ColumnMapping,
  maxPeriods = 6,
): ParseResult {
  const pending: {
    sheet: ParsedSheet;
    rowNumber: number;
    period: string;
    parts: PeriodParts;
    amountCents: number;
    label: string;
    account: string;
  }[] = [];
  const warnings: ParseWarning[] = [];
  const baseHeaders = sheets[0]?.headers ?? [];

  for (const sheet of sheets) {
    const sheetMapping = resolveSheetMapping(sheet, baseHeaders, mapping);
    sheet.rows.forEach((row, index) => {
      const rowNumber = index + 2;
      if (row.every((cell) => String(cell ?? "").trim() === "")) return;

      const cellAt = (col: number | null): string => {
        if (col === null) return "";
        return String(row[col] ?? "").trim();
      };

      const period =
        cellAt(sheetMapping.periodCol) || (sheet.inferredPeriod ?? "").trim();
      if (!period) {
        warnings.push({
          sourceFile: sheet.fileName,
          rowNumber,
          reason: "Missing period",
        });
        return;
      }

      const parts = parsePeriodParts(period);
      if (!parts) {
        warnings.push({
          sourceFile: sheet.fileName,
          rowNumber,
          reason: `Invalid period: "${period}"`,
        });
        return;
      }

      const rawAmount =
        sheetMapping.amountCol === null
          ? ""
          : (row[sheetMapping.amountCol] ?? "");
      const amountCents = parseAmountToCents(rawAmount);
      if (amountCents === null) {
        const shown = String(rawAmount).trim();
        warnings.push({
          sourceFile: sheet.fileName,
          rowNumber,
          reason: shown
            ? `Invalid amount: "${shown}"`
            : "Missing amount",
        });
        return;
      }

      const label = cellAt(sheetMapping.labelCol);
      if (!label) {
        warnings.push({
          sourceFile: sheet.fileName,
          rowNumber,
          reason: "Missing label",
        });
        return;
      }

      pending.push({
        sheet,
        rowNumber,
        period,
        parts,
        amountCents,
        label,
        account: cellAt(sheetMapping.accountCol),
      });
    });
  }

  const bareMonths = new Set(
    pending
      .filter((item) => item.parts.year === null)
      .map((item) => Number(item.parts.month)),
  );
  const explicit = pending.filter((item) => item.parts.year !== null);
  let baseYear = "2001";
  if (explicit.length > 0) {
    baseYear = explicit.reduce(
      (latest, item) =>
        Number(item.parts.year) > Number(latest) ? item.parts.year! : latest,
      explicit[0]!.parts.year!,
    );
  }
  const hasLateBare = [...bareMonths].some((month) => month >= 10);
  const hasEarlyBare = [...bareMonths].some((month) => month <= 3);
  let wrap = hasLateBare && hasEarlyBare;
  if (!wrap && hasEarlyBare && explicit.length > 0) {
    const latestExplicitMonth = Math.max(
      ...explicit
        .filter((item) => item.parts.year === baseYear)
        .map((item) => Number(item.parts.month)),
    );
    if (latestExplicitMonth >= 10) wrap = true;
  }

  const periodLabels = new Map<string, string>();
  const rows: CloseRow[] = [];
  for (const item of pending) {
    let year = item.parts.year;
    if (year === null) {
      const month = Number(item.parts.month);
      year = wrap && month <= 3 ? shiftYear(baseYear, 1) : baseYear;
    }
    const periodKey = `${year}-${item.parts.month}`;
    const periodSortKey = `${periodKey}-${item.parts.day || "00"}`;
    if (item.parts.year !== null) {
      periodLabels.set(periodKey, periodKey);
    } else if (!periodLabels.has(periodKey)) {
      periodLabels.set(periodKey, item.period);
    }
    rows.push({
      id: `${item.sheet.fileName}:${item.rowNumber}`,
      period: item.period,
      periodKey,
      periodSortKey,
      amountCents: item.amountCents,
      label: item.label,
      account: item.account,
      sourceFile: item.sheet.fileName,
      rowNumber: item.rowNumber,
    });
  }

  const allPeriodKeys = [...periodLabels.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const limit = Math.max(0, maxPeriods);
  const truncatedKeys =
    allPeriodKeys.length > limit
      ? allPeriodKeys.slice(0, allPeriodKeys.length - limit)
      : [];
  const keptKeys =
    allPeriodKeys.length > limit
      ? allPeriodKeys.slice(allPeriodKeys.length - limit)
      : allPeriodKeys;
  const kept = new Set(keptKeys);

  return {
    rows: rows.filter((row) => kept.has(row.periodKey)),
    periods: keptKeys.map((key) => periodLabels.get(key)!),
    warnings,
    truncatedPeriods: truncatedKeys.map((key) => periodLabels.get(key)!),
  };
}
