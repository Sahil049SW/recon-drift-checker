import type { DriftFinding, DriftReport } from "./engine";
import { formatCents } from "./money";
import type { CloseRow } from "./types";

export const SIGN_OFF_TTL_MONTHS = 3;

export type ClockNow = Date | string;
export type SignOffStatus = "active" | "expired" | "unreviewed";
export type SignOffReaskReason = "expired_after_3_months" | "label_changed";

export interface SignOffRecord {
  fingerprint: string;
  kind: string;
  amountCents: number;
  reviewerName: string;
  reviewedAt: string;
  note: string;
  labels?: string[];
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

function storedLabels(value: SignOffRecord): string[] | undefined {
  const raw = (value as SignOffRecord & { labels?: unknown }).labels;
  if (!isStringArray(raw)) return undefined;
  return normalizeSignOffLabels(raw);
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
  return record;
}

function parseStoredSignOffs(raw: string | null): SignOffRecord[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const byFingerprint = new Map<string, SignOffRecord>();
    for (const value of parsed) {
      if (!isSignOffRecord(value)) continue;
      if (byFingerprint.has(value.fingerprint)) {
        byFingerprint.delete(value.fingerprint);
      }
      byFingerprint.set(value.fingerprint, canonicalizeRecord(value));
    }
    return [...byFingerprint.values()];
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
  const signed = normalizeSignOffLabels(record.labels);
  const current = normalizeSignOffLabels(finding.distinctLabels);
  if (signed.length !== current.length) return true;
  return signed.some((label, index) => label !== current[index]);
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
) {
  const byFingerprint = new Map(signOffs.map((signOff) => [signOff.fingerprint, signOff]));
  const findings: DriftFinding[] = [
    ...report.exactRepeats,
    ...report.signFlips,
    ...report.roundingMatches,
  ];

  return findings.map((finding) => {
    const evaluation = evaluateSignOff(
      byFingerprint.get(finding.fingerprint),
      finding,
      now,
    );
    const signOff = evaluation.record;
    const netSumCents = finding.kind === "sign_flip" ? finding.netSumCents : null;
    return {
      finding,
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
): string {
  const findings = auditRows(report, signOffs, now).map(
    ({ finding: _finding, ...row }) => row,
  );
  return JSON.stringify(
    {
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
): string {
  const header = [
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
  for (const row of auditRows(report, signOffs, now)) {
    const fields: [string, boolean?][] = [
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
