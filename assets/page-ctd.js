import { $, COLORS, dataTable, el, fmt, footnotes, frame, hashParam, loadJSON, MARKETS, plot, segmented, setHash, showError, signClass } from "./common.js";
import { Phi, couponsBetween, linear, parseDate, phi, pricer, repoAt, yearsBetween } from "./bond.js";
import { curveEditor } from "./curve-editor.js";
import { FUTURES_BY_MARKET, anchorMarket, basisUnit, ctdIndex, curveDynamics, deliveryOptions, evaluate, marketFutures, oaDV01, prepare, sweep, yieldForRatio } from "./futures.js";
import { PC_NAMES, PC_SHORT, WINDOWS, loadPCA, pcaWindow, setPcaWindow } from "./pca.js";

// The generic yield each contract's probability analysis is anchored to (fitted-curve point, years): every
// deliverable moves by its beta to it.
const ANCHOR = { TU: 2, FV: 5, TY: 10, UXY: 10, US: 30, WN: 30, DU: 2, OE: 5, RX: 10, UB: 30, OAT: 10, BTS: 2, IK: 10 };
const BETA_DAYS = 63;   // 3 months of daily changes

frame("CTD");
const app = $("#app");

try {
  const [futures, ...list] = await Promise.all([loadJSON("data/futures.json"), ...MARKETS.map((m) => loadJSON(`data/markets/${m.code}.json`))]);
  // Bond curves anchored to the futures and EFP gross basis (closing yields kept as closeYield).
  start(futures.contracts, Object.fromEntries(MARKETS.map((m, i) => [m.code, anchorMarket(list[i], futures.contracts)])), futures.delivering ?? {});
} catch (err) {
  showError(app, err);
}

// UST futures prices in points and 32nds (e.g. 112-16+), Eurex in decimals.
function priceText(market, x) {
  if (x == null || !isFinite(x)) return "–";
  if (market !== "UST") return x.toFixed(3);
  const whole = Math.floor(x);
  const ticks = (x - whole) * 32;
  const t = Math.floor(ticks);
  const rem = ticks - t;
  const frac = rem < 0.125 ? "" : rem < 0.375 ? "¼" : rem < 0.625 ? "+" : rem < 0.875 ? "¾" : "";
  return `${whole}-${String(rem >= 0.875 ? t + 1 : t).padStart(2, "0")}${frac}`;
}


// Each bond's beta to the generic yield: regression of its daily yield changes on the fitted curve's change at
// the anchor point over the last 3 months (data/gp/<market>.json), clipped to 0.3-2.
function anchorBetas(gp, tA) {
  const g = gp.fit?.[String(tA)];
  if (!g) return {};
  const gAt = new Map(gp.fitDates.map((d, i) => [d, g[i]]));
  const out = {};
  for (const [id, ys] of Object.entries(gp.yield)) {
    const pairs = [];
    for (let i = 1; i < gp.dates.length; i++) {
      const y0 = ys[i - 1], y1 = ys[i], g0 = gAt.get(gp.dates[i - 1]), g1 = gAt.get(gp.dates[i]);
      if (y0 != null && y1 != null && g0 != null && g1 != null) pairs.push([g1 - g0, y1 - y0]);
    }
    const p = pairs.slice(-BETA_DAYS);
    if (p.length < 20) continue;
    const mx = p.reduce((a, [x]) => a + x, 0) / p.length, my = p.reduce((a, [, y]) => a + y, 0) / p.length;
    const vx = p.reduce((a, [x]) => a + (x - mx) ** 2, 0);
    if (!vx) continue;
    const b = p.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0) / vx;
    out[id] = Math.min(2, Math.max(0.3, b));
  }
  return out;
}

function start(contracts, markets, delivering) {
  const codes = MARKETS.map((m) => m.code);
  const gpCache = {};       // market -> data/gp history (loaded on first use)
  const betaCache = {};     // market|anchor -> {bond id: beta}
  const anchorT = () => ANCHOR[ccode] ?? 10;
  function betasNow(then) {
    const m = mcode, tA = anchorT(), key = `${m}|${tA}`;
    if (betaCache[key]) return betaCache[key];
    (gpCache[m] ??= loadJSON(`data/gp/${m}.json`)).then((gp) => {
      if (!betaCache[key]) { betaCache[key] = anchorBetas(gp, tA); then?.(); }
    }).catch((e) => { console.warn("betas unavailable", e); betaCache[key] = {}; });
    return null;
  }
  let mcode = hashParam("m", "UST", codes);
  let ccode = hashParam("c", null, FUTURES_BY_MARKET[mcode]) ?? defaultContract(mcode);
  // Expiry: the front contract, or (UST, from first intention day to last delivery) the one in its delivery month.
  let xp = hashParam("x", "front", ["front", "dlv"]);
  const inDelivery = () => xp === "dlv" && delivering[ccode] ? delivering[ccode] : null;
  const C = () => inDelivery() ?? contracts[ccode];
  const ckey = () => (inDelivery() ? `${ccode}|dlv` : ccode);   // key of per-contract user edits
  let afterHours = 20;         // % of a day's yield variance after the 2pm settlement (wildcard)
  // Scenario driver: the generic yield at the contract's anchor point (one factor, bonds by their beta), or the
  // market's principal components (up to three factors, bonds by their loadings at their maturity).
  let driver = hashParam("d", "gen", ["gen", "pc"]);
  // Chart units for yield moves: bp, or standard deviations of the driver's move to delivery (σ = move / its sd).
  let units = hashParam("u", "bp", ["bp", "sd"]);
  const inSd = () => units === "sd";
  let pcWin = pcaWindow();
  const pcas = {};             // market|window -> PCA (once loaded)
  const pcState = {};          // market -> {K, shift[k] bp, drift[k] bp/yr, vol[k] bp/yr, baseVol[k]}
  // The PCA in use, or null while it loads (the page then shows the generic driver and redraws when it arrives).
  function pcNow() {
    if (driver !== "pc") return null;
    const m = mcode, key = `${m}|${pcWin}`;
    if (pcas[key]) return pcas[key];
    if (pcas[key] === undefined) {
      pcas[key] = null;
      loadPCA(m, pcWin).then((P) => {
        pcas[key] = P;
        const vol = P.volYear.map((v) => Math.round(v));
        const st = pcState[m];
        pcState[m] = st ? { ...st, vol: st.vol.map((v, k) => (v === st.baseVol[k] ? vol[k] : v)), baseVol: vol }
          : { K: 3, shift: [0, 0, 0], drift: [0, 0, 0], vol, baseVol: vol };
        if (m === mcode && driver === "pc") { renderPC(); recompute(); }
      }).catch((e) => { console.warn("PCA unavailable", e); pcas[key] = false; if (m === mcode) renderPC(); });
    }
    return null;
  }
  const nodes = {};            // market -> generic curve points {t, base, y, drift, vol}
  const inputs = {};           // contract -> bond id -> {y (before curve shift), beta, cf}
  const ctdRepo = {};          // contract -> CTD repo overrides {sn, box, dlv} (% S/N, to boxing, to delivery; null = GC)
  const added = {};            // contract -> bonds added to the basket {id, name, coupon, maturity, cf, yield?, beta?, custom}
  for (const m of codes) nodes[m] = freshNodes(markets[m]);

  // The selected contract and its market with the user's added bonds included.
  function current() {
    const market = markets[mcode];
    const contract = C();
    const extra = added[ckey()] ?? [];
    return {
      contract: { ...contract, basket: [...contract.basket, ...extra.map(({ id, name, coupon, maturity, cf }) => ({ id, name, coupon, maturity, cf }))] },
      market: { ...market, bonds: [...market.bonds, ...extra.filter((b) => b.custom)] },
    };
  }

  // Conversion factor of a bond added by hand: CME formula for Treasuries, otherwise Eurex's price per 1 nominal
  // at the notional coupon (4% for the Buxl, 6% otherwise) on the delivery date.
  function conversionFactor(coupon, maturity) {
    const contract = C();
    const first = parseDate(contract.firstDelivery);
    if (mcode === "UST") return cmeConversionFactor(coupon, parseDate(maturity), first, ["TU", "FV"].includes(ccode) ? 1 : 3);
    const notional = ccode === "UB" ? 4 : 6;
    return Math.round(pricer(coupon, parseDate(maturity), parseDate(contract.delivery), markets[mcode].freq).price(notional) * 1e4) / 1e6;
  }

  function defaultContract(m) {
    return { UST: "TY", DE: "RX", FR: "OAT", IT: "IK" }[m];
  }
  function freshNodes(market) {
    return market.nodes.map((n) => ({ t: n.t, base: n.yield, y: n.yield, drift: 0, vol: n.vol, baseVol: n.vol }));
  }

  // ---- static layout
  const title = el("div", { class: "page-title" },
    el("h1", {}, "Bond Futures CTD"),
    el("span", { class: "muted" }, "cheapest-to-deliver probabilities, delivery option value and basis payoff at delivery"));
  const marketTabs = el("div");
  const contractTabs = el("div");
  const driverTabs = el("div", { class: "row" });
  const tiles = el("div", { class: "tiles" });
  const editorHost = el("div");
  const nodesHost = el("div");
  const spreadsHost = el("div", { class: "row small" });
  const payoff = el("div", { class: "plot" });
  const probs = el("div", { class: "plot", style: { minHeight: "0" } });
  const ctdMapHost = el("div");      // PC driver: CTD by PC1 and PC2 move
  const switchesHost = el("div", { class: "note" });
  const basketHost = el("div");
  const basketNote = el("div");
  const anchorHost = el("div");
  const repoEditorHost = el("div");
  const repoControls = el("div", { class: "row", style: { marginTop: "6px" } });
  const addHost = el("div", { class: "stack", style: { marginTop: "8px" } });
  const basisCtl = el("div", { class: "row", style: { margin: "4px 0 8px" } });
  const basisLevel = el("div", { class: "plot" });   // basis P&L vs a parallel move in the generic yield
  const basisCurve = el("div", { class: "plot" });   // basis P&L vs a steepening of the deliverables' curve
  const basisNote = el("div", { class: "note" });
  const basisSel = { id: null, side: "long", view: "value" };   // bond (null = CTD) and side of the basis position
  const sweepProb = el("div", { class: "plot" });
  const sweepDV01 = el("div", { class: "plot" });
  const sweepNote = el("div");
  const repoNotes = el("div");
  const pcHost = el("div");          // PC driver inputs
  const curvePanel = el("section", { class: "panel" },
    el("div", { class: "row", style: { justifyContent: "space-between" } },
      el("h2", {}, "Input: generic curve"),
      el("button", { class: "btn", onclick: () => { nodes[mcode] = freshNodes(markets[mcode]); refreshCurve(); } }, "Reset curve")),
    editorHost, nodesHost, spreadsHost);
  const pcPanel = el("section", { class: "panel" }, pcHost);
  const deliveryHost = el("section", { class: "panel", style: { marginTop: "10px" } });
  // Results first; the input graphs (repo to delivery, generic curve or PC factors) at the bottom.
  app.append(
    title,
    el("div", { class: "row", style: { marginBottom: "8px" } }, marketTabs, contractTabs, driverTabs),
    tiles,
    el("section", { class: "panel", style: { marginTop: "10px" } },
      el("h2", {}, "CTD yield at delivery: distribution by CTD"),
      el("div", { class: "grid cols-2", style: { alignItems: "start" } },
        el("div", {}, payoff, switchesHost),
        el("div", {}, el("h2", {}, "CTD probability"), probs)), ctdMapHost),
    deliveryHost,
    el("section", { class: "panel", style: { marginTop: "10px" } },
      el("h2", {}, "Basis payoff at delivery"), basisCtl,
      el("div", { class: "grid cols-2" }, basisLevel, basisCurve), basisNote),
    el("section", { class: "panel", style: { marginTop: "10px" } },
      el("h2", {}, "Sensitivity to today's yield level"),
      el("div", { class: "grid cols-2" }, sweepProb, sweepDV01), sweepNote),
    el("section", { class: "panel", style: { marginTop: "10px" } },
      el("div", { class: "row", style: { justifyContent: "space-between" } },
        el("h2", {}, "Deliverable basket"),
        el("button", { class: "btn", onclick: () => { inputs[ckey()] = {}; added[ckey()] = []; renderAddForm(); recompute(); } }, "Reset bonds")),
      basketHost, addHost, basketNote, anchorHost),
    el("div", { class: "grid cols-2", style: { marginTop: "10px", alignItems: "start" } },
      el("section", { class: "panel" },
        el("h2", {}, "Input: CTD repo to delivery"),
        repoEditorHost, repoControls,
        repoNotes),
      curvePanel, pcPanel),
    methodNote());

  const editor = curveEditor({
    xTitle: "Maturity (years)", yTitle: "Yield (%)", yDigits: 3, step: 0.001,
    onChange: (pts, i) => { nodes[mcode][i].y = pts[i].y; renderNodes(); recompute(); },
  });
  editorHost.append(editor.node);

  // ---- nodes table and spreads
  const nodeTable = dataTable([
    { key: "t", label: "Point", fmt: (n) => `${n.t}Y`, left: true },
    { key: "y", label: "Yield", unit: "%", edit: { get: (n) => n.y.toFixed(3), set: (n, v) => { n.y = clampYield(v, n.y); refreshCurve(); }, changed: (n) => Math.abs(n.y - n.base) > 1e-9 } },
    { key: "d", label: "Shift", unit: "bp", fmt: (n) => fmt.s((n.y - n.base) * 100, 1), cls: (n) => (n.y > n.base ? "neg" : n.y < n.base ? "pos" : "") },
    { key: "drift", label: "Drift", unit: "bp/yr", edit: { get: (n) => n.drift, set: (n, v) => { n.drift = +v || 0; recompute(); renderNodes(); }, changed: (n) => n.drift !== 0 } },
    { key: "vol", label: "Vol", unit: "bp/yr", edit: { get: (n) => n.vol, set: (n, v) => { n.vol = Math.max(+v || 0, 0); recompute(); renderNodes(); }, changed: (n) => n.vol !== n.baseVol } },
  ]);
  nodeTable.node.classList.remove("tall");
  nodesHost.append(nodeTable.node);

  function renderNodes() {
    nodeTable.update(nodes[mcode]);
    const ns = nodes[mcode];
    spreadsHost.replaceChildren(el("span", { class: "amber" }, "Curve spreads (bp):"),
      ...ns.slice(1).map((n, k) => {
        const a = ns[k];
        const input = el("input", { type: "number", step: "0.1", value: ((n.y - a.y) * 100).toFixed(1), "aria-label": `${a.t}s${n.t}s spread` });
        input.addEventListener("change", () => {
          // Move this point and every longer point, leaving the other spreads unchanged.
          const delta = (+input.value - (n.y - a.y) * 100) / 100;
          for (let j = k + 1; j < ns.length; j++) ns[j].y += delta;
          refreshCurve();
        });
        return el("label", {}, `${a.t}s${n.t}s `, input);
      }));
  }

  function refreshCurve() {
    renderNodes();
    editor.update(points(), background());
    recompute();
  }
  const points = () => nodes[mcode].map((n) => ({ x: n.t, y: n.y, label: `${n.t}Y` }));

  // ---- model inputs
  const shiftAt = () => {
    const ns = nodes[mcode];
    return linear(ns.map((n) => n.t), ns.map((n) => n.y - n.base));
  };
  const curve = () => curveDynamics(nodes[mcode]);
  // Today's shift at maturity t (% yield): the generic curve edits, or the PC factor shifts Σ loading × shift.
  function todayShift() {
    const P = pcNow();
    if (!P) return shiftAt();
    const st = pcState[mcode];
    return (t) => st.shift.slice(0, st.K).reduce((a, x, k) => a + P.at(k, t) * x, 0) / 100;
  }
  function options() {
    const { market, contract } = current();
    const settle = parseDate(market.settle);
    const shift = todayShift();
    const P = pcNow();
    const byId = new Map(market.bonds.map((b) => [b.id, b]));
    const ins = {};
    for (const d of contract.basket) {
      if (!byId.has(d.id)) continue;
      const { beta, ...rest } = inputs[ckey()]?.[d.id] ?? {};
      const o = P ? rest : { ...rest, beta };     // PC driver: each bond moves by its loadings, not its beta
      if (o.beta === undefined) delete o.beta;
      ins[d.id] = { ...o, y: (o.y ?? byId.get(d.id).yield) + shift(yearsBetween(settle, parseDate(d.maturity))) };
    }
    // Every deliverable moves with the generic yield at the contract's anchor point, by its beta to it; or with the
    // market's principal components, by its loadings.
    const st = P && pcState[mcode];
    const anchor = P ? { pc: { K: st.K, at: P.at, drift: st.drift, vol: st.vol } }
      : { anchorT: anchorT(), betas: betasNow(() => recompute()) ?? {} };
    // The CTD (cheapest at GC repo) is financed at its own term repo to delivery; every other bond at GC.
    const gc = prepare(contract, market, { inputs: ins, ...anchor });
    if (!gc.bonds.length) return { inputs: ins, ...anchor };
    const ctdId = gc.bonds[ctdIndex(gc)].id;
    return { inputs: ins, repoById: { [ctdId]: repoBox().rD }, ctdId, ...anchor };
  }

  // ---- CTD repo with boxing
  // Three term rates for the CTD: S/N, S/Box (to the boxing date, 5 business days before delivery) and S/Dlv (to
  // delivery); O/N, O/Box and O/Dlv for UST, which settles T+1. By default they sit on the GC repo curve; each can be dragged, and S/Dlv typed.
  // The CTD is financed at S/Dlv. The boxing premium is the forward rate between boxing and delivery minus that
  // forward on GC; typing a premium moves S/Box with S/Dlv held.
  // UST settles T+1, so its repo terms run from today (O/N, O/Box, O/Dlv); euro markets settle T+2 (S/N, S/Box, S/Dlv).
  function repoLabels() {
    const p = mcode === "UST" ? "O" : "S";
    return { sn: `${p}/N`, sbox: `${p}/Box`, sdlv: `${p}/Dlv` };
  }
  function repoBox() {
    const { market, contract } = current();
    const st = (ctdRepo[ckey()] ??= { sn: null, box: null, dlv: null });
    const settle = parseDate(market.settle);
    const delivery = parseDate(contract.delivery);
    let box = delivery;
    for (let n = 0; n < 5;) {
      box = new Date(box - 864e5);
      if (box.getUTCDay() % 6) n++;
    }
    const gc = market.repo.points;
    const tD = Math.max(yearsBetween(settle, delivery), 2 / 365);
    const tB = Math.min(Math.max(yearsBetween(settle, box), 1 / 365), tD - 1 / 365);
    const rB0 = repoAt(gc, tB), rD0 = repoAt(gc, tD);
    const rB = st.box ?? rB0, rD = st.dlv ?? rD0;
    const fwd = (b, d) => (d * tD - b * tB) / (tD - tB);
    const tN = gc[0].t, rN = st.sn ?? gc[0].rate;
    return { st, box, delivery, tN, rN, tB, tD, rB, rD, rB0, rD0, fwd: fwd(rB, rD), fwd0: fwd(rB0, rD0),
      premium: (fwd(rB, rD) - fwd(rB0, rD0)) * 100, ...repoLabels() };
  }
  // x in days from settlement (ticks follow the range: delivery is weeks to months away).
  const repoEditor = curveEditor({
    width: 720, height: 220, xTitle: "Days from settlement", yTitle: "Repo (%)", yDigits: 3, step: 0.005, xPad: 0.18,
    onChange: (pts, i) => {
      const b = repoBox();
      b.st[["sn", "box", "dlv"][i]] = pts[i].y;
      recompute({ draggingRepo: true });
    },
  });
  repoEditorHost.append(repoEditor.node);

  function renderRepoBox(model, ctdName, dragging = false) {
    const b = repoBox();
    repoNotes.replaceChildren(footnotes(
      `${b.sn}, ${b.sbox} and ${b.sdlv} start on the GC repo curve (proxy): drag them or type the CTD's term repo to delivery (special = GC − CTD repo).`
        + (mcode === "UST" ? " Treasuries settle T+1, so the terms run from today (overnight)." : " Euro markets settle T+2, so the terms run from spot."),
      `Boxing premium: the extra forward rate priced between boxing and delivery (red). Typing it moves ${b.sbox} with ${b.sdlv} held.`,
      `The CTD is financed at ${b.sdlv}; the other deliverables at GC. The Bond Monitor's net basis uses GC.`));
    const day = (d) => d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
    const days = (t) => t * 365.25;
    repoEditor.update(
      [{ x: days(b.tN), y: b.rN, label: b.sn }, { x: days(b.tB), y: b.rB, label: b.sbox, anchor: "end" },
        { x: days(b.tD), y: b.rD, label: b.sdlv, anchor: "end" }],
      [],
      { keepRange: dragging, extra: { lines: [{ x: days(b.tB), label: `Box ${day(b.box)}` }, { x: days(b.tD), label: `Dlv ${day(b.delivery)}` }],
        segments: [{ x0: days(b.tB), x1: days(b.tD), y: b.fwd }] } });
    const summary = () => [`${ctdName}: ${b.sn} ${b.rN.toFixed(3)}%, ${b.sbox} (${day(b.box)}) ${b.rB.toFixed(3)}%, ${b.sdlv} (${day(b.delivery)}) `,
      el("b", { class: "amber" }, `${b.rD.toFixed(3)}%`), ` (GC ${b.rD0.toFixed(3)}%, special ${fmt.s((b.rD0 - b.rD) * 100, 1)}bp); `
      + `forward boxing → delivery ${b.fwd.toFixed(3)}% vs ${b.fwd0.toFixed(3)}% on GC. Other deliverables: GC ${model.repo.toFixed(3)}%.`];
    if (dragging) {
      repoInputs.dlv.value = b.rD.toFixed(3);
      repoInputs.premium.value = b.premium.toFixed(1);
      repoInputs.summary.replaceChildren(...summary());
      return;
    }
    const dlv = el("input", { type: "number", step: "0.01", value: b.rD.toFixed(3), "aria-label": "CTD repo to delivery" });
    dlv.addEventListener("change", () => { b.st.dlv = +dlv.value; recompute(); });
    const premium = el("input", { type: "number", step: "1", value: b.premium.toFixed(1), "aria-label": "Boxing premium in bp" });
    premium.addEventListener("change", () => {
      // Hold delivery, solve the boxing rate for the requested forward between boxing and delivery.
      const target = b.fwd0 + (+premium.value || 0) / 100;
      b.st.box = (b.rD * b.tD - target * (b.tD - b.tB)) / b.tB;
      recompute();
    });
    repoInputs = { dlv, premium, summary: el("span", { class: "small" }, ...summary()) };
    repoControls.replaceChildren(
      el("label", {}, "CTD repo to delivery % ", dlv),
      el("label", {}, "Boxing premium bp ", premium),
      el("button", { class: "btn", onclick: () => { b.st.sn = b.st.box = b.st.dlv = null; recompute(); } }, "Reset to GC"),
      repoInputs.summary);
  }
  let repoInputs = null;
  function setInput(id, patch) {
    inputs[ckey()] ??= {};
    inputs[ckey()][id] = { ...inputs[ckey()][id], ...patch };
    recompute();
  }

  const background = () => {
    const { market, contract } = current();
    const ids = new Set(contract.basket.map((d) => d.id));
    const settle = parseDate(market.settle);
    return market.bonds.map((b) => ({
      x: yearsBetween(settle, parseDate(b.maturity)), y: b.yield, name: `${b.name}  ${b.yield.toFixed(3)}%`,
      color: ids.has(b.id) ? "#3ddc84" : "#2f5b8f",
    }));
  };

  // ---- recompute and render outputs
  let last = null;
  function recompute({ draggingRepo = false } = {}) {
    const { market, contract } = current();
    const unit = basisUnit(mcode);
    const opts = options();
    const model = prepare(contract, market, opts);
    if (!model.bonds.length) {
      tiles.replaceChildren(el("div", { class: "panel down" }, "No priced deliverables for this contract."));
      return;
    }
    const cv = curve();
    const res = evaluate(model, cv);
    const dv = oaDV01(contract, market, opts, cv);
    const i0 = ctdIndex(model);
    const ctd = model.bonds[i0];
    const mkt = marketFutures(contract, market);
    const fut = mkt?.price ?? res.fair;
    last = { model, res };
    const days = Math.round((model.delivery - model.settle) / 864e5);
    const richCheap = mkt ? (mkt.price - res.fair) * unit.mult : null;
    const ctdRate = model.bonds.find((b) => b.id === opts.ctdId)?.repo;
    tiles.replaceChildren(
      tile("Contract", `${ccode} ${contract.expiry}`, contract.name),
      tile("Delivery", contract.delivery, contract.lastTrading
        ? `last trading ${contract.lastTrading}; ${days} days from settlement ${market.settle}` : `${days} days from settlement ${market.settle}`),
      tile("Repo to delivery", ctdRate == null ? `${model.repo.toFixed(3)}%` : `CTD ${ctdRate.toFixed(3)}%`,
        `others GC ${model.repo.toFixed(3)}% (repo curve proxy)`),
      tile("Futures (market)", mkt ? priceText(mcode, mkt.price) : "n/a",
        mkt ? `EFP VWAP ${mkt.date}, ${fmt.int(mkt.lots)} lots` : mcode === "UST" ? "no free CME source" : `no EFPs on ${market.asOf}`),
      tile("Futures (fair)", priceText(mcode, res.fair), "E[min P/CF] at delivery"),
      tile("Market − fair", richCheap == null ? "–" : `${fmt.s(richCheap, 1)}${unit.label}`, richCheap == null ? "" : richCheap > 0 ? "futures rich" : "futures cheap"),
      tile("Curve anchor", market.anchor ? `${fmt.s(market.anchor.bondShift(ctd.id, ctd.t) * 100, 1)}bp at the CTD` : "none",
        market.anchor ? `futures + EFP basis VWAP, ${market.anchor.points.length} bonds; closing yields ${market.asOf}` : mcode === "UST" ? "no free CME futures prices: closing yields" : "no EFPs: closing yields"),
      tile("CTD today", ctd.name, `probability ${fmt.pct(res.prob[i0], 0)}`),
      tile("OA DV01", fmt.n(dv * 1000, 2), model.pc
        ? `per 100,000 notional, per 1bp of PC1; CTD loading × DV01 / CF ${fmt.n((ctd.beta * ctd.dv01 / ctd.cf) * 1000, 2)}`
        : `per 100,000 notional; CTD β × DV01 / CF ${fmt.n((ctd.beta * ctd.dv01 / ctd.cf) * 1000, 2)}`),
      ...(model.pc ? [tile("Driver", PC_SHORT.slice(0, model.pc.K).join(" + "), pcSummary())] : []),
    );
    renderRepoBox(model, model.bonds.find((b) => b.id === opts.ctdId)?.name ?? "CTD", draggingRepo);
    renderPayoff(model, res);
    renderCtdMap(model, res);
    renderBasis(model, res, fut, mkt, unit, market.currency, contract);
    renderBasket(model, res, fut, mkt, unit);
    renderDelivery(model, res, cv, contract, market, unit);
    clearTimeout(sweepTimer);
    sweepTimer = setTimeout(() => renderSweep(contract, market, opts, cv, model, (res.sdG ?? res.sd[ctdIndex(model)]) * 100), 250);
  }

  // Probability and DV01 across shifts in today's generic yield (redrawn once editing pauses).
  let sweepTimer = null;
  const SHIFTS = Array.from({ length: 51 }, (_, i) => -200 + 10 * i);
  // σ units: shifts of −4 to +4 standard deviations of the driver's move to delivery (sdBp, bp).
  function renderSweep(contract, market, opts, cv, model, sdBp) {
    const sdMode = inSd() && sdBp > 0;
    const shifts = sdMode ? Array.from({ length: 41 }, (_, i) => (-4 + 0.2 * i) * sdBp) : SHIFTS;
    const xs = sdMode ? shifts.map((x) => x / sdBp) : shifts;
    const what = model.pc ? "Shift in PC1 today" : "Shift in today's generic yield";
    const xTitle = sdMode ? `${what} (σ of its move to delivery, ${sdBp.toFixed(0)}bp)` : model.pc ? `${what} (bp at the tenor that moves most)` : `${what} (bp)`;
    const grid = sweep(contract, market, opts, cv, shifts);
    const per = 1000;   // DV01 per 100,000 notional (values are per 100 face)
    const ccy = market.currency;
    const active = model.bonds.map((b, i) => i).filter((i) => grid.some((g) => g.prob[i] > 0.01));
    const zero = [{ type: "line", x0: 0, x1: 0, y0: 0, y1: 1, yref: "paper", line: { color: "#5c5c5c", dash: "dot", width: 1 } }];
    // Same colour per bond as the distribution chart; bonds that only become CTD after a shift take the unused colours.
    const spare = COLORS.filter((c) => ![...colours.values()].includes(c));
    let next = 0;
    const colourFor = (id) => colours.get(id) ?? spare[next++ % Math.max(spare.length, 1)] ?? "#94a3b8";
    plot(sweepProb, active.map((i) => ({
      type: "scatter", mode: "lines", name: model.bonds[i].name, x: xs, y: grid.map((g) => g.prob[i] * 100),
      line: { color: colourFor(model.bonds[i].id), width: 2 }, hovertemplate: `${model.bonds[i].name}: %{y:.0f}%<extra></extra>`,
    })), {
      hovermode: "x unified", shapes: zero, legend: { y: -0.3 }, margin: { b: 80 },
      xaxis: { title: { text: xTitle } },
      yaxis: { title: { text: "CTD probability (%)" }, range: [0, 100] },
    }, 340);
    plot(sweepDV01, [
      { name: "Option-adjusted", y: grid.map((g) => g.oaDV01 * per), color: "#ff9e1b" },
      { name: "CTD β × DV01 / CF", y: grid.map((g) => g.ctdDV01 * per), color: "#5fa8ff" },
    ].map((t) => ({ type: "scatter", mode: "lines", name: t.name, x: xs, y: t.y, line: { color: t.color, width: 2 },
      hovertemplate: `${t.name}: ${ccy}%{y:.1f}<extra></extra>` })), {
      hovermode: "x unified", shapes: zero, legend: { y: -0.3 }, margin: { b: 80 },
      xaxis: { title: { text: xTitle } },
      yaxis: { title: { text: `DV01 per 100,000 notional (${ccy})` } },
    }, 340);
    sweepNote.replaceChildren(footnotes(
      model.pc ? "Each point re-solves the model with today's yields shifted along PC1 (every deliverable by its PC1 loading × shift), keeping your factor drift, vol and shifts."
        : "Each point re-solves the model with today's yields shifted (every deliverable by β × shift), keeping your drift, vol and curve edits.",
      "When a CTD switch is likely, the futures DV01 departs from the current CTD's DV01 / CF, so a hedge based on the CTD alone over- or under-hedges."));
  }

  // ---- options within the delivery month (UST): quality, wildcard and end-of-month, per futures
  const deliveryTable = dataTable([
    { key: "date", label: "Wildcard day", left: true, fmt: (r) => r.date },
    { key: "carry", label: "Carry to delivery", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.carry * 32, 2) },
    { key: "strike", label: "CTD gross basis", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.strike * 32, 2) },
    { key: "need", label: "Rally needed after 2pm", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.need * 32, 1) },
    { key: "sd", label: "σ after 2pm", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.sdP * 32, 1) },
    { key: "prob", label: "Exercise", unit: "%", fmt: (r) => fmt.n(r.prob * 100, 1) },
    { key: "value", label: "Value", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.value * 32, 3) },
  ]);
  deliveryTable.node.classList.remove("tall");
  function renderDelivery(model, res, cv, contract, market) {
    // Days still to come: after the bond prices' date, and from today on (today's wildcard lasts into the evening).
    const yesterday = new Date(Date.now() - 864e5).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const o = deliveryOptions(model, cv, contract, { afterHours: afterHours / 100, asOf: market.asOf > yesterday ? market.asOf : yesterday });
    deliveryHost.hidden = !o;
    if (!o) return;
    const t32 = (x) => `${fmt.n(x * 32, 2)}/32`;
    const quality = Math.max(o.ctd.ratio0 - res.fair, 0);
    const total = quality + o.wildcard + o.eom;
    const ah = el("input", { type: "number", step: "5", min: "0", max: "100", value: afterHours, "aria-label": "Share of daily variance after 2pm" });
    ah.addEventListener("change", () => { afterHours = Math.min(Math.max(+ah.value || 0, 0), 100); recompute(); });
    deliveryTable.update(o.rows.map((r) => ({ ...r, need: r.strike / o.a, sdP: r.sd / o.a })));
    const status = o.inMonth
      ? `In its delivery month: ${o.rows.length} wildcard day${o.rows.length === 1 ? "" : "s"} left to last trading ${o.lastTrading}, then ${o.eomDays} end-of-month day${o.eomDays === 1 ? "" : "s"}.`
      : `Delivery month starts ${o.firstIntention} (first intention day): ${o.rows.length} wildcard days to last trading ${o.lastTrading}, then ${o.eomDays} end-of-month days. Values today with the curve and vol as now.`;
    deliveryHost.replaceChildren(
      el("div", { class: "row", style: { justifyContent: "space-between" } },
        el("h2", {}, `Delivery options: ${o.ctd.name} (CTD)`),
        el("label", { class: "small" }, "Share of daily variance after 2pm % ", ah)),
      el("div", { class: "tiles" },
        tile("Quality (switch)", t32(quality), "CTD forward P/CF − fair futures"),
        tile("Wildcard", t32(o.wildcard), `${o.rows.length} days, tail 1/CF − 1 = ${fmt.n(o.a, 3)}`),
        tile("End of month", t32(o.eom), `${o.eomDays} days after last trading`),
        tile("All delivery options", t32(total), "per futures, undiscounted"),
        tile("Fair futures incl. all", priceText(mcode, res.fair - o.wildcard - o.eom), `model fair ${priceText(mcode, res.fair)} less wildcard and end of month`)),
      el("div", { class: "note" }, status),
      o.rows.length ? deliveryTable.node : "",
      footnotes(
        `Wildcard: on each intention day the invoice price is fixed at the 2pm Chicago settlement, but delivery can be declared hours later. A basis position (1/CF CTD per futures) is then long the tail of ${fmt.n(o.a, 3)} bonds against a fixed price, so delivering early pays if the CTD rallies after 2pm by more than its gross basis / tail. The gross basis is the carry still to come plus CF × the later days' wildcard and the end-of-month option.`,
        `σ after 2pm: CTD DV01 × its vol (${fmt.n(o.volBp, 1)}bp/day from the ${model.pc ? "PC factors" : "generic curve"}) × √${afterHours}% × tail. Switches to another bond after 2pm are not included.`,
        "End of month: after the last trading day the futures price is fixed; the value of delivering the cheapest bond at the end of the window instead of today's CTD, with yields moving along the driver."));
  }

  function tile(k, v, n) {
    return el("div", { class: "tile" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v), el("div", { class: "n" }, n));
  }

  let colours = new Map();     // bond id -> chart colour, shared by the distribution, probability and sweep charts
  // Normal distribution of the CTD's yield at delivery; each region is filled with the colour of the bond
  // that is cheapest to deliver there. The probability bars use the same colours.
  function renderPayoff(model, res) {
    const { bonds } = model;
    const c = ctdIndex(model);
    const gen = model.pc ? "PC1 (level)" : `generic ${model.anchorT}Y yield`;
    const sdBp = (res.sdG ?? res.sd[c]) * 100;
    const bpOf = (z) => ((res.muG ?? res.mu[c]) + (res.sdG ?? res.sd[c]) * z) * 100;
    // x axis: the move in bp, or in σ (move / sd to delivery; the drift shifts the centre)
    const sdMode = inSd() && sdBp > 0;
    const xOf = (z) => (sdMode ? bpOf(z) / sdBp : bpOf(z));
    const unitTxt = sdMode ? "σ" : "bp";
    const say = (z) => (sdMode ? `${fmt.s(xOf(z), 2)}σ (${fmt.s(bpOf(z), 0)}bp)` : `${fmt.s(bpOf(z), 0)}bp`);
    const colourOf = new Map();
    bonds.map((_, i) => i).filter((i) => res.prob[i] >= 0.0005).sort((a, b) => res.prob[b] - res.prob[a])
      .forEach((i, k) => colourOf.set(i, COLORS[k % COLORS.length]));
    colours = new Map([...colourOf].map(([i, c]) => [bonds[i].id, c]));
    const Z = 3.5;
    const cuts = res.switches.filter((s) => Math.abs(s.z) < Z);
    const bounds = [-Z, ...cuts.map((s) => s.z), Z];
    const startOwner = res.switches.filter((s) => s.z <= -Z).reduce((_, s) => s.to, res.ctd[0]);
    const shown = new Set();
    const traces = bounds.slice(0, -1).map((a, k) => {
      const b = bounds[k + 1];
      const owner = k === 0 ? startOwner : cuts[k - 1].to;
      const zs = Array.from({ length: 41 }, (_, j) => a + ((b - a) * j) / 40);
      const colour = colourOf.get(owner) ?? "#5c5c5c";
      const first = !shown.has(owner);
      shown.add(owner);
      return {
        type: "scatter", mode: "lines", x: zs.map(xOf), y: zs.map((z) => phi(z) / (sdMode ? 1 : sdBp)), fill: "tozeroy",
        name: `${bonds[owner].name} ${fmt.pct(res.prob[owner], 1)}`, legendgroup: String(owner), showlegend: first,
        line: { color: colour, width: 1.5 }, fillcolor: hexAlpha(colour, 0.35),
        hovertemplate: `CTD ${bonds[owner].name}<br>${gen} %{x:+.${sdMode ? 2 : 0}f}${unitTxt}<extra></extra>`,
      };
    });
    plot(payoff, traces, {
      xaxis: { title: { text: sdMode ? `Change in the ${gen} to delivery, σ (1σ = ${sdBp.toFixed(0)}bp)` : `Change in the ${gen} to delivery, bp` }, zeroline: true },
      yaxis: { title: { text: `Probability density (per ${unitTxt})` }, rangemode: "tozero" },
      shapes: cuts.map((s) => ({ type: "line", x0: xOf(s.z), x1: xOf(s.z), yref: "paper", y0: 0, y1: 1,
        line: { color: "#ffd24d", dash: "dot", width: 1 } })),
      legend: { y: -0.3 }, margin: { b: 90 },
    }, 380);
    const near = res.switches.filter((s) => Math.abs(s.z) <= 3);
    switchesHost.replaceChildren(...near.map((s) => el("div", {},
      `CTD switches ${bonds[s.from].name} → ${bonds[s.to].name} at ${say(s.z)} in the ${gen} (z = ${fmt.s(s.z, 2)} from the drift path, `,
      `${fmt.pct(s.z > 0 ? 1 - Phi(s.z) : Phi(s.z), 1)} chance of moving beyond it).`)),
      near.length ? "" : el("div", {}, `No CTD switch within ±3 standard deviations of the ${gen} at delivery.`),
      model.pc
        ? el("div", {}, `PC1 (level): mean ${fmt.s(bpOf(0), 0)}bp (drift), standard deviation ${sdBp.toFixed(0)}bp to delivery, in bp at the tenor that moves most; each deliverable moves by its loadings. `
          + (model.pc.K > 1 ? `The chart runs along PC1 with ${PC_SHORT.slice(1, model.pc.K).join(" and ")} on their expected path; the probabilities integrate all ${model.pc.K} factors, so a bond can be CTD through slope or curvature moves the chart does not show (see the map below).` : ""))
        : el("div", {}, `${gen[0].toUpperCase()}${gen.slice(1)}: mean ${fmt.s(bpOf(0), 0)}bp (drift), standard deviation ${sdBp.toFixed(0)}bp to delivery; each deliverable moves by its β × that.`));
    const ranked = bonds.map((b, i) => ({ b, i, p: res.prob[i] })).filter((x) => x.p >= 0.0005).sort((a, b) => a.p - b.p);
    plot(probs, [{ type: "bar", orientation: "h", x: ranked.map((r) => 100 * r.p), y: ranked.map((r) => r.b.name),
      marker: { color: ranked.map((r) => colourOf.get(r.i)) }, text: ranked.map((r) => `${(100 * r.p).toFixed(1)}%`), textposition: "outside",
      cliponaxis: false, hovertemplate: "%{y}: %{x:.1f}%<extra></extra>" }],
    { xaxis: { title: { text: "%" }, range: [0, 115] }, margin: { l: 140 }, showlegend: false }, Math.max(140, 34 * ranked.length + 60));
  }

  // P&L to delivery of a basis position per 100 nominal of bond j: long the bond financed in repo, short CF_j
  // futures per 100 of bond at today's price F0, delivering or reversing at delivery when futures = min P/CF.
  //   bond leg     = P_j(T) − forward clean_j                    (carry is in the forward price)
  //   futures leg  = CF_j × (F0 − min_i P_i(T)/CF_i)
  //   net          = CF_j × (P_j/CF_j − min P/CF) − net basis today   (≥ −net basis: a long put on the CTD switch)
  // Two views: value at delivery = CF_j × (P_j/CF_j − min P/CF), zero while bond j is CTD; P&L to delivery = that
  // value − today's net basis, i.e. with the coupon income and the repo cost of holding the bond to delivery.
  // On the model's z line, so the x axis and the colours match the distribution chart above.
  function renderBasis(model, res, fut, mkt, unit, ccy, contract) {
    const { bonds } = model;
    const c = ctdIndex(model);
    let j = bonds.findIndex((b) => b.id === basisSel.id);
    if (j < 0) j = c;
    const sgn = basisSel.side === "long" ? 1 : -1;
    const Z = 3.5, N = 141;
    const zs = Array.from({ length: N }, (_, k) => -Z + (2 * Z * k) / (N - 1));
    const xOf = (z) => (res.mu[c] + res.sd[c] * z) * 100;
    const xs = zs.map(xOf);
    const env = (z) => Math.min(...bonds.map((_, i) => res.ratio(i, z)));
    const envs = zs.map(env);
    const nb = (i) => bonds[i].fwdClean - fut * bonds[i].cf;                 // net basis today, price per 100
    const pnlView = basisSel.view === "pnl";
    const start = (i) => (pnlView ? nb(i) : 0);   // P&L: less today's net basis (carry and repo in); value: nothing
    const net = (i, k) => sgn * (bonds[i].cf * (res.ratio(i, zs[k]) - envs[k]) - start(i));
    const m = unit.mult;
    // Bonds with a realistic chance of being delivered, plus the chosen one.
    const shown = bonds.map((_, i) => i).filter((i) => i === j || res.prob[i] >= 0.005 || i === c);
    // P&L at delivery for given yield moves of each deliverable (bp, on top of the expected path), on the model's
    // pricing: res.ratio(i, z) moves bond i's forward yield by sd_i × z, so a move of x bp is z = x / 100 / sd_i.
    const zFor = (i, bp) => (res.sd[i] > 0 ? bp / 100 / res.sd[i] : 0);
    const pnlAt = (moves) => {
      const r = bonds.map((_, i) => res.ratio(i, zFor(i, moves[i])));
      const e = Math.min(...r);
      return { ctd: r.indexOf(e), at: (i) => sgn * (bonds[i].cf * (r[i] - e) - start(i)) * m };
    };
    const zero = [{ type: "line", x0: 0, x1: 1, xref: "paper", y0: 0, y1: 0, line: { color: "#5c5c5c", width: 1 } }];
    const colourFor = (i, k) => colours.get(bonds[i].id) ?? COLORS[(k + 4) % COLORS.length];
    const yTitle = pnlView ? `${sgn > 0 ? "Long" : "Short"} basis P&L to delivery, incl. carry and repo (${unit.label} per 100)`
      : `${sgn > 0 ? "Long" : "Short"} basis value at delivery (${unit.label} per 100)`;
    // Lines for every shown bond over a grid of moves, with dotted lines where the CTD switches.
    // grid in bp; the x axis shows grid / scale (scale = 1 for bp, the move's sd for σ).
    const draw = (node, grid, movesOf, xTitle, extra = [], scale = 1) => {
      const pts = grid.map((x) => pnlAt(movesOf(x)));
      const cuts = [];
      for (let k = 1; k < grid.length; k++) if (pts[k].ctd !== pts[k - 1].ctd) {
        const x = (grid[k] + grid[k - 1]) / 2 / scale;
        cuts.push({ type: "line", x0: x, x1: x, yref: "paper", y0: 0, y1: 1, line: { color: "#ffd24d", dash: "dot", width: 1 } });
      }
      plot(node, [...extra, ...shown.map((i, k) => ({
        type: "scatter", mode: "lines", name: bonds[i].name, x: grid.map((x) => x / scale), y: pts.map((p) => p.at(i)),
        line: { color: colourFor(i, k), width: i === j ? 3 : 1.5, dash: i === j ? "solid" : "dot" },
        hovertemplate: `${bonds[i].name}: %{y:.1f}${unit.label}<extra></extra>`,
      }))], {
        hovermode: "x unified", shapes: [...zero, ...cuts], legend: { y: -0.3 }, margin: { b: 90 },
        xaxis: { title: { text: xTitle } }, yaxis: { title: { text: yTitle } },
        yaxis2: { overlaying: "y", side: "right", showgrid: false, showticklabels: false, rangemode: "tozero" },
      }, 400);
    };
    // 1) Generic yield: every deliverable moves by β × the shift; grey = the model's distribution of that shift.
    const sdG = (res.sdG ?? (bonds[c].beta ? res.sd[c] / bonds[c].beta : res.sd[c])) * 100;         // bp
    const gridL = Array.from({ length: 141 }, (_, k) => -3.5 * sdG + (7 * sdG * k) / 140);
    const lvlSd = inSd() && sdG > 0, sdL = lvlSd ? sdG : 1;
    const levelWhat = model.pc ? "Move in PC1 to delivery (from its drift path)" : `Move in the generic ${model.anchorT}Y yield to delivery (from its drift path)`;
    draw(basisLevel, gridL, (x) => bonds.map((bd) => bd.beta * x), lvlSd ? `${levelWhat}, σ (1σ = ${sdG.toFixed(0)}bp)` : `${levelWhat}, bp`,
      [{ type: "scatter", mode: "lines", name: "Density", x: gridL.map((x) => x / sdL), y: gridL.map((x) => phi(x / sdG) / sdG), yaxis: "y2", fill: "tozeroy",
        line: { color: "rgba(140,140,140,0.5)", width: 1 }, fillcolor: "rgba(140,140,140,0.12)", hoverinfo: "skip", showlegend: false }], sdL);
    // 2) Curve: a steepening pivoting on the CTD; x = change in the yield spread between the shortest and the
    // longest deliverable (bond i moves x × (t_i − t_CTD) / (t_max − t_min)), the level at its expected path.
    const ts = bonds.map((bd) => bd.t), span = Math.max(...ts) - Math.min(...ts) || 1;
    const gridC = Array.from({ length: 121 }, (_, k) => -60 + k);
    // σ of the longest − shortest deliverable spread to delivery: only the PC model with PC2 or PC3 gives it one (the
    // one-factor model moves it only through the β differences), so the generic driver keeps bp here.
    const iLo = ts.indexOf(Math.min(...ts)), iHi = ts.indexOf(Math.max(...ts));
    const sdSpread = model.pc && model.pc.K > 1
      ? Math.sqrt(res.factorSd.reduce((a, s, k) => a + ((bonds[iHi].load[k] - bonds[iLo].load[k]) * s) ** 2, 0)) * 100 : null;
    const crvSd = inSd() && sdSpread > 0, sdC = crvSd ? sdSpread : 1;
    draw(basisCurve, crvSd ? gridC.map((x) => (x / 60) * 3.5 * sdSpread) : gridC, (x) => bonds.map((bd) => (x * (bd.t - bonds[c].t)) / span),
      crvSd ? `Steepening of the deliverables' curve (longest − shortest), σ (1σ = ${sdSpread.toFixed(1)}bp); pivot ${bonds[c].name}`
        : `Steepening of the deliverables' curve (longest − shortest), bp; pivot ${bonds[c].name}${inSd() ? " (bp: the one-factor model gives this spread no distribution)" : ""}`,
      [], sdC);
    const b = bonds[j];
    const legNet = zs.map((_, k) => net(j, k) * m);
    // Expected P&L = CF × (F0 − fair futures), since E[min P/CF] is the fair price.
    // Expected P&L = CF × (futures − fair futures); expected value at delivery = that + net basis = fair net basis.
    const exp = sgn * (b.cf * (fut - res.fair) + (pnlView ? 0 : nb(j))) * m;
    const lo = Math.min(...legNet), hi = Math.max(...legNet);
    const per10 = (x) => `${x < 0 ? "−" : "+"}${ccy}${fmt.int(Math.abs((x / m) * 1e5))}`;                    // per 10mm nominal: price per 100 × 1e5
    const futLots = Math.round((1e7 * b.cf) / contract.face);
    basisCtl.replaceChildren(
      el("span", { class: "amber" }, "Bond"),
      el("select", { "aria-label": "Basis bond", onchange: (e) => { basisSel.id = e.target.value; recompute(); } },
        bonds.map((x, i) => el("option", { value: x.id, selected: i === j }, `${i === c ? "◆ " : ""}${x.name} · CTD ${fmt.pct(res.prob[i], 0)}`))),
      el("span", { class: "amber" }, "Position"),
      segmented([{ code: "long", label: "Long basis (buy bond, sell futures)" }, { code: "short", label: "Short basis (sell bond, buy futures)" }],
        basisSel.side, (v) => { basisSel.side = v; recompute(); }),
      el("span", { class: "amber" }, "Show"),
      segmented([{ code: "value", label: "Value at delivery" }, { code: "pnl", label: "P&L incl. carry & repo" }], basisSel.view, (v) => { basisSel.view = v; recompute(); }));
    basisNote.replaceChildren(
      el("div", {}, `${b.name}: net basis today ${fmt.n(nb(j) * m, 1)}${unit.label} (gross ${fmt.n((b.clean - fut * b.cf) * m, 1)} − carry ${fmt.n(b.carry * m, 1)}) at futures ${priceText(mcode, fut)}${mkt ? " (market)" : " (model fair)"}. `
        + `Expected ${pnlView ? "P&L to delivery, incl. carry and repo," : "value at delivery"} ${fmt.s(exp, 1)}${unit.label}; range over ±3.5 sd ${fmt.s(lo, 1)} to ${fmt.s(hi, 1)}${unit.label}. `
        + `Per ${ccy}10mm of bond (${fmt.int(futLots)} contracts): expected ${per10(exp)}, worst ${per10(lo)}.`),
      el("div", {}, sgn > 0
        ? `Long basis = long the delivery option: the most it loses is today's net basis, if the bond is still CTD at delivery; it gains when yields move far enough for another bond to become cheapest. `
          + "For a bond other than the CTD the floor is its delivery basis, which is above zero unless it becomes CTD."
        : `Short basis = short the delivery option: it earns the net basis if the bond is CTD at delivery and loses when the CTD switches away from it.`),
      footnotes(
        "Net P&L to delivery of each likely deliverable's basis position (the chosen bond solid), per 100 nominal of bond.",
        `Carry = coupon income − repo cost; for ${b.name}: ${fmt.n((b.carry + b.repoCost) * m, 1)} − ${fmt.n(b.repoCost * m, 1)} = ${fmt.n(b.carry * m, 1)}${unit.label} to delivery `
          + `(repo ${b.repo.toFixed(3)}%).`,
        "Value at delivery: CF × (P/CF − lowest P/CF), the basis then; zero while the bond is CTD, positive once another bond is cheapest.",
        "P&L incl. carry & repo: value at delivery − today's net basis. The bond earns its coupon and is financed at its repo until delivery (net basis = gross basis − carry).",
        "Futures hedge = CF per 100 of bond, held to delivery with no re-hedging.",
        (model.pc ? "Left: P&L against a move in PC1 (each deliverable by its PC1 loading × the move); grey = its distribution to delivery. "
          : "Left: P&L against a parallel move in the generic yield (each deliverable by β × the move); grey = its distribution to delivery. ")
          + "Right: against a steepening pivoting on the CTD, with the level at its expected path.",
        "Yellow lines: CTD switch points. Drift, vol, repo and curve edits apply. Expected P&L and range above use the model's distribution of the CTD yield."));
  }

  const basketTable = dataTable([
    { key: "rm", label: "", value: (r) => (r.added ? 1 : 0), fmt: (r) => (r.added
      ? el("button", { class: "btn", title: "Remove from basket", "aria-label": `Remove ${r.name}`, onclick: (e) => { e.stopPropagation(); removeBond(r.id); } }, "✕")
      : ""), left: true },
    { key: "name", label: "Bond", fmt: (r) => `${r.isCtd ? "◆ " : ""}${r.name}${r.added ? " (added)" : ""}`, value: (r) => r.t, left: true },
    { key: "mat", label: "Maturity", fmt: (r) => r.maturity, value: (r) => r.t },
    { key: "close", label: "Close yield", unit: "%", fmt: (r) => (r.closeYield == null ? "–" : r.closeYield.toFixed(3)), value: (r) => r.closeYield,
      title: "Closing yield before the futures anchor" },
    { key: "y", label: "Yield", unit: "%", title: "Anchored to the futures and EFP basis; edit to override",
      edit: { get: (r) => r.y.toFixed(4), set: (r, v) => setInput(r.id, { y: clampYield(v, r.y) - r.shift }), changed: (r) => inputs[ckey()]?.[r.id]?.y != null } },
    { key: "beta", label: "β to generic", hide: () => !!last?.model.pc,
      edit: { get: (r) => r.beta.toFixed(2), set: (r, v) => setInput(r.id, { beta: +v }), changed: (r) => inputs[ckey()]?.[r.id]?.beta != null } },
    { key: "load", label: "PC loadings", hide: () => !last?.model.pc, fmt: (r) => r.load.map((x) => fmt.s(x, 2)).join(" / "), value: (r) => r.load[0],
      title: "The bond's loading on each factor at its maturity (PC1 / PC2 / PC3): its yield moves by Σ loading × factor move" },
    { key: "cf", label: "CF", edit: { get: (r) => r.cf.toFixed(4), set: (r, v) => setInput(r.id, { cf: +v }), changed: (r) => inputs[ckey()]?.[r.id]?.cf != null } },
    { key: "fy", label: "Fwd yield", unit: "%", fmt: (r) => r.fwdYield.toFixed(3), value: (r) => r.fwdYield },
    { key: "ratio", label: "P/CF at delivery", edit: { get: (r) => r.ratio0.toFixed(4), set: (r, v) => {
      const y = yieldForRatio(last.model, markets[mcode], r.id, +v);
      setInput(r.id, { y: y - r.shift });
    } } },
    { key: "efp", label: "EFP basis VWAP", get unit() { return basisUnit(mcode).label; }, fmt: (r) => (r.efp == null ? "–" : fmt.n(r.efp, 1)), value: (r) => r.efp,
      title: "Daily VWAP gross basis of the bond's EFP trades (EURX page), the anchor", hide: () => mcode === "UST" },
    { key: "gross", label: "Gross basis", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.gross, 1), value: (r) => r.gross },
    { key: "repo", label: "Repo", unit: "%", fmt: (r) => r.repo.toFixed(3), value: (r) => r.repo, cls: (r) => (r.repo < last.model.repo - 1e-6 ? "amber" : ""),
      title: "Term repo to delivery: the CTD's own rate (set above), GC for the others" },
    { key: "irr", label: "IRR", unit: "%", fmt: (r) => (r.irr == null ? "–" : r.irr.toFixed(3)), value: (r) => r.irr, cls: (r) => (r.irrMax ? "pos" : ""),
      title: "Implied repo rate: the return from buying the bond today and delivering it into the futures (act/360); the highest is the cheapest to deliver" },
    { key: "carry", label: "Carry", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.carryT, 1), value: (r) => r.carryT },
    { key: "nbm", label: "Net basis", get unit() { return basisUnit(mcode).label; }, fmt: (r) => (r.nbMkt == null ? "–" : fmt.n(r.nbMkt, 1)), value: (r) => r.nbMkt,
      title: "Gross basis − carry: the output" },
    { key: "nbf", label: "Net basis fair", get unit() { return basisUnit(mcode).label; }, fmt: (r) => fmt.n(r.nbFair, 1), value: (r) => r.nbFair },
    { key: "p", label: "CTD prob", unit: "%", fmt: (r) => fmt.n(100 * r.prob, 1), value: (r) => r.prob, cls: (r) => (r.prob > 0.5 ? "pos" : "") },
    { key: "dv01", label: "DV01", unit: "/100k", title: "Price change for 1bp per 100,000 notional", fmt: (r) => (r.dv01 * 1000).toFixed(2), value: (r) => r.dv01 },
  ], { sortKey: "name", rowClass: (r) => (r.isCtd ? "hl" : null) });
  basketTable.node.classList.remove("tall");
  basketHost.append(basketTable.node);

  function renderBasket(model, res, fut, mkt, unit) {
    const shift = todayShift();
    const c = ctdIndex(model);
    basketTable.node.classList.toggle("tall", model.bonds.length > 15);
    const extra = new Set((added[ckey()] ?? []).map((a) => a.id));
    const market = markets[mcode];
    const close = new Map(market.bonds.map((b) => [b.id, b.closeYield ?? b.yield]));
    const contract = C();
    const efpDate = market.anchor?.dates[contract.product];
    // Implied repo rate: buy the bond today (dirty), deliver it at futures × CF + accrued, coupons in between
    // reinvested at the same rate; money-market act/360.
    const D = (model.delivery - model.settle) / 864e5;
    const irrOf = (b) => {
      if (D <= 0) return null;
      const mat = parseDate(b.maturity);
      const dirty0 = b.clean + pricer(b.coupon, mat, model.settle, market.freq).accrued;
      const cpn = b.coupon / market.freq;
      const pays = couponsBetween(mat, model.settle, model.delivery, market.freq);
      const inflow = fut * b.cf + pricer(b.coupon, mat, model.delivery, market.freq).accrued + cpn * pays.length;
      const denom = dirty0 * D / 360 - pays.reduce((a, d) => a + cpn * ((model.delivery - d) / 864e5) / 360, 0);
      return ((inflow - dirty0) / denom) * 100;
    };
    const irrs = model.bonds.map(irrOf);
    const irrBest = Math.max(...irrs.filter((x) => x != null));
    basketTable.update(model.bonds.map((b, i) => ({
      ...b, isCtd: i === c, irr: irrs[i], irrMax: irrs[i] === irrBest, prob: res.prob[i], shift: shift(b.t), added: extra.has(b.id), closeYield: close.get(b.id),
      efp: efpDate && contract.basis?.[b.id]?.[efpDate] ? contract.basis[b.id][efpDate].c * unit.mult / 100 : null,
      gross: (b.clean - fut * b.cf) * unit.mult, carryT: b.carry * unit.mult,
      nbFair: res.nbFair[i] * unit.mult, nbMkt: mkt ? (b.fwdClean - mkt.price * b.cf) * unit.mult : null,
    })));
    basketNote.replaceChildren(footnotes(
      market.anchor
        ? `Yields anchored to the futures: bonds with EFP trades on ${efpDate} take the yield of futures VWAP × CF + their EFP gross basis VWAP `
          + `(so their gross basis is the EURX VWAP); the others move with the shift interpolated across contracts. Close yield: closing yields of ${market.asOf}.`
        : `Yields as of ${market.asOf} (end-of-day prices).`,
      `Gross basis = clean price − futures × CF, at ${mkt ? "the market" : "the model's fair"} futures price. Fair net basis uses the fair futures price.`,
      `Carry = clean − forward clean price at delivery: the CTD at its own repo (set below), the others at GC ${model.repo.toFixed(3)}%. Net basis = gross − carry.`,
      `IRR (implied repo rate): buy the bond today, deliver it at futures × CF + accrued (futures ${mkt ? "market" : "model fair"} price), coupons in between reinvested; act/360. `
        + "The highest IRR (green) is the cheapest to deliver; compare it with the bond's repo.",
      "◆ = CTD at forward prices. Edited inputs are highlighted; P/CF edits solve for the yield.",
      model.pc ? "PC driver: β to generic is replaced by each bond's PC loadings (β edits are kept for the generic driver)." : null));
    renderAnchor(market, unit);
  }

  // The anchor points behind the curve shift for this market.
  function renderAnchor(market, unit) {
    const a = market.anchor;
    if (!a) { anchorHost.replaceChildren(); return; }
    anchorHost.replaceChildren(el("section", { class: "panel", style: { marginTop: "10px" } },
      el("h2", {}, `Curve anchor: ${market.name} moved onto the futures`),
      el("div", { class: "table-wrap" }, el("table", {},
        el("thead", {}, el("tr", {}, ["Bond", "Contract", "Date", "Futures VWAP", "CF", `EFP basis ${unit.label}`, "Lots", "Implied yield %", "Close yield %", "Shift bp"]
          .map((h, i) => el("th", { class: i < 3 ? "l" : "" }, h)))),
        el("tbody", {}, [...a.points].sort((x, y) => x.t - y.t).map((p) => el("tr", {},
          el("td", { class: "l" }, p.name), el("td", { class: "l" }, p.contract), el("td", { class: "l" }, p.date),
          el("td", {}, p.futures.toFixed(3)), el("td", {}, p.cf.toFixed(6)), el("td", {}, fmt.n(p.basis * unit.mult / 100, 1)),
          el("td", {}, fmt.int(p.lots)), el("td", {}, p.implied.toFixed(4)), el("td", {}, p.close.toFixed(4)),
          el("td", { class: signClass(p.shift * 100, 0.5) }, fmt.s(p.shift * 100, 1))))))),
      footnotes(
        "Implied yield: the yield, at the market's settlement, of clean price = futures VWAP × CF + EFP gross basis VWAP.",
        `Interpolation points (lot-weighted per contract): ${a.perContract.map((p) => `${p.contract} ${p.t.toFixed(1)}y ${fmt.s(p.shift * 100, 1)}bp`).join(", ")}; flat beyond.`)));
  }

  // ---- PC driver

  function pcSummary() {
    const P = pcNow();
    if (!P) return "";
    const K = pcState[mcode].K;
    return `${WINDOWS.find((w) => w.code === pcWin)?.label} PCA (${P.days} days): ${P.explained.slice(0, K).map((x) => `${(100 * x).toFixed(1)}%`).join(" / ")} of the variance`;
  }

  // Cheapest bond across PC1 and PC2 moves to delivery (PC3 on its expected path), with the 1 and 2 sd ellipses.
  function renderCtdMap(model, res) {
    if (!model.pc || model.pc.K < 2 || !res.ctdAt) { ctdMapHost.replaceChildren(); return; }
    const { bonds } = model;
    const node = el("div", { class: "plot" });
    ctdMapHost.replaceChildren(el("h2", { style: { marginTop: "10px" } }, "CTD by PC1 and PC2 move to delivery"), node,
      footnotes(`Cheapest to deliver for each move in PC1 (level) and PC2 (slope) to delivery${model.pc.K > 2 ? ", PC3 on its expected path" : ""}. `
        + "Rings: 1 and 2 standard deviations of the two factors (independent). Colours as above; grey = a bond with under 0.05% probability.",
      "A boundary that runs across the PC2 axis means the CTD switches on a curve move alone, which a level-only model misses."));
    const Z = 3, N = 61, zs = Array.from({ length: N }, (_, k) => -Z + (2 * Z * k) / (N - 1));
    const [m1, m2] = res.factorMean, [s1, s2] = res.factorSd;
    // bp, or σ of each factor's move to delivery (the drift shifts the centre)
    const sdMode = inSd();
    const fx = (z) => (sdMode ? m1 / s1 + z : (m1 + s1 * z) * 100), fy = (z) => (sdMode ? m2 / s2 + z : (m2 + s2 * z) * 100);
    const xs = zs.map(fx), ys = zs.map(fy);
    const owner = zs.map((z2) => zs.map((z1) => res.ctdAt([z1, z2, 0])));
    const nb = bonds.length;
    const colourOfIdx = (i) => colours.get(bonds[i].id) ?? "#3a3a3a";
    const scale = bonds.flatMap((_, i) => [[i / nb, colourOfIdx(i)], [(i + 1) / nb, colourOfIdx(i)]]);
    const ring = (r) => {
      const a = Array.from({ length: 73 }, (_, k) => (2 * Math.PI * k) / 72);
      return { type: "scatter", mode: "lines", x: a.map((t) => fx(r * Math.cos(t))), y: a.map((t) => fy(r * Math.sin(t))),
        line: { color: "#e9e9e9", width: 1, dash: r === 1 ? "solid" : "dot" }, hoverinfo: "skip", showlegend: false };
    };
    plot(node, [{
      type: "heatmap", x: xs, y: ys, z: owner.map((row) => row.map((i) => i + 0.5)), zmin: 0, zmax: nb, colorscale: scale, showscale: false, opacity: 0.75,
      text: owner.map((row) => row.map((i) => bonds[i].name)),
      hovertemplate: sdMode ? "PC1 %{x:+.2f}σ, PC2 %{y:+.2f}σ<br>CTD %{text}<extra></extra>" : "PC1 %{x:+.0f}bp, PC2 %{y:+.0f}bp<br>CTD %{text}<extra></extra>",
    }, ring(1), ring(2)], {
      xaxis: { title: { text: sdMode ? `PC1 (level) move to delivery, σ (1σ = ${(s1 * 100).toFixed(0)}bp)` : "PC1 (level) move to delivery, bp" } },
      yaxis: { title: { text: sdMode ? `PC2 (slope) move to delivery, σ (1σ = ${(s2 * 100).toFixed(0)}bp)` : "PC2 (slope) move to delivery, bp" } },
    }, 380);
  }

  function renderPC() {
    if (driver !== "pc") return;
    const P = pcNow();
    const head = el("div", { class: "row", style: { justifyContent: "space-between" } },
      el("h2", {}, "Input: PC factors"),
      el("div", { class: "row" },
        el("span", { class: "amber" }, "Window"),
        segmented(WINDOWS, pcWin, (w) => { pcWin = w; setPcaWindow(w); renderPC(); recompute(); }),
        P ? el("span", { class: "amber" }, "Factors") : null,
        P ? segmented([1, 2, 3].map((k) => ({ code: String(k), label: PC_SHORT.slice(0, k).join("+") })), String(pcState[mcode].K),
          (k) => { pcState[mcode].K = +k; renderPC(); recompute(); }) : null,
        P ? el("button", { class: "btn", onclick: () => {
          const st = pcState[mcode];
          pcState[mcode] = { ...st, shift: [0, 0, 0], drift: [0, 0, 0], vol: [...st.baseVol] };
          renderPC(); recompute();
        } }, "Reset factors") : null));
    if (!P) {
      const failed = pcas[`${mcode}|${pcWin}`] === false;
      pcHost.replaceChildren(head, el("p", { class: failed ? "down" : "muted" }, failed ? "PCA data unavailable: showing the generic driver." : "Loading the PCA…"));
      return;
    }
    const st = pcState[mcode];
    const num = (k, key, step, title) => {
      const i = el("input", { type: "number", step, value: st[key][k], title, "aria-label": `${PC_NAMES[k]} ${key}`,
        class: st[key][k] !== (key === "vol" ? st.baseVol[k] : 0) ? "changed" : null, disabled: k >= st.K || null });
      i.addEventListener("change", () => { st[key][k] = key === "vol" ? Math.max(+i.value || 0, 0) : +i.value || 0; renderPC(); recompute(); });
      return el("td", { class: "edit" }, i);
    };
    const table = el("div", { class: "table-wrap" }, el("table", { class: "compact" },
      el("thead", {}, el("tr", {}, ["Factor", "Explained", "Hist. vol", "Shift today", "Drift", "Vol"].map((h, i) => el("th", { class: i ? "" : "l" }, h,
        el("span", { class: "unit" }, ["", " %", " bp/yr", " bp", " bp/yr", " bp/yr"][i]))))),
      el("tbody", {}, PC_NAMES.map((name, k) => el("tr", { style: k >= st.K ? { opacity: 0.4 } : null },
        el("td", { class: "l" }, name), el("td", {}, (100 * P.explained[k]).toFixed(1)), el("td", {}, P.volYear[k].toFixed(0)),
        num(k, "shift", 1, "Move today's yields by this many bp of the factor (bp at the tenor that moves most)"),
        num(k, "drift", 5, "Expected move per year to delivery"),
        num(k, "vol", 1, "Normal volatility per year; defaults to the window's realised vol")))),
      el("tr", { class: "muted" }, el("td", { class: "l" }, `Total ${PC_SHORT.slice(0, st.K).join("+")}`),
        el("td", {}, (100 * P.cumulative[st.K - 1]).toFixed(1)), el("td", { colspan: 4 }, ""))));
    const chart = el("div", { class: "plot" });
    const ts = Array.from({ length: 121 }, (_, k) => 0.25 + (29.75 * k) / 120);
    const shift = ts.map((t) => st.shift.slice(0, st.K).reduce((a, x, k) => a + P.at(k, t) * x, 0));
    const pcColours = ["#ff9e1b", "#5fa8ff", "#3ddc84"];
    pcHost.replaceChildren(head, table, chart, footnotes(
      `${markets[mcode].name}: PCA of daily changes in the fitted government curve at ${P.tenors.join(", ")}Y over ${P.from} – ${P.to} (PCA page).`,
      "Each loading is scaled to 1 at the tenor that moves most, so a factor's shift, drift and vol are in bp at that tenor. Loadings between tenors are linear, flat beyond.",
      "Each deliverable's yield to delivery moves by Σ its loading at its maturity × the factor's move (drift × T + vol × √T × z, independent normal z). The generic-curve inputs are not used with this driver.",
      "Shift today moves today's yields (and so the forward yields) by Σ loading × shift; the CTD repo above still applies."));
    plot(chart, [
      ...P.loadings.slice(0, 3).map((_, k) => ({ type: "scatter", mode: "lines", name: PC_NAMES[k], x: ts, y: ts.map((t) => P.at(k, t)),
        line: { color: pcColours[k], width: k < st.K ? 2 : 1, dash: k < st.K ? "solid" : "dot" }, opacity: k < st.K ? 1 : 0.4,
        hovertemplate: `${PC_SHORT[k]} %{y:.2f} at %{x:.1f}y<extra></extra>` })),
      ...(shift.some((x) => Math.abs(x) > 1e-9) ? [{ type: "scatter", mode: "lines", name: "Today's shift (bp, right)", x: ts, y: shift, yaxis: "y2",
        line: { color: "#e9e9e9", dash: "dash", width: 1.5 }, hovertemplate: "shift %{y:+.1f}bp at %{x:.1f}y<extra></extra>" }] : []),
    ], {
      hovermode: "x unified", xaxis: { title: { text: "Maturity (years)" } }, yaxis: { title: { text: "Loading" }, zeroline: true },
      yaxis2: { overlaying: "y", side: "right", showgrid: false, title: { text: "Shift (bp)" } }, legend: { y: -0.25 }, margin: { b: 70, r: 50 },
    }, 300);
  }

  function applyDriver() {
    curvePanel.style.display = driver === "pc" ? "none" : "";
    pcPanel.style.display = driver === "pc" ? "" : "none";
    driverTabs.replaceChildren(el("span", { class: "amber" }, "Scenario driver"),
      segmented([{ code: "gen", label: "Generic yield (β)" }, { code: "pc", label: "PC factors" }], driver, (v) => {
        driver = v;
        setHash({ d: driver });
        applyDriver();
        recompute();
      }),
      el("span", { class: "amber", style: { marginLeft: "12px" } }, "Chart units"),
      segmented([{ code: "bp", label: "bp" }, { code: "sd", label: "σ" }], units, (v) => {
        units = v;
        setHash({ u: units });
        recompute();
      }));
    renderPC();
  }

  // ---- adding bonds to the basket
  function addBond(bond) {
    (added[ckey()] ??= []).push(bond);
    renderAddForm();
    editor.update(points(), background());
    recompute();
  }
  function removeBond(id) {
    added[ckey()] = (added[ckey()] ?? []).filter((b) => b.id !== id);
    if (inputs[ckey()]) delete inputs[ckey()][id];
    renderAddForm();
    editor.update(points(), background());
    recompute();
  }
  function renderAddForm() {
    const market = markets[mcode];
    const contract = C();
    const inBasket = new Set([...contract.basket, ...(added[ckey()] ?? [])].map((b) => b.id));
    const pick = el("select", { "aria-label": "Bond to add" },
      el("option", { value: "" }, "choose a bond…"),
      market.bonds.filter((b) => !inBasket.has(b.id) && b.maturity > contract.delivery).sort((a, b) => a.maturity.localeCompare(b.maturity))
        .map((b) => el("option", { value: b.id }, `${b.name}  ${b.yield.toFixed(3)}%`)));
    const addPick = el("button", { class: "btn", onclick: () => {
      const b = market.bonds.find((x) => x.id === pick.value);
      if (b) addBond({ id: b.id, name: b.name, coupon: b.coupon, maturity: b.maturity, cf: conversionFactor(b.coupon, b.maturity), custom: false });
    } }, "Add");
    const f = {
      name: el("input", { type: "text", placeholder: "name", style: { width: "11em" }, "aria-label": "New bond name" }),
      coupon: el("input", { type: "number", step: "0.125", placeholder: "coupon %", "aria-label": "Coupon %" }),
      maturity: el("input", { type: "date", "aria-label": "Maturity" }),
      yield: el("input", { type: "number", step: "0.001", placeholder: "yield %", "aria-label": "Yield %" }),
      beta: el("input", { type: "number", step: "0.01", value: "1", "aria-label": "Beta" }),
      cf: el("input", { type: "number", step: "0.0001", placeholder: "auto", "aria-label": "Conversion factor (blank = computed)" }),
    };
    const status = el("span", { class: "muted" });
    const addCustom = el("button", { class: "btn", onclick: () => {
      const coupon = parseFloat(f.coupon.value), y = parseFloat(f.yield.value), maturity = f.maturity.value;
      if (!isFinite(coupon) || !isFinite(y) || !maturity) { status.textContent = "Coupon, maturity and yield are required."; return; }
      if (maturity <= contract.delivery) { status.textContent = `Maturity must be after delivery (${contract.delivery}).`; return; }
      const n = (added[ckey()] ?? []).filter((b) => b.custom).length + 1;
      const cf = parseFloat(f.cf.value);
      addBond({ id: `CUSTOM-${ccode}-${n}`, name: f.name.value.trim() || `Custom ${coupon} ${maturity}`, coupon, maturity,
        cf: isFinite(cf) && cf > 0 ? cf : conversionFactor(coupon, maturity), yield: clampYield(y, 4), beta: parseFloat(f.beta.value) || 1, custom: true });
    } }, "Add");
    addHost.replaceChildren(
      el("div", { class: "row" }, el("span", { class: "amber" }, "Add a bond from the market:"), pick, addPick),
      el("div", { class: "row" }, el("span", { class: "amber" }, "Or a new bond (e.g. a future issue):"),
        f.name, f.coupon, el("label", {}, "maturity ", f.maturity), f.yield, el("label", {}, "β ", f.beta), el("label", {}, "CF ", f.cf), addCustom, status));
  }

  // ---- selection
  function selectMarket(m) {
    mcode = m;
    ccode = defaultContract(m);
    setHash({ m: mcode, c: ccode });
    renderContracts();
    renderNodes();
    renderAddForm();
    renderPC();
    editor.update(points(), background());
    recompute();
  }
  function renderContracts() {
    const dl = delivering[ccode];
    if (!dl && xp === "dlv") xp = "front";
    const expiry = dl ? segmented([{ code: "front", label: expiryLabel(contracts[ccode].expiry) },
      { code: "dlv", label: `${expiryLabel(dl.expiry)} · delivery month` }], xp, (v) => {
      xp = v;
      setHash({ x: xp });
      renderAddForm();
      editor.update(points(), background());
      recompute();
    }) : "";
    contractTabs.replaceChildren(expiryWrap(segmented(FUTURES_BY_MARKET[mcode].map((k) => ({ code: k, label: `${k} (${expiryLabel(contracts[k].expiry)})` })), ccode, (k) => {
      ccode = k;
      setHash({ m: mcode, c: ccode });
      renderContracts();
      renderAddForm();
      editor.update(points(), background());
      recompute();
    }), expiry));
  }
  const expiryWrap = (...xs) => el("div", { class: "row" }, ...xs);
  marketTabs.append(segmented(MARKETS, mcode, selectMarket));
  setHash({ m: mcode, c: ccode, d: driver, u: units, x: xp });
  applyDriver();
  renderContracts();
  renderNodes();
  renderAddForm();
  editor.update(points(), background());
  recompute();
}

function hexAlpha(hex, a) {
  return `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a})`;
}

// CME conversion factor (6% notional coupon), term from the first delivery day rounded down to whole
// months (TU, FV) or quarters (other contracts).
function cmeConversionFactor(coupon, maturity, first, roundMonths) {
  let months = (maturity.getUTCFullYear() - first.getUTCFullYear()) * 12 + maturity.getUTCMonth() - first.getUTCMonth();
  if (maturity.getUTCDate() < first.getUTCDate()) months -= 1;
  months -= months % roundMonths;
  const n = Math.floor(months / 12), z = months % 12;
  const v = z < 7 ? z : roundMonths === 3 ? 3 : z - 6;
  const c = coupon / 100;
  const a = 1 / 1.03 ** (v / 6);
  const b = (c / 2) * (6 - v) / 6;
  const cc = z < 7 ? 1 / 1.03 ** (2 * n) : 1 / 1.03 ** (2 * n + 1);
  return Math.round((a * (c / 2 + cc + (c / 0.06) * (1 - cc)) - b) * 1e4) / 1e4;
}

// "2026-12" -> "Dec 26".
function expiryLabel(expiry) {
  const month = new Date(`${expiry}-01T00:00:00Z`).toLocaleString("en-GB", { month: "short", timeZone: "UTC" }).slice(0, 3);
  return `${month} ${expiry.slice(2, 4)}`;
}

// Typed yields outside −5%..30% (or not numbers) are ignored.
function clampYield(v, current) {
  const y = parseFloat(v);
  return isFinite(y) && y > -5 && y < 30 ? y : current;
}

function methodNote() {
  return el("details", { class: "method panel" }, el("summary", {}, "Method and data"),
    el("ul", { class: "small" },
      el("li", {}, "One factor: the generic yield at the contract's anchor point (fitted curve: TU, DU, BTS 2Y; FV, OE 5Y; TY, UXY, RX, OAT, IK 10Y; US, WN, UB 30Y). Its move to delivery is drift × T + vol × √T × z, with z standard normal; drift and vol are read off the generic curve at that point. "
        + "Each deliverable's yield at delivery = its forward yield + β × the generic move, β being the bond's beta to the generic yield."),
      el("li", {}, "The futures delivers the lowest price / conversion factor. The points on the z line where the cheapest bond changes are solved exactly, so CTD probabilities are differences of normal CDFs; the fair futures price is the expected lower envelope (Simpson's rule over ±5 standard deviations). Nothing is simulated."),
      el("li", {}, "Bonds can be added to the basket, from the market or by hand (e.g. a new issue). Their conversion factor is computed with the CME formula (UST) or as Eurex does (price per 1 nominal at the 6% notional coupon, 4% for the Buxl, on the delivery date) unless typed in. Check eligibility against the exchange's rules."),
      el("li", {}, "Moving a curve point shifts today's yields of the deliverables by the interpolated change at their maturity; the forward yields then follow from repo. Drift is your expected yield change per year to delivery; vol is the normal (bp) volatility per year, defaulting to the realised 3-month volatility of that curve point."),
      el("li", {}, "Bond yields: TreasuryDirect (UST), Bundesbank (Bunds), Borsa Italiana closing prices (OATs, BTPs). Conversion factors: CME formula (UST), Eurex notified factors. Market futures prices: daily VWAP of the futures leg of Eurex EFP trades; none for UST (CME data cannot be republished), so the UST tiles show the model only."),
      el("li", {}, "Curve anchor (Eurex markets): on each contract's latest EFP day, a deliverable's clean price = futures VWAP × CF + its EFP gross basis VWAP (as on the EURX page). "
        + "Those bonds take the implied yield; other bonds and the generic curve points move by the lot-weighted shift of each contract, interpolated by maturity and flat beyond. "
        + "Gross basis is then the EURX VWAP for traded bonds, and net basis = gross basis − carry is the output. The Bond Monitor uses the same net basis."),
      el("li", {}, "Basis payoff: P&L to delivery of long bond (financed at its repo) and short CF futures per 100 nominal, at today's market futures price (model fair price when there is none). At delivery the futures equals the lowest P/CF, so the position is worth CF × (P/CF − min P/CF) and costs today's net basis. Expected P&L = CF × (futures − fair futures), so a futures trading rich to fair makes the long basis cheap."),
      el("li", {}, "Delivery options (UST): the quality (switch) option is the CTD's forward P/CF less the fair futures. The wildcard is valued as a call per intention day before the last trading day on the CTD's price move after the 2pm settlement (normal, a set share of the day's variance), struck at its gross basis over the tail 1/CF − 1, backward from the last trading day. "
        + "End of month: the switch option over the days after the last trading day with the futures price fixed. Calendar: CME rules with US federal holidays. In the delivery month the page also offers that contract, with CME conversion factors for the current bonds."),
      el("li", {}, "β to generic: regression of each bond's daily yield change on the generic (fitted-curve) yield's change at the anchor point over the last 3 months, clipped to 0.3–2; editable per bond."),
      el("li", {}, "PC factors driver: instead of one generic yield, up to three principal components of the market's curve (level, slope, curvature; PCA page) drive the deliverables. "
        + "Each bond's yield at delivery = its forward yield + Σ its loading at its maturity × the factor's move (drift × T + vol × √T × z, the factors independent). "
        + "Along PC1 the CTD switch points are solved exactly as in the one-factor model; PC2 and PC3 are integrated by 12-point Gauss–Hermite quadrature, so the probabilities and the fair price include CTD switches caused by curve moves. "
        + "Shifts and DV01s on the page are then per 1bp of PC1 (at the tenor that moves most).")));
}
