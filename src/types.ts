export interface CloseRow {
  id: string;
  period: string;
  periodKey: string;
  periodSortKey: string;
  amountCents: number;
  label: string;
  account: string;
  sourceFile: string;
  rowNumber: number;
}

export interface ColumnMapping {
  periodCol: number | null;
  amountCol: number | null;
  labelCol: number | null;
  accountCol: number | null;
}

export interface ParsedSheet {
  fileName: string;
  inferredPeriod: string | null;
  headers: string[];
  rows: string[][];
}

export interface ParseWarning {
  sourceFile: string;
  rowNumber: number;
  reason: string;
}

export interface ParseResult {
  rows: CloseRow[];
  periods: string[];
  warnings: ParseWarning[];
  truncatedPeriods: string[];
}
