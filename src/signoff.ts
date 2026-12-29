import type { DriftFinding, DriftReport } from "./engine";
import { formatCents } from "./money";
import type { CloseRow } from "./types";

export const SIGN_OFF_TTL_MONTHS = 3;

export type ClockNow = Date | string;
export type SignOffStatus = "active" | "expired" | "unreviewed";
export type SignOffReaskReason = "expired_after_3_months" | "label_changed";

export type BooksKind = "sample" | "files";

export interface SignOffRecord {
  fingerprint: string;
  kind: string;
  amountCents: number;
  reviewerName: string;
  reviewedAt: string;
  note: string;
  labels?: string[];
  accounts?: string[];
}

export interface SignOffWriteResult {
  ok: boolean;
  error?: string;
}

export interface SignOffEvaluation {
  status: SignOffStatus;
  record: SignOffRecord | null;
  reaskReasons: SignOffReaskReason[];
}

interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

export function computeDatasetKey(rows: CloseRow[]): string {
  if (rows.length === 0) return "empty";
  const entries = rows
    .map(
      (row) =>
        `${row.periodKey}|${row.amountCents}|${row.label}|${row.account}`,
    )
    .sort();
  let hash = 0x811c9dc5;
  for (const entry of entries) {
    for (let i = 0; i < entry.length; i++) {
      hash ^= entry.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function signOffStorageKey(datasetKey: string): string {
  return `recon-drift:signoffs:${datasetKey}`;
}

function booksStorageKey(kind: BooksKind): string {
  return `recon-drift:signoffs:v3:${kind}`;
}

const COMPANIES_STORAGE_KEY = "recon-drift:companies";

export function normalizeCompanyName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function companyStorageKey(company: string): string {
  return `recon-drift:signoffs:company:${encodeURIComponent(
    normalizeCompanyName(company).toLowerCase(),
  )}`;
}

function getStorage(): Storage | null {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSignOffRecord(value: unknown): value is SignOffRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.fingerprint === "string" &&
    typeof record.kind === "string" &&
    typeof record.amountCents === "number" &&
    Number.isFinite(record.amountCents) &&
    typeof record.reviewerName === "string" &&
    typeof record.reviewedAt === "string" &&
    typeof record.note === "string"
  );
}

export function normalizeSignOffLabels(labels: readonly string[]): string[] {
  return [
    ...new Set(
      labels
        .map((label) => label.trim().toLowerCase().replace(/\s+/g, " "))
        .filter((label) => label !== ""),
    ),
  ].sort();
}

export function normalizeSignOffAccounts(accounts: readonly string[]): string[] {
  return [
    ...new Set(
      accounts
        .map((account) => account.trim().toLowerCase().replace(/\s+/g, " "))
        .filter((account) => account !== ""),
    ),
  ].sort();
}

export function accountsFromFinding(finding: DriftFinding): string[] {
  return normalizeSignOffAccounts(finding.occurrences.map((row) => row.account));
}

export function accountsForFingerprint(
  fingerprint: string,
  rows: readonly CloseRow[],
): string[] | undefined {
  const usable = rows.filter(
    (row) => row.amountCents !== 0 && Number.isSafeInteger(row.amountCents),
  );
  let matched: CloseRow[] | undefined;
  const exact = fingerprint.match(/^exact:(-?\d+)$/);
  if (exact) {
    const amount = Number(exact[1]);
    matched = usable.filter((row) => row.amountCents === amount);
  }
  const signflip = fingerprint.match(/^signflip:(-?\d+)$/);
  if (signflip) {
    const amount = Number(signflip[1]);
    matched = usable.filter((row) => Math.abs(row.amountCents) === amount);
  }
  const rounding = fingerprint.match(/^rounding:(-?\d+):(-?\d+)$/);
  if (rounding) {
    const min = Number(rounding[1]);
    const max = Number(rounding[2]);
    matched = usable.filter(
      (row) => row.amountCents >= min && row.amountCents <= max,
    );
    if (
      !matched.some((row) => row.amountCents === min) ||
      !matched.some((row) => row.amountCents === max)
    ) {
      matched = undefined;
    }
  }
  if (!matched || matched.length === 0) return undefined;
  return normalizeSignOffAccounts(matched.map((row) => row.account));
}

function storedLabels(value: SignOffRecord): string[] | undefined {
  const raw = (value as SignOffRecord & { labels?: unknown }).labels;
  if (!isStringArray(raw)) return undefined;
  return normalizeSignOffLabels(raw);
}

function storedAccounts(value: SignOffRecord): string[] | undefined {
  const raw = (value as SignOffRecord & { accounts?: unknown }).accounts;
  if (!isStringArray(raw)) return undefined;
  return normalizeSignOffAccounts(raw);
}

function accountsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((account, index) => account === right[index]);
}

function recordIdentity(record: SignOffRecord): string {
  const accounts = storedAccounts(record) ?? [];
  return `${record.fingerprint}\u0000${accounts.join("\u0000")}`;
}

function canonicalizeRecord(value: SignOffRecord): SignOffRecord {
  const record: SignOffRecord = {
    fingerprint: value.fingerprint,
    kind: value.kind,
    amountCents: value.amountCents,
    reviewerName: value.reviewerName,
    reviewedAt: value.reviewedAt,
    note: value.note,
  };
  const labels = storedLabels(value);
  if (labels) record.labels = labels;
  const accounts = storedAccounts(value);
  if (accounts) record.accounts = accounts;
  return record;
}

function parseStoredSignOffs(
  raw: string | null,
  identity: "fingerprint" | "fingerprint+accounts" = "fingerprint",
): SignOffRecord[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const byIdentity = new Map<string, SignOffRecord>();
    for (const value of parsed) {
      if (!isSignOffRecord(value)) continue;
      const record = canonicalizeRecord(value);
      const key =
        identity === "fingerprint" ? record.fingerprint : recordIdentity(record);
      if (byIdentity.has(key)) {
        byIdentity.delete(key);
      }
      byIdentity.set(key, record);
    }
    return [...byIdentity.values()];
  } catch {
    return [];
  }
}

function storageError(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Browser storage is unavailable or full.";
}

export function loadSignOffs(datasetKey: string): SignOffRecord[] {
  try {
    const storage = getStorage();
    if (!storage) return [];
    return parseStoredSignOffs(storage.getItem(signOffStorageKey(datasetKey)));
  } catch {
    return [];
  }
}

export function saveSignOff(
  record: SignOffRecord,
  datasetKey: string,
): SignOffWriteResult {
  try {
    const storage = getStorage();
    if (!storage) {
      return { ok: false, error: "Browser storage is unavailable." };
    }
    const records = parseStoredSignOffs(
      storage.getItem(signOffStorageKey(datasetKey)),
    ).filter((item) => item.fingerprint !== record.fingerprint);
    records.push(canonicalizeRecord(record));
    storage.setItem(signOffStorageKey(datasetKey), JSON.stringify(records));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

export function removeSignOff(
  fingerprint: string,
  datasetKey: string,
): SignOffWriteResult {
  try {
    const storage = getStorage();
    if (!storage) {
      return { ok: false, error: "Browser storage is unavailable." };
    }
    const records = parseStoredSignOffs(
      storage.getItem(signOffStorageKey(datasetKey)),
    ).filter((item) => item.fingerprint !== fingerprint);
    storage.setItem(signOffStorageKey(datasetKey), JSON.stringify(records));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseCalendarDate(value: string): CalendarDate | null {
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  return { year, month, day };
}

function formatCalendarDate(date: CalendarDate): string {
  return `${String(date.year).padStart(4, "0")}-${pad2(date.month)}-${pad2(date.day)}`;
}

export function calendarDateFromNow(now: ClockNow = new Date()): string | null {
  if (typeof now === "string") {
    const parsed = parseCalendarDate(now.slice(0, 10));
    return parsed ? formatCalendarDate(parsed) : null;
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return null;
  return formatCalendarDate({
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
  });
}

export function addCalendarMonths(
  isoDate: string,
  months: number,
): string | null {
  const parsed = parseCalendarDate(isoDate);
  if (!parsed || !Number.isInteger(months)) return null;
  const total = parsed.year * 12 + (parsed.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const day = Math.min(parsed.day, daysInMonth(year, month));
  return formatCalendarDate({ year, month, day });
}

function labelsChanged(record: SignOffRecord, finding: DriftFinding): boolean {
  if (!record.labels) return false;
  const signed = new Set(normalizeSignOffLabels(record.labels));
  const current = normalizeSignOffLabels(finding.distinctLabels);
  return current.some((label) => !signed.has(label));
}

export function matchSignOff(
  signOffs: readonly SignOffRecord[],
  finding: DriftFinding,
): SignOffRecord | undefined {
  const findingAccounts = accountsFromFinding(finding);
  let matched: SignOffRecord | undefined;
  for (const record of signOffs) {
    if (record.fingerprint !== finding.fingerprint) continue;
    const stored = storedAccounts(record) ?? [];
    if (accountsEqual(stored, findingAccounts)) matched = record;
  }
  return matched;
}

function allFindings(report: DriftReport): DriftFinding[] {
  return [
    ...report.exactRepeats,
    ...report.signFlips,
    ...report.roundingMatches,
  ];
}

function readStorageItem(key: string): string | null {
  const storage = getStorage();
  if (!storage) return null;
  return storage.getItem(key);
}

function writeBooksSignOffs(
  kind: BooksKind,
  records: SignOffRecord[],
): SignOffWriteResult {
  try {
    const storage = getStorage();
    if (!storage) {
      return { ok: false, error: "Browser storage is unavailable." };
    }
    storage.setItem(booksStorageKey(kind), JSON.stringify(records));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

function loadBooksSignOffs(kind: BooksKind): SignOffRecord[] {
  try {
    return parseStoredSignOffs(
      readStorageItem(booksStorageKey(kind)),
      "fingerprint+accounts",
    );
  } catch {
    return [];
  }
}

function loadCompanySignOffs(company: string): SignOffRecord[] {
  try {
    return parseStoredSignOffs(
      readStorageItem(companyStorageKey(company)),
      "fingerprint+accounts",
    );
  } catch {
    return [];
  }
}

function writeCompanySignOffs(
  company: string,
  records: SignOffRecord[],
): SignOffWriteResult {
  try {
    const storage = getStorage();
    if (!storage) {
      return { ok: false, error: "Browser storage is unavailable." };
    }
    storage.setItem(companyStorageKey(company), JSON.stringify(records));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

export function listRememberedCompanies(): string[] {
  try {
    const raw = readStorageItem(COMPANIES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const names: string[] = [];
    const seen = new Set<string>();
    for (const value of parsed) {
      if (typeof value !== "string") continue;
      const display = normalizeCompanyName(value);
      const key = display.toLowerCase();
      if (!display || seen.has(key)) continue;
      seen.add(key);
      names.push(display);
    }
    return names.sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

export function rememberCompany(name: string): void {
  const display = normalizeCompanyName(name);
  if (!display) return;
  try {
    const storage = getStorage();
    if (!storage) return;
    const existing = listRememberedCompanies();
    if (
      existing.some((company) => company.toLowerCase() === display.toLowerCase())
    ) {
      return;
    }
    storage.setItem(
      COMPANIES_STORAGE_KEY,
      JSON.stringify([...existing, display]),
    );
  } catch {
    // Company history is optional; sign-off storage reports its own errors.
  }
}

function withLegacyAccounts(
  record: SignOffRecord,
  findings: readonly DriftFinding[],
  rows: readonly CloseRow[],
): SignOffRecord {
  if (storedAccounts(record) !== undefined) return canonicalizeRecord(record);
  const finding = findings.find((item) => item.fingerprint === record.fingerprint);
  const accounts = finding
    ? accountsFromFinding(finding)
    : accountsForFingerprint(record.fingerprint, rows) ?? [];
  return canonicalizeRecord({ ...record, accounts });
}

function writeDatasetSignOffs(
  datasetKey: string,
  records: SignOffRecord[],
): SignOffWriteResult {
  try {
    const storage = getStorage();
    if (!storage) {
      return { ok: false, error: "Browser storage is unavailable." };
    }
    if (records.length === 0) {
      storage.removeItem(signOffStorageKey(datasetKey));
    } else {
      storage.setItem(signOffStorageKey(datasetKey), JSON.stringify(records));
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

function migrateLegacySampleSignOffs(
  rows: readonly CloseRow[],
  findings: readonly DriftFinding[],
): void {
  const datasetKey = computeDatasetKey([...rows]);
  const legacy = loadSignOffs(datasetKey);
  if (legacy.length === 0) return;

  const sampleRecords = loadBooksSignOffs("sample");
  for (const legacyRecord of legacy) {
    const migrated = withLegacyAccounts(legacyRecord, findings, rows);
    if (sampleRecords.some((item) => recordIdentity(item) === recordIdentity(migrated))) {
      continue;
    }
    sampleRecords.push(migrated);
  }
  writeBooksSignOffs("sample", sampleRecords);
  writeDatasetSignOffs(datasetKey, []);
}

export function listFileSetSignOffs(rows: readonly CloseRow[]): SignOffRecord[] {
  return loadSignOffs(computeDatasetKey([...rows]));
}

export function moveFileSetSignOffsToCompany(
  rows: readonly CloseRow[],
  findings: readonly DriftFinding[],
  company: string,
): SignOffWriteResult {
  const named = normalizeCompanyName(company);
  if (!named) {
    return { ok: false, error: "Name the company or books first." };
  }

  const datasetKey = computeDatasetKey([...rows]);
  const fileSetRecords = loadSignOffs(datasetKey);
  if (fileSetRecords.length === 0) return { ok: true };

  rememberCompany(named);
  const companyRecords = loadCompanySignOffs(named);
  const remaining: SignOffRecord[] = [];
  const hasAccounts = rows.some((row) => row.account.trim() !== "");

  for (const fileSetRecord of fileSetRecords) {
    const legacy = storedAccounts(fileSetRecord) === undefined;
    const resolved =
      findings.some(
        (finding) => finding.fingerprint === fileSetRecord.fingerprint,
      ) ||
      accountsForFingerprint(fileSetRecord.fingerprint, rows) !== undefined;
    if (legacy && !resolved && hasAccounts) {
      remaining.push(fileSetRecord);
      continue;
    }
    const moved = withLegacyAccounts(fileSetRecord, findings, rows);
    if (
      companyRecords.some(
        (item) => recordIdentity(item) === recordIdentity(moved),
      )
    ) {
      remaining.push(fileSetRecord);
      continue;
    }
    companyRecords.push(moved);
  }

  const companyResult = writeCompanySignOffs(named, companyRecords);
  if (!companyResult.ok) return companyResult;
  return writeDatasetSignOffs(datasetKey, remaining);
}

export function loadSignOffsForBooks(
  kind: BooksKind,
  rows: readonly CloseRow[],
  findings: readonly DriftFinding[],
  company = "",
): SignOffRecord[] {
  if (kind === "sample") {
    migrateLegacySampleSignOffs(rows, findings);
    return loadBooksSignOffs("sample");
  }
  const named = normalizeCompanyName(company);
  if (named) {
    return loadCompanySignOffs(named);
  }
  return loadSignOffs(computeDatasetKey([...rows])).map((record) =>
    withLegacyAccounts(record, findings, rows),
  );
}

export function saveSignOffForBooks(
  record: SignOffRecord,
  kind: BooksKind,
  rows: readonly CloseRow[],
  company = "",
): SignOffWriteResult {
  if (kind === "sample") {
    try {
      const records = loadBooksSignOffs("sample").filter(
        (item) => recordIdentity(item) !== recordIdentity(record),
      );
      records.push(canonicalizeRecord(record));
      return writeBooksSignOffs("sample", records);
    } catch (error) {
      return { ok: false, error: storageError(error) };
    }
  }

  const named = normalizeCompanyName(company);
  if (!named) {
    return saveSignOff(record, computeDatasetKey([...rows]));
  }

  rememberCompany(named);
  try {
    const records = loadCompanySignOffs(named).filter(
      (item) => recordIdentity(item) !== recordIdentity(record),
    );
    records.push(canonicalizeRecord(record));
    return writeCompanySignOffs(named, records);
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

export function removeSignOffForBooks(
  fingerprint: string,
  accounts: readonly string[],
  kind: BooksKind,
  rows: readonly CloseRow[],
  company = "",
): SignOffWriteResult {
  const normalizedAccounts = normalizeSignOffAccounts(accounts);
  if (kind === "sample") {
    try {
      const records = loadBooksSignOffs("sample").filter((item) => {
        if (item.fingerprint !== fingerprint) return true;
        const stored = storedAccounts(item) ?? [];
        return !accountsEqual(stored, normalizedAccounts);
      });
      const sampleResult = writeBooksSignOffs("sample", records);
      if (!sampleResult.ok) return sampleResult;
      return removeSignOff(fingerprint, computeDatasetKey([...rows]));
    } catch (error) {
      return { ok: false, error: storageError(error) };
    }
  }

  const named = normalizeCompanyName(company);
  if (!named) {
    return removeSignOff(fingerprint, computeDatasetKey([...rows]));
  }

  try {
    const records = loadCompanySignOffs(named).filter((item) => {
      if (item.fingerprint !== fingerprint) return true;
      const stored = storedAccounts(item) ?? [];
      if (normalizedAccounts.length === 0 && stored.length === 0) return false;
      return !accountsEqual(stored, normalizedAccounts);
    });
    return writeCompanySignOffs(named, records);
  } catch (error) {
    return { ok: false, error: storageError(error) };
  }
}

export function evaluateSignOff(
  record: SignOffRecord | undefined,
  finding: DriftFinding,
  now: ClockNow = new Date(),
): SignOffEvaluation {
  if (!record) {
    return { status: "unreviewed", record: null, reaskReasons: [] };
  }

  const reasons: SignOffReaskReason[] = [];
  const today = calendarDateFromNow(now);
  const expiresOn = addCalendarMonths(record.reviewedAt, SIGN_OFF_TTL_MONTHS);
  if (!today || !expiresOn || today >= expiresOn) {
    reasons.push("expired_after_3_months");
  }
  if (labelsChanged(record, finding)) {
    reasons.push("label_changed");
  }

  if (reasons.length > 0) {
    return { status: "expired", record, reaskReasons: reasons };
  }
  return { status: "active", record, reaskReasons: [] };
}

export function reaskReasonLabel(reason: SignOffReaskReason): string {
  if (reason === "expired_after_3_months") {
    return "Expired after 3 months";
  }
  return "Label changed since sign-off";
}

function findingStatus(finding: DriftFinding): string {
  if (finding.kind === "sign_flip") return finding.status;
  if (finding.kind === "exact_repeat") {
    return finding.labelChanged ? "label_changed" : "repeated";
  }
  return "rounding";
}

function uniqueInOrder(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ""))];
}

function findingMonths(finding: DriftFinding): string[] {
  const months: string[] = [];
  for (const row of finding.occurrences) {
    const key = `${row.periodSortKey}\u0000${row.period}`;
    if (!months.includes(key)) months.push(key);
  }
  return [...new Set(months)].sort().map((key) => key.split("\u0000")[1]!);
}

function findingAccounts(finding: DriftFinding): string {
  return uniqueInOrder(finding.occurrences.map((row) => row.account)).join("; ");
}

function auditRows(
  report: DriftReport,
  signOffs: SignOffRecord[],
  now: ClockNow,
  company: string,
) {
  const findings = allFindings(report);

  return findings.map((finding) => {
    const evaluation = evaluateSignOff(
      matchSignOff(signOffs, finding),
      finding,
      now,
    );
    const signOff = evaluation.record;
    const netSumCents = finding.kind === "sign_flip" ? finding.netSumCents : null;
    return {
      finding,
      company,
      fingerprint: finding.fingerprint,
      kind: finding.kind,
      status: findingStatus(finding),
      amountCents: finding.amountCents,
      amount: formatCents(finding.amountCents),
      netSumCents,
      netSum: netSumCents === null ? null : formatCents(netSumCents, { showPlus: true }),
      months: findingMonths(finding),
      labels: finding.distinctLabels,
      account: findingAccounts(finding),
      acknowledged: evaluation.status === "active",
      signOffStatus: evaluation.status,
      reaskReason: evaluation.reaskReasons.join("; "),
      reviewerName: signOff?.reviewerName ?? "",
      reviewedAt: signOff?.reviewedAt ?? "",
      note: signOff?.note ?? "",
    };
  });
}

export function exportAuditJson(
  report: DriftReport,
  signOffs: SignOffRecord[],
  now: ClockNow = new Date(),
  company = "",
): string {
  const findings = auditRows(report, signOffs, now, company).map(
    ({ finding: _finding, ...row }) => row,
  );
  return JSON.stringify(
    {
      company,
      filteredBelowThresholdCount: report.filteredBelowThresholdCount,
      findings,
    },
    null,
    2,
  );
}

function csvField(value: string, neutralize = true): string {
  const escaped =
    neutralize && /^(?:[\s\r\n\t]*[=+\-@]|[\t\r\n])/.test(value)
      ? `'${value}`
      : value;
  if (/[",\r\n]/.test(escaped)) {
    return `"${escaped.replace(/"/g, '""')}"`;
  }
  return escaped;
}

export function exportAuditCsv(
  report: DriftReport,
  signOffs: SignOffRecord[],
  now: ClockNow = new Date(),
  company = "",
): string {
  const header = [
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
  ];
  const lines = [header.map((value) => csvField(value, false)).join(",")];
  for (const row of auditRows(report, signOffs, now, company)) {
    const fields: [string, boolean?][] = [
      [row.company],
      [row.fingerprint],
      [row.kind],
      [row.status],
      [row.amount, false],
      [row.netSum ?? "", false],
      [row.months.join("; ")],
      [row.labels.join("; ")],
      [row.account],
      [row.acknowledged ? "yes" : "no"],
      [row.signOffStatus],
      [row.reaskReason],
      [row.reviewerName],
      [row.reviewedAt],
      [row.note],
    ];
    lines.push(
      fields.map(([value, neutralize]) => csvField(value, neutralize)).join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}
