import type { DriftFinding, DriftReport } from "./engine";
import { formatCents } from "./money";
import type { CloseRow } from "./types";

export interface SignOffRecord {
  fingerprint: string;
  kind: string;
  amountCents: number;
  reviewerName: string;
  reviewedAt: string;
  note: string;
}

export interface SignOffWriteResult {
  ok: boolean;
  error?: string;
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
      byFingerprint.set(value.fingerprint, value);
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
    records.push(record);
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

function auditRows(report: DriftReport, signOffs: SignOffRecord[]) {
  const byFingerprint = new Map(signOffs.map((signOff) => [signOff.fingerprint, signOff]));
  const findings: DriftFinding[] = [
    ...report.exactRepeats,
    ...report.signFlips,
    ...report.roundingMatches,
  ];

  return findings.map((finding) => {
    const signOff = byFingerprint.get(finding.fingerprint);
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
      acknowledged: Boolean(signOff),
      reviewerName: signOff?.reviewerName ?? "",
      reviewedAt: signOff?.reviewedAt ?? "",
      note: signOff?.note ?? "",
    };
  });
}

export function exportAuditJson(report: DriftReport, signOffs: SignOffRecord[]): string {
  const findings = auditRows(report, signOffs).map(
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

function csvField(value: string, neutralize = false): string {
  const escaped =
    neutralize && /^(?:[\s\r\n\t]*[=+\-@]|[\t\r\n])/.test(value)
      ? `'${value}`
      : value;
  if (/[",\r\n]/.test(escaped)) {
    return `"${escaped.replace(/"/g, '""')}"`;
  }
  return escaped;
}

export function exportAuditCsv(report: DriftReport, signOffs: SignOffRecord[]): string {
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
    "reviewer_name",
    "review_date",
    "note",
  ];
  const lines = [header.join(",")];
  for (const row of auditRows(report, signOffs)) {
    const fields: [string, boolean?][] = [
      [row.fingerprint],
      [row.kind],
      [row.status],
      [row.amount],
      [row.netSum ?? ""],
      [row.months.join("; "), true],
      [row.labels.join("; "), true],
      [row.account, true],
      [row.acknowledged ? "yes" : "no"],
      [row.reviewerName, true],
      [row.reviewedAt, true],
      [row.note, true],
    ];
    lines.push(fields.map(([value, neutralize]) => csvField(value, neutralize)).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
