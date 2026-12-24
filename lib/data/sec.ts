// Second statement source: the SEC's XBRL company-facts API — the filings
// themselves, straight from the regulator. US filers only, but authoritative,
// and it needs no API key. It fills lines the primary source leaves blank,
// extends the history to a fifth year, and stands in entirely when the primary
// returns nothing.
//
// The SEC asks automated callers to identify themselves. The company-facts API
// accepts a generic name; the ticker map insists on a contact address, which is
// read from SEC_CONTACT so that nobody's address is baked into the source.

import { getJson } from "@/lib/data/http";
import { isNum } from "@/lib/format";
import type { Statement, Statements } from "@/lib/data/frame";
import { EMPTY_STATEMENT, EMPTY_STATEMENTS } from "@/lib/data/frame";
import { OUTFLOW_ITEMS } from "@/lib/constants";
import { KNOWN_CIKS } from "@/lib/data/cik";

const SEC_CONTACT = (process.env.SEC_CONTACT ?? "").trim();
const SEC_UA = `Investment Terminal research app ${SEC_CONTACT || "(contact via repository)"}`;

// XBRL concepts mapped onto the line-item names the rest of the app expects.
// Within a line the first concept that reports a given period wins, because
// companies switch concepts over the years. The broadest revenue concept comes
// first: a conglomerate also tags the narrower contract revenue, which is only
// part of its total.
const SEC_FLOWS_INCOME: Record<string, string[]> = {
  "Total Revenue": [
    "Revenues", "RevenuesNetOfInterestExpense", "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueNet",
  ],
  "Cost Of Revenue": ["CostOfRevenue", "CostOfGoodsAndServicesSold"],
  "Gross Profit": ["GrossProfit"],
  "Research And Development": ["ResearchAndDevelopmentExpense"],
  "Selling General And Administration": ["SellingGeneralAndAdministrativeExpense"],
  "Operating Expense": ["OperatingExpenses"],
  "Operating Income": ["OperatingIncomeLoss"],
  "Interest Expense": ["InterestExpense", "InterestExpenseNonoperating"],
  "Pretax Income": [
    "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
    "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments",
  ],
  "Tax Provision": ["IncomeTaxExpenseBenefit"],
  "Net Income": ["NetIncomeLoss", "ProfitLoss"],
};

const SEC_PER_SHARE: Record<string, string[]> = {
  "Basic EPS": ["EarningsPerShareBasic", "EarningsPerShareBasicAndDiluted"],
  "Diluted EPS": ["EarningsPerShareDiluted", "EarningsPerShareBasicAndDiluted"],
};

const SEC_SHARES: Record<string, string[]> = {
  "Basic Average Shares": ["WeightedAverageNumberOfSharesOutstandingBasic"],
  "Diluted Average Shares": ["WeightedAverageNumberOfDilutedSharesOutstanding"],
};

const SEC_BALANCE: Record<string, string[]> = {
  "Cash And Cash Equivalents": ["CashAndCashEquivalentsAtCarryingValue"],
  "Accounts Receivable": ["AccountsReceivableNetCurrent"],
  Inventory: ["InventoryNet"],
  "Current Assets": ["AssetsCurrent"],
  "Net PPE": ["PropertyPlantAndEquipmentNet"],
  Goodwill: ["Goodwill"],
  "Total Assets": ["Assets"],
  "Accounts Payable": ["AccountsPayableCurrent"],
  "Current Liabilities": ["LiabilitiesCurrent"],
  "Current Debt": ["DebtCurrent", "LongTermDebtCurrent"],
  "Long Term Debt": ["LongTermDebtNoncurrent"],
  "Total Liabilities Net Minority Interest": ["Liabilities"],
  "Retained Earnings": ["RetainedEarningsAccumulatedDeficit"],
  "Stockholders Equity": ["StockholdersEquity"],
  "Total Debt": ["DebtLongtermAndShorttermCombinedAmount"],
};

const SEC_BALANCE_SHARES: Record<string, string[]> = {
  "Ordinary Shares Number": ["CommonStockSharesOutstanding"],
};

const SEC_CASHFLOW: Record<string, string[]> = {
  "Operating Cash Flow": [
    "NetCashProvidedByUsedInOperatingActivities",
    "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
  ],
  "Net Income From Continuing Operations": ["ProfitLoss", "NetIncomeLoss"],
  "Depreciation And Amortization": [
    "DepreciationDepletionAndAmortization", "DepreciationAmortizationAndAccretionNet",
  ],
  "Stock Based Compensation": ["ShareBasedCompensation"],
  "Capital Expenditure": ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"],
  "Purchase Of Business": ["PaymentsToAcquireBusinessesNetOfCashAcquired"],
  "Investing Cash Flow": ["NetCashProvidedByUsedInInvestingActivities"],
  "Financing Cash Flow": ["NetCashProvidedByUsedInFinancingActivities"],
  "Cash Dividends Paid": ["PaymentsOfDividendsCommonStock", "PaymentsOfDividends"],
  "Repurchase Of Capital Stock": ["PaymentsForRepurchaseOfCommonStock"],
};

const WANTED = new Set(
  [SEC_FLOWS_INCOME, SEC_PER_SHARE, SEC_SHARES, SEC_BALANCE, SEC_BALANCE_SHARES, SEC_CASHFLOW]
    .flatMap((m) => Object.values(m).flat()),
);

interface TickerMapRow {
  ticker?: string;
  cik_str?: number;
}

const asCik = (n: number) => `CIK${String(n).padStart(10, "0")}`;

/** Whether a CIK could be looked up at all, for explaining a short history. */
export function secCikPossible(ticker: string): "unsupported" | "unconfigured" | "ok" {
  const upper = (ticker || "").toUpperCase();
  if (upper.includes(".") && !upper.endsWith(".US")) return "unsupported";
  return KNOWN_CIKS[upper.split(".")[0].replace(/-/g, "")] || SEC_CONTACT ? "ok" : "unconfigured";
}

/** Maps a ticker to its SEC central index key. US listings only. */
export async function secCik(ticker: string): Promise<string | null> {
  const upper = (ticker || "").toUpperCase();
  // A symbol carrying any suffix other than .US is not a US filer.
  if (upper.includes(".") && !upper.endsWith(".US")) return null;
  const base = upper.split(".")[0].replace(/-/g, "");
  if (!base || !/^[A-Z0-9]+$/.test(base)) return null;
  if (KNOWN_CIKS[base]) return asCik(KNOWN_CIKS[base]);
  if (!SEC_CONTACT) return null;

  const data = await getJson<Record<string, TickerMapRow>>(
    "https://www.sec.gov/files/company_tickers.json",
    { headers: { "User-Agent": SEC_UA }, revalidate: 86400, timeoutMs: 15000 },
  );
  for (const row of Object.values(data ?? {})) {
    if (String(row.ticker ?? "").toUpperCase().replace(/-/g, "") === base && isNum(row.cik_str)) {
      return asCik(row.cik_str);
    }
  }
  return null;
}

export interface FactEntry {
  form?: string;
  val?: number;
  start?: string;
  end?: string;
  filed?: string;
}

type FactPool = Record<string, { units?: Record<string, FactEntry[]> }>;

export interface CompanyFacts {
  facts?: Record<string, FactPool>;
}

export interface Split {
  date: string;
  /** New shares per old share: 10 for a ten-for-one split. */
  ratio: number;
}

interface Point {
  val: number;
  filed: string;
}

const isAnnualForm = (f?: string) => /^(10-K|20-F|40-F)/.test(f ?? "");
const isReportForm = (f?: string) => isAnnualForm(f) || /^10-Q/.test(f ?? "");
const spanDays = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / 86400000;
const isYear = (d: number) => d >= 330 && d <= 400;
const isQuarter = (d: number) => d >= 60 && d <= 110;

/** The most recently filed value wins, so a restatement supersedes the
 *  original figure. */
function keepLatest(map: Map<string, Point>, key: string, e: FactEntry) {
  const seen = map.get(key);
  const filed = e.filed ?? "";
  if (!seen || filed >= seen.filed) map.set(key, { val: e.val as number, filed });
}

function annualFlow(entries: FactEntry[]): Map<string, Point> {
  const out = new Map<string, Point>();
  for (const e of entries) {
    if (isAnnualForm(e.form) && e.start && e.end && isNum(e.val) && isYear(spanDays(e.start, e.end))) {
      keepLatest(out, e.end, e);
    }
  }
  return out;
}

/** Single quarters. Cash flow statements are filed year-to-date and the fourth
 *  quarter is never filed on its own, so a quarter that is not reported
 *  directly is the difference between two cumulative figures sharing a start.
 *  Averages and per-share figures do not subtract, hence `additive`. */
function quarterFlow(entries: FactEntry[], additive: boolean): Map<string, Point> {
  const out = new Map<string, Point>();
  const spans = new Map<string, Point>();
  for (const e of entries) {
    if (!isReportForm(e.form) || !e.start || !e.end || !isNum(e.val)) continue;
    keepLatest(spans, `${e.start}|${e.end}`, e);
  }
  for (const [key, point] of spans) {
    const [start, end] = key.split("|");
    if (isQuarter(spanDays(start, end))) out.set(end, point);
  }
  if (!additive) return out;
  for (const [key, point] of spans) {
    const [start, end] = key.split("|");
    if (out.has(end) || spanDays(start, end) > 400) continue;
    for (const [otherKey, other] of spans) {
      const [otherStart, otherEnd] = otherKey.split("|");
      if (otherStart === start && otherEnd < end && isQuarter(spanDays(otherEnd, end))) {
        out.set(end, { val: point.val - other.val, filed: point.filed });
        break;
      }
    }
  }
  return out;
}

function instant(entries: FactEntry[], annual: boolean): Map<string, Point> {
  const out = new Map<string, Point>();
  for (const e of entries) {
    const ok = annual ? isAnnualForm(e.form) : isReportForm(e.form);
    if (ok && !e.start && e.end && isNum(e.val)) keepLatest(out, e.end, e);
  }
  return out;
}

function splitFactor(filed: string, splits: Split[]): number {
  return splits.reduce((acc, s) => (filed && filed < s.date ? acc * s.ratio : acc), 1);
}

type Kind = "money" | "perShare" | "shares";

/** Statements rebuilt from a company-facts payload. Pure, so it can be checked
 *  against a hand-made filing. */
export function statementsFromFacts(
  facts: CompanyFacts, quarterly: boolean, currency = "USD", splits: Split[] = [],
): Statements {
  const pool: FactPool = Object.assign(
    {}, facts.facts?.["dei"], facts.facts?.["ifrs-full"], facts.facts?.["us-gaap"],
  );
  const unitFor: Record<Kind, string> = {
    money: currency, perShare: `${currency}/shares`, shares: "shares",
  };

  /** Fourth-quarter EPS and share counts are never filed, but follow from the
   *  full year: EPS by subtraction, an average count from four times the year's
   *  average. Both are the usual approximation, close unless the share count
   *  moved sharply. */
  const fillFourthQuarter = (line: Map<string, number>, tags: string[], kind: Kind) => {
    for (const [end, year] of readAnnual(tags, kind)) {
      if (line.has(end)) continue;
      const earlier = [...line].filter(([e]) => e < end && spanDays(e, end) < 300).map(([, v]) => v);
      if (earlier.length !== 3) continue;
      const total = earlier.reduce((a, b) => a + b, 0);
      const value = kind === "perShare" ? year - total : 4 * year - total;
      if (kind === "shares" && Math.abs(value / year - 1) > 0.1) continue;
      line.set(end, kind === "perShare" ? Math.round(value * 1e4) / 1e4 : value);
    }
  };

  const readLine = (tags: string[], kind: Kind, flow: boolean, byQuarter = quarterly): Map<string, number> => {
    const line = new Map<string, number>();
    for (const tag of tags) {
      const entries = pool[tag]?.units?.[unitFor[kind]];
      if (!entries?.length) continue;
      const points = !flow
        ? instant(entries, !byQuarter)
        : byQuarter
          ? quarterFlow(entries, kind === "money")
          : annualFlow(entries);
      for (const [end, p] of points) {
        if (line.has(end)) continue;
        // Filings made before a split state the old share count; later periods
        // are on the new one, and the two cannot sit in one row.
        const factor = kind === "money" ? 1 : splitFactor(p.filed, splits);
        line.set(end, kind === "perShare" ? p.val / factor : p.val * factor);
      }
    }
    if (flow && byQuarter && kind !== "money") fillFourthQuarter(line, tags, kind);
    return line;
  };
  const readAnnual = (tags: string[], kind: Kind) => readLine(tags, kind, true, false);

  const build = (groups: [Record<string, string[]>, Kind][], flow: boolean, only?: Set<string>): Statement => {
    const lines = new Map<string, Map<string, number>>();
    const ends = new Set<string>();
    for (const [mapping, kind] of groups) {
      for (const [name, tags] of Object.entries(mapping)) {
        const line = readLine(tags, kind, flow);
        for (const end of [...line.keys()]) {
          if (only && !only.has(end)) line.delete(end);
          else ends.add(end);
        }
        if (line.size) lines.set(name, line);
      }
    }
    const periods = [...ends].sort();
    if (!periods.length) return EMPTY_STATEMENT;
    const rows: Record<string, (number | null)[]> = {};
    for (const [name, line] of lines) rows[name] = periods.map((p) => line.get(p) ?? null);
    return { periods, rows };
  };

  const inc = build([[SEC_FLOWS_INCOME, "money"], [SEC_PER_SHARE, "perShare"], [SEC_SHARES, "shares"]], true);
  const cf = build([[SEC_CASHFLOW, "money"]], true);
  // A filing dates balances at many odd points (the cover page, the equity
  // roll-forward). Only those that close a reported period are balance sheets.
  const closes = new Set([...inc.periods, ...cf.periods]);
  const bs = build([[SEC_BALANCE, "money"], [SEC_BALANCE_SHARES, "shares"]], false, closes);

  // EDGAR states payments as positive amounts; the rest of the app follows the
  // cash-flow-statement convention, where an outflow is negative.
  for (const name of OUTFLOW_ITEMS) {
    if (cf.rows[name]) cf.rows[name] = cf.rows[name].map((v) => (isNum(v) ? -v : null));
  }
  return { inc, bs, cf, currency };
}

// A company-facts file runs to several megabytes, beyond what the framework's
// data cache will hold, so the few concepts used here are kept in memory.
const factsCache = new Map<string, { at: number; facts: Promise<CompanyFacts> }>();
const FACTS_TTL_MS = 24 * 3600 * 1000;
const FACTS_MAX = 40;

async function downloadFacts(cik: string): Promise<CompanyFacts> {
  const raw = await getJson<CompanyFacts>(`https://data.sec.gov/api/xbrl/companyfacts/${cik}.json`, {
    headers: { "User-Agent": SEC_UA }, timeoutMs: 15000,
  });
  const facts: Record<string, FactPool> = {};
  for (const [ns, concepts] of Object.entries(raw.facts ?? {})) {
    facts[ns] = Object.fromEntries(Object.entries(concepts).filter(([tag]) => WANTED.has(tag)));
  }
  return { facts };
}

function companyFacts(cik: string): Promise<CompanyFacts> {
  const hit = factsCache.get(cik);
  if (hit && Date.now() - hit.at < FACTS_TTL_MS) return hit.facts;
  const facts = downloadFacts(cik);
  factsCache.set(cik, { at: Date.now(), facts });
  facts.catch(() => factsCache.delete(cik));
  if (factsCache.size > FACTS_MAX) factsCache.delete(factsCache.keys().next().value as string);
  return facts;
}

export async function fetchSecFacts(ticker: string): Promise<CompanyFacts | null> {
  const cik = await secCik(ticker);
  return cik ? companyFacts(cik) : null;
}

export function secStatements(
  facts: CompanyFacts | null, quarterly: boolean, currency?: string, splits: Split[] = [],
): Statements {
  return facts ? statementsFromFacts(facts, quarterly, currency || "USD", splits) : EMPTY_STATEMENTS;
}
