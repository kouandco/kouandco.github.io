import { $, COLORS, dataTable, el, fmt, footnotes, frame, hashParam, loadJSON, plot, segmented, setHash, showError } from "./common.js";
import { parseDate, pricer, yieldFromPrice } from "./bond.js";
import { anchorMarket, contractSummary } from "./futures.js";
import { grossSplit, median, twoMeans } from "./stats.js";
import { DAY, INDICES, baseCurve, legs, parse } from "./swap.js";

frame("IVSP");
const app = $("#app");

// Invoice spread = fixed rate of a forward swap from the futures delivery date to the CTD's maturity − the CTD
// yield implied by the futures price (forward price = futures × CF on the delivery date), in bp.
// A structure combines the invoice spreads of one to three contracts: outright, spread (second − first) or
// fly (2 × belly − wings), all on the same expiry, fixing and source.

const PRODUCTS = { USD: ["TU", "FV", "TY", "UXY", "US", "WN"], EUR: ["DU", "OE", "RX", "UB", "OAT", "BTS", "IK"] };
const MODES = [{ code: "out", label: "Outright" }, { code: "spr", label: "Spread" }, { code: "fly", label: "Fly" }];
const DEFAULT_LEGS = {
  USD: { out: ["TY"], spr: ["TY", "UXY"], fly: ["UXY", "TY", "US"] },
  EUR: { out: ["RX"], spr: ["RX", "UB"], fly: ["RX", "OE", "UB"] },
};
const WEIGHTS = { out: [1], spr: [-1, 1], fly: [2, -1, -1] };   // level = Σ weight × leg invoice spread
// Swap fixings per currency: `code` is the swap convention in swap.js INDICES, `dtcc` DTCC's index name.
const FIXINGS = {
  USD: [{ code: "SOFR", label: "SOFR", dtcc: "SOFR" }],
  EUR: [{ code: "ESTR", label: "€STR", dtcc: "€STR" }, { code: "E6M", label: "6M Euribor", dtcc: "EURIBOR 6M" }],
};
const SOURCES = { USD: [{ code: "dtcc", label: "DTCC" }], EUR: [{ code: "eurex", label: "Eurex EFS" }, { code: "dtcc", label: "DTCC" }] };
const SYMBOL = { USD: "$", EUR: "€" };
// DTCC history: the spread measured as swap rate − the forward yield of the bond the swap ends with (every trade),
// or the invoice spread DTCC reports (about one trade in ten).
const WINDOWS = [1, 3, 5, 10];   // VWAP over this many report days (1: daily)
const SPREAD_BASES = [{ code: "fwd", label: "Rate − bond fwd yield" }, { code: "rep", label: "Reported" }];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DTCC_DAYS = { out: 10, spr: 22, fly: 22 };   // DTCC trade files loaded (structures: more, to find package trades);
                                                  // the daily history comes from the GP file
const MATCH_DAYS = 45;    // a swap matches a deliverable if it ends within this many days of the bond's maturity
const BIDASK_KEY = "ivsp-bidask-vol";
const QUOTES_KEY = "ivsp-quotes";   // typed bid / mid / ask per structure, kept in the browser // suggested bid / ask settings, kept in the browser
const MAX_ROWS = 300;     // latest trades listed

const monYY = (x) => `${MON[+x.slice(5, 7) - 1]}-${x.slice(2, 4)}`;                  // "2027-03" → "Mar-27"
const ymOf = (s) => `20${s.slice(4)}-${String(MON.indexOf(s.slice(0, 3)) + 1).padStart(2, "0")}`;   // "Mar-27" → "2027-03"
const expiryLabel = (x) => `${MON[+x.slice(5, 7) - 1]} ${x.slice(0, 4)}`;
const dayLabel = (d) => `${+d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]} ${d.slice(2, 4)}`;
const isoDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const compact = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;           // "20270310" → "2027-03-10"
const short = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
const comboName = (mode, p) => (mode === "out" ? p[0] : mode === "spr" ? `${p[1]} − ${p[0]}` : `2×${p[0]} − ${p[1]} − ${p[2]}`);

// An amount typed in the field's unit (DV01 in thousands, notional in millions, lots in lots); a suffix
// (k, m, mm, bn) overrides the unit, so 100 and 100k are the same DV01.
function parseAmount(s, unit = 1) {
  const m = String(s).trim().replace(/,/g, "").match(/^(\d*\.?\d+)\s*(k|m|mm|mn|b|bn)?$/i);
  if (!m) return NaN;
  const mult = { k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, b: 1e9, bn: 1e9 }[(m[2] ?? "").toLowerCase()];
  return +m[1] * (mult ?? unit);
}
// In thousands or millions, to 1 decimal place when not a whole number: 100, 12.5, 131.2.
const inUnit = (x, unit) => (x == null || !isFinite(x) ? "–" : (x / unit).toLocaleString("en-US", { maximumFractionDigits: 1 }));

// The invoice swaps in one DTCC day file (scripts/dtcc.py page_file), as rows. `grp` links the legs of a package
// (trades executed together), which is how DTCC trades of a contract spread or fly are found.
function dtccInvoices(f) {
  const out = [];
  const inv = f.types?.indexOf("invoice");
  if (!f.fc || inv == null || inv < 0) return out;
  const base = Date.parse(`${f.base}T00:00:00Z`);
  for (let k = 0; k < f.t.length; k++) {
    if (f.y[k] !== inv || f.fc[k] < 0) continue;
    if (f.x[k] & (f.flags.upf | f.flags.pp)) continue;   // upfront fee or post-priced: not a market rate
    const t = new Date(base + f.t[k] * 1000).toISOString().slice(0, 19);
    const eff = isoDays(t.slice(0, 10), f.e[k]);
    out.push({ t, day: t.slice(0, 10), time: t.slice(11, 16), idx: f.idx[f.i[k]], fc: f.contracts[f.fc[k]], eff, mat: isoDays(eff, f.m[k]),
      rate: f.r[k], sp: f.sp?.[k] ?? null, pkgSp: null, ntl: f.q[k] * 1e6, grp: f.g && f.g[k] >= 0 ? `${f.day}/${f.g[k]}` : null });
  }
  // A package across contracts often reports the package's own quoted spread on every leg (the same size, the
  // sign by side): that is not each leg's invoice spread, so it is moved to `pkgSp`.
  const groups = new Map();
  for (const r of out) if (r.grp) (groups.get(r.grp) ?? groups.set(r.grp, []).get(r.grp)).push(r);
  for (const rs of groups.values()) {
    if (new Set(rs.map((r) => r.fc)).size < 2 || rs.some((r) => r.sp == null)) continue;
    const a = Math.abs(rs[0].sp);
    if (rs.every((r) => Math.abs(Math.abs(r.sp) - a) < 0.005)) for (const r of rs) { r.pkgSp = a; r.sp = null; }
  }
  return out;
}

try {
  const [futures, curves, close, summary, ...list] = await Promise.all([
    loadJSON("data/futures.json"), loadJSON("data/curves.json"), loadJSON("data/gp/dtcc_close.json"), loadJSON("data/dtcc/summary.json"),
    ...["UST", "DE", "FR", "IT"].map((m) => loadJSON(`data/markets/${m}.json`))]);
  start(futures.contracts, curves, close, summary, Object.fromEntries(list.map((m) => [m.market, m])));
} catch (err) {
  showError(app, err);
}

function start(contracts, curveData, close, summary, markets) {
  const asOf = parse(curveData.asOf);
  const curve = Object.fromEntries(Object.entries(curveData.curves).map(([k, v]) => [k, baseCurve(asOf, v)]));
  const thisMonth = new Date().toISOString().slice(0, 7);

  // Front-contract model (CTD, fair value) per product, on the futures-anchored curve as on the CTD page.
  const anchored = {}, fronts = {};
  const frontOf = (prod) => {
    if (!(prod in fronts)) {
      const c = contracts[prod];
      try {
        fronts[prod] = c ? contractSummary(prod, c, anchored[c.market] ??= anchorMarket(markets[c.market], contracts)) : null;
      } catch (err) { console.error(err); fronts[prod] = null; }
    }
    return fronts[prod];
  };

  // DTCC trade files of the latest days, each fetched once.
  const files = new Map();
  const dtccDays = (ccy) => Object.keys(summary.currencies.find((c) => c.ccy === ccy)?.byDay ?? {}).sort().slice(-DTCC_DAYS[state.mode]);
  const dayFile = (ccy, d) => files.get(`${ccy}/${d}`)
    ?? files.set(`${ccy}/${d}`, loadJSON(`data/dtcc/${ccy}/${d}.json`).then(dtccInvoices).catch(() => [])).get(`${ccy}/${d}`);
  let eurexTrades = null;

  const state = {
    ccy: hashParam("c", "USD", ["USD", "EUR"]),
    mode: hashParam("m", "out", MODES.map((m) => m.code)),
    legs: (hashParam("p", "") || "").split(",").filter(Boolean),
    x: hashParam("x", null),
    fixing: hashParam("i", null),
    source: hashParam("s", null),
    // Sizing input: the structure's DV01, or one leg's lots or swap notional ("lots1", "ntl0", …).
    size: { by: hashParam("by", "dv01"), value: Number(hashParam("v", "100000")) || 100000 },
    dir: hashParam("d", "long", ["long", "short"]),   // long the structure: long ASW (buy futures, pay IRS) on legs with a + weight
    basis: hashParam("b", "fwd", SPREAD_BASES.map((b) => b.code)),   // DTCC: spread basis
    win: Number(hashParam("w", "1", WINDOWS.map(String))),           // VWAP window, report days
    view: "pkg",   // trades panel of a structure: "pkg" (package trades) or a leg's product code
  };

  const gpKey = (kind, ccy, fixing, prod, x) => `${kind}|${ccy} ${fixing.dtcc} ${prod} ${monYY(x)}`;
  // DTCC daily VWAPs (data/gp/dtcc_close.json, sparse [[date, value], ...]).
  const lastObs = (key) => { const o = close.series[key]?.at(-1); return o ? { date: o[0], value: o[1] } : null; };
  const fixingOf = () => FIXINGS[state.ccy].find((f) => f.code === state.fixing);

  // Expiries of one contract: Eurex trades are priced against the front contract's basket only (its CFs are on
  // file); DTCC reports the contract of every invoice swap, so every expiry it has history for is listed.
  function expiriesOf(prod) {
    const { ccy, source } = state;
    const fixing = fixingOf();
    const front = contracts[prod]?.expiry;
    if (source === "eurex") return new Map(front ? [[front, null]] : []);
    const re = new RegExp(`^INV(SPREAD|FWD)?VWAP\\|${ccy} ${fixing.dtcc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${prod} ([A-Z][a-z]{2}-\\d\\d)$`);
    const xs = new Map(front ? [[front, null]] : []);
    for (const k of Object.keys(close.series)) {
      const m = k.match(re);
      if (!m) continue;
      const x = ymOf(m[2]), d = lastObs(k)?.date ?? null;
      if (!xs.get(x) || (d && d > xs.get(x))) xs.set(x, d);
    }
    return xs;
  }
  // Expiries every leg has, newest first; `last`: the leg with the oldest latest trade.
  function expiries() {
    const maps = state.legs.map(expiriesOf);
    const front = contracts[state.legs[0]]?.expiry;
    return [...maps[0].keys()].filter((x) => maps.every((m) => m.has(x))).sort().reverse()
      .map((x) => ({ x, front: x === front, last: maps.map((m) => m.get(x)).reduce((a, d) => (a == null || d == null ? null : d < a ? d : a)) }));
  }

  function normalise() {
    const { ccy, mode } = state;
    const n = WEIGHTS[mode].length;
    if (state.legs.length !== n || state.legs.some((p) => !PRODUCTS[ccy].includes(p)) || new Set(state.legs).size !== n) state.legs = [...DEFAULT_LEGS[ccy][mode]];
    if (!FIXINGS[ccy].some((f) => f.code === state.fixing)) state.fixing = FIXINGS[ccy][0].code;
    if (!SOURCES[ccy].some((s) => s.code === state.source)) state.source = SOURCES[ccy][0].code;
    const m = state.size.by.match(/^(lots|ntl)(\d)$/);
    if (state.size.by !== "dv01" && (!m || +m[2] >= n)) state.size = { by: "dv01", value: 100000 };
    if (state.view !== "pkg" && !state.legs.includes(state.view)) state.view = "pkg";
    const xs = expiries();
    if (!xs.some((e) => e.x === state.x)) state.x = (xs.find((e) => e.front) ?? xs[0])?.x ?? null;
    return xs;
  }

  // ---- layout
  const controls = el("section", { class: "panel" });
  const body = el("div", { class: "stack", style: { marginTop: "10px" } });
  app.append(
    el("div", { class: "page-title" }, el("h1", {}, "Invoice Spreads"),
      el("span", { class: "muted" }, "swap against bond futures, outright or as a contract spread or fly: trades, history and DV01-neutral sizing")),
    controls, body, methodNote());

  let token = 0;
  async function render() {
    const xs = normalise();
    const my = ++token;
    setHash({ w: state.win, b: state.basis, d: state.dir, c: state.ccy, m: state.mode, p: state.legs.join(","), x: state.x ?? "", i: state.fixing, s: state.source, by: state.size.by, v: state.size.value });
    renderControls(xs);
    if (!state.x) { body.replaceChildren(el("p", { class: "muted" }, "No expiry with invoice trades in every leg.")); return; }
    body.replaceChildren(el("p", { class: "muted" }, state.source === "eurex" ? "Loading Eurex EFS trades…" : `Loading the last ${DTCC_DAYS[state.mode]} days of DTCC trades…`));
    let ctx;
    try { ctx = await gather(); } catch (err) { if (my === token) { body.replaceChildren(); showError(body, err); } return; }
    if (my !== token) return;
    body.replaceChildren(tiles(ctx), packagePanel(ctx), historyPanel(ctx), tradesPanel(ctx));
  }

  function renderControls(xs) {
    const { ccy, mode } = state;
    const group = (label, ...nodes) => el("div", { class: "row", style: { gap: "6px" } }, el("label", {}, label), ...nodes);
    // Leg pickers: buttons; picking another leg's contract swaps the two legs.
    const legPick = (i) => segmented(PRODUCTS[ccy].map((p) => ({ code: p, label: p })), state.legs[i], (p) => {
      const j = state.legs.indexOf(p);
      if (j >= 0) state.legs[j] = state.legs[i];
      state.legs[i] = p; state.x = null; render();
    });
    const legControls = mode === "out"
      ? [group("Contract", segmented(PRODUCTS[ccy].map((p) => ({ code: p, label: p })), state.legs[0], (v) => { state.legs = [v]; state.x = null; render(); }))]
      : mode === "spr"
        ? [group("Leg 1", legPick(0)), group("vs leg 2", legPick(1))]
        : [group("Belly", legPick(0)), group("Wing 1", legPick(1)), group("Wing 2", legPick(2))];
    const expirySelect = el("select", { "aria-label": "Expiry", onchange: (e) => { state.x = e.target.value; render(); } },
      xs.map((e) => el("option", { value: e.x, selected: e.x === state.x },
        `${expiryLabel(e.x)}${e.front ? " · active" : e.x < thisMonth ? " · expired" : ""}${e.last ? ` · last ${dayLabel(e.last)}` : ""}`)));
    controls.replaceChildren(el("div", { class: "row" },
      group("Currency", segmented([{ code: "USD", label: "USD" }, { code: "EUR", label: "EUR" }], ccy, (v) => { state.ccy = v; state.legs = []; state.x = null; render(); })),
      group("Structure", segmented(MODES, mode, (v) => { state.mode = v; state.legs = []; state.x = null; render(); })),
      ...legControls,
      group("Expiry", expirySelect),
      group("Fixing", FIXINGS[ccy].length > 1
        ? segmented(FIXINGS[ccy].map((f) => ({ code: f.code, label: f.label })), state.fixing, (v) => { state.fixing = v; render(); })
        : el("span", {}, FIXINGS[ccy][0].label)),
      group("Source", SOURCES[ccy].length > 1
        ? segmented(SOURCES[ccy], state.source, (v) => { state.source = v; state.x = null; render(); })
        : el("span", {}, SOURCES[ccy][0].label)),
      state.source === "dtcc" ? group("Spread", segmented(SPREAD_BASES, state.basis, (v) => { state.basis = v; render(); })) : "",
      group("VWAP", segmented(WINDOWS.map((n) => ({ code: String(n), label: n === 1 ? "daily" : `${n}d` })), String(state.win), (v) => { state.win = +v; render(); }))),
    mode === "out" ? "" : el("div", { class: "muted small", style: { marginTop: "4px" } },
      `Level = ${comboName(mode, state.legs)} (invoice spreads, bp).`));
  }

  // ---- data for one leg
  async function gatherLeg(prod) {
    const { ccy, x, source } = state;
    const fixing = fixingOf();
    const c = contracts[prod];
    const isFront = c?.expiry === x;
    const market = markets[c?.market ?? (ccy === "USD" ? "UST" : "DE")];
    const freq = market.freq;
    const front = isFront ? frontOf(prod) : null;
    // Deliverables a swap can be matched to: the front basket (with CFs), else every bond of the market.
    const names = new Map(market.bonds.map((b) => [b.id, b.name]));
    const bonds = isFront ? c.basket.map((b) => ({ ...b, name: names.get(b.id) ?? b.name })) : market.bonds.map((b) => ({ ...b, cf: null }));
    const bondFor = (mat) => {
      const t = parseDate(mat);
      let best = null, gap = MATCH_DAYS * DAY;
      for (const b of bonds) { const g = Math.abs(parseDate(b.maturity) - t); if (g <= gap) { best = b; gap = g; } }
      return best;
    };
    // Futures price implied by a swap rate and invoice spread: the bond's forward price at rate − spread, over its CF.
    const impliedFutures = (b, eff, y) => (b?.cf ? pricer(b.coupon, parseDate(b.maturity), parseDate(eff), freq).price(y) / b.cf : null);

    let trades = [], history = [], split = null, dropped = 0;
    if (source === "eurex") {
      eurexTrades ??= loadJSON("data/eurex_trades.json");
      const all = await eurexTrades;
      const firstStart = `${c.delivery.slice(0, 7).replace("-", "")}01`;
      const rows = all.efs.filter((r) => r.c === prod && r.x === x && r.s >= firstStart).map((r) => {
        const eff = compact(r.s), mat = compact(r.e);
        const b = bondFor(mat);
        if (!b) return null;
        const y = yieldFromPrice(pricer(b.coupon, parseDate(b.maturity), parseDate(c.delivery), freq).price, r.f * b.cf);
        return { t: r.t, day: r.t.slice(0, 10), time: r.t.slice(11, 16), eff, mat, rate: r.rate, sp: (r.rate - y) * 100, v: (r.rate - y) * 100,
          fut: r.f, lots: r.q, ntl: null, bond: b };
      }).filter(Boolean);
      // Eurex's file has no floating index: matched trades print in two clusters, €STR below 6M Euribor. The levels
      // drift over the weeks on file, so each day is split on its own clusters; a day with one cluster uses the cut
      // over all days.
      const gross = grossSplit(rows, 40);
      const cl = twoMeans(gross.kept.map((r) => r.v));
      const dayVals = new Map();
      for (const r of gross.kept) (dayVals.get(r.day) ?? dayVals.set(r.day, []).get(r.day)).push(r.v);
      const cuts = new Map([...dayVals].map(([d, vs]) => { const t = twoMeans(vs); return [d, t.split ? t.cut : cl.cut]; }));
      split = cl;
      trades = cl.split ? gross.kept.filter((r) => (r.v > cuts.get(r.day)) === (fixing.code === "E6M")) : gross.kept;
      dropped = gross.dropped.length;
      // Daily VWAP by lots of the day's good trades.
      const byDay = new Map();
      for (const r of trades) (byDay.get(r.day) ?? byDay.set(r.day, []).get(r.day)).push(r);
      history = [...byDay].map(([date, rs]) => {
        // Good trades: within max(3bp, 8 MADs) of the day's median spread.
        const med = median(rs.map((r) => r.sp)), mad = median(rs.map((r) => Math.abs(r.sp - med))) || 0;
        const good = rs.filter((r) => Math.abs(r.sp - med) <= Math.max(3, 8 * mad));
        const q = good.reduce((a, r) => a + r.lots, 0);
        const avg = (f) => good.reduce((a, r) => a + f(r) * r.lots, 0) / q;
        return { date, sp: avg((r) => r.sp), rate: avg((r) => r.rate), fy: avg((r) => r.rate - r.sp / 100), wRate: q, wSp: q };
      });
    } else {
      const fc = `${prod} ${monYY(x)}`;
      const all = (await Promise.all(dtccDays(ccy).map((d) => dayFile(ccy, d)))).flat();
      trades = all.filter((r) => r.fc === fc && r.idx === fixing.dtcc).sort((a, b) => (a.t < b.t ? -1 : 1)).map((r) => {
        const bond = bondFor(r.mat);
        return { ...r, bond, fut: r.sp == null ? null : impliedFutures(bond, r.eff, r.rate - r.sp / 100) };
      });
      const byDate = new Map();
      const add = (kind, field) => {
        for (const [date, v] of close.series[gpKey(kind, ccy, fixing, prod, x)] ?? []) {
          (byDate.get(date) ?? byDate.set(date, { date, sp: null, rate: null, fy: null, fsp: null }).get(date))[field] = v;
        }
      };
      add("INVVWAP", "rate"); add("INVSPREADVWAP", "sp"); add("FUTYVWAP", "fy"); add("INVFWDVWAP", "fsp");
      add("INVVWAPNTL", "wRate"); add("INVSPREADVWAPNTL", "wSp"); add("INVFWDVWAPNTL", "wFsp");
      history = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
    }
    const daily = history;   // daily VWAPs, kept for the daily vol whatever the window
    if (state.win > 1) history = rolling(history, source === "eurex" ? [...new Set(history.map((d) => d.date))].sort() : summary.days, state.win);

    // The swap: start and end of the latest trade (its matched deliverable), else delivery to the model CTD's maturity.
    const lastTrade = trades.at(-1);
    let bond = lastTrade?.bond ?? null, start = lastTrade?.eff ?? null, end = lastTrade?.mat ?? null;
    if (!bond && front) { bond = front.ctd; start = c.delivery; end = front.ctd.maturity; }

    // The spread used for history and levels: rate − bond forward yield (DTCC, when chosen) or the reported spread.
    const fwdBasis = source === "dtcc" && state.basis === "fwd";
    for (const d of new Set([...history, ...daily])) d.v = fwdBasis ? d.fsp : d.sp;

    // Futures price: Eurex's EFP VWAP for Eurex contracts; for Treasuries the price implied by the latest DTCC
    // trade with a reported spread, else the CTD model's fair value.
    let futures = null;
    if (isFront && c.futures?.vwap) {
      const d = Object.keys(c.futures.vwap).sort().at(-1);
      futures = { price: c.futures.vwap[d], date: d, src: "Eurex EFP VWAP" };
    } else if (isFront) {
      const t = [...trades].reverse().find((r) => r.fut != null && r.bond?.id === bond?.id);
      futures = t ? { price: t.fut, date: t.day, src: `implied by the ${t.time} DTCC trade` }
        : front ? { price: front.futures, date: curveData.asOf, src: front.futuresSource === "market" ? "market" : "CTD model" } : null;
    }

    // Swap and futures DV01 at the swap start (forward): per unit notional and per lot.
    const spec = INDICES[ccy].find((i) => i.code === fixing.code);
    let swap = null;
    if (start && end) {
      const l = legs({ proj: curve[spec.proj], disc: curve[spec.disc] }, { start: parseDate(start), end: parseDate(end), fixed: 0, spread: 0,
        fixedFreq: spec.fixed[0], fixedDc: spec.fixed[1], floatFreq: spec.float[0], floatDc: spec.float[1] });
      swap = { start, end, unitDV01: l.annFixed * 1e-4, par: (100 * l.pvFloat0) / l.annFixed };
    }
    let fwdYield = null, lotDV01 = null;
    if (bond?.cf && start) {
      const pr = pricer(bond.coupon, parseDate(bond.maturity), parseDate(start), freq);
      fwdYield = futures ? yieldFromPrice(pr.price, futures.price * bond.cf) : front?.model.bonds.find((b) => b.id === bond.id)?.fwdYield ?? null;
      if (fwdYield != null) lotDV01 = (pr.dv01(fwdYield) / bond.cf) * c.face / 100;
    }
    // Latest spread: the last trade with one, else the last close on file.
    const lastSp = [...trades].reverse().find((r) => r.sp != null);
    const lastHist = [...history].reverse().find((d) => d.sp != null);
    let latest = lastSp ? { value: lastSp.sp, date: lastSp.day, note: `${dayLabel(lastSp.day)} ${lastSp.time}` }
      : lastHist ? { value: lastHist.sp, date: lastHist.date, note: `${dayLabel(lastHist.date)} close` } : null;
    if (fwdBasis) {
      const h = [...history].reverse().find((d) => d.fsp != null);
      latest = h ? { value: h.fsp, date: h.date, note: `${dayLabel(h.date)} VWAP · rate − bond fwd yield` } : null;
    }
    return { prod, c, isFront, trades, history, daily, split, dropped, bond, swap, futures, fwdYield, lotDV01, latest,
      curveSp: swap && fwdYield != null ? (swap.par - fwdYield) * 100 : null };
  }

  // Multi-day VWAP: on each report day, every field averaged over the last `win` report days weighted by each
  // day's notional (lots for Eurex); a day with no weight on file counts as 1.
  function rolling(history, days, win) {
    const at = new Map(history.map((d) => [d.date, d]));
    const fields = [["rate", "wRate"], ["sp", "wSp"], ["fy", "wSp"], ["fsp", "wFsp"]];
    const out = [];
    days.forEach((day, i) => {
      if (day < history[0]?.date) return;
      const span = days.slice(Math.max(0, i - win + 1), i + 1).map((d) => at.get(d)).filter(Boolean);
      const row = { date: day };
      let any = false;
      for (const [f, wf] of fields) {
        const xs = span.filter((d) => d[f] != null);
        if (!xs.length) { row[f] = null; continue; }
        const w = xs.reduce((a, d) => a + (d[wf] ?? 1), 0);
        row[f] = xs.reduce((a, d) => a + d[f] * (d[wf] ?? 1), 0) / w;
        any = true;
      }
      if (any) out.push(row);
    });
    return out;
  }

  // ---- the structure
  async function gather() {
    const { ccy, mode, x, source } = state;
    const w = WEIGHTS[mode];
    const legData = await Promise.all(state.legs.map(gatherLeg));
    const sum = (f) => (legData.every((l) => f(l) != null) ? legData.reduce((a, l, i) => a + w[i] * f(l), 0) : null);
    const ctx = { ccy, mode, x, source, fixing: fixingOf(), sym: SYMBOL[ccy], w, legs: legData, name: comboName(mode, state.legs),
      latest: sum((l) => l.latest?.value), curve: sum((l) => l.curveSp) };
    if (mode === "out") {
      ctx.series = legData[0].history.filter((d) => d.v != null).map((d) => ({ date: d.date, v: d.v }));
      ctx.daily = legData[0].daily.filter((d) => d.v != null).map((d) => ({ date: d.date, v: d.v }));
      return ctx;
    }

    // History: the level on days every leg has a spread.
    const at = legData.map((l) => new Map(l.history.filter((d) => d.v != null).map((d) => [d.date, d.v])));
    const dates = [...at[0].keys()].filter((d) => at.every((m) => m.has(d))).sort();
    ctx.history = dates.map((d) => ({ date: d, sp: at.reduce((a, m, i) => a + w[i] * m.get(d), 0) }));
    ctx.series = ctx.history.map((d) => ({ date: d.date, v: d.sp }));
    const atDaily = legData.map((l) => new Map(l.daily.filter((d) => d.v != null).map((d) => [d.date, d.v])));
    ctx.daily = [...atDaily[0].keys()].filter((d) => atDaily.every((m) => m.has(d))).sort()
      .map((d) => ({ date: d, v: atDaily.reduce((a, m, i) => a + w[i] * m.get(d), 0) }));
    const lastDay = ctx.history.at(-1);
    ctx.latest = lastDay?.sp ?? null;
    ctx.latestDate = lastDay?.date ?? null;

    // Package trades: legs executed together (DTCC: one package id; Eurex: the same second) that include every leg.
    const key = (r) => (source === "eurex" ? r.t : r.grp);
    const groups = new Map();
    legData.forEach((l, i) => {
      for (const r of l.trades) {
        const k = key(r);
        if (!k) continue;
        const g = groups.get(k) ?? groups.set(k, { t: r.t, day: r.day, time: r.time, legs: legData.map(() => []) }).get(k);
        g.legs[i].push(r);
      }
    });
    const avg = (rs, f) => { const q = rs.reduce((a, r) => a + (r.lots ?? r.ntl), 0); return rs.reduce((a, r) => a + f(r) * (r.lots ?? r.ntl), 0) / q; };
    ctx.packages = [...groups.values()].filter((g) => g.legs.every((rs) => rs.length)).map((g) => {
      const legsOut = g.legs.map((rs) => ({ rate: avg(rs, (r) => r.rate), sp: rs.every((r) => r.sp != null) ? avg(rs, (r) => r.sp) : null,
        size: rs.reduce((a, r) => a + (r.lots ?? r.ntl), 0) }));
      const quoted = g.legs.flat().find((r) => r.pkgSp != null)?.pkgSp ?? null;
      return { ...g, legs: legsOut, quoted, sp: legsOut.every((l) => l.sp != null) ? legsOut.reduce((a, l, i) => a + w[i] * l.sp, 0) : null,
        rateBp: legsOut.reduce((a, l, i) => a + w[i] * l.rate, 0) * 100 };
    }).sort((a, b) => (a.t < b.t ? -1 : 1));
    return ctx;
  }

  // ---- panels
  const tile = (k, v, n = "") => el("div", { class: "tile" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v), el("div", { class: "n" }, n));
  const bp = (x) => (x == null ? "–" : `${fmt.s(x, 2)} bp`);

  function tiles(ctx) {
    const { legs: L, sym } = ctx;
    if (ctx.mode === "out") {
      const l = L[0], trades = l.trades;
      const withSp = trades.filter((r) => r.sp != null), last = withSp.at(-1);
      const lastDay = last ? withSp.filter((r) => r.day === last.day) : [];
      const wt = (r) => r.lots ?? r.ntl;
      const vwap = lastDay.length ? lastDay.reduce((a, r) => a + r.sp * wt(r), 0) / lastDay.reduce((a, r) => a + wt(r), 0) : null;
      const lastRate = trades.at(-1);
      const size = (r) => (r.lots != null ? `${fmt.int(r.lots)} lots` : `${fmt.ccy(sym, r.ntl / 1e6)}m`);
      return el("div", { class: "tiles" },
        tile("Last invoice spread", bp(l.latest?.value), l.latest ? `${l.latest.note}${last ? ` · ${size(last)}` : ""}` : "no reported spread"),
        tile("Day VWAP spread", bp(vwap), last ? `${dayLabel(last.day)} · ${lastDay.length} trade${lastDay.length > 1 ? "s" : ""}` : ""),
        tile("Last swap rate", lastRate ? `${lastRate.rate.toFixed(4)}%` : "–", lastRate ? `${dayLabel(lastRate.day)} ${lastRate.time} · ${size(lastRate)}` : "no trade in range"),
        tile("Futures", l.futures ? fmt.n(l.futures.price, 3) : "–", l.futures ? `${dayLabel(l.futures.date)} · ${l.futures.src}` : "front contract only"),
        tile("Futures yield", l.fwdYield == null ? "–" : `${l.fwdYield.toFixed(4)}%`, l.bond ? `${l.bond.name}, forward to ${l.swap ? short(l.swap.start) : "delivery"}` : ""),
        tile("Curve invoice spread", bp(ctx.curve), ctx.curve == null ? "needs a futures price and CF" : "curve forward rate − futures-implied yield"),
        bidAskTile(ctx));
    }
    const pk = ctx.packages.at(-1);
    return el("div", { class: "tiles" },
      tile(`${ctx.name}`, bp(ctx.latest), ctx.latestDate ? `${dayLabel(ctx.latestDate)} · every leg's ${state.win === 1 ? "daily" : `${state.win}-day`} VWAP` : "no day with every leg"),
      tile("Last package trade", pk ? (pk.sp != null ? bp(pk.sp) : `${fmt.s(pk.rateBp, 2)} bp`) : "–",
        pk ? `${dayLabel(pk.day)} ${pk.time}${pk.sp != null ? "" : pk.quoted != null ? ` · quoted ${pk.quoted.toFixed(2)} · swap rates` : " · swap rates only"}` : "none in range"),
      ...L.map((l) => tile(`${l.prod} ${monYY(ctx.x)}`, bp(l.latest?.value), l.latest ? l.latest.note : "no reported spread")),
      bidAskTile(ctx));
  }

  // Suggested bid / ask = mid ∓ p% × daily vol, the daily vol being the standard deviation of the day-to-day changes
  // in the daily VWAP level over the last n changes (daily whatever VWAP window is shown). Mid: the latest level or
  // the curve level. Bid, mid and ask can each be typed over, per structure (contract or legs, expiry, fixing and
  // source): a typed mid re-centres the bid and ask; a typed bid or ask is kept as typed, and the mid shown is then
  // the middle of the two. Settings and typed quotes are kept in the browser.
  function bidAskTile(ctx) {
    const saved = (() => { try { return JSON.parse(localStorage.getItem(BIDASK_KEY)) ?? {}; } catch { return {}; } })();
    const cfg = { pct: 50, n: 20, mid: "latest", ...saved };
    if (typeof cfg.mid === "number") cfg.mid = "latest";     // older settings kept a typed mid here
    const host = el("div", { class: "tile", style: { gridColumn: "span 2" } });
    const save = () => { try { localStorage.setItem(BIDASK_KEY, JSON.stringify(cfg)); } catch { /* private mode */ } };
    const qKey = `${ctx.ccy} ${ctx.mode} ${state.legs.join(",")} ${ctx.x} ${ctx.fixing.code} ${ctx.source}`;
    const quotes = (() => { try { return JSON.parse(localStorage.getItem(QUOTES_KEY)) ?? {}; } catch { return {}; } })();
    const ov = quotes[qKey] ?? {};
    const keepQuotes = () => {
      if (Object.keys(ov).length) quotes[qKey] = ov; else delete quotes[qKey];
      try { localStorage.setItem(QUOTES_KEY, JSON.stringify(quotes)); } catch { /* private mode */ }
    };
    const num = (key, width, label, min) => {
      const node = el("input", { type: "text", inputmode: "decimal", value: cfg[key], "aria-label": label, style: { width, textAlign: "right" } });
      node.addEventListener("change", () => {
        const v = Number(node.value);
        if (isFinite(v) && v >= min) {
          cfg[key] = v; save();
          // A new width: the bid and ask are re-set around the mid shown, which does not move.
          if (ov.bid != null || ov.ask != null) {
            if (shownMid != null) ov.mid = Math.round(shownMid * 1e4) / 1e4;
            delete ov.bid; delete ov.ask; keepQuotes();
          }
        }
        draw();
      });
      node.addEventListener("keydown", (e) => { if (e.key === "Enter") node.blur(); });
      return node;
    };
    // A quote field: shows the value, typed over it is kept (blank: back to the suggestion).
    const quote = (key, value, label, onSet) => {
      const node = el("input", { type: "text", inputmode: "decimal", value: value == null ? "" : value.toFixed(2), "aria-label": label,
        class: ov[key] != null ? "changed" : null, title: ov[key] != null ? "Typed: clear it to go back to the suggestion" : "Suggested: type over it to change",
        style: { width: "5.5em", textAlign: "right", fontSize: "15px" } });
      node.addEventListener("change", () => {
        const t = node.value.trim();
        if (t === "") delete ov[key];
        else { const v = Number(t); if (isFinite(v)) onSet(v); }
        keepQuotes(); draw();
      });
      node.addEventListener("keydown", (e) => { if (e.key === "Enter") node.blur(); });
      return node;
    };
    let shownMid = null;   // the mid on screen, kept when the width changes
    (ctx.onSize ??= []).push(() => draw());   // the package size sets the DV01 behind the edge
    const draw = () => {
      const xs = (ctx.daily ?? []).slice(-(cfg.n + 1)).map((d) => d.v);
      const chg = xs.slice(1).map((v, i) => v - xs[i]);
      const m = chg.reduce((a, v) => a + v, 0) / chg.length;
      const vol = chg.length >= 2 ? Math.sqrt(chg.reduce((a, v) => a + (v - m) ** 2, 0) / (chg.length - 1)) : null;
      const auto = { latest: ctx.latest, curve: ctx.curve }[cfg.mid] ?? null;
      const half = vol == null ? null : (cfg.pct / 100) * vol;
      const mid0 = ov.mid ?? auto;
      const bid = ov.bid ?? (mid0 != null && half != null ? mid0 - half : null);
      const ask = ov.ask ?? (mid0 != null && half != null ? mid0 + half : null);
      const mid = ov.bid != null || ov.ask != null ? (bid != null && ask != null ? (bid + ask) / 2 : mid0) : mid0;
      shownMid = mid;
      const midSel = el("select", { "aria-label": "Suggested mid", onchange: (e) => { cfg.mid = e.target.value; save(); draw(); } },
        [["latest", "latest"], ["curve", "curve"]].map(([c, l]) => el("option", { value: c, selected: cfg.mid === c }, l)));
      const typed = ["bid", "mid", "ask"].filter((q) => ov[q] != null);
      host.replaceChildren(
        el("div", { class: "k" }, "Suggested mid · bid / ask (bp)"),
        el("div", { class: "row", style: { gap: "6px", margin: "2px 0", alignItems: "center" } },
          el("label", { class: "muted small" }, "Mid"),
          quote("mid", mid, "Mid (bp)", (v) => { ov.mid = v; delete ov.bid; delete ov.ask; }),
          el("span", { style: { width: "10px" } }),
          el("label", { class: "muted small" }, "Bid"),
          quote("bid", bid, "Bid (bp)", (v) => { ov.bid = v; }),
          el("span", { class: "muted" }, "/"),
          quote("ask", ask, "Ask (bp)", (v) => { ov.ask = v; }),
          el("label", { class: "muted small" }, "Ask"),
          typed.length ? el("button", { class: "btn", title: "Clear the typed quotes", onclick: () => { for (const q of typed) delete ov[q]; keepQuotes(); draw(); } }, "Reset") : ""),
        (() => {
          const dv = ctx.levelDV01;
          if (bid == null || ask == null || mid == null) return "";
          const money = (bpv) => (dv == null ? "–" : fmt.ccy(ctx.sym, bpv * dv));
          const cls = (x) => (x > 0.004 ? "pos" : x < -0.004 ? "neg" : "");
          return el("div", { class: "row small", style: { gap: "10px", margin: "2px 0" },
            title: "Edge = (mid − bid) or (ask − mid) in bp × the package's P&L per bp of the level (Package panel DV01; a fly's level moves twice its belly, so half its DV01)" },
            el("span", {}, "Edge to bid ", el("b", { class: cls(mid - bid) }, money(mid - bid)), el("span", { class: "muted" }, ` (${(mid - bid).toFixed(2)} bp)`)),
            el("span", {}, "to ask ", el("b", { class: cls(ask - mid) }, money(ask - mid)), el("span", { class: "muted" }, ` (${(ask - mid).toFixed(2)} bp)`)),
            el("span", { class: "muted" }, dv == null ? "set a size in Package" : `at ${fmt.ccy(ctx.sym, dv)}/bp of the level`));
        })(),
        el("div", { class: "n" }, bid != null && ask != null
          ? `width ${(ask - bid).toFixed(2)} bp${vol != null ? ` · suggested ±${half.toFixed(2)} = ${cfg.pct}% of daily vol ${vol.toFixed(2)} bp (${chg.length} daily changes)` : ""}${typed.length ? ` · typed: ${typed.join(", ")}` : ""}`
          : mid == null ? "no mid" : "too few days for a daily vol: type the bid and ask"),
        el("div", { class: "row small", style: { gap: "4px", marginTop: "4px", flexWrap: "wrap" } },
          el("label", {}, "mid from"), midSel,
          el("label", {}, "±"), num("pct", "3.5em", "Percent of daily vol", 0), el("label", {}, "% of daily vol, last"),
          num("n", "3em", "Daily changes", 2), el("label", {}, "days")));
    };
    draw();
    return host;
  }

  // Sizes and the swap of every leg in one table. Leg DV01 = D × |weight| / max |weight|: a spread carries D on
  // both legs, a fly D on the belly and D/2 on each wing. D is typed, or solved from one leg's lots or notional.
  function packagePanel(ctx) {
    const host = el("section", { class: "panel" });
    const { legs: L, w, sym } = ctx;
    const scale = w.map((x) => Math.abs(x) / Math.max(...w.map(Math.abs)));
    const draw = () => {
      const { by, value } = state.size;
      const dir = state.dir === "long" ? 1 : -1;
      const m = by.match(/^(lots|ntl)(\d)$/);
      let D = value;
      if (m) {
        const l = L[+m[2]];
        const per = m[1] === "lots" ? l.lotDV01 : l.swap?.unitDV01;
        D = per ? (value * per) / scale[+m[2]] : NaN;
      }
      // The structure's P&L for +1bp of its level: D on the largest-weight leg ÷ that weight (fly: D / 2).
      ctx.levelDV01 = isFinite(D) ? D / Math.max(...w.map(Math.abs)) : null;
      ctx.onSize?.forEach((f) => f());
      const unitOf = (key) => (key === "dv01" ? 1e3 : key.startsWith("ntl") ? 1e6 : 1);
      const input = (key, shown, enabled, label) => {
        const node = el("input", { type: "text", inputmode: "decimal", value: key === by ? inUnit(value, unitOf(key)) : shown, disabled: !enabled,
          class: key === by ? "changed" : null, style: { width: "7em", textAlign: "right" }, "aria-label": label });
        node.addEventListener("change", () => {
          const v = parseAmount(node.value, unitOf(key));
          if (isFinite(v) && v > 0) { state.size = { by: key, value: v }; setHash({ by: key, v }); }
          draw();
        });
        node.addEventListener("keydown", (e) => { if (e.key === "Enter") node.blur(); });
        return node;
      };
      const rows = L.map((l, i) => {
        const dv = D * scale[i];
        const lots = l.lotDV01 && isFinite(dv) ? dv / l.lotDV01 : null;
        const ntl = l.swap && isFinite(dv) ? dv / l.swap.unitDV01 : null;
        const long = w[i] * dir > 0;
        const cls = long ? "pos" : "neg";
        return el("tr", {},
          el("td", { class: "l" }, `${l.prod} ${monYY(ctx.x)}`),
          el("td", { class: `l ${cls}` }, long ? "Buy" : "Sell"),
          el("td", { class: "l" }, l.bond?.name ?? "–"),
          el("td", { title: l.futures ? `${l.futures.src}, ${l.futures.date}` : "" }, l.futures ? fmt.n(l.futures.price, 3) : "–"),
          el("td", { title: "Yield of the deliverable at futures × CF on the swap start date" }, l.fwdYield == null ? "–" : `${l.fwdYield.toFixed(3)}%`),
          el("td", { class: "edit" }, input(`lots${i}`, lots == null ? "–" : fmt.int(lots), !!l.lotDV01, `${l.prod} lots`)),
          el("td", { class: `l ${cls}` }, long ? "Pay" : "Receive"),
          el("td", { title: l.swap ? `${l.swap.start} → ${l.swap.end}` : "" }, l.swap ? `${short(l.swap.start)} → ${short(l.swap.end)}` : "–"),
          el("td", {}, l.swap ? `${l.swap.par.toFixed(3)}%` : "–"),
          el("td", { class: "edit" }, input(`ntl${i}`, inUnit(ntl, 1e6), !!l.swap, `${l.prod} swap notional (mm)`)),
          el("td", {}, isFinite(dv) ? `${sym}${inUnit(dv, 1e3)}k` : "–"));
      });
      const cols = [["Leg", "l"], ["Position", "l"], ["Deliverable", "l"], ["Price", ""], ["Yield", ""], ["Lots", ""],
        ["Position", "l"], ["Start → maturity", ""], ["Rate", ""], [`Notional (${sym}mm)`, ""], [`DV01`, ""]];
      host.replaceChildren(
        el("div", { class: "row", style: { marginBottom: "8px" } }, el("h2", { style: { margin: 0 } }, "Package"),
          segmented([{ code: "long", label: "Long" }, { code: "short", label: "Short" }], state.dir, (v) => { state.dir = v; setHash({ d: v }); draw(); }),
          el("span", {}, ctx.name),
          el("label", {}, `DV01 (${sym}k/bp)`), input("dv01", inUnit(D, 1e3), true, "DV01 (k)"),
          ctx.mode === "out" ? "" : el("span", { class: "muted small" }, ctx.mode === "fly" ? "belly; wings half each" : "each leg")),
        el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {},
            el("tr", {}, el("th", {}, ""), el("th", { colspan: 5, class: "th-group" }, "Futures"), el("th", { colspan: 4, class: "th-group" }, "IRS (curve rate)"), el("th", {}, "")),
            el("tr", {}, cols.map(([h, c]) => el("th", { class: c }, h)))),
          el("tbody", {}, rows))));
    };
    draw();
    return host;
  }

  // Two charts: each leg's IRS rate and futures yield (%), and the invoice spread or the structure's level (bp).
  // Closing values: each day's last trade. Futures yield = swap rate − invoice spread of the last trade reporting a spread.
  function historyPanel(ctx) {
    const chart = (title, data, layout, note, empty) => {
      const node = el("div", { class: "plot" });
      const host = el("section", { class: "panel" }, el("h2", {}, title));
      if (!data.some((t) => t.x.length)) { host.append(el("p", { class: "muted" }, empty)); return host; }
      host.append(node, footnotes(note));
      requestAnimationFrame(() => plot(node, data, { legend: { orientation: "h", y: 1.14 }, ...layout }, 320));
      return host;
    };
    const tag = `${expiryLabel(ctx.x)} · ${ctx.fixing.label}`;

    const left = curvePanel(ctx, tag);

    const spreads = [];
    let note;
    const basisNote = state.basis === "fwd"
      ? "Spread = swap rate − the forward yield of the bond each swap ends with (every trade). It differs from the invoice spread (against the futures-implied yield) by the CTD's net basis in yield."
      : "Spread = the invoice spread DTCC reports, about one trade in ten (package quotes excluded).";
    if (ctx.mode === "out") {
      const l = ctx.legs[0];
      const line = (f, name, color, extra = {}) => {
        const xs = l.history.filter((d) => d[f] != null);
        return { type: "scatter", mode: "lines+markers", name, x: xs.map((d) => d.date), y: xs.map((d) => d[f]), line: { color, width: 1.5 }, marker: { size: 5 }, ...extra };
      };
      if (ctx.source === "dtcc") {
        const fwd = state.basis === "fwd";
        spreads.push(line("fsp", "Rate − bond fwd yield", COLORS[fwd ? 0 : 1], fwd ? {} : { line: { color: COLORS[1], width: 1, dash: "dot" }, marker: { size: 3 } }));
        spreads.push(line("sp", "Reported", COLORS[fwd ? 1 : 0], fwd ? { line: { color: COLORS[1], width: 1, dash: "dot" }, marker: { size: 4 } } : {}));
      } else spreads.push(line("sp", state.win === 1 ? "Daily VWAP" : `${state.win}-day VWAP`, COLORS[0]));
      if (ctx.source === "eurex") {
        spreads.push({ type: "scatter", mode: "markers", name: "Trades", x: l.trades.map((r) => r.t.replace("T", " ")), y: l.trades.map((r) => r.sp),
          marker: { color: COLORS[0], size: 3, opacity: 0.35 }, hovertemplate: "%{x}<br>%{y:.2f} bp<extra></extra>" });
      }
      note = ctx.source === "eurex" ? `Daily VWAP of the good trades, by lots; dots: every trade.${splitNote(l)}` : `${state.win === 1 ? "Daily VWAPs" : `${state.win}-report-day VWAPs`} by notional. ${basisNote}`;
    } else {
      const h = ctx.history;
      spreads.push({ type: "scatter", mode: "lines+markers", name: ctx.name, x: h.map((d) => d.date), y: h.map((d) => d.sp),
        line: { color: COLORS[0], width: 1.5 }, marker: { size: 5 } });
      const pk = ctx.packages.filter((p) => p.sp != null);
      if (pk.length) {
        spreads.push({ type: "scatter", mode: "markers", name: "Package trades", x: pk.map((p) => p.t.replace("T", " ")), y: pk.map((p) => p.sp),
          marker: { color: COLORS[2], size: 7, symbol: "diamond" }, hovertemplate: "%{x}<br>%{y:.2f} bp<extra></extra>" });
      }
      ctx.legs.forEach((l, i) => {
        const sp = l.history.filter((d) => d.v != null);
        spreads.push({ type: "scatter", mode: "lines", name: l.prod, x: sp.map((d) => d.date), y: sp.map((d) => d.v),
          line: { color: COLORS[3 + i], width: 1, dash: "dot" }, visible: "legendonly" });
      });
      note = ctx.source === "eurex" ? "From each leg's daily VWAP of good Eurex trades, on days every leg traded. Legs: click in the legend."
        : `From each leg's ${state.win === 1 ? "daily" : `${state.win}-report-day`} VWAP, on days every leg has one. ${basisNote} Legs: click in the legend.`;
    }
    const right = chart(`Invoice spread${ctx.mode === "out" ? "" : `: ${ctx.name}`} · ${tag}`, spreads, { yaxis: { title: { text: "bp" } } }, note,
      ctx.mode === "out" ? "No invoice spread on file." : "No day on file with a spread in every leg.");
    return el("div", { class: "grid cols-2" }, left, right);
  }

  // The invoice spread curve: every contract's latest level (same expiry, fixing, source and basis as above), by
  // its CTD's maturity, now and some report days earlier. The structure's legs are marked. Filled in once loaded.
  function curvePanel(ctx, tag) {
    const node = el("div", { class: "plot" });
    const status = el("p", { class: "muted" }, "Loading every contract…");
    const host = el("section", { class: "panel" }, el("h2", {}, `Invoice spread curve · ${tag}`), status);
    const vwap = state.win === 1 ? "daily VWAP" : `${state.win}-day VWAP`;
    const mine = ctx.legs.map((l) => l.prod);
    Promise.all(PRODUCTS[ctx.ccy].map((p) => ctx.legs.find((l) => l.prod === p) ?? gatherLeg(p).catch(() => null))).then((all) => {
      if (!host.isConnected && !document.body.contains(host)) return;
      const pts = all.filter((l) => l?.bond && l.history.some((d) => d.v != null)).map((l) => {
        const h = l.history.filter((d) => d.v != null);
        const t = (Date.parse(l.bond.maturity) - Date.now()) / (365.25 * DAY);
        const back = (n) => { const d = summary.days.at(-1 - n); return d ? [...h].reverse().find((x) => x.date <= d) : null; };
        return { prod: l.prod, t, now: h.at(-1), w1: back(5), m1: back(21), bond: l.bond.name };
      }).sort((a, b) => a.t - b.t);
      if (!pts.length) { status.textContent = "No contract with a spread on file."; return; }
      const trace = (key, name, color, extra = {}) => {
        const xs = pts.filter((p) => p[key]);
        return { type: "scatter", mode: "lines+markers", name, x: xs.map((p) => p.t), y: xs.map((p) => p[key].v), text: xs.map((p) => p.prod),
          customdata: xs.map((p) => `${p.bond} · ${dayLabel(p[key].date)}`), line: { color, width: 1.5 }, marker: { size: 6 },
          hovertemplate: "%{text}: %{y:.2f} bp<br>%{customdata}<extra>" + name + "</extra>", ...extra };
      };
      const sel = pts.filter((p) => mine.includes(p.prod));
      const data = [
        trace("m1", "~1 month ago", COLORS[9], { line: { color: COLORS[9], width: 1, dash: "dot" }, marker: { size: 4 } }),
        trace("w1", "~1 week ago", COLORS[1], { line: { color: COLORS[1], width: 1, dash: "dash" }, marker: { size: 4 } }),
        { ...trace("now", "Latest", COLORS[0]), mode: "lines+markers+text", textposition: "top center", textfont: { size: 10 } },
        { type: "scatter", mode: "markers", name: ctx.mode === "out" ? "Selected" : "Legs", x: sel.map((p) => p.t), y: sel.map((p) => p.now.v),
          marker: { color: "rgba(0,0,0,0)", size: 14, line: { color: COLORS[2], width: 2 } }, hoverinfo: "skip" },
      ];
      status.replaceWith(node, footnotes(`Each contract's latest ${vwap} against its CTD's (matched deliverable's) years to maturity; dashed and dotted: the level 5 and 21 report days earlier. `
        + `Contracts without a level for this expiry are left out. ${state.source === "dtcc" ? (state.basis === "fwd" ? "Spread: rate − bond forward yield." : "Spread: reported invoice spreads.") : "Eurex EFS trades."}`));
      plot(node, data, { legend: { orientation: "h", y: 1.14 }, xaxis: { title: { text: "CTD maturity (years)" } }, yaxis: { title: { text: "bp" } } }, 320);
    });
    return host;
  }

  function splitNote(l) {
    const { split, dropped } = l;
    const out = dropped ? ` ${dropped} gross misprint${dropped > 1 ? "s" : ""} left out.` : "";
    if (!split) return out;
    return split.split
      ? ` Eurex's file has no floating index: trades fall in two clusters, taken as €STR (lower) and 6M Euribor (upper), split day by day.${out}`
      : ` The trades do not split into two clusters, so €STR and 6M Euribor show the same trades.${out}`;
  }

  function legTable(l, ctx) {
    const eurex = ctx.source === "eurex";
    const t = dataTable([
      { key: "t", label: "Time", left: true, fmt: (r) => `${dayLabel(r.day)} ${r.time}`, value: (r) => r.t },
      { key: "swap", label: "Swap", left: true, fmt: (r) => `${short(r.eff)} → ${short(r.mat)}` },
      { key: "bond", label: "Deliverable", left: true, fmt: (r) => r.bond?.name ?? "–" },
      { key: "rate", label: "Rate", unit: "%", fmt: (r) => r.rate.toFixed(4), value: (r) => r.rate },
      { key: "sp", label: "Invoice spread", unit: "bp", fmt: (r) => (r.sp == null ? "–" : fmt.s(r.sp, 2)), value: (r) => r.sp },
      { key: "size", label: eurex ? "Lots" : "Notional", unit: eurex ? "" : "m", fmt: (r) => (r.lots != null ? fmt.int(r.lots) : fmt.n(r.ntl / 1e6, 0)),
        value: (r) => r.lots ?? r.ntl },
      { key: "fut", label: eurex ? "Futures" : "Implied futures", fmt: (r) => (r.fut == null ? "–" : fmt.n(r.fut, 3)), value: (r) => r.fut },
    ], { sortKey: "t", sortAsc: false });
    t.update(l.trades.slice(-MAX_ROWS));
    return l.trades.length ? t.node : el("p", { class: "muted" }, "No trades in this range: the history above goes further back.");
  }

  function packageTable(ctx) {
    const eurex = ctx.source === "eurex";
    const cols = [
      { key: "t", label: "Time", left: true, fmt: (r) => `${dayLabel(r.day)} ${r.time}`, value: (r) => r.t },
      { key: "sp", label: ctx.name, unit: "bp", fmt: (r) => (r.sp == null ? "–" : fmt.s(r.sp, 2)), value: (r) => r.sp,
        title: "The structure's level from the legs' invoice spreads (all legs must report one)" },
      ...(eurex ? [] : [{ key: "q", label: "Quoted", unit: "bp", fmt: (r) => (r.quoted == null ? "–" : r.quoted.toFixed(2)), value: (r) => r.quoted,
        title: "The package's own spread as DTCC reports it on every leg (size only: the sign depends on the side)" }]),
      { key: "rb", label: "Swap rates", unit: "bp", fmt: (r) => fmt.s(r.rateBp, 2), value: (r) => r.rateBp, title: "The same weights on the legs' swap rates" },
      ...ctx.legs.flatMap((l, i) => [
        { key: `r${i}`, label: `${l.prod} rate`, unit: "%", fmt: (r) => r.legs[i].rate.toFixed(4), value: (r) => r.legs[i].rate },
        { key: `s${i}`, label: `${l.prod} spread`, unit: "bp", fmt: (r) => (r.legs[i].sp == null ? "–" : fmt.s(r.legs[i].sp, 2)), value: (r) => r.legs[i].sp },
        { key: `q${i}`, label: `${l.prod} ${eurex ? "lots" : "size"}`, unit: eurex ? "" : "m", fmt: (r) => (eurex ? fmt.int(r.legs[i].size) : fmt.n(r.legs[i].size / 1e6, 0)),
          value: (r) => r.legs[i].size },
      ]),
    ];
    const t = dataTable(cols, { sortKey: "t", sortAsc: false });
    t.update(ctx.packages.slice(-MAX_ROWS));
    return ctx.packages.length ? t.node
      : el("p", { class: "muted" }, `No package with every leg in ${eurex ? "the Eurex trades on file" : `the last ${DTCC_DAYS[state.mode]} DTCC report days`}. The legs' own trades are under their tabs.`);
  }

  function tradesPanel(ctx) {
    const eurex = ctx.source === "eurex";
    const range = eurex ? "every Eurex EFS trade on file" : `the last ${DTCC_DAYS[state.mode]} DTCC report days`;
    const host = el("section", { class: "panel" });
    const draw = () => {
      if (ctx.mode === "out") {
        const l = ctx.legs[0];
        host.replaceChildren(el("h2", {}, `Latest trades (${fmt.int(Math.min(l.trades.length, MAX_ROWS))} of ${fmt.int(l.trades.length)}, ${range})`),
          legTable(l, ctx), footnotes(eurex ? "Times as in Eurex's trade file. Futures: the EFS's futures price."
            : `Times in London. Implied futures: the deliverable's forward price at swap rate − invoice spread, ÷ CF (front contract only). Trades with an upfront fee or post-priced are left out.`));
        return;
      }
      const tabs = [{ code: "pkg", label: `Package trades (${ctx.packages.length})` }, ...ctx.legs.map((l) => ({ code: l.prod, label: `${l.prod} (${l.trades.length})` }))];
      const leg = ctx.legs.find((l) => l.prod === state.view);
      host.replaceChildren(
        el("div", { class: "row", style: { marginBottom: "6px" } }, el("h2", { style: { margin: 0 } }, `Trades (${range})`),
          segmented(tabs, state.view, (v) => { state.view = v; draw(); })),
        leg ? legTable(leg, ctx) : packageTable(ctx),
        footnotes(leg ? "One leg's invoice trades." : eurex
          ? "Package: EFS trades in every leg's contract printed in the same second. Each leg's spread is computed from its own swap rate and futures price."
          : "Package: invoice swaps DTCC reports with the same execution time (one package). Level: from each leg's own invoice spread, where all report one. Quoted: the package's spread when DTCC reports the same one on every leg (its size; the sign depends on the side). Swap rates: the same weights on the legs' swap rates."));
    };
    draw();
    return host;
  }

  render();
}

function methodNote() {
  return el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Method"),
    el("ul", { class: "note" },
      el("li", {}, "Invoice spread = fixed rate of a forward swap from the futures delivery date to the deliverable's maturity − the deliverable's yield implied by the futures price (forward price = futures × CF on the delivery date), in bp."),
      el("li", {}, "Spread = second leg − first; fly = 2 × belly − wings. Long a leg (long its ASW) = buy the futures and pay fixed on the swap: it gains when the swap rate rises against the futures yield."),
      el("li", {}, "USD: DTCC, SOFR swaps DTCC flags as packaged with a Treasury futures contract. EUR: Eurex EFS trades (spread computed from each trade's swap rate and futures price) or DTCC (€STR and 6M Euribor)."),
      el("li", {}, "History: daily VWAPs, or (VWAP: 3d, 5d, 10d) on each report day the VWAP of the last n report days, each day weighted by its traded notional (Eurex: lots). DTCC reports an invoice spread on about one trade in ten, so by default (Spread: Rate − bond fwd yield) every trade is used: swap rate − the forward yield of the bond the swap ends with, its cash yield that day carried to the swap start at the overnight repo proxy (EFFR or €STR plus today's gap to the O/N repo point). That differs from the invoice spread by the CTD's net basis in yield. Reported: DTCC's own invoice spreads only. Spreads and flies: on days every leg has a value; trades far from the contract's level over the surrounding days are left out."),
      el("li", {}, "Invoice spread curve: every contract's latest level for the expiry, fixing and spread chosen, against its matched deliverable's years to maturity, with the level 5 and 21 report days earlier."),
      el("li", {}, "Edge: (mid − bid) and (ask − mid) in bp × the package's P&L for 1bp of the level, from the size in the Package panel (outright and spread: its DV01; fly: half, as the level is 2 × belly − wings)."),
      el("li", {}, "Bid, mid and ask can be typed over (per structure, expiry, fixing and source; kept in this browser): a typed mid re-centres the suggested bid and ask, a typed bid or ask stays as typed and the mid is their middle until the % of daily vol or the days are changed, which re-sets the bid and ask around the mid shown (the mid does not move); clear a field or press Reset to go back to the suggestion."),
      el("li", {}, "Suggested bid / ask: mid ∓ p% × daily vol, the daily vol being the standard deviation of the last n day-to-day changes in the daily VWAP level (daily whichever VWAP window is shown; days without a level are skipped). Settings are kept in this browser."),
      el("li", {}, "Curve rate: par rate of the leg's swap off Eurex Clearing's curves. Futures: Eurex EFP VWAP for EUR; for USD, implied by the latest DTCC trade with a reported spread.")));
}
