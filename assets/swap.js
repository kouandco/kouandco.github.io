// Swap conventions, dates and pricing off discount-factor curves (data/curves.json): shared by the IRS and IVSP pages.

export const DAY = 864e5;

// ---------------------------------------------------------------- conventions

// Market-standard swaps per index: the curve that projects the floating rate, the curve that discounts,
// and each leg's payment frequency (months) and day count. Overnight indices compound daily, which the
// projection curve's discount factors already price exactly: forward = (DF(start) / DF(end) − 1) / τ.
export const INDICES = {
  USD: [
    { code: "SOFR", label: "SOFR (compounded)", proj: "USD.SOFR.1D", disc: "USD.SOFR.1D", fixed: [12, "ACT/360"], float: [12, "ACT/360"] },
    { code: "FF", label: "Fed funds (compounded)", proj: "USD.FEDFUNDS.1D", disc: "USD.FEDFUNDS.1D", fixed: [12, "ACT/360"], float: [12, "ACT/360"] },
  ],
  EUR: [
    { code: "E6M", label: "6M Euribor", proj: "EUR.EURIBOR.6M", disc: "EUR.ESTR.1D", fixed: [12, "30/360"], float: [6, "ACT/360"] },
    { code: "ESTR", label: "€STR (compounded)", proj: "EUR.ESTR.1D", disc: "EUR.ESTR.1D", fixed: [12, "ACT/360"], float: [12, "ACT/360"] },
  ],
};
// ---------------------------------------------------------------- dates

export const iso = (d) => d.toISOString().slice(0, 10);
export const parse = (s) => new Date(`${s}T00:00:00Z`);
export const addDays = (d, n) => new Date(d.getTime() + n * DAY);
export function addMonths(d, n) {
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last)));
}
// Modified following over weekends (holiday calendars are not applied).
export function adjust(d) {
  let x = d;
  while (x.getUTCDay() % 6 === 0) x = addDays(x, 1);
  if (x.getUTCMonth() !== d.getUTCMonth()) { x = d; while (x.getUTCDay() % 6 === 0) x = addDays(x, -1); }
  return x;
}
export function addBusinessDays(d, n) {
  let x = d;
  while (n > 0) { x = addDays(x, 1); if (x.getUTCDay() % 6) n--; }
  return x;
}

export function yearFraction(a, b, dc) {
  if (dc === "ACT/360") return (b - a) / DAY / 360;
  if (dc === "ACT/365F") return (b - a) / DAY / 365;
  if (dc === "30/360") {
    const d1 = Math.min(a.getUTCDate(), 30), d2 = b.getUTCDate() === 31 && d1 === 30 ? 30 : b.getUTCDate();
    return (360 * (b.getUTCFullYear() - a.getUTCFullYear()) + 30 * (b.getUTCMonth() - a.getUTCMonth()) + d2 - d1) / 360;
  }
  // ACT/ACT ISDA: days in each calendar year over that year's length.
  let t = 0, x = a;
  while (x < b) {
    const next = new Date(Date.UTC(x.getUTCFullYear() + 1, 0, 1));
    const end = next < b ? next : b;
    const len = (Date.UTC(x.getUTCFullYear() + 1, 0, 1) - Date.UTC(x.getUTCFullYear(), 0, 1)) / DAY;
    t += (end - x) / DAY / len;
    x = end;
  }
  return t;
}

// Periods rolled back from the end date (a short first period if the term is not a whole number of periods).
export function schedule(start, end, months) {
  const ends = [];
  for (let k = 0; ; k++) {
    const d = addMonths(end, -months * k);
    if (d <= addDays(start, 7)) break;   // a stub under a week is merged into the next period
    ends.unshift(d);
  }
  const unadj = [start, ...ends];
  return unadj.slice(1).map((e, i) => ({ start: i ? adjust(unadj[i]) : start, end: adjust(e) }));
}

// ---------------------------------------------------------------- curves

export function baseCurve(asOf, dfs) {
  const days = Object.keys(dfs).map(Number).sort((a, b) => a - b);
  const logs = days.map((d) => Math.log(dfs[d]));
  if (days[0] !== 0) { days.unshift(0); logs.unshift(0); }
  const last = days.length - 1;
  return (date) => {
    const x = (date - asOf) / DAY;
    if (x <= 0) return 1;
    if (x >= days[last]) return Math.exp((logs[last] * x) / days[last]);
    let lo = 0, hi = last;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (days[mid] <= x) lo = mid; else hi = mid; }
    return Math.exp(logs[lo] + ((x - days[lo]) / (days[hi] - days[lo])) * (logs[hi] - logs[lo]));
  };
}

// ---------------------------------------------------------------- pricing

// Both legs of a swap on notional 1. Returns PVs per unit notional, the annuities and the cashflows.
export function legs(c, spec) {
  const { proj, disc } = c;
  const d0 = disc(spec.start);
  const fixed = schedule(spec.start, spec.end, spec.fixedFreq).map((p) => {
    const tau = yearFraction(p.start, p.end, spec.fixedDc), df = disc(p.end) / d0;
    return { ...p, tau, df, rate: spec.fixed / 100, cf: tau * spec.fixed / 100, pv: tau * spec.fixed / 100 * df };
  });
  const float = schedule(spec.start, spec.end, spec.floatFreq).map((p) => {
    const tau = yearFraction(p.start, p.end, spec.floatDc), df = disc(p.end) / d0;
    const fwd = (proj(p.start) / proj(p.end) - 1) / tau;
    const rate = fwd + spec.spread / 1e4;
    return { ...p, tau, df, fwd, rate, cf: rate * tau, pv: rate * tau * df };
  });
  const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
  return {
    fixed, float,
    pvFixed: sum(fixed, (p) => p.pv), pvFloat: sum(float, (p) => p.pv),
    annFixed: sum(fixed, (p) => p.tau * p.df), annFloat: sum(float, (p) => p.tau * p.df),
    pvFloat0: sum(float, (p) => p.fwd * p.tau * p.df),
  };
}

// Par rate of the index's standard swap from `start` over `years`.
export function parRate(c, idx, start, years) {
  const l = legs(c, { start, end: addMonths(start, 12 * years), fixed: 0, spread: 0,
    fixedFreq: idx.fixed[0], fixedDc: idx.fixed[1], floatFreq: idx.float[0], floatDc: idx.float[1] });
  return (100 * l.pvFloat0) / l.annFixed;
}

