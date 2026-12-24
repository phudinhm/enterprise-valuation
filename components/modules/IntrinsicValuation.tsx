"use client";

// What the business is worth on its own cash generation, independent of what
// the market happens to pay for it today.

import { useMemo, useState } from "react";
import { Section, SubHead, KpiGrid, Note, EmptyState, Slider, Segmented, Caption, Eyebrow } from "@/components/ui/primitives";
import Figure from "@/components/ui/Figure";
import DataTable from "@/components/ui/DataTable";
import { alpha, waterfall } from "@/components/modules/shared";
import {
  BETA_BOUNDS, capmWacc, dcf, defaultGrowth, valuationBeta, effectiveTaxRate, fairValueOf, grahamNumber, impliedCostOfDebt, impliedGrowth,
  justifiedPb, lynchValue, toFcff, tornado, type DcfInputs,
} from "@/lib/analytics/valuation";
import { isLender } from "@/lib/analytics/scorecard";
import { majorUnit } from "@/lib/data/currency";
import { countryPremium } from "@/lib/analytics/country";
import { COUNTRY_PREMIUM_SOURCE } from "@/lib/analytics/countryPremiums";
import { col, last, median } from "@/lib/data/frame";
import { asPct, clamp, isNum, money, pickNum, price as fmtPrice, ratio, safeDiv, toneFor } from "@/lib/format";
import type { ModuleProps } from "@/components/modules/types";

const FCF_BASES = ["Latest", "Normalised", "Custom"] as const;
const SBC_CHOICES = ["Deduct", "Ignore"] as const;

interface ScenarioRow {
  scenario: string;
  growth: number;
  discount: number;
  terminal: number;
  fairValue: number;
  upside: number | null;
  probability: number;
}

/** A method's range of value per share, for the football field. */
interface Range {
  method: string;
  low: number;
  high: number;
  mid: number;
}

export default function IntrinsicValuation({ co, extras, fx, sym, targetCurrency, theme, explainOpen }: ModuleProps) {
  const info = co.info;
  const incA = co.annual.inc;
  const bsA = co.annual.bs;

  const lender = isLender(co);
  const taxRate = effectiveTaxRate(last(incA, "Pretax Income"), last(incA, "Tax Provision"));
  const reportedBeta = pickNum(info, "beta");
  const beta = valuationBeta(reportedBeta);
  const costDebt = impliedCostOfDebt(
    last(incA, "Interest Expense"),
    pickNum(info, "totalDebt") ?? last(bsA, "Total Debt"),
  );

  const [erpPct, setErpPct] = useState(5.0);
  const erp = erpPct / 100;
  // The risk-free rate is the US 10-year yield, whatever currency the cash flows
  // are in. This premium is where a different rate or country risk goes.
  const tablePremium = countryPremium(info.country);
  const [premiumOverride, setPremiumPct] = useState<number | null>(null);
  const premiumPct = premiumOverride ?? tablePremium ?? 0;
  const baseRate = co.riskFreeRate + premiumPct / 100;
  const foreign = majorUnit(co.currency) !== "USD";

  const autoWacc = useMemo(() => {
    const { wacc } = capmWacc(beta, baseRate, erp, costDebt, taxRate, co.marketCap, pickNum(info, "totalDebt") ?? 0);
    return clamp(wacc, 0.04, 0.2);
  }, [beta, baseRate, erp, costDebt, taxRate, co.marketCap, info]);

  const { costEquity, weightEquity, weightDebt } = capmWacc(
    beta, baseRate, erp, costDebt, taxRate, co.marketCap, pickNum(info, "totalDebt") ?? 0,
  );

  const suggestedGrowth = defaultGrowth(
    pickNum(info, "revenueGrowth"), pickNum(info, "earningsGrowth"), extras.revCagr ?? null,
  );

  const [waccPct, setWaccPct] = useState<number | null>(null);
  const [g1Pct, setG1Pct] = useState<number | null>(null);
  const [years1, setYears1] = useState(5);
  const [termGPct, setTermGPct] = useState(2.5);
  const [fcfBasis, setFcfBasis] = useState<(typeof FCF_BASES)[number]>("Latest");
  const [customFcf, setCustomFcf] = useState<number | null>(null);

  const wacc = (waccPct ?? Number((autoWacc * 100).toFixed(1))) / 100;
  const g1 = (g1Pct ?? Number((suggestedGrowth * 100).toFixed(1))) / 100;
  const termG = termGPct / 100;
  const [sbcChoice, setSbcChoice] = useState<(typeof SBC_CHOICES)[number]>("Deduct");

  // Free cash flow to the firm for every reported year, in the display currency.
  const fcffYears = useMemo(() => {
    const cfA = co.annual.cf;
    const fcf = col(cfA, "Free Cash Flow");
    if (!fcf) return [];
    const sbc = col(cfA, "Stock Based Compensation");
    const interest = col(co.annual.inc, "Interest Expense");
    const interestAt = new Map(co.annual.inc.periods.map((p, i) => [p, interest?.[i] ?? null]));
    return cfA.periods
      .map((p, i) => {
        const v = fcf[i];
        if (!isNum(v)) return null;
        return toFcff(v, interestAt.get(p) ?? null, taxRate, sbcChoice === "Deduct" ? sbc?.[i] ?? null : null) * fx;
      })
      .filter(isNum) as number[];
  }, [co, fx, taxRate, sbcChoice]);

  const baseLatest = fcffYears.length ? fcffYears[fcffYears.length - 1] : isNum(co.baseFcf) ? co.baseFcf * fx : null;
  const baseNorm = fcffYears.length ? median(fcffYears) : isNum(co.normalisedFcf) ? co.normalisedFcf * fx : null;
  const baseFcf =
    fcfBasis === "Latest" ? baseLatest : fcfBasis === "Normalised" ? baseNorm : customFcf ?? baseLatest;

  const shares = co.shares;
  const netDebtDisp = co.netDebt * fx;
  const curPrice = (co.price ?? 0) * fx;

  const inputs: DcfInputs | null =
    isNum(baseFcf) && baseFcf > 0 && shares
      ? { fcf: baseFcf, g1, years1, wacc, terminalG: termG, netDebt: netDebtDisp, shares }
      : null;
  const result = inputs
    ? dcf(inputs.fcf, g1, years1, "fade", wacc, termG, netDebtDisp, inputs.shares, { midYear: true })
    : null;
  const implied = inputs
    ? impliedGrowth(curPrice, inputs.fcf, years1, "fade", wacc, termG, netDebtDisp, inputs.shares, { midYear: true })
    : null;

  const scenarios: ScenarioRow[] = [];
  if (inputs) {
    const defs: [string, number, number, number, number][] = [
      ["Bear", Math.max(g1 - 0.05, -0.15), wacc + 0.01, Math.max(termG - 0.005, 0), 0.25],
      ["Base", g1, wacc, termG, 0.5],
      ["Bull", g1 + 0.05, Math.max(wacc - 0.01, termG + 0.02), Math.min(termG + 0.005, 0.045), 0.25],
    ];
    for (const [name, gg, ww, tt, prob] of defs) {
      const v = fairValueOf({ ...inputs, g1: gg, wacc: ww, terminalG: tt });
      if (!isNum(v)) continue;
      scenarios.push({
        scenario: name,
        growth: gg * 100,
        discount: ww * 100,
        terminal: tt * 100,
        fairValue: v,
        upside: curPrice ? (v / curPrice - 1) * 100 : null,
        probability: prob * 100,
      });
    }
  }
  const weighted = scenarios.reduce((a, s) => a + s.fairValue * (s.probability / 100), 0);

  // A five by five grid with the base case in the middle cell.
  const wRange = [-0.02, -0.01, 0, 0.01, 0.02].map((d) => wacc + d);
  const gRange = [-0.01, -0.005, 0, 0.005, 0.01].map((d) => termG + d);
  const grid = wRange.map((w) =>
    gRange.map((g) => (inputs && w > g + 0.005 ? fairValueOf({ ...inputs, wacc: w, terminalG: g }) : null)),
  );

  return (
    <>
      <Section
        title="Discounted cash flow"
        sub="What the business is worth on its own cash generation, independent of what the market happens to pay for it today."
      />

      <div className="row wide-right">
        <div>
          <Eyebrow>Assumptions</Eyebrow>
          <Slider
            label="Equity risk premium (%)"
            min={3}
            max={8}
            step={0.25}
            value={erpPct}
            onChange={setErpPct}
            format={(v) => `${v.toFixed(2)}%`}
            help="The extra annual return investors demand for holding equities over government bonds."
          />
          <Slider
            label="Country and currency premium (%)"
            min={-3}
            max={25}
            step={0.01}
            value={premiumPct}
            onChange={setPremiumPct}
            format={(v) => `${v.toFixed(2)}%`}
            help={`Added to the US 10-year yield in the cost of equity. Pre-filled with the country risk premium over the US (${COUNTRY_PREMIUM_SOURCE}). It does not cover an inflation gap between currencies, so adjust for that yourself.`}
          />
          <Slider
            label="Terminal growth (%)"
            min={0}
            max={4}
            step={0.1}
            value={termGPct}
            onChange={setTermGPct}
            format={(v) => `${v.toFixed(1)}%`}
            help="Perpetual growth after the fade. Must stay below long-run nominal GDP."
          />
          {lender ? null : (
          <>
          <Slider
            label="Discount rate / WACC (%)"
            min={4}
            max={20}
            step={0.1}
            value={waccPct ?? Number((autoWacc * 100).toFixed(1))}
            onChange={setWaccPct}
            format={(v) => `${v.toFixed(1)}%`}
            help="Pre-filled from CAPM using the live 10-year yield, the reported beta and the company's own after-tax cost of debt."
          />
          <Slider
            label="Stage 1 growth (%)"
            min={-10}
            max={40}
            step={0.5}
            value={g1Pct ?? Number((suggestedGrowth * 100).toFixed(1))}
            onChange={setG1Pct}
            format={(v) => `${v.toFixed(1)}%`}
            help="Free cash flow growth during the explicit forecast."
          />
          <Slider
            label="Stage 1 length (years)"
            min={3}
            max={10}
            step={1}
            value={years1}
            onChange={setYears1}
            format={(v) => `${v}y`}
          />
          <div style={{ marginTop: 12 }}>
            <Segmented
              label="Starting cash flow"
              options={FCF_BASES}
              value={fcfBasis}
              onChange={setFcfBasis}
              help="Normalised uses the median free cash flow across reported years, which avoids anchoring the whole model on one unusually good or bad year."
            />
          </div>
          {fcfBasis === "Custom" ? (
            <label style={{ display: "block", marginTop: 8 }}>
              <span className="eyebrow">Cash flow, {sym} millions</span>
              <input
                type="number"
                value={customFcf === null ? Math.round((baseLatest ?? 0) / 1e6) : customFcf / 1e6}
                onChange={(e) => setCustomFcf(e.target.value === "" ? null : Number(e.target.value) * 1e6)}
              />
            </label>
          ) : null}
          <Caption>
            Cash flow to the firm: latest {money(baseLatest, sym)} · median {money(baseNorm, sym)}
          </Caption>
          <div style={{ marginTop: 8 }}>
            <Segmented
              label="Stock-based compensation"
              options={SBC_CHOICES}
              value={sbcChoice}
              onChange={setSbcChoice}
              help="Stock pay is a real cost to shareholders that the reported cash flow leaves out."
            />
          </div>

          <details className="explain">
            <summary>Where these defaults come from</summary>
            <div className="exp-block">
              <p>
                <b>Cash flow</b>: reported free cash flow plus after-tax interest (so it belongs to lenders
                and shareholders alike, matching WACC){sbcChoice === "Deduct" ? ", less stock-based compensation" : ""}.
              </p>
              <p>
                <b>Discount rate {(autoWacc * 100).toFixed(1)}%</b> — CAPM: risk-free{" "}
                {(co.riskFreeRate * 100).toFixed(2)}% (live 10-year Treasury{premiumPct ? `, plus a ${premiumPct.toFixed(2)}% premium` : ""}) + beta {beta.toFixed(2)}{isNum(reportedBeta) && reportedBeta !== beta ? ` (reported ${reportedBeta.toFixed(2)}, held within ${BETA_BOUNDS.low} to ${BETA_BOUNDS.high})` : ""} ×
                equity risk premium {(erp * 100).toFixed(1)}% gives a cost of equity of{" "}
                {(costEquity * 100).toFixed(1)}%. Blended with an after-tax cost of debt of{" "}
                {(costDebt * (1 - taxRate) * 100).toFixed(1)}% at weights {(weightEquity * 100).toFixed(0)}%
                equity / {(weightDebt * 100).toFixed(0)}% debt.
              </p>
              <p>
                <b>Effective tax rate {(taxRate * 100).toFixed(1)}%</b> — tax provision over pre-tax income
                from the latest income statement, clamped to a 0–40% band so a one-off credit cannot distort
                the model.
              </p>
              <p>
                <b>Stage 1 growth {(suggestedGrowth * 100).toFixed(1)}%</b> — the median of reported revenue
                growth, earnings growth and the multi-year revenue CAGR, held to 15% and to no more than 5 points above that CAGR.
              </p>
              <p style={{ marginBottom: 0 }}>
                <b>Fade stage</b>: five further years in which growth steps down in a straight line from
                stage 1 to the terminal rate. Cash flows are discounted at mid-year.
              </p>
            </div>
          </details>
          </>
          )}
        </div>

        <div>
          {lender ? (
            lenderView()
          ) : !inputs || !result ? (
            <EmptyState
              message="The DCF needs a share count and a positive starting cash flow."
              hint="Loss-making or cash-burning companies are better approached through peer multiples. You can also enter a normalised cash flow with the Custom option."
            />
          ) : result.fairValue <= 0 ? (
            <EmptyState
              message="On these assumptions net debt is larger than the value of the forecast cash flows, so the model gives shareholders nothing."
              hint="This is common where a finance arm's loans sit in debt (carmakers, equipment makers) or after heavy losses. Test the assumptions on the left, or value the company on peer multiples."
            />
          ) : (
            dcfOutput(inputs, result)
          )}
        </div>
      </div>
    </>
  );

  // Plain render functions, not nested components: a component declared inside
  // this one would be remounted, and every chart redrawn, on each slider tick.
  function currencyWarning() {
    return foreign ? (
      <Note
        record={false}
        tone="warn"
        text={`The discount rate starts from the US 10-year yield, but these figures are in ${majorUnit(co.currency)}. ${tablePremium === null ? "No country risk premium is listed for this company" : `The ${tablePremium.toFixed(2)}% default premium covers country risk only`}: where inflation in this currency differs from dollar inflation, move the premium by that gap before reading the upside.`}
      />
    ) : null;
  }

  function lenderView() {
    const bvps = (pickNum(info, "bookValue") ?? 0) * fx;
    const roe = pickNum(info, "returnOnEquity");
    const pb = justifiedPb(roe, costEquity, termG);
    const value = isNum(pb) && bvps > 0 ? pb * bvps : null;
    const upside = isNum(value) && curPrice ? value / curPrice - 1 : null;
    const valueAt = (r: number, k: number) => {
      const m = justifiedPb(r, k, termG);
      return isNum(m) && bvps > 0 ? fmtPrice(m * bvps, sym) : "no value";
    };
    return (
      <>
        {currencyWarning()}
        <Note
          record={false}
          tone="warn"
          title="A cash flow DCF does not apply here"
          text={`**${co.name}** is a lender or insurer: debt and deposits are its raw material, so free cash flow and net debt are not meaningful. It is valued instead on the return it earns on book equity against the return shareholders require.`}
        />
        <KpiGrid
          id="justified-pb"
          minWidth={195}
          items={[
            { label: "Fair value per share", value: fmtPrice(value, sym), sub: `Against ${fmtPrice(curPrice, sym)} in the market`, tone: toneFor(isNum(upside) ? upside * 100 : null, 10, -10) },
            { label: "Justified price / book", value: ratio(pb), sub: `Market pays ${ratio(pickNum(info, "priceToBook"))}`, tone: "flat" },
            { label: "Return on equity", value: asPct(roe), sub: `Cost of equity ${asPct(costEquity)}`, tone: (roe ?? 0) > costEquity ? "good" : "bad" },
            { label: "Upside to fair value", value: asPct(upside, 1, true), sub: "(ROE - g) / (cost of equity - g) × book value", tone: toneFor(isNum(upside) ? upside * 100 : null, 10, -10) },
          ]}
        />
        {isNum(roe) ? (
          <Note
            record={false}
            tone="neu"
            title="How far to trust it"
            text={`A cost of equity 2 points higher gives **${valueAt(roe, costEquity + 0.02)}** per share; return on equity 3 points lower gives **${valueAt(roe - 0.03, costEquity)}**; both together give **${valueAt(roe - 0.03, costEquity + 0.02)}**.`}
          />
        ) : null}
      </>
    );
  }

  function dcfOutput(inp: DcfInputs, result: NonNullable<ReturnType<typeof dcf>>) {
    const fair = result.fairValue;
    const rawUpside = safeDiv(fair, curPrice);
    const upside = rawUpside === null ? null : rawUpside - 1;
    const termShare = result.terminalShare;
    const gap = implied === null ? null : g1 - implied;

    const eps = pickNum(info, "trailingEps");
    const bvps = pickNum(info, "bookValue");
    const inFx = (k: string) => {
      const v = pickNum(info, k);
      return isNum(v) && v > 0 ? v * fx : null;
    };

    const ranges: Range[] = [];
    const addRange = (method: string, low: number | null, high: number | null, mid: number | null) => {
      if (isNum(low) && isNum(high) && high > 0) ranges.push({ method, low, high, mid: isNum(mid) ? mid : (low + high) / 2 });
    };
    const byName = (n: string) => scenarios.find((s) => s.scenario === n)?.fairValue ?? null;
    addRange("DCF scenarios", byName("Bear"), byName("Bull"), fair);
    const near = grid.slice(1, 4).flatMap((row) => row.slice(1, 4)).filter(isNum) as number[];
    if (near.length) addRange("DCF rate and terminal", Math.min(...near), Math.max(...near), fair);
    addRange("Analyst targets", inFx("targetLowPrice"), inFx("targetHighPrice"), inFx("targetMeanPrice"));
    addRange("52-week trading", inFx("fiftyTwoWeekLow"), inFx("fiftyTwoWeekHigh"), null);
    const graham = grahamNumber(eps, bvps);
    if (graham !== null) addRange("Graham number", graham * fx, graham * fx, graham * fx);
    const lynch = lynchValue(eps, (pickNum(info, "earningsGrowth") ?? 0) * 100);
    if (lynch !== null) addRange("Lynch (PEG = 1)", lynch * fx, lynch * fx, lynch * fx);

    // What multiple of EBITDA the terminal value amounts to, letting EBITDA grow
    // with the cash flow. A sanity check the growth formula cannot give itself.
    const ebitda = pickNum(info, "ebitda");
    const flows = result.projectedFcf;
    const exitMultiple =
      isNum(ebitda) && ebitda > 0
        ? safeDiv(result.terminalValue, ebitda * fx * (flows[flows.length - 1] / inp.fcf))
        : null;

    const swings = tornado(inp);
    const top = swings[0];
    const marketEv = pickNum(info, "enterpriseValue");

    return (
      <>
        {currencyWarning()}
        {termG > co.riskFreeRate ? (
          <Note
            record={false}
            tone="warn"
            text={`Terminal growth of ${asPct(termG)} is above the ${asPct(co.riskFreeRate)} risk-free rate, a proxy for long-run nominal growth. No company outgrows the economy forever.`}
          />
        ) : null}
        <KpiGrid
          id="dcf-headline"
          minWidth={195}
          items={[
            {
              label: "Fair value per share",
              value: fmtPrice(fair, sym),
              sub: `Against ${fmtPrice(curPrice, sym)} in the market`,
              tone: (upside ?? 0) > 0.1 ? "good" : (upside ?? 0) < -0.1 ? "bad" : "warn",
            },
            {
              label: "Upside to fair value",
              value: asPct(upside, 1, true),
              sub: "Model versus market",
              tone: toneFor(upside !== null ? upside * 100 : null, 10, -10),
            },
            {
              label: "Enterprise value",
              value: money(result.enterpriseValue, sym),
              sub: `Market says ${money(isNum(marketEv) ? marketEv * fx : null, sym)}`,
              tone: "flat",
            },
            {
              label: "Value beyond the forecast",
              value: asPct(termShare),
              sub: `Terminal share of value${isNum(exitMultiple) ? ` · implies ${exitMultiple.toFixed(1)}x EBITDA` : ""}`,
              tone: toneFor(termShare !== null ? termShare * 100 : null, 65, 75, false),
              help: "The higher this is, the more the answer depends on assumptions no one can verify.",
            },
          ]}
        />

        <Figure
          title="How the valuation is built"
          theme={theme}
          height={310}
          legend="off"
          explainOpen={explainOpen}
          what="Present value of the explicit forecast, plus the present value of everything after it, less net debt, giving the value attributable to shareholders."
          how="Look at the relative height of the first two bars. If the terminal bar dwarfs the forecast bar, the model is mostly an opinion about the distant future rather than a projection of the next few years."
          why={`Here ${asPct(termShare)} of enterprise value sits in the terminal figure. ${(termShare ?? 0) > 0.75 ? "That is above the usual 60% to 80% band: lengthen stage 1 or lean on the sensitivity grid rather than the point estimate." : "Typical valuations put 60% to 80% there."}`}
          data={waterfall(
            ["Forecast cash flows", "Terminal value", "Enterprise value", "Net debt", "Equity value"],
            [result.pvExplicit, result.pvTerminal, 0, -netDebtDisp, 0],
            ["absolute", "relative", "total", "relative", "total"],
            theme,
          )}
          layout={{ yaxis: { title: sym } }}
        />

        <SubHead
          title="Reverse DCF — what the market is already assuming"
          sub="Holding your discount rate and terminal assumptions fixed, this solves for the stage-1 growth rate that would exactly justify today's price."
        />

        {implied === null ? (
          <Caption>
            No growth rate within a −60% to +100% range reproduces the current price under these assumptions —
            usually a sign the discount rate or starting cash flow needs revisiting.
          </Caption>
        ) : (
          <>
            <KpiGrid
              id="reverse-dcf"
              minWidth={210}
              items={[
                { label: "Growth priced in by the market", value: asPct(implied), sub: "Stage-1 growth implied by today's price", tone: "flat" },
                { label: "Growth you assumed", value: asPct(g1), sub: "Your stage-1 input", tone: "flat" },
                {
                  label: "Difference",
                  value: asPct(gap, 1, true),
                  sub: "Positive means you are more optimistic than the market",
                  tone: (gap ?? 0) > 0.01 ? "good" : (gap ?? 0) < -0.01 ? "bad" : "warn",
                },
              ]}
            />
            <Note
              id="reverse-dcf-note"
              tone={(gap ?? 0) > 0 ? "pos" : "warn"}
              text={[
                `At ${fmtPrice(curPrice, sym)}, the market is implicitly assuming free cash flow grows about **${asPct(implied)}** a year through stage 1.`,
                "",
                `- The useful question is not "is the fair value right" but **"is that implied growth achievable?"** Compare it against the company's own history: revenue has compounded at ${asPct(extras.revCagr)} over the reported period.`,
                `- ${
                  (gap ?? 0) > 0
                    ? "You are assuming faster growth than the market, which is where the upside in this model comes from. That view needs a reason: a product cycle, a margin programme, an end-market shift."
                    : "You are assuming slower growth than the market, so this model shows downside. The market may be seeing something your assumptions do not capture."
                }`,
                "- A reverse DCF sidesteps the biggest weakness of a forward DCF: it stops you arguing with a point estimate and makes you argue with an assumption instead.",
              ].join("\n")}
            />
          </>
        )}

        <SubHead title="Scenarios" sub="The same model under three futures, with a probability-weighted result." />
        {scenarios.length ? (
          <div className="row wide-left">
            <DataTable
              title="Scenario outcomes"
              what="Each scenario flexes growth, the discount rate and terminal growth together, the way they actually move."
              columns={[
                { key: "scenario", header: "Scenario", render: (r: ScenarioRow) => r.scenario, align: "left" },
                { key: "growth", header: "Stage 1 growth", render: (r: ScenarioRow) => `${r.growth.toFixed(1)}%` },
                { key: "discount", header: "Discount rate", render: (r: ScenarioRow) => `${r.discount.toFixed(1)}%` },
                { key: "terminal", header: "Terminal growth", render: (r: ScenarioRow) => `${r.terminal.toFixed(1)}%` },
                { key: "fair", header: "Fair value", render: (r: ScenarioRow) => fmtPrice(r.fairValue, sym) },
                { key: "upside", header: "Upside", render: (r: ScenarioRow) => (isNum(r.upside) ? `${r.upside >= 0 ? "+" : ""}${r.upside.toFixed(1)}%` : "—") },
                { key: "prob", header: "Probability", render: (r: ScenarioRow) => `${r.probability.toFixed(0)}%` },
              ]}
              rows={scenarios}
              rowKey={(r) => r.scenario}
            />
            <KpiGrid
              record={false}
              minWidth={200}
              items={[
                {
                  label: "Probability-weighted value",
                  value: fmtPrice(weighted, sym),
                  sub: `${asPct(curPrice ? weighted / curPrice - 1 : null, 1, true)} versus market`,
                  tone: toneFor(curPrice ? (weighted / curPrice - 1) * 100 : null, 10, -10),
                },
                {
                  label: "Range width",
                  value: fmtPrice(
                    Math.max(...scenarios.map((s) => s.fairValue)) - Math.min(...scenarios.map((s) => s.fairValue)),
                    sym,
                  ),
                  sub: "Bull less bear — the honest uncertainty",
                  tone: "flat",
                },
              ]}
            />
          </div>
        ) : null}

        <SubHead title="Sensitivity" sub="Which assumption moves the answer, and whether the conclusion survives it." />
        {top ? (
          <Figure
            title="Value per share swing by input, one at a time"
            theme={theme}
            height={300}
            explainOpen={explainOpen}
            what={`Each input moved down and up with everything else held at base (${fmtPrice(fair, sym)}). ${top.label.split(" ±")[0]} moves the answer most.`}
            how="Longest bars first. The dashed line is the market price: a bar that crosses it means that single assumption can flip the verdict."
            why="Time spent refining an assumption should follow the length of its bar."
            data={(["low", "high"] as const).map((side) => ({
              type: "bar",
              orientation: "h",
              name: side === "low" ? "Input lower" : "Input higher",
              y: swings.map((r) => r.label),
              x: swings.map((r) => r[side] - fair),
              base: swings.map(() => fair),
              marker: { color: side === "low" ? theme.info : theme.warning },
              text: swings.map((r) => `${side === "low" ? r.lowInput : r.highInput}: ${fmtPrice(r[side], sym)}`),
              textposition: "none",
              hovertemplate: "%{y}<br>%{text}<extra></extra>",
            }))}
            layout={{
              barmode: "overlay",
              xaxis: { title: `Value per share (${sym})` },
              yaxis: { autorange: "reversed" },
              margin: { l: 170, r: 30, t: 30, b: 44 },
              shapes: [{ type: "line", x0: curPrice, x1: curPrice, yref: "paper", y0: 0, y1: 1, line: { dash: "dash", color: theme.text, width: 2 } }],
            }}
            csv={{
              columns: ["Input", "Lower setting", "Value", "Higher setting", "Value"],
              rows: swings.map((r) => [r.label, r.lowInput, r.low, r.highInput, r.high]),
            }}
          />
        ) : null}
        <Figure
          title="Fair value by discount rate and terminal growth"
          theme={theme}
          height={330}
          legend="off"
          explainOpen={explainOpen}
          what={`Fair value per share in ${targetCurrency}. Green cells are above today's price of ${fmtPrice(curPrice, sym)}, red cells below; the outlined cell is your base case.`}
          how="Count the green cells around the outlined one. A conclusion that survives one step in every direction is robust; one that holds only at the lowest rate and highest growth depends on everything going right."
          why="A DCF's honest output is a range, not a number."
          data={[
            {
              type: "heatmap",
              z: grid,
              x: gRange.map((g) => `${(g * 100).toFixed(1)}%`),
              y: wRange.map((w) => `${(w * 100).toFixed(1)}%`),
              // Anchored at the market price, so the colour change is break-even.
              zmin: curPrice * 0.5,
              zmid: curPrice,
              zmax: curPrice * 1.5,
              colorscale: [[0, alpha(theme.danger, 0.55)], [0.5, alpha(theme.faint, 0.08)], [1, alpha(theme.success, 0.55)]],
              showscale: false,
              text: grid.map((row) => row.map((v) => (isNum(v) ? fmtPrice(v, sym) : "n/a"))),
              texttemplate: "%{text}",
              textfont: { size: 11 },
              hovertemplate: "Discount %{y} · terminal %{x}<br>%{text}<extra></extra>",
            },
          ]}
          layout={{
            xaxis: { title: "Terminal growth", type: "category" },
            yaxis: { title: "Discount rate", type: "category", autorange: "reversed" },
            shapes: [{ type: "rect", x0: 1.5, x1: 2.5, y0: 1.5, y1: 2.5, line: { color: theme.text, width: 2.5 } }],
          }}
          csv={{
            columns: ["Discount rate", ...gRange.map((g) => `${(g * 100).toFixed(1)}%`)],
            rows: wRange.map((w, i) => [`${(w * 100).toFixed(1)}%`, ...grid[i]]),
          }}
        />

        <SubHead title="Football field" sub="The range of value each method supports, against the market price." />
        {ranges.length ? (
          <Figure
            title="Value per share by method, low to high"
            theme={theme}
            height={340}
            legend="off"
            explainOpen={explainOpen}
            what="Bars run from each method's low to its high; the diamond marks its central value; the dashed line is the market price."
            how="A bar wholly to the **right** of the line says cheap on that method, wholly to the **left** expensive, straddling it says the method cannot decide. Graham and Lynch give a single point."
            why="Agreement between methods that rest on different inputs is far more persuasive than any single figure."
            data={[
              {
                type: "bar",
                orientation: "h",
                y: ranges.map((r) => r.method),
                x: ranges.map((r) => r.high - r.low),
                base: ranges.map((r) => r.low),
                marker: { color: alpha(theme.accent, 0.45), line: { color: theme.accent, width: 1 } },
                customdata: ranges.map((r) => `${fmtPrice(r.low, sym)} to ${fmtPrice(r.high, sym)}`),
                hovertemplate: "%{y}<br>%{customdata}<extra></extra>",
              },
              {
                type: "scatter",
                mode: "markers",
                y: ranges.map((r) => r.method),
                x: ranges.map((r) => r.mid),
                marker: { symbol: "diamond", size: 10, color: theme.text },
                customdata: ranges.map((r) => fmtPrice(r.mid, sym)),
                hovertemplate: "%{y}: %{customdata}<extra></extra>",
              },
            ]}
            layout={{
              xaxis: { title: `Value per share (${sym})` },
              yaxis: { autorange: "reversed" },
              margin: { l: 160, r: 30, t: 30, b: 44 },
              shapes: [{ type: "line", x0: curPrice, x1: curPrice, yref: "paper", y0: 0, y1: 1, line: { dash: "dash", color: theme.text, width: 2 } }],
              annotations: [{ x: curPrice, yref: "paper", y: 1, text: `Market ${fmtPrice(curPrice, sym)}`, showarrow: false, yanchor: "bottom", font: { size: 11.5, color: theme.text } }],
            }}
            csv={{ columns: ["Method", "Low", "Central", "High"], rows: ranges.map((r) => [r.method, r.low, r.mid, r.high]) }}
          />
        ) : null}

        <Note
          id="dcf-note"
          tone={(upside ?? 0) > 0.1 ? "pos" : (upside ?? 0) < -0.1 ? "neg" : "neu"}
          text={[
            `On these assumptions the model puts fair value at **${fmtPrice(fair, sym)}**, against a market price of ${fmtPrice(curPrice, sym)} — a gap of **${asPct(upside, 1, true)}**.`,
            "",
            top ? `- **The input that matters most** here is ${top.label.split(" ±")[0].toLowerCase()}: moving it takes value from ${fmtPrice(Math.min(top.low, top.high), sym)} to ${fmtPrice(Math.max(top.low, top.high), sym)}.` : "- **Check the sensitivity grid** before relying on the point estimate.",
            `- **Before trusting the gap**, check that the starting free cash flow of ${money(inp.fcf, sym)} is representative rather than a peak or a trough — the Normalised option uses the median of reported years for exactly this reason.`,
            "- **A large gap is not proof the market is wrong.** More often it means your growth or risk assumptions differ from consensus, which the reverse DCF above makes explicit.",
          ].join("\n")}
        />
      </>
    );
  }
}
