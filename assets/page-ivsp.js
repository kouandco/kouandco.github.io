import { $, COLORS, dataTable, el, fmt, footnotes, frame, hashParam, loadJSON, plot, segmented, setHash, showError } from "./common.js";
import { parseDate, pricer, yearsBetween, yieldFromPrice } from "./bond.js";
import { anchorMarket, contractSummary } from "./futures.js";
import { grossSplit, twoMeans } from "./stats.js";
import { DAY, INDICES, baseCurve, legs, parse } from "./swap.js";

frame("IVSP");
const app = $("#app");

// Invoice spread = fixed rate of a forward swap from the futures delivery date to the CTD's maturity − the CTD
// yield implied by the futures price (forward price = futures × CF on the delivery date), in bp.

const PRODUCTS = { USD: ["TU", "FV", "TY", "UXY", "US", "WN"], EUR: ["DU", "OE", "RX", "UB", "OAT", "BTS", "IK"] };
// Swap fixings per currency: `code` is the swap convention in swap.js INDICES, `dtcc` DTCC's index name.
const FIXINGS = {
  USD: [{ code: "SOFR", label: "SOFR", dtcc: "SOFR" }],
  EUR: [{ code: "ESTR", label: "€STR", dtcc: "€STR" }, { code: "E6M", label: "6M Euribor", dtcc: "EURIBOR 6M" }],
};
const SOURCES = { USD: [{ code: "dtcc", label: "DTCC" }], EUR: [{ code: "eurex", label: "Eurex EFS" }, { code: "dtcc", label: "DTCC" }] };
const SYMBOL = { USD: "$", EUR: "€" };
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DTCC_DAYS = 10;     // DTCC trade files loaded for the latest trades (the daily history comes from the GP file)
const MATCH_DAYS = 45;    // a swap matches a deliverable if it ends within this many days of the bond's maturity
const MAX_ROWS = 300;     // latest trades listed

const monYY = (x) => `${MON[+x.slice(5, 7) - 1]}-${x.slice(2, 4)}`;                  // "2027-03" → "Mar-27"
const ymOf = (s) => `20${s.slice(4)}-${String(MON.indexOf(s.slice(0, 3)) + 1).padStart(2, "0")}`;   // "Mar-27" → "2027-03"
const expiryLabel = (x) => `${MON[+x.slice(5, 7) - 1]} ${x.slice(0, 4)}`;
const dayLabel = (d) => `${+d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]} ${d.slice(2, 4)}`;
const isoDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const compact = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;           // "20270310" → "2027-03-10"

// Amounts typed as 100000, 100,000, 100k, 2.5m or 1bn.
function parseAmount(s) {
  const m = String(s).trim().replace(/,/g, "").match(/^(\d*\.?\d+)\s*(k|m|mm|mn|b|bn)?$/i);
  if (!m) return NaN;
  return +m[1] * ({ k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, b: 1e9, bn: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1);
}

// The invoice swaps in one DTCC day file (scripts/dtcc.py page_file), as rows.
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
      rate: f.r[k], sp: f.sp?.[k] ?? null, ntl: f.q[k] * 1e6 });
  }
  return out;
}

try {
  const [futures, curves, gp, summary, ...list] = await Promise.all([
    loadJSON("data/futures.json"), loadJSON("data/curves.json"), loadJSON("data/gp/dtcc_trades.json"), loadJSON("data/dtcc/summary.json"),
    ...["UST", "DE", "FR", "IT"].map((m) => loadJSON(`data/markets/${m}.json`))]);
  start(futures.contracts, curves, gp, summary, Object.fromEntries(list.map((m) => [m.market, m])));
} catch (err) {
  showError(app, err);
}

function start(contracts, curveData, gp, summary, markets) {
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
  const dtccDays = (ccy) => Object.keys(summary.currencies.find((c) => c.ccy === ccy)?.byDay ?? {}).sort().slice(-DTCC_DAYS);
  const dayFile = (ccy, d) => files.get(`${ccy}/${d}`)
    ?? files.set(`${ccy}/${d}`, loadJSON(`data/dtcc/${ccy}/${d}.json`).then(dtccInvoices).catch(() => [])).get(`${ccy}/${d}`);
  let eurexTrades = null;

  const state = {
    ccy: hashParam("c", "USD", ["USD", "EUR"]),
    prod: hashParam("p", null),
    x: hashParam("x", null),
    fixing: hashParam("i", null),
    source: hashParam("s", null),
    size: { by: hashParam("by", "dv01", ["dv01", "lots", "ntl"]), value: Number(hashParam("v", "100000")) || 100000 },
  };

  const gpKey = (kind, ccy, fixing, prod, x) => `${kind}|${ccy} ${fixing.dtcc} ${prod} ${monYY(x)}`;
  const lastObs = (key) => {
    const s = gp.series[key];
    if (!s) return null;
    for (let i = s.length - 1; i >= 0; i--) if (s[i] != null) return { date: gp.dates[i], value: s[i] };
    return null;
  };

  // Expiries on offer: Eurex trades are priced against the front contract's basket only (its CFs are on file);
  // DTCC reports the contract of every invoice swap, so every expiry it has history for is listed.
  function expiries() {
    const { ccy, prod, source } = state;
    const fixing = FIXINGS[ccy].find((f) => f.code === state.fixing);
    const front = contracts[prod]?.expiry;
    if (source === "eurex") return front ? [{ x: front, last: null, front: true }] : [];
    const re = new RegExp(`^INV(SPREAD)?\\|${ccy} ${fixing.dtcc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${prod} ([A-Z][a-z]{2}-\\d\\d)$`);
    const xs = new Set(front ? [front] : []);
    for (const k of Object.keys(gp.series)) { const m = k.match(re); if (m) xs.add(ymOf(m[2])); }
    return [...xs].sort().reverse().map((x) => {
      const last = [lastObs(gpKey("INV", ccy, fixing, prod, x)), lastObs(gpKey("INVSPREAD", ccy, fixing, prod, x))]
        .filter(Boolean).map((o) => o.date).sort().at(-1) ?? null;
      return { x, last, front: x === front };
    });
  }

  function normalise() {
    const { ccy } = state;
    if (!PRODUCTS[ccy].includes(state.prod)) state.prod = ccy === "USD" ? "TY" : "RX";
    if (!FIXINGS[ccy].some((f) => f.code === state.fixing)) state.fixing = FIXINGS[ccy][0].code;
    if (!SOURCES[ccy].some((s) => s.code === state.source)) state.source = SOURCES[ccy][0].code;
    const xs = expiries();
    if (!xs.some((e) => e.x === state.x)) state.x = (xs.find((e) => e.front) ?? xs[0])?.x ?? null;
    return xs;
  }

  // ---- layout
  const controls = el("section", { class: "panel" });
  const body = el("div", { class: "stack", style: { marginTop: "10px" } });
  app.append(
    el("div", { class: "page-title" }, el("h1", {}, "Invoice Spreads"),
      el("span", { class: "muted" }, "swap against bond futures: latest trades, history, the matching swap and a DV01-neutral package size")),
    controls, body, methodNote());

  let token = 0;
  async function render() {
    const xs = normalise();
    const my = ++token;
    setHash({ c: state.ccy, p: state.prod, x: state.x ?? "", i: state.fixing, s: state.source, by: state.size.by, v: state.size.value });
    renderControls(xs);
    if (!state.x) { body.replaceChildren(el("p", { class: "muted" }, "No invoice trades on file for this contract.")); return; }
    body.replaceChildren(el("p", { class: "muted" }, state.source === "eurex" ? "Loading Eurex EFS trades…" : `Loading the last ${DTCC_DAYS} days of DTCC trades…`));
    let ctx;
    try { ctx = await gather(); } catch (err) { if (my === token) { body.replaceChildren(); showError(body, err); } return; }
    if (my !== token) return;
    body.replaceChildren(
      tiles(ctx),
      el("div", { class: "grid hedge-layout" }, sizingPanel(ctx), swapPanel(ctx)),
      historyPanel(ctx),
      tradesPanel(ctx));
  }

  function renderControls(xs) {
    const { ccy } = state;
    const group = (label, node) => el("div", { class: "row", style: { gap: "6px" } }, el("label", {}, label), node);
    const expirySelect = el("select", { "aria-label": "Expiry", onchange: (e) => { state.x = e.target.value; render(); } },
      xs.map((e) => el("option", { value: e.x, selected: e.x === state.x },
        `${expiryLabel(e.x)}${e.front ? " · active" : e.x < thisMonth ? " · expired" : ""}${e.last ? ` · last ${dayLabel(e.last)}` : ""}`)));
    controls.replaceChildren(el("div", { class: "row" },
      group("Currency", segmented([{ code: "USD", label: "USD" }, { code: "EUR", label: "EUR" }], ccy, (v) => { state.ccy = v; state.x = null; render(); })),
      group("Contract", segmented(PRODUCTS[ccy].map((p) => ({ code: p, label: p })), state.prod, (v) => { state.prod = v; state.x = null; render(); })),
      group("Expiry", expirySelect),
      group("Fixing", FIXINGS[ccy].length > 1
        ? segmented(FIXINGS[ccy].map((f) => ({ code: f.code, label: f.label })), state.fixing, (v) => { state.fixing = v; render(); })
        : el("span", {}, FIXINGS[ccy][0].label)),
      group("Source", SOURCES[ccy].length > 1
        ? segmented(SOURCES[ccy], state.source, (v) => { state.source = v; render(); })
        : el("span", {}, SOURCES[ccy][0].label))),
    el("div", { class: "muted small", style: { marginTop: "4px" } }, `${contracts[state.prod]?.name ?? state.prod}`
      + (contracts[state.prod] ? ` · front contract ${expiryLabel(contracts[state.prod].expiry)}, delivery ${contracts[state.prod].delivery}` : "")));
  }

  // ---- data for the selection
  async function gather() {
    const { ccy, prod, x, source } = state;
    const fixing = FIXINGS[ccy].find((f) => f.code === state.fixing);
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
      const byDay = new Map();
      for (const r of trades) {
        const d = byDay.get(r.day) ?? byDay.set(r.day, { date: r.day, q: 0, sq: 0, rq: 0, fq: 0, n: 0 }).get(r.day);
        d.q += r.lots; d.sq += r.sp * r.lots; d.rq += r.rate * r.lots; d.fq += r.fut * r.lots; d.n++;
      }
      history = [...byDay.values()].map((d) => ({ date: d.date, sp: d.sq / d.q, rate: d.rq / d.q, fut: d.fq / d.q, lots: d.q, n: d.n }));
    } else {
      const fc = `${prod} ${monYY(x)}`;
      const all = (await Promise.all(dtccDays(ccy).map((d) => dayFile(ccy, d)))).flat();
      trades = all.filter((r) => r.fc === fc && r.idx === fixing.dtcc).sort((a, b) => (a.t < b.t ? -1 : 1)).map((r) => {
        const bond = bondFor(r.mat);
        return { ...r, bond, fut: r.sp == null ? null : impliedFutures(bond, r.eff, r.rate - r.sp / 100) };
      });
      const sp = gp.series[gpKey("INVSPREAD", ccy, fixing, prod, x)] ?? [];
      const rt = gp.series[gpKey("INV", ccy, fixing, prod, x)] ?? [];
      history = gp.dates.map((date, i) => ({ date, sp: sp[i] ?? null, rate: rt[i] ?? null })).filter((d) => d.sp != null || d.rate != null);
    }

    // The swap: start and end of the latest trade (its matched deliverable), else delivery to the model CTD's maturity.
    const lastTrade = trades.at(-1);
    let bond = lastTrade?.bond ?? null, start = lastTrade?.eff ?? null, end = lastTrade?.mat ?? null;
    if (!bond && front) {
      bond = { ...front.ctd, cf: front.ctd.cf };
      start = c.delivery; end = front.ctd.maturity;
    }

    // Futures price: Eurex's EFP VWAP for Eurex contracts; for Treasuries the price implied by the latest DTCC
    // trade with a reported spread, else the CTD model's fair value.
    let futures = null;
    if (isFront && c.futures?.vwap) {
      const d = Object.keys(c.futures.vwap).sort().at(-1);
      futures = { price: c.futures.vwap[d], date: d, src: `Eurex EFP VWAP, ${fmt.int(c.futures.lots[d])} lots` };
    } else if (isFront) {
      const t = [...trades].reverse().find((r) => r.fut != null && r.bond?.id === bond?.id);
      futures = t ? { price: t.fut, date: t.day, src: `implied by the ${t.time} DTCC trade` }
        : front ? { price: front.futures, date: curveData.asOf, src: front.futuresSource === "market" ? "market" : "CTD model fair value" } : null;
    }

    // Swap and futures DV01 at the swap start (forward), per unit notional and per lot.
    const spec = INDICES[ccy].find((i) => i.code === fixing.code);
    let swap = null;
    if (start && end) {
      const l = legs({ proj: curve[spec.proj], disc: curve[spec.disc] }, { start: parseDate(start), end: parseDate(end), fixed: 0, spread: 0,
        fixedFreq: spec.fixed[0], fixedDc: spec.fixed[1], floatFreq: spec.float[0], floatDc: spec.float[1] });
      swap = { start, end, years: yearsBetween(parseDate(start), parseDate(end)), annuity: l.annFixed, par: (100 * l.pvFloat0) / l.annFixed,
        dfStart: curve[spec.disc](parseDate(start)), conv: `fixed ${spec.fixed[0] === 12 ? "annual" : `${spec.fixed[0]}M`} ${spec.fixed[1]} · float ${spec.float[0] === 12 ? "annual" : `${spec.float[0]}M`} ${spec.float[1]}` };
    }
    let fwdYield = null, lotDV01 = null;
    if (bond?.cf && start) {
      const pr = pricer(bond.coupon, parseDate(bond.maturity), parseDate(start), freq);
      fwdYield = futures ? yieldFromPrice(pr.price, futures.price * bond.cf)
        : front?.model.bonds.find((b) => b.id === bond.id)?.fwdYield ?? null;
      if (fwdYield != null) lotDV01 = (pr.dv01(fwdYield) / bond.cf) * c.face / 100;
    }
    return { ccy, prod, x, fixing, source, c, isFront, trades, history, split, dropped, bond, swap, futures, fwdYield, lotDV01,
      face: isFront ? c.face : c?.face, sym: SYMBOL[ccy] };
  }

  // ---- panels
  const tile = (k, v, n = "") => el("div", { class: "tile" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v), el("div", { class: "n" }, n));

  function tiles(ctx) {
    const { trades, history, sym } = ctx;
    const withSp = trades.filter((r) => r.sp != null);
    const last = withSp.at(-1);
    const lastDay = last ? withSp.filter((r) => r.day === last.day) : [];
    const w = (r) => r.lots ?? r.ntl;
    const vwap = lastDay.length ? lastDay.reduce((a, r) => a + r.sp * w(r), 0) / lastDay.reduce((a, r) => a + w(r), 0) : null;
    const histSp = [...history].reverse().find((d) => d.sp != null);
    const lastRate = trades.at(-1);
    const size = (r) => (r.lots != null ? `${fmt.int(r.lots)} lots` : `${fmt.ccy(sym, r.ntl / 1e6)}m`);
    const model = ctx.swap && ctx.fwdYield != null ? (ctx.swap.par - ctx.fwdYield) * 100 : null;
    return el("div", { class: "tiles" },
      tile("Last invoice spread", last ? `${fmt.s(last.sp, 2)} bp` : histSp ? `${fmt.s(histSp.sp, 2)} bp` : "–",
        last ? `${dayLabel(last.day)} ${last.time} · ${size(last)}` : histSp ? `daily VWAP, ${dayLabel(histSp.date)}` : "no reported spread"),
      tile("Day VWAP spread", vwap == null ? "–" : `${fmt.s(vwap, 2)} bp`, last ? `${dayLabel(last.day)} · ${lastDay.length} trade${lastDay.length > 1 ? "s" : ""}` : ""),
      tile("Last swap rate", lastRate ? `${lastRate.rate.toFixed(4)}%` : "–", lastRate ? `${dayLabel(lastRate.day)} ${lastRate.time} · ${size(lastRate)}` : "no trade in range"),
      tile("Futures", ctx.futures ? fmt.n(ctx.futures.price, 3) : "–", ctx.futures ? `${dayLabel(ctx.futures.date)} · ${ctx.futures.src}` : "front contract only"),
      tile("Curve forward rate", ctx.swap ? `${ctx.swap.par.toFixed(4)}%` : "–", `${ctx.fixing.label} curve of ${dayLabel(curveData.asOf)}`),
      tile("Curve invoice spread", model == null ? "–" : `${fmt.s(model, 2)} bp`, model == null ? "needs a futures price and CF" : "curve forward rate − futures-implied yield"));
  }

  function swapPanel(ctx) {
    const { swap, bond, futures, fwdYield } = ctx;
    const row = (k, v) => el("tr", {}, el("td", { class: "l muted" }, k), el("td", {}, v));
    return el("section", { class: "panel" }, el("h2", {}, "Swap and futures"),
      el("div", { class: "table-wrap" }, el("table", {}, el("tbody", {},
        row("Deliverable (swap end)", bond ? `${bond.name}${bond.cf ? ` · CF ${bond.cf}` : ""}` : "–"),
        row("Swap", swap ? `${swap.start} → ${swap.end}` : "–"),
        row("Tenor", swap ? `${swap.years.toFixed(2)}y` : "–"),
        row("Conventions", swap ? `${ctx.fixing.label}: ${swap.conv}` : "–"),
        row("Curve forward rate", swap ? `${swap.par.toFixed(4)}%` : "–"),
        row("Annuity at start", swap ? swap.annuity.toFixed(4) : "–"),
        row("Futures price", futures ? `${fmt.n(futures.price, 3)} (${futures.src}, ${futures.date})` : "–"),
        row("Futures-implied forward yield", fwdYield != null ? `${fwdYield.toFixed(4)}%` : "–"),
        row("Contract size", ctx.face ? fmt.ccy(ctx.sym, ctx.face) : "–")))),
      footnotes("The swap runs from the latest trade's start date to its end date; with no trade, from the contract's delivery date to the CTD's maturity. "
        + "Curve forward rate: par rate of that swap off Eurex Clearing's curves. Forward yield: the yield at which the deliverable's price on the swap start date equals futures × CF."));
  }

  function sizingPanel(ctx) {
    const host = el("section", { class: "panel" });
    const { lotDV01, swap, sym } = ctx;
    const unitDV01 = swap ? swap.annuity * 1e-4 : null;   // per 1 notional, at the swap start
    const draw = () => {
      const { by, value } = state.size;
      const dv01 = by === "dv01" ? value : by === "lots" ? (lotDV01 ? value * lotDV01 : NaN) : (unitDV01 ? value * unitDV01 : NaN);
      const lots = lotDV01 && isFinite(dv01) ? dv01 / lotDV01 : null;
      const ntl = unitDV01 && isFinite(dv01) ? dv01 / unitDV01 : null;
      const field = (key, label, shown, enabled) => {
        const input = el("input", { type: "text", inputmode: "decimal", value: key === by ? fmt.int(value) : shown, disabled: !enabled,
          style: { width: "11em", textAlign: "right" }, "aria-label": label });
        input.addEventListener("change", () => {
          const v = parseAmount(input.value);
          if (isFinite(v) && v > 0) { state.size = { by: key, value: v }; setHash({ by: key, v }); }
          draw();
        });
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
        return el("div", { class: "row", style: { gap: "6px" } }, el("label", { style: { minWidth: "11em" } }, label), input,
          key === by ? el("span", { class: "small amber" }, "input") : el("span", { class: "small muted" }, "solved"));
      };
      const lotsR = lots == null ? null : Math.round(lots);
      const row = (...cells) => el("tr", {}, cells.map((c, i) => el("td", { class: i ? "" : "l" }, c)));
      host.replaceChildren(el("h2", {}, "Size the package"),
        el("div", { class: "stack" },
          field("dv01", `DV01 (${sym} per bp)`, fmt.int(dv01), true),
          field("lots", "Futures (lots)", lots == null ? "–" : fmt.int(lots), !!lotDV01),
          field("ntl", `Swap notional (${sym})`, ntl == null ? "–" : fmt.int(Math.round(ntl / 1e3) * 1e3), !!unitDV01)),
        el("div", { class: "table-wrap", style: { marginTop: "10px" } }, el("table", {},
          el("thead", {}, el("tr", {}, ["Leg", "Size", "DV01", "Per unit"].map((h, i) => el("th", { class: i ? "" : "l" }, h)))),
          el("tbody", {},
            row(`${ctx.prod} ${expiryLabel(ctx.x)} futures`, lotsR == null ? "–" : `${fmt.int(lotsR)} lots`,
              lotsR == null ? "–" : fmt.ccy(sym, lotsR * lotDV01), lotDV01 ? `${fmt.ccy(sym, lotDV01)}/lot` : "–"),
            row(`${ctx.fixing.label} swap`, ntl == null ? "–" : fmt.ccy(sym, ntl), ntl == null ? "–" : fmt.ccy(sym, ntl * unitDV01),
              unitDV01 ? `${fmt.ccy(sym, unitDV01 * 1e6)}/1m` : "–"),
            row("Hedge ratio", lotDV01 && unitDV01 ? `${fmt.ccy(sym, lotDV01 / unitDV01)} swap per lot` : "–", "", "")))),
        footnotes(
          "Type any one of DV01, lots or swap notional (100k, 2.5m and 1bn work); the other two are solved so that both legs carry that DV01. Lots are rounded to whole contracts in the table.",
          "Futures DV01 per lot = the deliverable's DV01 at its futures-implied forward yield on the swap start date ÷ CF × contract size. "
            + "Swap DV01 = notional × fixed-leg annuity × 1bp, also on the swap start date, so both legs are measured forward.",
          lotDV01 ? "" : "Lots need the contract's conversion factors, on file for the front contract only."));
    };
    draw();
    return host;
  }

  function historyPanel(ctx) {
    const { history, trades, source } = ctx;
    const node = el("div", { class: "plot" });
    const host = el("section", { class: "panel" }, el("h2", {}, `History: ${ctx.prod} ${expiryLabel(ctx.x)} vs ${ctx.fixing.label}`), node);
    if (!history.length) { node.replaceWith(el("p", { class: "muted" }, "No history on file.")); return host; }
    const sp = history.filter((d) => d.sp != null), rt = history.filter((d) => d.rate != null);
    const data = [
      { type: "scatter", mode: "lines+markers", name: "Invoice spread (bp, daily VWAP)", x: sp.map((d) => d.date), y: sp.map((d) => d.sp),
        line: { color: COLORS[0], width: 1.5 }, marker: { size: 5 }, connectgaps: true },
      { type: "scatter", mode: "lines", name: "Swap rate (%, daily VWAP)", x: rt.map((d) => d.date), y: rt.map((d) => d.rate), yaxis: "y2",
        line: { color: COLORS[1], width: 1 } },
    ];
    if (source === "eurex") {
      data.push({ type: "scatter", mode: "markers", name: "Trades (bp)", x: trades.map((r) => r.t.replace("T", " ")), y: trades.map((r) => r.sp),
        marker: { color: COLORS[0], size: 3, opacity: 0.35 }, hovertemplate: "%{x}<br>%{y:.2f} bp<extra></extra>" });
    }
    requestAnimationFrame(() => plot(node, data, {
      yaxis: { title: { text: "bp" } }, yaxis2: { title: { text: "%" }, overlaying: "y", side: "right", showgrid: false, tickformat: ".2f" },
      legend: { orientation: "h", y: 1.12 },
    }, 360));
    const sparse = source === "dtcc" ? `DTCC reports the invoice spread on about one trade in ten, so it has ${sp.length} days against the swap rate's ${rt.length}. ` : "";
    host.append(footnotes(sparse + (source === "eurex"
      ? `Eurex EFS trades, lot-weighted daily VWAPs; spread = swap rate − the yield implied by the futures price on the delivery date.${splitNote(ctx)}`
      : "DTCC daily VWAPs (data/gp/dtcc_trades.json): invoice spread as reported, swap rate of every invoice trade, notional-weighted.")));
    return host;
  }

  function splitNote(ctx) {
    const { split, dropped } = ctx;
    const out = dropped ? ` ${dropped} gross misprint${dropped > 1 ? "s" : ""} left out.` : "";
    if (!split) return out;
    return split.split
      ? ` Eurex's file has no floating index: trades fall in two clusters (centres ${split.lo.toFixed(1)} and ${split.hi.toFixed(1)} bp), taken as €STR (lower) and 6M Euribor (upper), split day by day.${out}`
      : ` The trades do not split into two clusters, so €STR and 6M Euribor show the same trades.${out}`;
  }

  function tradesPanel(ctx) {
    const { trades, sym, source } = ctx;
    const t = dataTable([
      { key: "t", label: "Time", left: true, fmt: (r) => `${dayLabel(r.day)} ${r.time}`, value: (r) => r.t },
      { key: "swap", label: "Swap", left: true, fmt: (r) => `${r.eff} → ${r.mat}` },
      { key: "bond", label: "Deliverable", left: true, fmt: (r) => r.bond?.name ?? "–" },
      { key: "rate", label: "Rate", unit: "%", fmt: (r) => r.rate.toFixed(4), value: (r) => r.rate },
      { key: "sp", label: "Invoice spread", unit: "bp", fmt: (r) => (r.sp == null ? "–" : fmt.s(r.sp, 2)), value: (r) => r.sp },
      { key: "size", label: source === "eurex" ? "Lots" : "Notional", unit: source === "eurex" ? "" : "m", fmt: (r) => (r.lots != null ? fmt.int(r.lots) : fmt.n(r.ntl / 1e6, 0)),
        value: (r) => r.lots ?? r.ntl },
      { key: "fut", label: source === "eurex" ? "Futures" : "Implied futures", fmt: (r) => (r.fut == null ? "–" : fmt.n(r.fut, 3)), value: (r) => r.fut },
    ], { sortKey: "t", sortAsc: false });
    t.update(trades.slice(-MAX_ROWS));
    const range = source === "eurex" ? "every Eurex EFS trade on file" : `the last ${DTCC_DAYS} DTCC report days`;
    return el("section", { class: "panel" }, el("h2", {}, `Latest trades (${fmt.int(Math.min(trades.length, MAX_ROWS))} of ${fmt.int(trades.length)}, ${range})`),
      trades.length ? t.node : el("p", { class: "muted" }, "No trades in this range: the history above goes further back."),
      footnotes(source === "eurex" ? "Times as in Eurex's trade file. Futures: the EFS's futures price." :
        `Times in London. Implied futures: the deliverable's forward price at swap rate − invoice spread, ÷ CF (front contract only). Trades with an upfront fee or post-priced are left out. Sizes ${sym} millions.`));
  }

  render();
}

function methodNote() {
  return el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Method"),
    el("ul", { class: "note" },
      el("li", {}, "Invoice spread = fixed rate of a forward swap from the futures delivery date to the deliverable's maturity − the deliverable's yield implied by the futures price (forward price = futures × CF on the delivery date), in bp. Positive: the swap rate is above the futures-implied yield."),
      el("li", {}, "USD: DTCC swap data repository, SOFR swaps DTCC flags as packaged with a Treasury futures contract. EUR: Eurex EFS trades by default (the spread is computed from each trade's swap rate and futures price) or DTCC (€STR and 6M Euribor)."),
      el("li", {}, "Curve forward rate and annuity: Eurex Clearing's discount curves (SOFR, €STR; 6M Euribor projected on the 6M curve and discounted on €STR), with each index's standard conventions."),
      el("li", {}, "Sizing: equal forward DV01 on both legs. Buying the invoice spread (spread widens: swap rate up against the futures yield) is paying fixed and buying futures, in the sizes shown.")));
}
