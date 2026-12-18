import { $, COLORS, el, fmt, footnotes, frame, heat, loadJSON, MARKETS, plot, segmented, showError } from "./common.js";
import { ASW_INDEX, IRS_TENORS, KR, SIDES, SWAP_INDEX, TYPES, krWeights, legNow, loadUniverse } from "./positions.js";
import { tradeBuilder } from "./tradebuilder.js";
import { CURVES, PC_NAMES, PC_SHORT, WINDOWS, loadPCA, pca, pcaWindow, setPcaWindow } from "./pca.js";

frame("BLOT");
const app = $("#app");
const KEY = "blotPortfolio";
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) ?? "null"); } catch { return null; } };
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(book)); } catch { /* storage unavailable */ } };

let U, book, builder = null;   // builder: the open "Add trade" panel
// Undo / redo: a snapshot of the book before every change (this session only, last 100).
let undoStack = [], redoStack = [], lastSnap = null;
function undo() {
  if (!undoStack.length) return;
  redoStack.push(lastSnap);
  lastSnap = undoStack.pop();
  book = JSON.parse(lastSnap);
  render();
}
function redo() {
  if (!redoStack.length) return;
  undoStack.push(lastSnap);
  lastSnap = redoStack.pop();
  book = JSON.parse(lastSnap);
  render();
}
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z" || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName ?? "")) return;
  e.preventDefault();
  if (e.shiftKey) redo(); else undo();
});

// Risk basis: two independent curves per currency; the third is implied (ASW ≈ swap rate − govt yield).
const BASES = [
  { code: "GA", label: "Govt + ASW", implied: "swap", note: "IRS rates are implied: govt yield + ASW" },
  { code: "SA", label: "IRS + ASW", implied: "govt", note: "government yields are implied: IRS rate − ASW" },
  { code: "GS", label: "Govt + IRS", implied: "asw", note: "ASW is implied: IRS rate − govt yield" },
];
// Government curve a swap index is expressed against in the Govt + ASW basis (no gilts on the site: SONIA stays on its own curve).
const SWAP_GOVT = { "USD SOFR": "UST", "EUR €STR": "DE", "EUR 6M": "DE", "GBP SONIA": null };
// Buckets of the curve risk: key rates (1-30Y), or the futures CTDs as anchor points: a position at maturity t is
// split between the two CTDs either side of it (all to the nearest beyond the ends), so each bucket is the risk a
// contract hedges. USD and GBP use the Treasury contracts' CTDs, EUR the German ones.
const BUCKETS = [{ code: "kr", label: "Key rates" }, { code: "ctd", label: "Futures CTDs" }, { code: "pc", label: "PC factors" }];
const CTD_SLOTS = [["2Y", "TU", "DU"], ["5Y", "FV", "OE"], ["10Y", "TY", "RX"], ["Ultra 10Y", "UXY", null], ["Bond", "US", null], ["Ultra bond", "WN", "UB"]];
let bucketCode = (() => { try { return localStorage.getItem("blotBuckets") ?? "kr"; } catch { return "kr"; } })();
// PC factors: each currency's rate risk on the principal components of one curve (PCA page), from bonds or swaps:
//   Bond: USD on Treasuries, EUR on Bunds, OATs or BTPs (chosen), GBP on Treasuries (no gilt curve on the site).
//   IRS:  USD on SOFR, EUR on €STR or 6M Euribor (chosen), GBP on SONIA.
// Loaded on first use.
const stored = (key, fallback, allowed) => { try { const v = localStorage.getItem(key); return allowed.includes(v) ? v : fallback; } catch { return fallback; } };
const keep = (key, v) => { try { localStorage.setItem(key, v); } catch { /* storage unavailable */ } };
let pcWin = pcaWindow();
let pcSrc = stored("blotPcSrc", "govt", ["govt", "irs"]);
let pcEur = { govt: stored("blotPcEur", "DE", ["DE", "FR", "IT"]), irs: stored("blotPcEurIrs", "EUR6M", ["ESTR", "EUR6M"]) };
const PCAS = {};                   // curve|window -> PCA, null while loading, false if unavailable
const pcMarket = (ccy) => (pcSrc === "irs" ? { "$": "SOFR", "€": pcEur.irs, "£": "SONIA" }[ccy] ?? "SOFR" : ccy === "€" ? pcEur.govt : "UST");
const pcLabel = (code) => CURVES.find((c) => c.code === code)?.label ?? code;
function pcaOf(ccy) { return PCAS[`${pcMarket(ccy)}|${pcWin}`] || null; }
// True once the PCAs in use are loaded; otherwise starts loading them and renders again when they arrive.
function pcReady() {
  const keys = [...new Set(["$", "€", "£"].map(pcMarket))].map((m) => [m, `${m}|${pcWin}`]);
  for (const [m, key] of keys) {
    if (PCAS[key] !== undefined) continue;
    PCAS[key] = null;
    loadPCA(m, pcWin).then((P) => { PCAS[key] = P; render(); }).catch((e) => { console.warn("PCA unavailable", e); PCAS[key] = false; render(); });
  }
  return keys.every(([, key]) => PCAS[key]);
}
function bucketing(code) {
  if (code === "pc" && pcReady()) {
    return {
      code: "pc", labels: PC_NAMES,
      titles: PC_NAMES.map((n, k) => `${n}: one unit moves the tenor that moves most by 1bp (loadings on the PCA page)`),
      weights: (ccy, t) => PC_NAMES.map((_, k) => pcaOf(ccy).at(k, t)),
      // 1-day 1 sd of each factor (bp), for the risk in money: factors are uncorrelated over the window.
      volDay: (ccy) => pcaOf(ccy).volDay,
    };
  }
  if (code !== "ctd") return { code: "kr", labels: KR.map((k) => `${k}Y`), weights: (ccy, t) => krWeights(t), pending: code === "pc" };
  const anchors = {};
  const anchorsFor = (ccy) => (anchors[ccy] ??= CTD_SLOTS.map(([, us, eu], i) => {
    const c = ccy === "€" ? eu : us;
    return c && U.futs[c] ? { i, t: U.futs[c].t } : null;
  }).filter(Boolean).sort((a, b) => a.t - b.t));
  return {
    code: "ctd",
    labels: CTD_SLOTS.map(([, us, eu]) => (eu ? `${us} · ${eu}` : us)),
    titles: CTD_SLOTS.map(([slot, us, eu]) => `${slot}: ${[us, eu].filter(Boolean).map((c) => `${c} CTD ${U.futs[c]?.ctd.name ?? "–"} (${U.futs[c]?.t.toFixed(1) ?? "–"}y)`).join(", ")}`),
    weights: (ccy, t) => {
      const a = anchorsFor(ccy), w = CTD_SLOTS.map(() => 0);
      if (!a.length) return w;
      if (t <= a[0].t) { w[a[0].i] = 1; return w; }
      if (t >= a.at(-1).t) { w[a.at(-1).i] = 1; return w; }
      const j = a.findIndex((x, k) => t >= x.t && t <= a[k + 1].t);
      const x = (t - a[j].t) / (a[j + 1].t - a[j].t);
      w[a[j].i] = 1 - x; w[a[j + 1].i] = x;
      return w;
    },
  };
}
let basisCode = (() => { try { return localStorage.getItem("blotBasis") ?? "GA"; } catch { return "GA"; } })();
const posBox = el("div"), tiles = el("div", { class: "tiles" });
const tables = { curves: el("div"), basis: el("div") };
const chart = el("div", { class: "plot" });
const hedgeBox = el("div");
const aswBox = el("div");
const hedge = { mode: "irs", ccy: null, index: {} };   // hedge panel: instruments, currency, IRS index per currency

app.append(
  el("div", { class: "page-title" }, el("h1", {}, "Portfolio Risk"),
    el("span", { class: "muted" }, "curve, spread and futures basis risk of a portfolio, with hedge suggestions · saved in this browser")),
  el("section", { class: "panel" }, el("h2", {}, "Positions"), posBox),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Totals"), tiles),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Curve risk: ΔV for +1bp"), tables.curves),
  el("div", { class: "grid cols-2", style: { marginTop: "10px" } },
    el("section", { class: "panel" }, el("h2", {}, "Futures basis risk: ΔV for +1 tick"), tables.basis),
    el("section", { class: "panel" }, el("h2", {}, "Curve risk by bucket"), chart)),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Hedge suggestion"), hedgeBox),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "ASW hedge: invoice spreads"), aswBox),
  methodNote());

loadUniverse().then((u) => { U = u; book = load() ?? sample(); render(); }).catch((e) => showError(app, e));

function bondNear(market, t, needAsw) {
  return [...U.bonds.values()].filter((b) => b.market === market && (!needAsw || b.asw != null)).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0].id;
}
function defaultLeg(type, market = "UST") {
  if (type === "bond" || type === "asw") return { type, market, id: bondNear(market, 10, type === "asw"), side: 1, qtyMode: "notional", qty: 100e6 };
  if (type === "fut") return { type, id: Object.keys(U.futs).find((k) => U.futs[k].market === market) ?? Object.keys(U.futs)[0], side: 1, qtyMode: "notional", qty: 1000 };
  return { type, id: "USD SOFR", tenor: 10, fixed: null, side: 1, qtyMode: "notional", qty: 100e6 };
}
// Example book: US Treasuries hedged two ways, each hedge DV01-matched to its bond:
// the TY CTD bought against sold TY futures (a basis position), and a 5Y Treasury bought against a SOFR payer
// to the bond's maturity (a bond + swap, i.e. an asset swap).
function sample() {
  const futBond = U.futs.TY?.ctd?.id ?? bondNear("UST", 7, false);
  const swapBond = bondNear("UST", 5, false);
  const dv = (id, qty) => Math.round((qty * U.bonds.get(id).dv01) / 100);
  return [
    { ...defaultLeg("bond", "UST"), id: futBond, qty: 100e6, trade: "TY basis: CTD vs futures" },
    { ...defaultLeg("fut", "UST"), id: "TY", side: -1, qtyMode: "dv01", qty: dv(futBond, 100e6), trade: "TY basis: CTD vs futures" },
    { ...defaultLeg("bond", "UST"), id: swapBond, qty: 100e6, trade: "5Y Treasury vs SOFR payer" },
    { type: "irs", id: "USD SOFR", maturity: U.bonds.get(swapBond).maturity, tenor: 5, fixed: null, side: -1, qtyMode: "dv01", qty: dv(swapBond, 100e6), trade: "5Y Treasury vs SOFR payer" },
  ];
}

// Trades (bundles): legs sharing a `trade` name. Kept next to each other in the book, in order of first appearance;
// positions with no trade stay single.
function regroup(list) {
  const order = [...new Set(list.map((l, i) => l.trade ?? `\u0000${i}`))];
  const rank = new Map(order.map((k, i) => [k, i]));
  return list.map((l, i) => [l, i]).sort((a, b) => rank.get(a[0].trade ?? `\u0000${a[1]}`) - rank.get(b[0].trade ?? `\u0000${b[1]}`) || a[1] - b[1]).map(([l]) => l);
}
function uniqueTrade(name) {
  const used = new Set(book.map((l) => l.trade).filter(Boolean));
  let n = name || "Trade", k = 2;
  while (used.has(n)) n = `${name || "Trade"} (${k++})`;
  return n;
}

// `scale`: the field shows obj[key] / scale and stores what is typed × scale (DV01 in k, notional in mm).
function input(obj, key, { type = "number", step = "any", title, placeholder, scale = 1 } = {}) {
  const i = el("input", { type, step, value: obj[key] == null ? "" : type === "number" ? +(obj[key] / scale).toPrecision(12) : obj[key], title, placeholder: placeholder ?? "" });
  i.addEventListener("change", () => { obj[key] = type === "number" ? (i.value === "" ? null : Number(i.value) * scale) : i.value; render(); });
  return i;
}
function select(obj, key, options, { numeric = false, onchange } = {}) {
  const s = el("select", {}, options.map((o) => el("option", { value: o.v, selected: String(o.v) === String(obj[key]) ? true : null }, o.label)));
  s.addEventListener("change", () => { obj[key] = numeric ? Number(s.value) : s.value; onchange?.(); render(); });
  return s;
}

// Risk aggregation. Each position is broken into bond-like exposure (a yield at maturity t in a market: bonds,
// the CTD of a future, the bond in an ASW package) and swap-like exposure (a par rate in an index: IRS, the swap in
// an ASW package), each with its DV01 D. The basis then maps them onto two independent curves. ΔV for +1bp = −D.
function riskOf(pos, B, bk = bucketing("kr")) {
  const govt = {}, swap = {}, asw = {}, basis = {};
  const add = (store, key, ccy, t, dv) => {
    const row = (store[key] ??= { ccy, kr: bk.labels.map(() => 0) });
    // PC factors: ASW risk on the ASW curve's own PCA (aswPca), government and IRS risk on the rates PCA.
    const P = bk.code === "pc" && store === asw ? aswPca(key) : null;
    (P ? [0, 1, 2].map((k) => P.at(k, t)) : bk.weights(ccy, t)).forEach((w, k) => { row.kr[k] += dv * w; });
  };
  const bondRisk = (m, ccy, t, D) => {
    if (B.code === "SA") { add(swap, ASW_INDEX[m], ccy, t, -D); add(asw, m, ccy, t, D); }    // yield = swap − ASW
    else add(govt, m, ccy, t, -D);
  };
  const swapRisk = (ix, ccy, t, D) => {
    const g = SWAP_GOVT[ix];
    if (B.code === "GA" && g) { add(govt, g, ccy, t, -D); add(asw, g, ccy, t, -D); }          // swap = govt + ASW
    else add(swap, ix, ccy, t, -D);
  };
  for (const { leg, now } of pos) {
    if (!now || leg.off) continue;     // excluded from the risk (the "Risk" box unticked)
    if (leg.type === "bond") bondRisk(now.market, now.ccy, now.t, now.dv01);
    else if (leg.type === "asw") { bondRisk(now.market, now.ccy, now.t, now.dv01); swapRisk(now.swapIndex, now.ccy, now.t, now.swapDv01); }
    else if (leg.type === "fut") {
      bondRisk(now.market, now.ccy, now.t, now.dv01);
      const k = `${leg.id} ${U.futs[leg.id].expiry}`;
      const tickLabel = now.market === "UST" ? "1/32" : "1c";
      const dv = (leg.side * now.lots * now.face / 100) * (-now.tick / now.cf);
      basis[k] = { ccy: now.ccy, dv: (basis[k]?.dv ?? 0) + dv, tick: tickLabel, ctd: U.futs[leg.id].ctd.name };
    } else swapRisk(leg.id, now.ccy, now.t, now.dv01);
  }
  return { govt, swap, asw, basis };
}

// Key-rate rate risk (ΔV for +1bp in each bucket, government and IRS curves together) of one currency.
function ratesVector(r, ccy, n = KR.length) {
  const v = Array(n).fill(0);
  for (const store of [r.govt, r.swap]) for (const row of Object.values(store)) if (row.ccy === ccy) row.kr.forEach((x, k) => { v[k] += x; });
  return v;
}
const sumOf = (store, ccy) => Object.values(store).filter((r) => r.ccy === ccy).reduce((a, r) => a + (r.kr ? r.kr.reduce((x, y) => x + y, 0) : r.dv), 0);

function render() {
  book = regroup(book);
  const snap = JSON.stringify(book);
  if (lastSnap !== null && snap !== lastSnap) {
    undoStack.push(lastSnap);
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
  }
  lastSnap = snap;
  save();
  const pos = book.map((leg) => ({ leg, now: legNow(U, leg) }));

  const B = BASES.find((b) => b.code === basisCode) ?? BASES[0];
  const BK = bucketing(bucketCode);
  const { govt, swap, asw, basis } = riskOf(pos, B, BK);

  // ---- positions table
  posBox.replaceChildren(
    el("div", { class: "table-wrap" }, el("table", {},
      el("thead", {}, el("tr", {}, ["Risk", "Type", "Market", "Security", "Side", "Size by", "Quantity", "Fixed %", "Level", "Maturity", "Yrs", "Size", "DV01", "Value", ""]
        .map((h, i) => el("th", { class: i < 6 ? "l" : "", title: i === 0 ? "Include in the risk below (untick to leave it out without deleting it)" : null }, h)))),
      el("tbody", {}, pos.flatMap(({ leg, now }, i) => {
        const head = leg.trade && leg.trade !== book[i - 1]?.trade ? tradeRow(leg.trade, pos) : null;
        const ccy = now?.ccy ?? "";
        const security = leg.type === "bond" || leg.type === "asw"
          ? select(leg, "id", [...U.bonds.values()].filter((b) => b.market === leg.market && (leg.type === "bond" || b.asw != null)).sort((a, b) => a.t - b.t)
            .map((b) => ({ v: b.id, label: `${b.name}  ${leg.type === "asw" ? `${fmt.n(b.asw, 1)}bp` : `${b.yield.toFixed(3)}%`}` })))
          : leg.type === "fut" ? select(leg, "id", Object.values(U.futs).map((f) => ({ v: f.code, label: `${f.code} ${f.expiry}` })))
            : el("span", { class: "row", style: { gap: "4px" } }, select(leg, "id", Object.keys(SWAP_INDEX).map((k) => ({ v: k, label: k }))),
              leg.maturity ? el("span", { class: "muted", title: "Swap to a date (from a trade template)" }, `${leg.start ? `${leg.start} → ` : "to "}${leg.maturity}`)
                : select(leg, "tenor", IRS_TENORS.map((y) => ({ v: y, label: `${y}Y` })), { numeric: true }));
        const inc = el("input", { type: "checkbox", checked: !leg.off || null, title: leg.off ? "Left out of the risk: tick to include" : "In the risk: untick to leave it out" });
        inc.addEventListener("change", () => { if (inc.checked) delete leg.off; else leg.off = true; render(); });
        return [head, el("tr", { class: leg.trade ? "in-trade" : null, style: leg.off ? { opacity: 0.45 } : null },
          el("td", { class: "l", style: leg.trade ? { paddingLeft: "18px" } : null }, inc),
          el("td", { class: "l" }, select(leg, "type", TYPES.map((x) => ({ v: x.code, label: x.label })), { onchange: () => { book[i] = { ...defaultLeg(leg.type, leg.market ?? "UST"), ...(leg.trade ? { trade: leg.trade } : {}) }; } })),
          el("td", { class: "l" }, leg.type === "bond" || leg.type === "asw"
            ? select(leg, "market", MARKETS.map((m) => ({ v: m.code, label: m.label })), { onchange: () => { leg.id = bondNear(leg.market, 10, leg.type === "asw"); } }) : "–"),
          el("td", { class: "l" }, security),
          el("td", { class: "l" }, select(leg, "side", SIDES[leg.type], { numeric: true })),
          el("td", { class: "l" }, select(leg, "qtyMode", [{ v: "notional", label: leg.type === "fut" ? "Lots" : "Notional (mm)" }, { v: "dv01", label: "DV01 (k)" }])),
          el("td", { class: "edit" }, (() => { const i = input(leg, "qty", { step: leg.qtyMode === "dv01" ? 1 : leg.type === "fut" ? 10 : 1,
            scale: leg.qtyMode === "dv01" ? 1e3 : leg.type === "fut" ? 1 : 1e6,
            title: leg.qtyMode === "dv01" ? "DV01 in thousands (100 = 100k)" : leg.type === "fut" ? "lots" : "notional in millions (10 = 10mm)" }); i.style.minWidth = "9em"; return i; })()),
          el("td", { class: "edit" }, leg.type === "irs" ? input(leg, "fixed", { step: 0.01, placeholder: now ? now.level.toFixed(4) : "", title: "Blank: at par today" }) : "–"),
          el("td", {}, now ? (leg.type === "asw" ? `${fmt.n(now.level, 1)}bp` : leg.type === "fut" ? now.price.toFixed(3) : `${now.level.toFixed(3)}%`) : "–"),
          el("td", {}, now?.maturity ?? "–"),
          el("td", { title: leg.type === "fut" ? "Years to the CTD's maturity" : "Years to maturity" }, now?.t != null ? now.t.toFixed(1) : "–"),
          el("td", {}, now ? (leg.type === "fut" ? `${fmt.int(now.lots)} lots` : fmt.ccy(ccy, now.notional)) : "–"),
          el("td", { class: now?.dv01 >= 0 ? "pos" : "neg" }, now ? fmt.ccy(ccy, now.dv01) : "–"),
          el("td", {}, now?.mv ? fmt.ccy(ccy, now.mv) : "–"),
          el("td", {}, el("button", { class: "btn", title: leg.trade ? `Remove this leg from ${leg.trade}` : "Remove", onclick: () => { book.splice(i, 1); render(); } }, "×")))].filter(Boolean);
      })))),
    builder ?? "",
    el("div", { class: "row", style: { marginTop: "6px" } },
      el("button", { class: "btn", disabled: undoStack.length ? null : true, title: "Undo the last change (⌘Z / Ctrl+Z)", onclick: undo }, "↶ Undo"),
      el("button", { class: "btn", disabled: redoStack.length ? null : true, title: "Redo (⇧⌘Z / Ctrl+Shift+Z)", onclick: redo }, "↷ Redo"),
      el("button", { class: "btn", onclick: () => {
        builder = builder ? null : tradeBuilder(U, {
          createLabel: "Add to portfolio", bondSize: 100, lots: 1000,
          onCreate: ({ legs, name }) => { const trade = uniqueTrade(name); book.push(...legs.map((l) => ({ ...l, trade }))); builder = null; render(); },
          onCancel: () => { builder = null; render(); },
        });
        render();
      } }, builder ? "Close trade builder" : "+ Add trade"),
      el("button", { class: "btn", onclick: () => { book.push(defaultLeg("bond")); render(); } }, "+ Add position"),
      el("button", { class: "btn", title: "Bundle every single position (not in a trade) into one new trade", onclick: () => {
        const singles = book.filter((l) => !l.trade);
        if (!singles.length) return;
        const trade = uniqueTrade("Trade");
        singles.forEach((l) => { l.trade = trade; });
        render();
      } }, "Bundle singles"),
      el("button", { class: "btn", onclick: importTest, title: "Add every leg of the trades saved on TEST" }, "Add TEST trades"),
      el("button", { class: "btn", title: "Replace the portfolio with the example (Undo brings yours back)", onclick: () => { book = sample(); render(); } }, "Example"),
      el("button", { class: "btn", title: "Remove every position (Undo brings them back)", onclick: () => { book = []; render(); } }, "Clear"),
    ),
    footnotes(
      "Risk: untick a position or trade to keep it in the book but leave it out of every risk figure below.",
      "Yrs: years to maturity (futures: to the CTD's maturity). DV01: gain for a 1bp fall in rates.",
      "Value: dirty market value for bonds; mark-to-market at today's par rate for swaps.",
      "Undo / Redo: every change this session (⌘Z, ⇧⌘Z)."));

  // ---- totals by currency
  const byCcy = {};
  const tot = (ccy) => (byCcy[ccy] ??= { govt: 0, swap: 0, asw: 0, basis: 0 });
  // Parallel totals on key rates, whose weights sum to 1 (PC exposures do not add up to a parallel move).
  const flat = BK.code === "pc" ? riskOf(pos, B) : { govt, swap, asw };
  for (const k of ["govt", "swap", "asw"]) for (const r of Object.values(flat[k])) tot(r.ccy)[k] += r.kr.reduce((a, b) => a + b, 0);
  for (const r of Object.values(basis)) tot(r.ccy).basis += r.dv;
  // Rates +1bp: government and swap curves both up 1bp, spreads unchanged — the same in every basis.
  tiles.replaceChildren(...Object.entries(byCcy).flatMap(([c, t]) => [
    tileEl(`${c} rates +1bp`, fmt.ccy(c, t.govt + t.swap), "govt and IRS curves together, spreads unchanged"),
    B.implied !== "asw" ? tileEl(`${c} ASW +1bp`, fmt.ccy(c, t.asw), "every ASW, rates otherwise unchanged") : null,
    tileEl(`${c} basis +1 tick`, fmt.ccy(c, t.basis), "every futures gross basis"),
  ].filter(Boolean)));

  const mkt = (k) => MARKETS.find((m) => m.code === k)?.label ?? k;
  // Fixed columns: every market and swap index, whether or not the book has positions on it.
  const mccy = (k) => U.markets[k].currency;
  const codes = MARKETS.map((m) => m.code);
  tables.curves.replaceChildren(
    el("div", { class: "row", style: { marginBottom: "6px" } }, el("span", { class: "amber" }, "Risk basis"),
      segmented(BASES, B.code, (v) => { basisCode = v; try { localStorage.setItem("blotBasis", v); } catch { /* storage unavailable */ } render(); }),
      el("span", { class: "amber", style: { marginLeft: "16px" } }, "Buckets"),
      segmented(BUCKETS, bucketCode, (v) => { bucketCode = v; try { localStorage.setItem("blotBuckets", v); } catch { /* storage unavailable */ } render(); }),
      ...(bucketCode === "pc" ? [
        el("span", { class: "amber", style: { marginLeft: "16px" } }, "PCA of"),
        segmented([{ code: "govt", label: "Bond curves" }, { code: "irs", label: "IRS curves" }], pcSrc, (v) => { pcSrc = v; keep("blotPcSrc", v); render(); }),
        el("span", { class: "amber", style: { marginLeft: "16px" } }, "EUR"),
        segmented(CURVES.filter((c) => c.ccy === "€" && c.kind === pcSrc), pcEur[pcSrc], (v) => {
          pcEur[pcSrc] = v; keep(pcSrc === "irs" ? "blotPcEurIrs" : "blotPcEur", v); render();
        }),
        el("span", { class: "amber", style: { marginLeft: "16px" } }, "PCA window"),
        segmented(WINDOWS, pcWin, (v) => { pcWin = v; setPcaWindow(v); render(); }),
      ] : []),
      BK.pending ? el("span", { class: Object.values(PCAS).includes(false) ? "down" : "muted" },
        Object.values(PCAS).includes(false) ? "PCA data unavailable: showing key rates" : "Loading the PCA… (key rates meanwhile)") : null),
    curveTable([
      { id: "govt", label: "Govt", store: govt, keys: codes, ccy: mccy, name: mkt },
      // In Govt + ASW, SONIA has no government curve on the site and keeps its IRS risk.
      { id: "swap", label: "IRS", store: swap, keys: Object.keys(SWAP_INDEX), ccy: (k) => SWAP_INDEX[k].ccy,
        name: (k) => ({ "EUR 6M": "Euribor", "EUR €STR": "€STR" })[k] ?? k.split(" ")[1], note: (k) => (k === "EUR 6M" ? 1 : null),
        live: (k) => B.implied !== "swap" || !SWAP_GOVT[k] },
      { id: "asw", label: "ASW", groupNote: 2, store: asw, keys: codes, ccy: mccy, name: mkt },
    ].map((g) => ({ ...g, implied: g.id === B.implied })), B, BK));
  const bRows = Object.values(U.futs).map((f) => {
    const k = `${f.code} ${f.expiry}`;
    return [k, basis[k] ?? { ccy: f.ccy, dv: 0, tick: f.market === "UST" ? "1/32" : "1c", ctd: f.ctd.name }];
  });
  tables.basis.replaceChildren(el("div", { class: "table-wrap" }, el("table", {},
    el("thead", {}, el("tr", {}, ["Contract", "CTD", "Tick", "ΔV"].map((h, i) => el("th", { class: i < 2 ? "l" : "" }, h)))),
    el("tbody", {}, bRows.map(([k, r]) => el("tr", {}, el("td", { class: "l" }, k), el("td", { class: "l" }, r.ctd), el("td", {}, r.tick),
      el("td", { class: Math.abs(r.dv) < 0.5 ? "" : r.dv > 0 ? "pos" : "neg" }, Math.abs(r.dv) < 0.5 ? "·" : fmt.ccy(r.ccy, r.dv))))))),
    footnotes(
      "Gross basis = CTD price − futures × CF. +1 tick (1/32 UST, 0.01 Eurex), with the CTD's yield unchanged, lowers the futures by tick / CF: "
        + "ΔV = −lots × face / 100 × tick / CF.",
      "Only futures carry it. A long-bond, short-futures position gains when the basis widens."));

  // ---- chart: government + swap + ASW risk per bucket, one bar series per curve
  const series = [...Object.entries(govt).map(([k, r]) => [`${k} govt`, r]), ...Object.entries(swap).map(([k, r]) => [`${k} IRS`, r]), ...Object.entries(asw).map(([k, r]) => [`${k} ASW`, r])];
  plot(chart, series.map(([name, r], i) => ({ x: BK.labels, y: r.kr, type: "bar", name: `${name} (${r.ccy})`, marker: { color: COLORS[i % COLORS.length] } })),
    { barmode: "group", yaxis: { title: { text: "ΔV for +1bp (each in its currency)" } }, legend: { orientation: "h", y: -0.15 } }, 440);
  renderHedge(pos, B, { govt, swap, asw, basis }, BK);   // on the same buckets as the table
  renderAswHedge(pos, B);
}

// ---------------------------------------------------------------- hedge suggestion

// Instruments that can hedge one currency's rate risk: par IRS at every key tenor of an index, or that currency's
// bond futures (EUR: the German contracts; their CTDs are on the Bund curve).
const HEDGE_FUTS = { "$": ["TU", "FV", "TY", "UXY", "US", "WN"], "€": ["DU", "OE", "RX", "UB"] };
const HEDGE_INDEX = { "$": ["USD SOFR"], "€": ["EUR 6M", "EUR €STR"], "£": ["GBP SONIA"] };

// PC factors: three instruments for three factors (2Y, 10Y and 30Y swaps; the 2Y, 10Y and long-bond futures), so the
// factor exposures are offset exactly.
const PC_HEDGE = { irs: [2, 10, 30], "$": ["TU", "TY", "US"], "€": ["DU", "RX", "UB"] };
// On CTD anchors the IRS run to the anchors' CTD maturities (one per bucket, like the key-rate tenors).
function hedgeCandidates(ccy, BK) {
  if (BK.code === "pc") {
    if (hedge.mode === "irs") {
      const ix = hedge.index[ccy] ?? HEDGE_INDEX[ccy]?.[0];
      return ix ? PC_HEDGE.irs.map((T) => ({ leg: { type: "irs", id: ix, tenor: T, fixed: null, side: 1, qtyMode: "notional", qty: 1e6 }, unit: 1e6, label: `${ix} ${T}Y` })) : [];
    }
    return (PC_HEDGE[ccy] ?? []).filter((c) => U.futs[c]).map((c) => ({ leg: { type: "fut", id: c, side: 1, qtyMode: "notional", qty: 1 }, unit: 1, label: `${c} ${U.futs[c].expiry}` }));
  }
  if (hedge.mode === "irs") {
    const ix = hedge.index[ccy] ?? HEDGE_INDEX[ccy]?.[0];
    if (!ix) return [];
    if (BK.code === "ctd") {
      const col = ccy === "€" ? 2 : 1;
      return CTD_SLOTS.map((s) => s[col]).filter((c) => c && U.futs[c]).map((c) => {
        const mat = U.futs[c].ctd.maturity;
        return { leg: { type: "irs", id: ix, maturity: mat, tenor: Math.round(U.futs[c].t), fixed: null, side: 1, qtyMode: "notional", qty: 1e6 }, unit: 1e6, label: `${ix} to ${mat} (${c} CTD)` };
      });
    }
    return IRS_TENORS.map((T) => ({ leg: { type: "irs", id: ix, tenor: T, fixed: null, side: 1, qtyMode: "notional", qty: 1e6 }, unit: 1e6, label: `${ix} ${T}Y` }));
  }
  return (HEDGE_FUTS[ccy] ?? []).filter((c) => U.futs[c]).map((c) => ({ leg: { type: "fut", id: c, side: 1, qtyMode: "notional", qty: 1 }, unit: 1, label: `${c} ${U.futs[c].expiry}` }));
}

// Sizes n (units: 1mm notional or 1 lot) minimising the key-rate risk left, |R + V n|² over the buckets, where V
// holds each instrument's ΔV for +1bp per unit by bucket (a futures contract's at its CTD's maturity, split between
// the two nearest buckets). An exact least-squares fit, so the whole risk is hedged in one go: what is left cannot be
// reduced by these instruments, and running the hedge again suggests nothing (beyond rounding). IRS sit on one bucket
// each, so they offset it exactly. Sizes are rounded to 1mm or 1 lot.
function solveHedge(R, cands, BK, ccy) {
  const V = cands.map((c) => {
    const now = legNow(U, c.leg);
    return BK.weights(ccy, now.t).map((x) => -now.dv01 * x);
  });
  if (!V.length) return [];
  const norms = V.map((v) => v.reduce((a, x) => a + x * x, 0));
  const eps = 1e-9 * Math.max(...norms);        // numerical safety only (no shrinkage)
  const A = V.map((vi, i) => V.map((vj, j) => vi.reduce((a, x, k) => a + x * vj[k], 0) + (i === j ? eps : 0)));
  const b = V.map((vi) => -vi.reduce((a, x, k) => a + x * R[k], 0));
  const n = gauss(A, b);
  return cands.map((c, i) => ({ ...c, n: Math.round(n[i]) })).filter((c) => c.n !== 0);
}

function gauss(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-300) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => (r[i] ? r[n] / r[i] : 0));
}

function renderHedge(pos, B, risk, BK) {
  const nb = BK.labels.length;
  const ccys = [...new Set(pos.filter((p) => p.now && !p.leg.off).map((p) => p.now.ccy))].filter((c) => ratesVector(risk, c, nb).some((x) => Math.abs(x) >= 1));
  if (!ccys.length) { hedgeBox.replaceChildren(el("p", { class: "muted" }, "No rate risk to hedge.")); return; }
  if (!ccys.includes(hedge.ccy)) hedge.ccy = ccys[0];
  const ccy = hedge.ccy;
  const R = ratesVector(risk, ccy, nb);
  const cands = hedgeCandidates(ccy, BK);
  const picks = solveHedge(R, cands, BK, ccy);
  const legs = picks.map((p) => ({ ...p.leg, side: Math.sign(p.n), qty: Math.abs(p.n) * p.unit }));
  const hedgedPos = [...pos, ...legs.map((leg) => ({ leg, now: legNow(U, leg) }))];
  const hedged = riskOf(hedgedPos, B, BK);
  // ASW and basis totals on key rates (weights summing to 1), whatever the buckets.
  const flatNow = BK.code === "pc" ? riskOf(pos, B) : risk, flatAfter = BK.code === "pc" ? riskOf(hedgedPos, B) : hedged;
  const left = ratesVector(hedged, ccy, nb);
  const sumAbs = (v) => v.reduce((a, x) => a + Math.abs(x), 0);

  const controls = el("div", { class: "row", style: { gap: "12px", marginBottom: "8px", flexWrap: "wrap" } },
    ccys.length > 1 ? segmented(ccys.map((c) => ({ code: c, label: c })), ccy, (c) => { hedge.ccy = c; render(); }) : el("span", { class: "amber" }, ccy),
    segmented([{ code: "irs", label: "All IRS" }, { code: "fut", label: "All futures" }], hedge.mode, (m) => { hedge.mode = m; render(); }),
    hedge.mode === "irs" && (HEDGE_INDEX[ccy] ?? []).length > 1
      ? (() => { const s = el("select", {}, HEDGE_INDEX[ccy].map((k) => el("option", { value: k, selected: k === (hedge.index[ccy] ?? HEDGE_INDEX[ccy][0]) || null }, k)));
        s.addEventListener("change", () => { hedge.index[ccy] = s.value; render(); }); return s; })() : null);
  if (!cands.length) {
    hedgeBox.replaceChildren(controls, el("p", { class: "muted" }, `No ${hedge.mode === "fut" ? "bond futures" : "IRS"} on the site to hedge ${ccy} risk; try the other instruments.`));
    return;
  }
  const table = el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Instrument", "Side", "Size", "DV01", "Bucket"].map((h, i) => el("th", { class: i < 2 ? "l" : "" }, h)))),
    el("tbody", {}, legs.length ? legs.map((leg, i) => {
      const now = legNow(U, leg);
      const w = BK.weights(ccy, now.t), main = BK.labels[w.indexOf(Math.max(...w))];
      return el("tr", {}, el("td", { class: "l" }, picks[i].label), el("td", { class: "l" }, SIDES[leg.type].find((x) => x.v === leg.side).label),
        el("td", {}, leg.type === "fut" ? `${fmt.int(leg.qty)} lots` : fmt.ccy(ccy, leg.qty)),
        el("td", { class: now.dv01 >= 0 ? "pos" : "neg" }, fmt.ccy(ccy, now.dv01)), el("td", { style: { whiteSpace: "nowrap" } }, main));
    }) : el("tr", {}, el("td", { class: "l muted", colspan: 5 }, "Nothing to hedge at this size.")))));
  // Risk before, of the hedge and after, in one table: key-rate rates risk, then ASW (per market) and futures gross
  // basis (per contract), the spread and basis risk the hedge leaves or adds.
  const val = (v, bold) => {
    const td = el("td", { class: Math.abs(v) < 0.5 ? "" : v > 0 ? "pos" : "neg" }, Math.abs(v) < 0.5 ? "·" : fmt.ccy(ccy, v));
    if (bold) td.style.fontWeight = "600";
    return td;
  };
  const line = (label, now, after, { bold = false, sub = null } = {}) => el("tr", bold ? { style: { borderTop: "1px solid #3a3a3a" } } : {},
    el("td", { class: "l" }, bold ? el("b", {}, label) : label, sub ? el("span", { class: "muted small" }, ` ${sub}`) : null),
    val(now, bold), val(after - now, bold), val(after, bold));
  const section = (title) => el("tr", {}, el("td", { class: "l amber", colspan: 4, style: { paddingTop: "8px" } }, title));
  const byKey = (store) => Object.fromEntries(Object.entries(store).filter(([, r]) => r.ccy === ccy).map(([k, r]) => [k, r.kr ? r.kr.reduce((x, y) => x + y, 0) : r.dv]));
  const aswNow = byKey(flatNow.asw), aswAfter = byKey(flatAfter.asw);
  const basNow = byKey(flatNow.basis), basAfter = byKey(flatAfter.basis);
  const keys = (x, y) => [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => Math.abs(x[k] ?? 0) >= 0.5 || Math.abs(y[k] ?? 0) >= 0.5);
  const tot = (v) => v.reduce((a, x) => a + x, 0);
  const aswKeys = keys(aswNow, aswAfter), basKeys = keys(basNow, basAfter);
  const riskTable = el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["", "Current", "Hedge", "Remaining"].map((h, i) => el("th", { class: i ? "" : "l" }, h)))),
    el("tbody", {},
      section(BK.code === "pc" ? `Rates: ΔV for +1 unit of each factor (${ccy}, ${pcLabel(pcMarket(ccy))} PCA)`
        : `Rates: ΔV for +1bp at each ${BK.code === "ctd" ? "CTD anchor" : "maturity"} (${ccy})`),
      BK.labels.map((lab, k) => line(lab, R[k], left[k])),
      BK.code === "pc"
        ? (() => { const sd = (v) => Math.sqrt(v.reduce((a, x, k) => a + (x * BK.volDay(ccy)[k]) ** 2, 0));
          const r = line("1-day 1σ", sd(R), sd(left), { bold: true });
          r.children[2].replaceChildren("");                   // a change in a σ is not a hedge P&L
          return r; })()
        : line("Parallel +1bp", tot(R), tot(left), { bold: true }),
      el("tr", {}, el("td", { class: "l muted" }, `Σ |ΔV| over ${BK.code === "ctd" ? "anchors" : BK.code === "pc" ? "factors" : "maturities"}`), el("td", { class: "muted" }, fmt.ccy(ccy, sumAbs(R))), el("td", {}, ""),
        el("td", { class: "muted" }, fmt.ccy(ccy, sumAbs(left)))),
      ...(B.implied !== "asw" ? [section("ASW: ΔV for +1bp of every ASW"),
        ...(aswKeys.length ? aswKeys.map((k) => line(MARKETS.find((m) => m.code === k)?.label ?? k, aswNow[k] ?? 0, aswAfter[k] ?? 0)) : [el("tr", {}, el("td", { class: "l muted", colspan: 4 }, "none"))]),
        aswKeys.length > 1 ? line("Total ASW", Object.values(aswNow).reduce((a, x) => a + x, 0), Object.values(aswAfter).reduce((a, x) => a + x, 0), { bold: true }) : null] : []),
      section("Futures gross basis: ΔV for +1 tick"),
      basKeys.length ? basKeys.map((k) => line(k, basNow[k] ?? 0, basAfter[k] ?? 0, { sub: `CTD ${U.futs[k.split(" ")[0]]?.ctd.name ?? ""}` }))
        : el("tr", {}, el("td", { class: "l muted", colspan: 4 }, "none")),
      basKeys.length > 1 ? line("Total basis", Object.values(basNow).reduce((a, x) => a + x, 0), Object.values(basAfter).reduce((a, x) => a + x, 0), { bold: true }) : null)));
  const add = el("button", { class: "btn", disabled: legs.length ? null : true, onclick: () => {
    const trade = uniqueTrade(`Hedge ${ccy} (${hedge.mode === "irs" ? "IRS" : "futures"})`);
    book.push(...legs.map((l) => ({ ...l, trade })));
    render();
  } }, "Add hedge to portfolio");
  hedgeBox.replaceChildren(controls,
    el("div", { class: "grid cols-2", style: { alignItems: "start" } },
      el("div", {}, el("h2", {}, "Suggested hedge"), table, el("div", { class: "row", style: { marginTop: "6px" } }, add)),
      el("div", {}, el("h2", {}, "Risk: current, hedge, remaining"), riskTable)),
    footnotes(
      `Buckets: as chosen for the curve risk above (${BK.code === "ctd" ? "futures CTD anchors" : BK.code === "pc" ? "PC factors" : "key rates"}).`,
      BK.code === "pc"
        ? (hedge.mode === "irs" ? "PC factors: par swaps at 2Y, 10Y and 30Y" : `PC factors: ${(PC_HEDGE[ccy] ?? []).join(", ")} futures (each at its CTD's maturity)`)
          + ", one per factor, solved to offset level, slope and curvature exposure and rounded. Key-rate risk can remain: it is the part the three factors do not explain."
        : null,
      BK.code === "pc" ? null : hedge.mode === "irs"
        ? (BK.code === "ctd" ? "IRS: par swaps to each CTD's maturity" : "IRS: one par swap at each key tenor") + ", sized by least squares on the buckets and rounded to 1mm."
        : "Futures: lots from a least-squares fit on the buckets, each contract's risk at its CTD's maturity (DV01 per lot = CTD DV01 / CF), rounded to whole lots.",
      "The whole risk is hedged in one go: what is left cannot be reduced with these instruments, so a second run suggests nothing.",
      hedge.mode === "irs" ? "Hedging bonds with IRS leaves ASW risk: the bonds' spread to swaps is no longer offset." : "Futures add gross basis risk: +1 tick lowers each contract by tick / CF."));
}

// ---------------------------------------------------------------- ASW hedge with invoice spreads

// The portfolio's ASW risk hedged with invoice spreads on the principal components of the ASW curve. The ASW curve
// is the swap curve − the government curve at each key tenor, daily (SOFR − UST; 6M Euribor − Bund), from the PCA
// page's files; its daily changes give PC1–3 (level, slope, curvature) over the PCA window. A position's ASW risk by
// key rate maps onto the factors, and the outright invoice spreads picked are sized for the smallest sum of the
// absolute 1-day vols of the factors hedged: exact once there are as many picks as factors.
// Invoice spread: futures against a swap from delivery to the CTD's maturity, the same DV01; long = buy the futures,
// pay fixed.
const ASW_MARKET = { "$": "UST", "€": "DE" };
const ASW_CURVES = { UST: ["UST", "SOFR", "SOFR − UST"], DE: ["DE", "EUR6M", "6M Euribor − Bund"],
  FR: ["FR", "EUR6M", "6M Euribor − OAT"], IT: ["IT", "EUR6M", "6M Euribor − BTP"] };
const aswHedge = { ccy: null, k: Number(stored("blotAswK", "3", ["1", "2", "3"])),
  picks: (() => { try { return JSON.parse(localStorage.getItem("blotAswPicks2")) ?? {}; } catch { return {}; } })() };
const keepPicks = () => { try { localStorage.setItem("blotAswPicks2", JSON.stringify(aswHedge.picks)); } catch { /* storage unavailable */ } };
const ASW_PCAS = {};   // market|window -> PCA of the ASW curve, null while loading, false if unavailable
function aswPca(mkt) {
  if (!ASW_CURVES[mkt]) return null;
  const key = `${mkt}|${pcWin}`;
  if (ASW_PCAS[key] === undefined) {
    ASW_PCAS[key] = null;
    const [g, w] = ASW_CURVES[mkt];
    Promise.all([loadJSON(`data/pca/${g}.json`), loadJSON(`data/pca/${w}.json`)]).then(([G, W]) => {
      const at = new Map(W.dates.map((d, i) => [d, W.yields[i]]));
      const dates = G.dates.filter((d) => at.has(d));
      const gi = new Map(G.dates.map((d, i) => [d, i]));
      ASW_PCAS[key] = pca({ market: `${mkt} ASW`, kind: "asw", tenors: G.tenors, clip: W.clip ?? 5, dates,
        yields: dates.map((d) => G.yields[gi.get(d)].map((y, j) => at.get(d)[j] - y)) }, pcWin);   // ASW = swap − govt
      render();
    }).catch((e) => { console.warn("ASW PCA unavailable", e); ASW_PCAS[key] = false; render(); });
  }
  return ASW_PCAS[key];
}

// The legs of `units` of a structure (units: DV01 per leg in the currency per bp; sign = long / short).
function invoiceLegs(struct, units, ix) {
  return struct.legs.flatMap(({ code, w }) => {
    const f = U.futs[code], side = Math.sign(w * units), qty = Math.abs(w * units);
    return [
      { type: "fut", id: code, side, qtyMode: "dv01", qty },
      { type: "irs", id: ix, start: U.contracts[code].delivery, maturity: f.ctd.maturity, side: -side, qtyMode: "dv01", qty },
    ];
  });
}

// Contracts of a currency in CTD maturity order; outrights and every spread between two of them.
function aswStructures(ccy) {
  const cs = (HEDGE_FUTS[ccy] ?? []).filter((c) => U.futs[c] && U.contracts[c]?.delivery).sort((a, b) => U.futs[a].t - U.futs[b].t);
  // Outright invoice spreads only (one contract each); the hedge mixes them to offset the PCs.
  return { cs, structs: cs.map((c) => ({ code: c, label: c, legs: [{ code: c, w: 1 }] })) };
}

// Default hedge: the outright invoice spreads one contract wider either side of the contracts held as futures
// (TY and UXY held: FV and US); at the ends of the curve, the nearest contracts not held.
function defaultPicks(cs, pos) {
  const held = cs.map((c, i) => (pos.some((p) => p.leg.type === "fut" && !p.leg.off && p.leg.id === c) ? i : -1)).filter((i) => i >= 0);
  if (!held.length) return cs.length > 2 ? [cs[1], cs[cs.length - 2]] : [];
  const free = cs.map((_, i) => i).filter((i) => !held.includes(i));
  const lo = Math.min(...held), hi = Math.max(...held);
  let a = free.filter((i) => i < lo).at(-1), b = free.find((i) => i > hi);
  if (a == null) a = free.filter((i) => i !== b).sort((x, y) => Math.abs(x - lo) - Math.abs(y - lo))[0];
  if (b == null) b = free.filter((i) => i !== a).sort((x, y) => Math.abs(x - hi) - Math.abs(y - hi))[0];
  if (a == null || b == null) return [];
  return [a, b].sort((p, q) => p - q).map((i) => cs[i]);
}


function renderAswHedge(pos, B) {
  // ASW must be one of the two curves: Govt + IRS implies it, so the risk is taken on Govt + ASW there.
  const BA = B.implied === "asw" ? BASES[0] : B;
  const KRB = bucketing("kr");
  const risk = riskOf(pos, BA, KRB);
  const ccys = [...new Set(Object.values(risk.asw).map((r) => r.ccy))].filter((c) => ASW_MARKET[c] && risk.asw[ASW_MARKET[c]]?.kr.some((x) => Math.abs(x) >= 1));
  if (!ccys.length) { aswBox.replaceChildren(el("p", { class: "muted" }, "No UST or Bund ASW risk to hedge.")); return; }
  if (!ccys.includes(aswHedge.ccy)) aswHedge.ccy = ccys[0];
  const ccy = aswHedge.ccy, mkt = ASW_MARKET[ccy];
  const ix = hedge.index[ccy] ?? HEDGE_INDEX[ccy][0];
  const zero = () => KR.map(() => 0);
  const R = risk.asw[mkt]?.kr ?? zero();
  const { cs, structs } = aswStructures(ccy);
  // Saved picks from when spreads were offered (e.g. "FV-US") are dropped; none left → the default.
  const saved = aswHedge.picks[ccy]?.filter((c) => structs.some((s) => s.code === c));
  const picked = new Set(saved && (saved.length || !aswHedge.picks[ccy].length) ? saved : defaultPicks(cs, pos));
  const togglePick = (code) => { picked.has(code) ? picked.delete(code) : picked.add(code); aswHedge.picks[ccy] = [...picked]; keepPicks(); render(); };

  const P = aswPca(mkt);
  if (!P) { aswBox.replaceChildren(el("p", { class: "muted" }, P === false ? "The ASW PCA could not be loaded." : "Loading the ASW PCA…")); return; }
  const K = aswHedge.k;
  // Exposure to each factor: ΔV for +1 unit of factor k (the tenor that moves most moves 1bp) = Σ key-rate ΔV ×
  // loading at that key rate. The PCA tenors are the key rates, so this is exact.
  const factorsOf = (kr) => [0, 1, 2].map((k) => kr.reduce((a, x, j) => a + x * P.at(k, KR[j]), 0));
  const F = factorsOf(R);
  const vol = P.volDay;                       // 1-day 1 sd of each factor, in units
  const sigma = (f) => Math.sqrt(f.reduce((a, x, k) => a + (x * vol[k]) ** 2, 0));

  // Factor exposure per unit of DV01 per leg, from the legs at 1mm DV01 (lot rounding does not distort it).
  const SCALE = 1e6;
  const expo = (st) => {
    const kr = riskOf(invoiceLegs(st, SCALE, ix).map((leg) => ({ leg, now: legNow(U, leg) })), BA, KRB).asw[mkt]?.kr ?? zero();
    return factorsOf(kr).map((x) => x / SCALE);
  };
  const cands = structs.filter((s) => picked.has(s.code)).map((s) => ({ ...s, f: expo(s) }));
  // Sizes n minimising the sum of the absolute 1-day vols of the factors hedged: Σ_{k<K} vol_k |F_k + Σ_i n_i f_ik|
  // (ΔV per unit of factor k × its 1-day 1 sd, in money). A least-absolute fit has a best solution where some factors are offset exactly, so
  // every set of factors to zero is tried (the smallest sizes that do it), with no hedge as well; the lowest absolute
  // total wins, and among equals the smallest sizes.
  let n = cands.map(() => 0);
  if (cands.length) {
    const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
    const total = (sz) => F.slice(0, K).reduce((a, x, k) => a + vol[k] * Math.abs(x + cands.reduce((b, c, i) => b + sz[i] * c.f[k], 0)), 0);
    const size2 = (sz) => sz.reduce((a, x) => a + x * x, 0);
    let best = { n, abs: total(n), sz: 0 };
    const subsets = [];
    for (let mask = 1; mask < 1 << K; mask++) subsets.push([0, 1, 2].filter((k) => k < K && mask & (1 << k)));
    for (const S of subsets) {
      if (S.length > cands.length) continue;
      // Smallest sizes with Σ_i n_i f_ik = −F_k for k in S: n = Gᵀ y, (G Gᵀ) y = −F_S, G = the picks' exposures to S.
      const rows = S.map((k) => cands.map((c) => c.f[k]));
      const eps = 1e-12 * Math.max(...rows.map((r) => dot(r, r)), 1e-30);
      const y = gauss(rows.map((ri, a) => rows.map((rj, b) => dot(ri, rj) + (a === b ? eps : 0))), S.map((k) => -F[k]));
      const sz = cands.map((_, i) => rows.reduce((a, r, t) => a + r[i] * y[t], 0));
      if (sz.some((x) => !isFinite(x))) continue;
      const abs = total(sz);
      if (abs < best.abs - 1e-6 * (best.abs + 1) || (Math.abs(abs - best.abs) <= 1e-6 * (best.abs + 1) && size2(sz) < best.sz)) best = { n: sz, abs, sz: size2(sz) };
    }
    n = best.n;
  }
  const used = cands.map((c, i) => ({ ...c, n: Math.round(n[i] / 1e3) * 1e3 })).filter((c) => c.n);   // DV01 per leg, to 1k
  const legs = used.flatMap((c) => invoiceLegs(c, c.n, ix));
  const after = riskOf([...pos, ...legs.map((leg) => ({ leg, now: legNow(U, leg) }))], BA, KRB);
  const left = after.asw[mkt]?.kr ?? zero();
  const FL = factorsOf(left);
  const ratesNow = ratesVector(risk, ccy, KR.length), ratesAfter = ratesVector(after, ccy, KR.length);
  const tot = (v) => v.reduce((a, x) => a + x, 0);

  const chips = (filter, title) => el("div", { class: "row", style: { gap: "4px", flexWrap: "wrap" } },
    el("span", { class: "muted small", style: { minWidth: "5em" } }, title),
    ...structs.filter(filter).map((s) => el("button", { class: picked.has(s.code) ? "btn on" : "btn", "aria-pressed": String(picked.has(s.code)),
      title: `${s.code} invoice spread: futures against a swap from delivery to the CTD's maturity`,
      onclick: () => togglePick(s.code) }, s.label)));
  const controls = el("div", { class: "stack", style: { gap: "4px", marginBottom: "8px" } },
    el("div", { class: "row", style: { gap: "12px", flexWrap: "wrap" } },
      ccys.length > 1 ? segmented(ccys.map((c) => ({ code: c, label: c })), ccy, (c) => { aswHedge.ccy = c; render(); }) : el("span", { class: "amber" }, ccy),
      el("span", { class: "muted small" }, `${MARKETS.find((m) => m.code === mkt)?.label ?? mkt} ASW · swaps ${ix}`),
      el("span", { class: "row", style: { gap: "4px" } }, el("span", { class: "muted small" }, "Hedge"),
        segmented([{ code: "1", label: "PC1" }, { code: "2", label: "PC1–2" }, { code: "3", label: "PC1–3" }], String(K), (v) => { aswHedge.k = +v; keep("blotAswK", v); render(); })),
      el("span", { class: "row", style: { gap: "4px" } }, el("span", { class: "muted small" }, "PCA window"),
        segmented(WINDOWS.map((w) => ({ code: w.code, label: w.label })), pcWin, (v) => { pcWin = v; setPcaWindow(v); render(); })),
      el("button", { class: "btn", title: "Back to the default: the invoice spreads one contract wider either side of the contracts held", onclick: () => { delete aswHedge.picks[ccy]; keepPicks(); render(); } }, "Reset")),
    chips(() => true, "Invoice spreads"));

  const legText = (c) => c.legs.map(({ code, w }) => `${w * c.n > 0 ? "buy" : "sell"} ${code} · ${w * c.n > 0 ? "pay" : "rec."}`).join(", ");
  const yrs = (code) => U.futs[code].t.toFixed(1);
  const table = el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Invoice spread", "Side", "DV01 per leg", "Legs", "CTD years"].map((h, i) => el("th", { class: i === 2 ? "" : "l" }, h)))),
    el("tbody", {}, used.length ? used.map((c) => el("tr", {},
      el("td", { class: "l" }, c.label), el("td", { class: `l ${c.n > 0 ? "pos" : "neg"}` }, c.n > 0 ? "Long" : "Short"),
      el("td", {}, fmt.ccy(ccy, Math.abs(c.n))), el("td", { class: "l small" }, legText(c)),
      el("td", { class: "l small" }, c.legs.map(({ code }) => `${code} ${yrs(code)}`).join(" · "))))
      : el("tr", {}, el("td", { class: "l muted", colspan: 5 }, cands.length ? "Nothing to hedge at this size with these." : "Switch on at least one invoice spread above.")))));
  const val = (v, bold) => el("td", { class: Math.abs(v) < 0.5 ? "" : v > 0 ? "pos" : "neg", style: bold ? { fontWeight: "600" } : null }, Math.abs(v) < 0.5 ? "·" : fmt.ccy(ccy, v));
  const line = (label, now, aft, { bold = false, title = null } = {}) => el("tr", bold ? { style: { borderTop: "1px solid #3a3a3a" } } : {},
    el("td", { class: "l", title }, bold ? el("b", {}, label) : label), val(now, bold), val(aft - now, bold), val(aft, bold));
  const section = (t) => el("tr", {}, el("td", { class: "l amber", colspan: 4, style: { paddingTop: "8px" } }, t));
  const riskTable = el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["", "Current", "Hedge", "Remaining"].map((h, i) => el("th", { class: i ? "" : "l" }, h)))),
    el("tbody", {},
      section(`ASW PCA (${ASW_CURVES[mkt][2]}, ${P.from} to ${P.to}): ΔV for +1 unit of each factor`),
      PC_NAMES.map((name, k) => {
        const r = line(`${name}${k < K ? "" : " (not hedged)"}`, F[k], FL[k], { title: `${(P.explained[k] * 100).toFixed(0)}% of the variance; 1-day 1σ ${vol[k].toFixed(2)} units` });
        r.children[0].append(el("span", { class: "muted small" }, ` ${(P.explained[k] * 100).toFixed(0)}% · σ ${vol[k].toFixed(2)} · 1-day vol ${fmt.ccy(ccy, Math.abs(F[k] * vol[k]))} → ${fmt.ccy(ccy, Math.abs(FL[k] * vol[k]))}`));
        return r;
      }),
      (() => { const absVol = (f) => f.slice(0, K).reduce((a, x, k) => a + Math.abs(x * vol[k]), 0);
        const r = line(`Σ |1-day vol| of ${K === 1 ? "PC1" : `PC1–${K}`}`, absVol(F), absVol(FL), { bold: true, title: "Each factor hedged: |ΔV per unit × its 1-day 1σ|, summed. What the hedge minimises" });
        r.children[2].replaceChildren(""); return r; })(),
      (() => { const r = line("1-day 1σ (PC1–3)", sigma(F), sigma(FL)); r.children[2].replaceChildren(""); return r; })(),
      section("ASW by key rate: what the three factors do not explain"),
      KR.map((k, i) => line(`${k}Y`, R[i], left[i])),
      section("Rates: ΔV for +1bp parallel"),
      line("Rates +1bp", tot(ratesNow), tot(ratesAfter)))));
  const add = el("button", { class: "btn", disabled: legs.length ? null : true, onclick: () => {
    const trade = uniqueTrade(`ASW hedge ${ccy} (${used.map((c) => c.label).join(", ")})`);
    book.push(...legs.map((l) => ({ ...l, trade })));
    render();
  } }, "Add hedge to portfolio");
  aswBox.replaceChildren(controls,
    el("div", { class: "grid cols-2", style: { alignItems: "start" } },
      el("div", {}, el("h2", {}, "Suggested invoice spreads"), table, el("div", { class: "row", style: { marginTop: "6px" } }, add)),
      el("div", {}, el("h2", {}, "ASW risk: current, hedge, remaining"), riskTable)),
    footnotes(
      `ASW curve: ${ASW_CURVES[mkt][2]} at each key tenor, daily (the PCA page's fitted government curve and DTCC par swap VWAPs); PCA of its daily changes over the window chosen (shared with the PCA page). One unit of a factor moves the tenor that moves most by 1bp.`,
      `Sizes: the smallest sum of the absolute 1-day vols of the factors hedged (${K === 1 ? "PC1" : `PC1–${K}`}), Σ |ΔV per unit × the factor's 1-day 1σ|; every set of factors to offset exactly is tried and the lowest sum kept, among equals the smallest sizes. Exact with as many invoice spreads as factors. Rounded to 1k DV01 per leg.`,
      `ASW on ${BA.label}${BA !== B ? " (Govt + IRS implies ASW, so it is measured on Govt + ASW here)" : ""}. Key-rate rows: the risk left by maturity, what a move outside the three factors would hit. Futures are rounded to whole lots when added (a small rate risk is left); the hedge adds futures gross basis risk.`));
}

// One table, maturities down the side: a column per curve, grouped into government yield, swap and ASW, then
// per currency the sum across every curve (all of them +1bp at that maturity).
function curveTable(groups, B, BK) {
  const cols = groups.flatMap((g) => g.keys.map((k, j) => ({ aswKey: g.id === "asw" ? k : null, group: g.label, groupImplied: g.implied, groupNote: g.groupNote, first: j === 0, label: g.name(k), colNote: g.note?.(k), ccy: g.ccy(k),
    rate: g.id !== "asw", implied: g.implied && !(g.live?.(k)), kr: g.store[k]?.kr ?? BK.labels.map(() => 0) })));
  const ccys = [...new Set(cols.map((c) => c.ccy))];
  const all = ccys.map((c, j) => ({ group: "Total", groupNote: 3, first: j === 0, label: "Rates", ccy: c, total: true,
    kr: BK.labels.map((_, k) => cols.filter((x) => x.ccy === c && x.rate).reduce((a, x) => a + x.kr[k], 0)) }));
  const shown = [...cols, ...all];
  const scale = Math.max(1, ...cols.flatMap((c) => c.kr.map(Math.abs)));
  const sep = (c) => (c.first ? { borderLeft: "1px solid #3a3a3a" } : null);
  const cell = (v, c, bold) => {
    if (c.implied) return el("td", { class: "muted", style: { ...sep(c), background: "#0d0d0d" } }, "–");
    const td = el("td", { class: Math.abs(v) < 0.5 ? "" : v > 0 ? "pos" : "neg", style: sep(c) }, Math.abs(v) < 0.5 ? "·" : bold ? el("b", {}, fmt.int(v)) : fmt.int(v));
    const bg = !c.total && heat(v, scale);
    if (bg) td.style.background = bg;
    return td;
  };
  const spans = [];
  for (const c of shown) { const last = spans[spans.length - 1]; if (last?.label === c.group) last.n++; else spans.push({ label: c.group, n: 1, implied: c.groupImplied, note: c.groupNote }); }
  const sup = (n) => (n ? el("sup", { class: "muted" }, String(n)) : null);
  const table = el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {},
      el("tr", {}, el("th", { class: "l" }, ""), spans.map((g) => el("th", { colspan: g.n, class: "th-group", style: { borderLeft: "1px solid #3a3a3a", ...(g.implied ? { color: "#6a6a6a" } : {}) } },
        g.label, sup(g.note), g.implied ? sup(4) : null))),
      el("tr", {}, el("th", { class: "l" }, BK.code === "ctd" ? "CTD anchor" : BK.code === "pc" ? "Factor" : "Maturity"), shown.map((c) => el("th", { style: { ...sep(c), ...(c.implied ? { color: "#6a6a6a" } : {}) } }, c.label, sup(c.colNote), el("div", { class: "unit" }, c.ccy))))),
    el("tbody", {},
      BK.labels.map((m, k) => el("tr", {}, el("td", { class: "l", title: BK.titles?.[k] ?? null, style: { whiteSpace: "nowrap" } }, m), shown.map((c) => cell(c.kr[k], c, c.total)))),
      BK.code === "pc"
        // Factors are uncorrelated: the 1-day 1 sd P&L is the root sum of squares of exposure × factor vol. Rates only
        // (ASW curves do not move with the government factors' vol).
        ? el("tr", { style: { borderTop: "1px solid #3a3a3a" } }, el("td", { class: "l", title: "One standard deviation of the 1-day P&L from the three factors" }, el("b", {}, "1-day 1σ")),
          shown.map((c) => {
            const aP = c.aswKey ? aswPca(c.aswKey) : null;      // ASW columns: the ASW curve's factor vols
            if (c.implied || !(c.rate || c.total || aP)) return el("td", { class: "muted", style: sep(c) }, "–");
            const vols = aP ? aP.volDay : BK.volDay(c.ccy);
            const v = Math.sqrt(c.kr.reduce((a, x, k) => a + (x * vols[k]) ** 2, 0));
            return el("td", { style: sep(c) }, v < 0.5 ? "·" : el("b", {}, fmt.ccy(c.ccy, v)));
          }))
        : el("tr", { style: { borderTop: "1px solid #3a3a3a" } }, el("td", { class: "l" }, el("b", {}, "Total")),
          shown.map((c) => cell(c.kr.reduce((a, b) => a + b, 0), c, true))))));
  const notes = [
    "Euribor: 6M Euribor IRS, projected on the 6M Euribor curve and discounted on €STR. SOFR, €STR and SONIA are overnight-index swaps.",
    "ASW: IRS rate − bond yield at the same maturity (+1bp = swaps up or bonds richer); UST against SOFR, Bund, OAT and BTP against 6M Euribor. Bond ASW levels shown elsewhere on the site are quoted the other way (yield − IRS, positive = cheap).",
    "Total: every government and IRS curve +1bp at that maturity together, spreads unchanged, summed per currency. The same in every risk basis.",
    `Grey: implied in the ${B.label} basis (${B.note}), so it carries no risk of its own.`
      + (B.code === "GA" ? " SONIA has no government curve here and keeps its IRS risk." : ""),
    ...(BK.code === "pc" ? [`PC factors: ΔV for +1 unit of each principal component, one unit moving the tenor that moves most by 1bp. A position at maturity t `
      + `has exposure DV01 × loading(t) to each factor. ${pcSrc === "irs" ? "IRS" : "Bond"} curves, ${WINDOWS.find((w) => w.code === pcWin)?.label} window: `
      + ["$", "€", "£"].map((c) => `${c} on the ${pcLabel(pcMarket(c))} PCA (daily vol ${pcaOf(c).volDay.map((v) => v.toFixed(1)).join(" / ")}bp)`).join(", ")
      + (pcSrc === "irs" ? "; bonds are moved by the same swap-curve shapes. " : (" (no gilt curve here); swaps are moved by the same government-curve shapes. "))
      + "ASW columns are on the ASW curve's own PCA (swap − government curve at each tenor, daily: SOFR − UST, 6M Euribor − Bund, OAT and BTP, same window), as in the ASW hedge below. "
      + "1-day 1σ: √Σ (exposure × the factor's daily vol)², the factors being uncorrelated; ASW columns with the ASW factors' vols."] : []),
    ...(BK.code === "ctd" ? ["CTD anchors: each position's risk is split between the two futures CTDs either side of its maturity (all to the nearest "
      + "beyond the ends), so each row is the risk that contract hedges. USD and GBP use the Treasury contracts' CTDs (TU, FV, TY, UXY, US, WN), "
      + "EUR the German ones (DU, OE, RX, UB). Hover a row for the CTDs and their maturities."] : []),
  ];
  return el("div", {}, table, el("ol", { class: "footnotes" }, notes.map((n) => el("li", {}, n))));
}

function importTest() {
  let trades;
  try { trades = JSON.parse(localStorage.getItem("testTrades") ?? "[]"); } catch { trades = []; }
  if (!trades.length) { alert("No trades saved on TEST in this browser."); return; }
  const legs = trades.flatMap((t) => { const trade = uniqueTrade(t.name); return t.legs.map(({ repo, haircut, repoSpread, ...leg }) => ({ ...leg, trade })); });
  book.push(...legs);
  render();
}

// Header row of a trade: its name (editable), net DV01 and value per currency, and trade-level actions.
function tradeRow(name, pos) {
  const legs = pos.filter((p) => p.leg.trade === name);
  const net = {};
  for (const { leg, now } of legs) if (now && !leg.off) { const c = (net[now.ccy] ??= { dv: 0, mv: 0 }); c.dv += now.dv01; c.mv += now.mv ?? 0; }
  const ccys = Object.keys(net);
  const on = legs.filter((p) => !p.leg.off).length;
  const inc = el("input", { type: "checkbox", checked: on > 0 || null, title: on ? "Untick to leave the whole trade out of the risk" : "Tick to include the whole trade" });
  inc.indeterminate = on > 0 && on < legs.length;
  inc.addEventListener("change", () => { book.forEach((l) => { if (l.trade === name) { if (inc.checked) delete l.off; else l.off = true; } }); render(); });
  const nameIn = el("input", { type: "text", value: name, style: { minWidth: "22em", fontWeight: "600" }, title: "Trade name" });
  nameIn.addEventListener("change", () => { const n = nameIn.value.trim() || name; const t = n === name ? name : uniqueTrade(n); book.forEach((l) => { if (l.trade === name) l.trade = t; }); render(); });
  return el("tr", { class: "trade-row", style: { background: "rgba(255, 170, 0, 0.06)", borderTop: "1px solid #3a3a3a", ...(on ? {} : { opacity: 0.45 }) } },
    el("td", { class: "l" }, inc),
    el("td", { class: "l", colspan: 11 }, el("span", { class: "row", style: { gap: "8px" } }, nameIn,
      el("span", { class: "muted small" }, `${legs.length} leg${legs.length === 1 ? "" : "s"}${on < legs.length ? ` · ${on} in the risk` : ""} · net`))),
    el("td", {}, ccys.map((c, k) => el("div", { class: net[c].dv >= 0 ? "pos" : "neg" }, fmt.ccy(c, net[c].dv)))),
    el("td", {}, ccys.map((c) => el("div", {}, net[c].mv ? fmt.ccy(c, net[c].mv) : "–"))),
    el("td", { style: { whiteSpace: "nowrap" } },
      el("button", { class: "btn", title: "Add a position to this trade", onclick: () => { const last = legs.at(-1).leg; book.splice(book.lastIndexOf(last) + 1, 0, { ...defaultLeg(last.type === "fut" ? "bond" : last.type, last.market ?? "UST"), trade: name }); render(); } }, "+"),
      el("button", { class: "btn", title: "Unbundle: keep the legs as single positions", onclick: () => { book.forEach((l) => { if (l.trade === name) delete l.trade; }); render(); } }, "⇢"),
      el("button", { class: "btn", title: "Remove the whole trade", onclick: () => { book = book.filter((l) => l.trade !== name); render(); } }, "×")));
}

function tileEl(k, v, n) {
  return el("div", { class: "tile" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v), el("div", { class: "n" }, n));
}

function methodNote() {
  return el("details", { class: "method panel" }, el("summary", {}, "Method"), el("ul", { class: "small" },
    el("li", {}, "Each cell is the change in portfolio value if that one point rises 1bp and every other point, spread and basis stays where it is. "
      + "Points are key rates: a position at maturity t is split between the two nearest points (1, 2, 3, 5, 7, 10, 15, 20, 30Y) linearly, so the row sums to its DV01."),
    el("li", {}, "ASW ≈ government yield − swap rate at the same maturity, so only two of the three curves are independent. The risk basis picks two; "
      + "the third is implied and carries no risk of its own. Every position is split into a bond yield (bonds, a future's CTD, the bond in an ASW "
      + "package) and a swap rate (IRS, the swap in an ASW package) and mapped the same way, so a bond plus a separate swap shows the same risk as the "
      + "equivalent ASW package."),
    el("li", {}, "Govt + ASW: an IRS rate = the government yield (UST for USD, Bund for EUR) + that market's ASW; SONIA has no government curve "
      + "here and keeps its IRS risk. IRS + ASW: a bond yield = the IRS rate of its ASW index (SOFR for UST, 6M Euribor for EUR) − its ASW. "
      + "Govt + IRS: bond yields on the government curve, IRS on the IRS curve. €STR IRS use the 6M Euribor ASW (the €STR/6M basis is ignored)."),
    el("li", {}, "Rates +1bp: government and IRS curves up together with spreads unchanged. It is the same whichever basis is chosen. "
      + "Futures: the CTD's yield (futures DV01 = CTD DV01 / CF) plus the gross basis: futures = (CTD price − gross basis) / CF, so +1 tick of basis "
      + "lowers the futures by tick / CF."),
    el("li", {}, "Ticks: 1/32 for Treasury futures, 0.01 for Eurex. DV01s from today's closes; swap rates from the Eurex Clearing curves of the latest close."),
    el("li", {}, "Rows are not added across currencies; totals are per currency."),
    el("li", {}, "PC factors: the risk on the first three principal components (level, slope, curvature) of daily changes in one curve per currency over the chosen window (PCA page): "
      + "bond curves (UST; Bund, OAT or BTP; GBP on UST) or IRS curves (SOFR; €STR or 6M Euribor; SONIA, from DTCC par swap VWAPs). "
      + "Each factor's loading is linear between the key-rate tenors, so a position's factor exposure is its key-rate risk weighted by the loadings. "
      + "One unit of a factor moves the tenor that moves most by 1bp. The factors are uncorrelated over the window, so the 1-day 1σ P&L is the root sum of squares of exposure × daily factor vol. "
      + "The hedge uses three instruments for three factors; whatever key-rate risk is left is not explained by the factors.")));
}
