import type { CloseRow } from "./types";

export interface DriftOptions {
  minThresholdCents?: number;
  includeRounding?: boolean;
  roundingToleranceCents?: number;
}

export type FindingKind = "exact_repeat" | "sign_flip" | "rounding";
export type SignFlipStatus = "likely_resolved" | "bouncing";

interface BaseFinding {
  fingerprint: string;
  amountCents: number;
  occurrences: CloseRow[];
  distinctPeriodCount: number;
  distinctLabels: string[];
  labelChanged: boolean;
}

export interface ExactRepeatFinding extends BaseFinding {
  kind: "exact_repeat";
}

export interface SignFlipFinding extends BaseFinding {
  kind: "sign_flip";
  absCents: number;
  netSumCents: number;
  status: SignFlipStatus;
}

export interface RoundingMatch extends BaseFinding {
  kind: "rounding";
  minCents: number;
  maxCents: number;
  spreadCents: number;
}

export type DriftFinding = ExactRepeatFinding | SignFlipFinding | RoundingMatch;

export interface DriftReport {
  exactRepeats: ExactRepeatFinding[];
  signFlips: SignFlipFinding[];
  roundingMatches: RoundingMatch[];
  filteredBelowThresholdCount: number;
}

const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

function clampCents(value: bigint): number {
  if (value > MAX_SAFE_CENTS) return Number.MAX_SAFE_INTEGER;
  if (value < -MAX_SAFE_CENTS) return -Number.MAX_SAFE_INTEGER;
  return Number(value);
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, " ");
}

function compareOccurrences(a: CloseRow, b: CloseRow): number {
  if (a.periodSortKey !== b.periodSortKey) {
    return a.periodSortKey < b.periodSortKey ? -1 : 1;
  }
  if (a.period !== b.period) return a.period.localeCompare(b.period);
  if (a.sourceFile !== b.sourceFile) return a.sourceFile.localeCompare(b.sourceFile);
  if (a.rowNumber !== b.rowNumber) return a.rowNumber - b.rowNumber;
  return a.id.localeCompare(b.id);
}

function sortOccurrences(rows: CloseRow[]): CloseRow[] {
  return [...rows].sort(compareOccurrences);
}

function findingMeta(
  occurrences: CloseRow[],
): Pick<
  BaseFinding,
  "occurrences" | "distinctPeriodCount" | "distinctLabels" | "labelChanged"
> {
  const sorted = sortOccurrences(occurrences);
  const periods = new Set(sorted.map((row) => row.periodKey || row.period));
  const labels = [...new Set(sorted.map((row) => normalizeLabel(row.label)))].sort();
  return {
    occurrences: sorted,
    distinctPeriodCount: periods.size,
    distinctLabels: labels,
    labelChanged: labels.length > 1,
  };
}

function compareFindings(a: DriftFinding, b: DriftFinding): number {
  const impact = Math.abs(b.amountCents) - Math.abs(a.amountCents);
  if (impact !== 0) return impact;

  if (a.kind === "exact_repeat" && b.kind === "exact_repeat") {
    if (a.labelChanged !== b.labelChanged) return a.labelChanged ? -1 : 1;
  }
  if (a.kind === "sign_flip" && b.kind === "sign_flip") {
    if (a.status !== b.status) return a.status === "bouncing" ? -1 : 1;
  }
  return a.fingerprint.localeCompare(b.fingerprint);
}

export function analyzeCloseDrift(
  rows: CloseRow[],
  options: DriftOptions = {},
): DriftReport {
  const minThresholdCents = options.minThresholdCents ?? 2500;
  const includeRounding = options.includeRounding ?? false;
  const roundingToleranceCents = Math.max(0, options.roundingToleranceCents ?? 100);

  let filteredBelowThresholdCount = 0;
  const usable: CloseRow[] = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row.amountCents)) continue;
    if (row.amountCents === 0) continue;
    if (Math.abs(row.amountCents) < minThresholdCents) {
      filteredBelowThresholdCount++;
      continue;
    }
    usable.push(row);
  }

  const exactGroups = new Map<number, CloseRow[]>();
  for (const row of usable) {
    const group = exactGroups.get(row.amountCents);
    if (group) group.push(row);
    else exactGroups.set(row.amountCents, [row]);
  }

  const exactRepeats: ExactRepeatFinding[] = [];
  for (const [amountCents, group] of exactGroups) {
    const meta = findingMeta(group);
    if (meta.distinctPeriodCount < 2) continue;
    exactRepeats.push({
      kind: "exact_repeat",
      fingerprint: `exact:${amountCents}`,
      amountCents,
      ...meta,
    });
  }
  const absGroups = new Map<number, CloseRow[]>();
  for (const row of usable) {
    const absCents = Math.abs(row.amountCents);
    const group = absGroups.get(absCents);
    if (group) group.push(row);
    else absGroups.set(absCents, [row]);
  }

  const signFlips: SignFlipFinding[] = [];
  for (const [absCents, group] of absGroups) {
    const meta = findingMeta(group);
    if (meta.distinctPeriodCount < 2) continue;
    const hasPositive = group.some((row) => row.amountCents > 0);
    const hasNegative = group.some((row) => row.amountCents < 0);
    if (!hasPositive || !hasNegative) continue;

    let exactNetSum = 0n;
    for (const row of group) exactNetSum += BigInt(row.amountCents);
    const netSumCents = clampCents(exactNetSum);

    const periodSums = new Map<string, bigint>();
    for (const row of meta.occurrences) {
      const key = row.periodKey || row.period;
      periodSums.set(
        key,
        (periodSums.get(key) ?? 0n) + BigInt(row.amountCents),
      );
    }
    const periodOrder = [...periodSums.keys()].sort();

    let running = 0n;
    let reachedZero = false;
    let laterAfterZero = false;
    for (const periodKey of periodOrder) {
      if (reachedZero) laterAfterZero = true;
      running += periodSums.get(periodKey)!;
      if (running === 0n) reachedZero = true;
    }

    const status: SignFlipStatus =
      exactNetSum === 0n && reachedZero && !laterAfterZero
        ? "likely_resolved"
        : "bouncing";

    signFlips.push({
      kind: "sign_flip",
      fingerprint: `signflip:${absCents}`,
      amountCents: absCents,
      absCents,
      netSumCents,
      status,
      ...meta,
    });
  }
  signFlips.sort(compareFindings);

  // A sign-flip already covers every signed occurrence of that absolute amount.
  // Keep the item once, under Sign-Flip, so Exact Repeats cannot double-count it.
  const signFlipAbsCents = new Set(signFlips.map((finding) => finding.absCents));
  const dedupedExactRepeats = exactRepeats.filter(
    (finding) => !signFlipAbsCents.has(Math.abs(finding.amountCents)),
  );
  dedupedExactRepeats.sort(compareFindings);

  const roundingMatches: RoundingMatch[] = [];
  if (includeRounding && roundingToleranceCents >= 1) {
    for (const positive of [true, false]) {
      const sameSign = usable
        .filter((row) => (positive ? row.amountCents > 0 : row.amountCents < 0))
        .sort((a, b) => {
          if (a.amountCents !== b.amountCents) return a.amountCents - b.amountCents;
          return compareOccurrences(a, b);
        });

      let cluster: CloseRow[] = [];
      const flush = () => {
        if (cluster.length === 0) return;
        const amounts = cluster.map((row) => row.amountCents);
        const minCents = Math.min(...amounts);
        const maxCents = Math.max(...amounts);
        const spreadCents = maxCents - minCents;
        const meta = findingMeta(cluster);
        if (
          spreadCents >= 1 &&
          spreadCents <= roundingToleranceCents &&
          meta.distinctPeriodCount >= 2
        ) {
          const maxAbs = Math.max(...cluster.map((row) => Math.abs(row.amountCents)));
          roundingMatches.push({
            kind: "rounding",
            fingerprint: `rounding:${minCents}:${maxCents}`,
            amountCents: cluster.find((row) => Math.abs(row.amountCents) === maxAbs)!.amountCents,
            minCents,
            maxCents,
            spreadCents,
            ...meta,
          });
        }
        cluster = [];
      };

      for (const row of sameSign) {
        if (
          cluster.length > 0 &&
          row.amountCents - cluster[0]!.amountCents > roundingToleranceCents
        ) {
          flush();
        }
        cluster.push(row);
      }
      flush();
    }
  }
  roundingMatches.sort(compareFindings);

  return {
    exactRepeats: dedupedExactRepeats,
    signFlips,
    roundingMatches,
    filteredBelowThresholdCount,
  };
}
