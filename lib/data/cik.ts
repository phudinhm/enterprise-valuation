// SEC central index keys for the largest US listings.
//
// The regulator's own ticker map refuses callers that do not declare a contact
// address, while its company-facts API does not. This table keeps the backup
// working for the most-viewed names on a deployment with no configuration; set
// SEC_CONTACT and every other US filer resolves through the live map instead.
// A CIK is permanent, so these do not go stale. Each was checked against the
// tickers on the SEC's submissions record.
export const KNOWN_CIKS: Record<string, number> = {
  AAPL: 320193, MSFT: 789019, NVDA: 1045810, GOOG: 1652044, GOOGL: 1652044, AMZN: 1018724,
  META: 1326801, TSLA: 1318605, BRKB: 1067983, LLY: 59478, AVGO: 1730168, V: 1403161,
  JPM: 19617, WMT: 104169, UNH: 731766, MA: 1141391, PG: 80424, JNJ: 200406, COST: 909832,
  HD: 354950, MRK: 310158, ORCL: 1341439, ABBV: 1551152, CVX: 93410, BAC: 70858, KO: 21344,
  PEP: 77476, CRM: 1108524, AMD: 2488, NFLX: 1065280, ADBE: 796343, TMO: 97745, ABT: 1800,
  DIS: 1744489, MCD: 63908, CSCO: 858877, PFE: 78003, INTC: 50863, IBM: 51143, GE: 40545,
  CAT: 18230, NKE: 320187, TXN: 97476, QCOM: 804328, HON: 773840, LOW: 60667, SBUX: 829224,
  GS: 886982, MS: 895421, PLTR: 1321655, WFC: 72971, C: 831001,
};
