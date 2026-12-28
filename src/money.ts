export const MAX_AMOUNT_CENTS = 10_000_000_000_000;

function parseCentsString(input: string): number | null {
  let s = input.trim();
  if (!s) return null;

  let negative = false;
  let hasSign = false;

  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    hasSign = true;
    s = s.slice(1, -1).trim();
    if (!s || s.includes("(") || s.includes(")")) return null;
  } else if (s.includes("(") || s.includes(")")) {
    return null;
  }

  if (s.endsWith("-")) {
    if (hasSign) return null;
    negative = true;
    hasSign = true;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith("+")) {
    return null;
  }

  if (s.startsWith("+") || s.startsWith("-")) {
    if (hasSign) return null;
    if (s.startsWith("-")) negative = true;
    hasSign = true;
    s = s.slice(1).trim();
  }

  if (s.startsWith("$")) {
    s = s.slice(1).trim();
  } else if (s.endsWith("$")) {
    return null;
  }
  if (!s || s.includes("$") || /\s/.test(s)) return null;

  const dot = s.indexOf(".");
  if (dot !== -1 && s.indexOf(".", dot + 1) !== -1) return null;
  const intPart = dot === -1 ? s : s.slice(0, dot);
  const fracPart = dot === -1 ? "" : s.slice(dot + 1);

  if (fracPart !== "" && !/^\d+$/.test(fracPart)) return null;

  let intDigits: string;
  if (intPart === "") {
    if (fracPart === "") return null;
    intDigits = "0";
  } else if (intPart.includes(",")) {
    if (!/^\d{1,3}(,\d{3})+$/.test(intPart)) return null;
    intDigits = intPart.replace(/,/g, "");
  } else if (/^\d+$/.test(intPart)) {
    intDigits = intPart;
  } else {
    return null;
  }

  if (fracPart.length > 2) {
    if (/[^0]/.test(fracPart.slice(2))) return null;
  }
  const fracDigits = fracPart.slice(0, 2).padEnd(2, "0");
  const cents = BigInt(intDigits + fracDigits);
  if (cents > BigInt(MAX_AMOUNT_CENTS)) return null;

  const value = Number(cents);
  return negative && value !== 0 ? -value : value;
}

export function parseAmountToCents(
  raw: string | number | null | undefined,
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return parseCentsString(String(raw));
  }
  return parseCentsString(raw);
}

export function formatCents(
  cents: number,
  opts: { showPlus?: boolean } = {},
): string {
  if (!Number.isFinite(cents) || !Number.isInteger(cents)) {
    throw new RangeError("formatCents expects an integer");
  }
  const safeCents = Number.isSafeInteger(cents)
    ? cents
    : cents > 0
      ? Number.MAX_SAFE_INTEGER
      : -Number.MAX_SAFE_INTEGER;
  const negative = safeCents < 0;
  const abs = BigInt(negative ? -safeCents : safeCents);
  const dollars = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const remainder = (abs % 100n).toString().padStart(2, "0");
  const sign = negative ? "-" : opts.showPlus && safeCents > 0 ? "+" : "";
  return `${sign}$${dollars}.${remainder}`;
}
