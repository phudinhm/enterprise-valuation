// Puts every figure about a company into one currency: the one its shares are
// quoted in.
//
// The provider mixes units. An ADR is priced in dollars while its statements,
// debt and cash are in the home currency (TSM in TWD, SAP in EUR). A London
// listing is priced in pence while market value and earnings per share arrive in
// pounds. Adding those together silently misstates a DCF, an EV multiple or a
// free cash flow yield by the whole exchange rate.

import { isNum, pickNum, safeDiv } from "@/lib/format";
import { toDisplay } from "@/lib/data/frame";
import type { Statements } from "@/lib/data/frame";
import type { Info } from "@/lib/data/types";

/** Money figures that come from the filings, so are in the reporting currency. */
const REPORTING_FIELDS = [
  "totalRevenue", "ebitda", "totalDebt", "totalCash", "freeCashflow", "operatingCashflow",
  "grossProfits", "netIncomeToCommon", "totalCashPerShare", "revenuePerShare",
];

/** Ratios the provider computes across the two currencies, so cannot be kept. */
const CROSS_CURRENCY_RATIOS = [
  "enterpriseValue", "enterpriseToEbitda", "enterpriseToRevenue",
  "priceToBook", "priceToSalesTrailing12Months", "bookValue",
];

/** "GBp"/"GBX" quotes are hundredths of a pound; everything else is itself. */
export function majorUnit(currency: string): string {
  return currency === "GBp" || currency === "GBX" ? "GBP" : currency;
}

/** True when the provider's figures for this company need realigning. */
export function needsAlignment(quote: string, reporting: string): boolean {
  return reporting !== quote;
}

export interface AlignOptions {
  quote: string;
  reporting: string;
  /** Multiplier from the reporting to the quote currency; null if unresolved. */
  rate: number | null;
  price: number | null;
  /** Latest shareholders' equity, already in the quote currency. */
  equity?: number | null;
}

/** A copy of the quote snapshot with every money figure in the quote currency.
 *  Figures that cannot be converted are removed rather than left wrong. */
export function alignInfo(info: Info, o: AlignOptions): Info {
  if (!needsAlignment(o.quote, o.reporting)) return info;
  const out: Info = { ...info };
  const shares = pickNum(out, "sharesOutstanding", "impliedSharesOutstanding");

  // Pence listings: market value and per-share earnings usually arrive in
  // pounds. Each is tested against the pence price before being rescaled, so a
  // feed that already reports pence is left alone.
  if (majorUnit(o.quote) !== o.quote && isNum(o.price)) {
    const mcap = pickNum(out, "marketCap");
    if (isNum(mcap) && isNum(shares) && (o.price * shares) / mcap > 50) out.marketCap = mcap * 100;
    const eps = pickNum(out, "trailingEps");
    const pe = pickNum(out, "trailingPE");
    if (isNum(eps) && eps !== 0 && isNum(pe) && pe > 0 && o.price / eps / pe > 50) {
      for (const k of ["trailingEps", "forwardEps", "dividendRate", "trailingAnnualDividendRate"]) {
        if (isNum(out[k])) out[k] = (out[k] as number) * 100;
      }
    }
  }

  for (const k of CROSS_CURRENCY_RATIOS) delete out[k];
  for (const k of REPORTING_FIELDS) {
    if (!isNum(out[k])) continue;
    if (o.rate === null) delete out[k];
    else out[k] = (out[k] as number) * o.rate;
  }
  if (o.rate === null) return out;

  // Rebuild the ratios from figures that now share a unit.
  const put = (key: string, v: number | null) => {
    if (isNum(v)) out[key] = v;
  };
  const mcap = pickNum(out, "marketCap");
  const debt = pickNum(out, "totalDebt");
  const cash = pickNum(out, "totalCash");
  const revenue = pickNum(out, "totalRevenue");
  put("priceToSalesTrailing12Months", safeDiv(mcap, revenue));
  if (isNum(mcap) && (isNum(debt) || isNum(cash))) {
    const ev = mcap + (debt ?? 0) - (cash ?? 0);
    put("enterpriseValue", ev);
    put("enterpriseToEbitda", safeDiv(ev, pickNum(out, "ebitda")));
    put("enterpriseToRevenue", safeDiv(ev, revenue));
  }
  if (isNum(o.equity)) {
    put("priceToBook", safeDiv(mcap, o.equity));
    put("bookValue", safeDiv(o.equity, shares));
  }
  return out;
}

export function alignStatements(s: Statements, rate: number | null): Statements {
  if (rate === 1) return s;
  if (rate === null) {
    const empty = { periods: [], rows: {} };
    return { inc: empty, bs: empty, cf: empty };
  }
  return { ...s, inc: toDisplay(s.inc, rate), bs: toDisplay(s.bs, rate), cf: toDisplay(s.cf, rate) };
}
