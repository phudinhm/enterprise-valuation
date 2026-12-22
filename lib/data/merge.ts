// Turning two partial statement sources into one usable set.
//
// The primary provider can answer 200 with a statement whose most important
// lines are simply blank: in December 2026 it stopped returning revenue, EPS,
// average share counts and EBITDA for every company, while everything around
// them kept arriving. "Fall back only when the whole statement is empty" never
// fires in that case, so gaps are repaired line by line and period by period:
//
//   1. supplement() fills holes from the regulator's filings, where the two
//      sources can be shown to define the line the same way;
//   2. deriveLines() fills what remains from accounting identities;
//   3. dropSparse() removes periods that are placeholders rather than data.

import { isNum, safeDiv } from "@/lib/format";
import type { Statement, Statements } from "@/lib/data/frame";
import { EMPTY_STATEMENT, isEmpty } from "@/lib/data/frame";

const DAY = 86400000;
export const APPROX_EPS = "EPS (net income / period-end shares)";
/** Providers normalise a 52/53-week year end to the month end, filings do not,
 *  so the same period can be stamped up to about a week apart. */
const SAME_PERIOD_DAYS = 15;
/** How closely two sources must agree before one may fill the other's gaps. */
const AGREEMENT = 0.02;

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / DAY;
}

export function matchPeriod(target: string, periods: string[]): number {
  let best = -1;
  let gap = Infinity;
  periods.forEach((p, i) => {
    const d = daysBetween(target, p);
    if (d <= SAME_PERIOD_DAYS && d < gap) {
      best = i;
      gap = d;
    }
  });
  return best;
}

/** Fills gaps in `primary` from `backup`. A figure the primary reports is never
 *  overwritten. A line both sources report is only extended when they agree
 *  where they overlap, because the same label can hide two definitions (debt
 *  with and without leases, for instance) and splicing those would draw a jump
 *  that never happened. */
export function supplementStatement(
  primary: Statement, backup: Statement,
): { statement: Statement; filled: string[] } {
  if (isEmpty(backup)) return { statement: primary, filled: [] };
  if (isEmpty(primary)) return { statement: backup, filled: Object.keys(backup.rows) };

  const oldest = primary.periods[0];
  const older = backup.periods.filter((p) => p < oldest && matchPeriod(p, primary.periods) < 0);
  const periods = [...older, ...primary.periods];
  const backupIndex = periods.map((p) => matchPeriod(p, backup.periods));

  const rows: Record<string, (number | null)[]> = {};
  const filled: string[] = [];
  for (const name of new Set([...Object.keys(primary.rows), ...Object.keys(backup.rows)])) {
    const mine = primary.rows[name];
    const own = periods.map((_, i) => (i < older.length ? null : mine?.[i - older.length] ?? null));
    const theirs = periods.map((_, i) =>
      backupIndex[i] < 0 ? null : backup.rows[name]?.[backupIndex[i]] ?? null,
    );
    let trusted = true;
    if (mine) {
      const pairs = own
        .map((v, i) => [v, theirs[i]] as const)
        .filter((p): p is readonly [number, number] => isNum(p[0]) && isNum(p[1]));
      const agreeing = pairs.filter(
        ([a, b]) => Math.abs(a - b) <= AGREEMENT * Math.max(Math.abs(a), Math.abs(b)),
      );
      trusted = pairs.length > 0 && agreeing.length / pairs.length >= 2 / 3;
    }
    const merged = own.map((v, i) => (isNum(v) ? v : trusted ? theirs[i] : null));
    if (merged.some((v, i) => isNum(v) && !isNum(own[i]))) filled.push(name);
    if (merged.some(isNum)) rows[name] = merged;
  }
  return { statement: { periods, rows }, filled };
}

export function supplement(
  primary: Statements, backup: Statements,
): { statements: Statements; filled: string[] } {
  // Two currencies in one table would be worse than a gap.
  if (primary.currency && backup.currency && primary.currency !== backup.currency) {
    return { statements: primary, filled: [] };
  }
  const inc = supplementStatement(primary.inc, backup.inc);
  const bs = supplementStatement(primary.bs, backup.bs);
  const cf = supplementStatement(primary.cf, backup.cf);
  return {
    statements: {
      inc: inc.statement, bs: bs.statement, cf: cf.statement,
      currency: primary.currency ?? backup.currency,
    },
    filled: [...inc.filled, ...bs.filled, ...cf.filled],
  };
}

/** Gives the three statements one set of dates. The same year end can arrive as
 *  the 24th in one statement and the 30th in another, and matching by date
 *  would then treat it as two different years. */
export function shareDates(s: Statements): Statements {
  const known: string[] = [];
  const snap = (statement: Statement): Statement => {
    const periods = statement.periods.map((p) => {
      const i = matchPeriod(p, known);
      return i < 0 ? p : known[i];
    });
    // Two periods landing on one date would lose a column, so leave them be.
    const safe = new Set(periods).size === periods.length ? periods : statement.periods;
    known.push(...safe.filter((p) => !known.includes(p)));
    return { periods: safe, rows: statement.rows };
  };
  return { ...s, inc: snap(s.inc), bs: snap(s.bs), cf: snap(s.cf) };
}

/** Fills the empty cells of one line, creating it if needed. Returns whether
 *  anything was actually filled. */
function fillLine(s: Statement, name: string, compute: (i: number) => number | null): boolean {
  let any = false;
  const next = s.periods.map((_, i) => {
    const existing = s.rows[name]?.[i];
    if (isNum(existing)) return existing;
    const v = compute(i);
    if (!isNum(v)) return null;
    any = true;
    return v;
  });
  if (any) s.rows[name] = next;
  return any;
}

/** Completes lines that follow from other reported lines. The first three are
 *  exact identities; EBITDA falls back to the provider's normalised figure
 *  only where operating profit or depreciation is missing. */
export function deriveLines(input: Statements): { statements: Statements; derived: string[] } {
  const copy = (s: Statement): Statement => ({ periods: s.periods, rows: { ...s.rows } });
  const inc = copy(input.inc);
  const bs = copy(input.bs);
  const cf = copy(input.cf);
  const derived: string[] = [];
  const at = (s: Statement, name: string, i: number): number | null => s.rows[name]?.[i] ?? null;
  const run = (s: Statement, name: string, compute: (i: number) => number | null) => {
    if (s.periods.length && fillLine(s, name, compute) && !derived.includes(name)) derived.push(name);
  };
  const add = (a: number | null, b: number | null) => (isNum(a) && isNum(b) ? a + b : null);
  const sub = (a: number | null, b: number | null) => (isNum(a) && isNum(b) ? a - b : null);

  run(inc, "Total Revenue", (i) => add(at(inc, "Cost Of Revenue", i), at(inc, "Gross Profit", i)));
  // A bank has no cost of revenue. Its revenue is what it earns on lending after
  // paying depositors, plus fees and everything else.
  run(inc, "Total Revenue", (i) =>
    at(inc, "Operating Revenue", i) ?? add(at(inc, "Net Interest Income", i), at(inc, "Non Interest Income", i)),
  );
  run(inc, "Gross Profit", (i) => sub(at(inc, "Total Revenue", i), at(inc, "Cost Of Revenue", i)));
  run(inc, "Cost Of Revenue", (i) => sub(at(inc, "Total Revenue", i), at(inc, "Gross Profit", i)));
  run(inc, "Operating Expense", (i) => sub(at(inc, "Gross Profit", i), at(inc, "Operating Income", i)));

  // Only where an operating profit exists: for a bank, interest is the cost of
  // goods, and adding it back would manufacture a meaningless EBIT.
  // EBIT has two common definitions, with and without non-operating income. The
  // blanks take whichever one the provider's own figures follow, so the row
  // never changes meaning halfway along.
  const beforeInterest = (i: number) => add(at(inc, "Pretax Income", i), at(inc, "Interest Expense", i));
  const operating = (i: number) => at(inc, "Operating Income", i);
  const misses = (candidate: (i: number) => number | null) => {
    const gaps = inc.periods.flatMap((_, i) => {
      const given = at(inc, "EBIT", i);
      const own = candidate(i);
      return isNum(given) && given !== 0 && isNum(own) ? [Math.abs(own / given - 1)] : [];
    });
    return gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
  };
  const viaInterest = misses(beforeInterest);
  const viaOperating = misses(operating);
  const followsOperating = viaOperating !== null && (viaInterest === null || viaOperating < viaInterest);
  run(inc, "EBIT", (i) =>
    isNum(operating(i)) ? (followsOperating ? operating(i) : beforeInterest(i)) : null,
  );
  const cfAt = inc.periods.map((p) => matchPeriod(p, cf.periods));
  run(inc, "EBITDA", (i) => {
    const da = cfAt[i] < 0 ? null : at(cf, "Depreciation And Amortization", cfAt[i]);
    const ebit = at(inc, "EBIT", i) ?? at(inc, "Operating Income", i);
    const normalised = at(inc, "Normalized EBITDA", i);
    // The normalised figure strips out one-off gains that EBIT keeps, and can
    // come out below it. An EBITDA smaller than EBIT is not one.
    const usable = isNum(normalised) && isNum(ebit) && normalised < ebit ? null : normalised;
    return add(ebit, da) ?? usable;
  });

  // Where no source gives a per-share figure, period-end shares are the only
  // count available. The label says so, because the reported figure uses the
  // average over the period.
  const hasEps = ["Basic EPS", "Diluted EPS"].some((n) => (inc.rows[n] ?? []).some(isNum));
  if (!hasEps) {
    run(inc, APPROX_EPS, (i) => {
      const j = matchPeriod(inc.periods[i], bs.periods);
      if (j < 0) return null;
      return safeDiv(
        at(inc, "Net Income", i), at(bs, "Ordinary Shares Number", j) ?? at(bs, "Share Issued", j),
      );
    });
  }

  run(cf, "Free Cash Flow", (i) => {
    // Capital expenditure is a negative outflow, so this is an addition.
    const ocf = at(cf, "Operating Cash Flow", i);
    const capex = at(cf, "Capital Expenditure", i);
    // A company that never reports capex has none to deduct; one that reports it
    // in other periods has simply left this one blank.
    if (!isNum(capex) && cf.rows["Capital Expenditure"]) return null;
    return isNum(ocf) ? ocf + (capex ?? 0) : null;
  });

  return { statements: { inc, bs, cf, currency: input.currency }, derived };
}

/** Removes periods that carry almost nothing. The provider often returns a
 *  fifth, oldest year holding one or two stray values; left in, it reads as a
 *  reported year and shifts every positional comparison by one. */
export function dropSparse(s: Statement, keep: number): Statement {
  if (isEmpty(s)) return EMPTY_STATEMENT;
  const names = Object.keys(s.rows);
  const counts = s.periods.map((_, i) => names.filter((n) => isNum(s.rows[n][i])).length);
  const fullest = Math.max(...counts);
  const kept = s.periods
    .map((_, i) => i)
    .filter((i) => counts[i] >= Math.max(1, fullest * 0.25))
    .slice(-keep);
  const rows: Record<string, (number | null)[]> = {};
  for (const n of names) {
    const series = kept.map((i) => s.rows[n][i]);
    if (series.some(isNum)) rows[n] = series;
  }
  return { periods: kept.map((i) => s.periods[i]), rows };
}

export function tidy(s: Statements, keep: number): Statements {
  return {
    inc: dropSparse(s.inc, keep), bs: dropSparse(s.bs, keep), cf: dropSparse(s.cf, keep),
    currency: s.currency,
  };
}
