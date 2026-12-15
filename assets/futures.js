// Bond futures: deliverable basket set-up, the parametric CTD model and hedge helpers.
//
// Model. At delivery each deliverable's yield is
//   Y_i(z) = fwd_i + drift(m_i)·T + beta_i · vol(m_i) · √T · z,   z ~ N(0, 1),
// with drift and vol read off the generic curve points at the bond's maturity m_i and fwd_i the
// forward yield implied by today's price and repo. The futures converges to the cheapest P/CF, so
// once the points on the z line where the cheapest bond changes are found exactly, each bond's CTD
// probability is a difference of normal CDFs and the fair futures price is the normal expectation
// of the lower envelope of P/CF (integrated numerically). No simulation is involved. Prices carry a
// convexity adjustment so that with zero drift each bond's expected price equals its forward price.

import { forwardPrice, linear, parseDate, Phi, phi, pricer, repoAt, yearsBetween, yieldFromPrice } from "./bond.js";

export const FUTURES_BY_MARKET = {
  UST: ["TU", "FV", "TY", "UXY", "US", "WN"],
  DE: ["DU", "OE", "RX", "UB"],
  FR: ["OAT"],
  IT: ["BTS", "IK"],
};

// Basis quoting: 32nds for Treasury futures, cents (0.01 points) for Eurex.
export const basisUnit = (market) => (market === "UST" ? { mult: 32, label: "/32" } : { mult: 100, label: "c" });

// Deliverables priced for delivery. `inputs` maps bond id -> {y, beta, cf} overrides; `repo` (%) is the GC rate
// that finances every bond from settlement to delivery, and `repoById` (bond id -> %) a bond's own term repo
// (the CTD's special or boxed rate).
// anchorT: maturity (years) of the generic yield that drives every deliverable (betas = each bond's beta to it);
// without it, each bond moves with the curve's drift and vol at its own maturity.
// pc: principal-component driver instead {at(k, t) loading, drift[k], vol[k] (bp/yr), K}: each deliverable moves by
// its loadings at its maturity; beta is then the PC1 loading (so shifts and DV01s are per 1bp of PC1).
export function prepare(contract, market, { inputs = {}, repo, repoById = {}, anchorT = null, betas = {}, pc = null } = {}) {
  const settle = parseDate(market.settle);
  const delivery = parseDate(contract.delivery);
  const T = Math.max(yearsBetween(settle, delivery), 0);
  const r = repo ?? repoAt(market.repo.points, T);
  const byId = new Map(market.bonds.map((b) => [b.id, b]));
  const bonds = contract.basket.filter((d) => byId.has(d.id)).map((d) => {
    const mb = byId.get(d.id);
    const o = inputs[d.id] ?? {};
    const bond = { coupon: d.coupon, maturity: parseDate(d.maturity), freq: market.freq };
    const spot = pricer(bond.coupon, bond.maturity, settle, bond.freq);
    const atDelivery = pricer(bond.coupon, bond.maturity, delivery, bond.freq);
    const y = o.y ?? mb.yield;
    const cf = o.cf ?? d.cf;
    const clean = spot.price(y);
    const repoRate = repoById[d.id] ?? r;
    const fwdClean = forwardPrice(bond, clean, settle, delivery, repoRate);
    // Repo cost to delivery (price per 100): the forward price at the repo rate minus the one with no financing.
    // carry = clean − forward clean = coupon income − repo cost.
    const repoCost = fwdClean - forwardPrice(bond, clean, settle, delivery, 0);
    const t = yearsBetween(settle, bond.maturity);
    const load = pc ? Array.from({ length: pc.K }, (_, k) => pc.at(k, t)) : null;
    return {
      id: d.id, name: mb.name, coupon: d.coupon, maturity: d.maturity, t,
      y, beta: pc ? load[0] : o.beta ?? betas[d.id] ?? mb.beta ?? 1, load, cf, clean, dv01: spot.dv01(y), repo: repoRate,
      fwdClean, fwdYield: yieldFromPrice(atDelivery.price, fwdClean), price: atDelivery.price,
      ratio0: fwdClean / cf, carry: clean - fwdClean, repoCost,
    };
  });
  return { T, repo: r, settle, delivery, bonds, anchorT: pc ? null : anchorT, pc };
}

// Set a bond's yield so that its forward P/CF equals `target`.
export function yieldForRatio(model, market, id, target) {
  const b = model.bonds.find((x) => x.id === id);
  const settle = model.settle;
  const bond = { coupon: b.coupon, maturity: parseDate(b.maturity), freq: market.freq };
  const spot = pricer(bond.coupon, bond.maturity, settle, bond.freq);
  const f = (y) => forwardPrice(bond, spot.price(y), settle, model.delivery, b.repo) / b.cf;
  return yieldFromPrice(f, target);
}

const Z_MAX = 5;
const STEP = 0.02;

// curve: {drift(t) bp/yr, vol(t) bp/yr}. A model prepared with a PC driver is evaluated on its factors instead.
export function evaluate(model, curve) {
  const { bonds, T } = model;
  if (!bonds.length) return null;
  if (model.pc) return evaluatePC(model);
  const sq = Math.sqrt(T);
  // One factor: the generic yield at the anchor maturity, z its standardised move to delivery; each deliverable
  // moves by beta × that move (drift and vol read at the anchor). Without an anchor, at each bond's own maturity.
  const tA = model.anchorT;
  const muG = tA != null ? (curve.drift(tA) / 100) * T : null, sdG = tA != null ? (curve.vol(tA) / 100) * sq : null;
  const mu = bonds.map((b) => (tA != null ? b.beta * muG : (curve.drift(b.t) / 100) * T));
  const sd = bonds.map((b) => (tA != null ? b.beta * sdG : (b.beta * curve.vol(b.t) / 100) * sq));
  const n = Math.round((2 * Z_MAX) / STEP);
  const simpson = (f) => {
    let s = 0;
    for (let k = 0; k <= n; k++) {
      const z = -Z_MAX + k * STEP;
      s += (k === 0 || k === n ? 1 : k % 2 ? 4 : 2) * f(z) * phi(z);
    }
    return (s * STEP) / 3;
  };
  // Convexity: price is convex in yield, so centring yields on the forward yield would make the expected
  // price exceed the forward price. Subtract that difference so that, with zero drift, E[P] = forward price.
  const convexity = bonds.map((b, i) => simpson((z) => b.price(b.fwdYield + sd[i] * z)) - b.fwdClean);
  const ratio = (i, z) => (bonds[i].price(bonds[i].fwdYield + mu[i] + sd[i] * z) - convexity[i]) / bonds[i].cf;
  const cheapest = (z) => {
    let best = 0, v = Infinity;
    for (let i = 0; i < bonds.length; i++) {
      const r = ratio(i, z);
      if (r < v) { v = r; best = i; }
    }
    return [best, v];
  };
  // Lower envelope on a grid, then exact switch points between grid nodes by bisection.
  const zs = [], ctd = [], env = [];
  for (let k = 0; k <= n; k++) {
    const z = -Z_MAX + k * STEP;
    const [i, v] = cheapest(z);
    zs.push(z); ctd.push(i); env.push(v);
  }
  const switches = [];
  for (let k = 1; k <= n; k++) {
    if (ctd[k] === ctd[k - 1]) continue;
    const a = ctd[k - 1], b = ctd[k];
    let lo = zs[k - 1], hi = zs[k];
    for (let it = 0; it < 40; it++) {
      const mid = (lo + hi) / 2;
      if (ratio(a, mid) <= ratio(b, mid)) lo = mid; else hi = mid;
    }
    switches.push({ z: (lo + hi) / 2, from: a, to: b });
  }
  const prob = new Array(bonds.length).fill(0);
  let left = -Infinity, current = ctd[0];
  for (const s of switches) {
    prob[current] += Phi(s.z) - Phi(left);
    left = s.z; current = s.to;
  }
  prob[current] += 1 - Phi(left);
  // Simpson's rule for E[min P/CF] (tails beyond ±5 sd are negligible).
  let fair = 0;
  for (let k = 0; k <= n; k++) fair += (k === 0 || k === n ? 1 : k % 2 ? 4 : 2) * env[k] * phi(zs[k]);
  fair *= STEP / 3;
  return {
    prob, fair, zs, env, ctd, switches, mu, sd, ratio, muG, sdG,
    nbFair: bonds.map((b) => b.fwdClean - fair * b.cf),
  };
}

// ---------------------------------------------------------------- PC-factor model
//
// Y_i = fwd_i + Σ_k L_k(t_i) · (drift_k · T + vol_k · √T · z_k),  z_k independent N(0, 1),  k = 1..K (K ≤ 3).
// The factors are uncorrelated by construction of the PCA, so they are drawn independently. Conditional on the
// other factors, the cheapest bond along PC1 is found exactly as in the one-factor model (switch points solved,
// probabilities from the normal CDF); PC2 and PC3 are integrated by 12-point Gauss–Hermite quadrature. Prices are
// read off a fine per-bond table of price against yield. The 1-D outputs (switches, envelope, ratio) are along
// PC1 with PC2 and PC3 at their expected path, for the charts; probabilities and the fair price use every factor.

// Probabilists' Gauss–Hermite: E[f(z)] ≈ Σ w f(x) for z ~ N(0, 1).
const GH_X = [-5.500901704468, -4.271825847932, -3.223709828770, -2.259464451001, -1.340375197152, -0.444403001944,
  0.444403001944, 1.340375197152, 2.259464451001, 3.223709828770, 4.271825847932, 5.500901704468];
const GH_W = [1.499927167637e-07, 4.837184922591e-05, 2.203380687533e-03, 2.911668791236e-02, 1.469670480453e-01, 3.216643615128e-01,
  3.216643615128e-01, 1.469670480453e-01, 2.911668791236e-02, 2.203380687533e-03, 4.837184922591e-05, 1.499927167637e-07];
// 8 points and a coarser PC1 grid for the sensitivity sweep (pc.fast), which re-solves the model ~150 times.
const GH8_X = [-4.144547186126, -2.802485861288, -1.636519042435, -0.539079811351, 0.539079811351, 1.636519042435, 2.802485861288, 4.144547186126];
const GH8_W = [1.126145383754e-04, 9.635220120788e-03, 1.172399076618e-01, 3.730122576791e-01, 3.730122576791e-01, 1.172399076618e-01, 9.635220120788e-03, 1.126145383754e-04];

// Cheapest bond along z in [−Z_MAX, Z_MAX] for ratio f(i, z): envelope on a grid, switch points by bisection,
// CTD probabilities as normal CDF differences and E[min] by Simpson's rule.
function line1D(nb, f, step) {
  const n = Math.round((2 * Z_MAX) / step);
  const zs = [], ctd = [], env = [];
  for (let k = 0; k <= n; k++) {
    const z = -Z_MAX + k * step;
    let best = 0, v = Infinity;
    for (let i = 0; i < nb; i++) { const r = f(i, z); if (r < v) { v = r; best = i; } }
    zs.push(z); ctd.push(best); env.push(v);
  }
  const switches = [];
  for (let k = 1; k <= n; k++) {
    if (ctd[k] === ctd[k - 1]) continue;
    const a = ctd[k - 1], b = ctd[k];
    let lo = zs[k - 1], hi = zs[k];
    for (let it = 0; it < 40; it++) {
      const mid = (lo + hi) / 2;
      if (f(a, mid) <= f(b, mid)) lo = mid; else hi = mid;
    }
    switches.push({ z: (lo + hi) / 2, from: a, to: b });
  }
  const prob = new Array(nb).fill(0);
  let left = -Infinity, current = ctd[0];
  for (const s of switches) { prob[current] += Phi(s.z) - Phi(left); left = s.z; current = s.to; }
  prob[current] += 1 - Phi(left);
  let mean = 0;
  for (let k = 0; k <= n; k++) mean += (k === 0 || k === n ? 1 : k % 2 ? 4 : 2) * env[k] * phi(zs[k]);
  return { zs, ctd, env, switches, prob, mean: (mean * step) / 3 };
}

// Price as a function of yield on a fine table over ±10 sd (linear between nodes; the exact pricer outside).
function priceTable(b, centre, sd) {
  const lo = centre - 10 * sd - 0.02, hi = centre + 10 * sd + 0.02, N = 400, h = (hi - lo) / N;   // linear error ~1e-5 of price
  const p = Float64Array.from({ length: N + 1 }, (_, k) => b.price(lo + k * h));
  return (y) => {
    const x = (y - lo) / h;
    if (x < 0 || x >= N) return b.price(y);
    const k = Math.floor(x);
    return p[k] + (p[k + 1] - p[k]) * (x - k);
  };
}

function evaluatePC(model) {
  const { bonds, T, pc } = model;
  const K = pc.K, nb = bonds.length, sq = Math.sqrt(T);
  const m = Array.from({ length: K }, (_, k) => ((pc.drift[k] ?? 0) / 100) * T);    // factor mean move, % (yield units)
  const s = Array.from({ length: K }, (_, k) => ((pc.vol[k] ?? 0) / 100) * sq);     // factor sd, %
  const mu = bonds.map((b) => b.load.reduce((a, l, k) => a + l * m[k], 0));
  const sd = bonds.map((b) => b.load[0] * s[0]);                                     // along PC1
  const sdTot = bonds.map((b) => Math.sqrt(b.load.reduce((a, l, k) => a + (l * s[k]) ** 2, 0)));
  const price = bonds.map((b, i) => priceTable(b, b.fwdYield + mu[i], Math.max(sdTot[i], 0.01)));
  // Convexity: with zero drift each bond's expected price is its forward price (its total variance over all factors).
  const n = Math.round((2 * Z_MAX) / STEP);
  const convexity = bonds.map((b, i) => {
    let acc = 0;
    for (let k = 0; k <= n; k++) {
      const z = -Z_MAX + k * STEP;
      acc += (k === 0 || k === n ? 1 : k % 2 ? 4 : 2) * price[i](b.fwdYield + sdTot[i] * z) * phi(z);
    }
    return (acc * STEP) / 3 - b.fwdClean;
  });
  const ratioAt = (i, dy) => (price[i](bonds[i].fwdYield + mu[i] + dy) - convexity[i]) / bonds[i].cf;
  // Outer nodes: PC2 and PC3 (Gauss–Hermite); one node when the model has PC1 only.
  const [gx, gw, step] = pc.fast ? [GH8_X, GH8_W, 0.1] : [GH_X, GH_W, 0.05];
  let outer = [{ w: 1, off: bonds.map(() => 0) }];
  for (let k = 1; k < K; k++) {
    outer = outer.flatMap((o) => gx.map((x, j) => ({ w: o.w * gw[j], off: o.off.map((v, i) => v + bonds[i].load[k] * s[k] * x) })))
      .filter((o) => o.w > 1e-6);   // the dropped corners hold < 1e-5 of the probability (weights renormalised)
  }
  const prob = new Array(nb).fill(0);
  let fair = 0, wsum = 0;
  for (const o of outer) {
    const r = line1D(nb, (i, z) => ratioAt(i, o.off[i] + sd[i] * z), step);
    r.prob.forEach((p, i) => { prob[i] += o.w * p; });
    fair += o.w * r.mean;
    wsum += o.w;
  }
  prob.forEach((_, i) => { prob[i] /= wsum; });
  fair /= wsum;
  const ratio = (i, z) => ratioAt(i, sd[i] * z);
  const line = line1D(nb, ratio, STEP);
  return {
    prob, fair, zs: line.zs, env: line.env, ctd: line.ctd, switches: line.switches, mu, sd, ratio, muG: m[0], sdG: s[0],
    nbFair: bonds.map((b) => b.fwdClean - fair * b.cf), K, factorMean: m, factorSd: s,
    // Cheapest bond for standardised factor moves z[k] (from their expected path).
    ctdAt: (z) => {
      let best = 0, v = Infinity;
      for (let i = 0; i < nb; i++) {
        const r = ratioAt(i, bonds[i].load.reduce((a, l, k) => a + l * s[k] * (z[k] ?? 0), 0));
        if (r < v) { v = r; best = i; }
      }
      return best;
    },
  };
}

// The basket with today's yields moved by `bp` in the generic yield: each bond by beta × bp.
// Repo is held at the base level.
function shifted(contract, market, opts, base, bp) {
  const inputs = {};
  for (const b of base.bonds) inputs[b.id] = { ...(opts.inputs?.[b.id] ?? {}), y: b.y + (b.beta * bp) / 100 };
  return prepare(contract, market, { ...opts, inputs, repo: base.repo });
}

// Option-adjusted DV01 of the futures (price change per 100 face for a 1bp fall in the generic yield).
export function oaDV01(contract, market, opts, curve, bp = 0) {
  const base = prepare(contract, market, opts);
  const fair = (h) => evaluate(shifted(contract, market, opts, base, bp + h), curve).fair;
  return (fair(-1) - fair(1)) / 2;
}

// CTD probabilities and DV01s across shifts (bp) in today's generic yield: the option-adjusted DV01
// against the DV01 / CF of the bond that is CTD at each level (beta-weighted, per 100 face).
export function sweep(contract, market, opts, curve, shiftsBp) {
  if (opts.pc) opts = { ...opts, pc: { ...opts.pc, fast: true } };   // a picture: lighter quadrature
  const base = prepare(contract, market, opts);
  return shiftsBp.map((bp) => {
    const model = shifted(contract, market, opts, base, bp);
    const c = model.bonds[ctdIndex(model)];
    return {
      shift: bp,
      prob: evaluate(model, curve).prob,
      oaDV01: oaDV01(contract, market, opts, curve, bp),
      ctdDV01: (c.beta * c.dv01) / c.cf,
    };
  });
}

// Generic-curve dynamics from the curve points: drift and vol interpolated linearly in maturity.
export function curveDynamics(nodes) {
  const ts = nodes.map((n) => n.t);
  return { drift: linear(ts, nodes.map((n) => n.drift ?? 0)), vol: linear(ts, nodes.map((n) => n.vol)) };
}

// Today's CTD: lowest forward P/CF.
export const ctdIndex = (model) => model.bonds.reduce((best, b, i, all) => (b.ratio0 < all[best].ratio0 ? i : best), 0);

// Futures DV01 per contract from the CTD: CTD DV01 / CF × contract face / 100.
export const futuresDV01 = (ctd, face) => (ctd.dv01 / ctd.cf) * face / 100;

// Hedge split for a bond of maturity t (years) across futures legs sorted by CTD maturity:
// a bond between two CTDs is hedged by both, weighted linearly by maturity; a bond outside the
// range, or matching a CTD, by the nearest contract alone.
export function hedgeWeights(t, legs) {
  const w = Object.fromEntries(legs.map((l) => [l.code, 0]));
  if (!legs.length) return w;
  if (legs.length === 1 || t <= legs[0].t) { w[legs[0].code] = 1; return w; }
  const last = legs[legs.length - 1];
  if (t >= last.t) { w[last.code] = 1; return w; }
  for (let i = 0; i < legs.length - 1; i++) {
    const a = legs[i], b = legs[i + 1];
    if (t >= a.t && t <= b.t) {
      const x = (t - a.t) / (b.t - a.t);
      if (x < 0.02) w[a.code] = 1;
      else if (x > 0.98) w[b.code] = 1;
      else { w[a.code] = 1 - x; w[b.code] = x; }
      return w;
    }
  }
  return w;
}

// Market futures price (daily VWAP of EFP futures legs): on the market's anchor date if the curve is anchored,
// otherwise on the date of the bond prices.
export function marketFutures(contract, market) {
  const date = market.anchor?.dates[contract.product] ?? market.asOf;
  const price = contract.futures?.vwap?.[date];
  return price == null ? null : { price, date, lots: contract.futures.lots[date] };
}

// ---------------------------------------------------------------- curve anchor

// Anchor a market's bond curve to the futures: for every deliverable with EFP trades on the contract's latest
// futures date, clean price = futures VWAP × CF + gross basis VWAP (as on the EURX page), and the yield that
// price implies at the market's settlement. Those bonds take their implied yield exactly; every other bond, and
// the generic curve points, move by the shift interpolated across the contracts (each contract one point: the
// lot-weighted shift at the lot-weighted maturity of its traded bonds; flat beyond the first and last).
export function curveAnchor(contracts, market) {
  const settle = parseDate(market.settle);
  const byId = new Map(market.bonds.map((b) => [b.id, b]));
  const points = [], perContract = [], dates = {};
  for (const [code, c] of Object.entries(contracts)) {
    if (c.market !== market.market || !c.futures?.vwap || !c.basis) continue;
    const date = Object.keys(c.futures.vwap).sort().reverse().find((d) => c.basket.some((b) => c.basis[b.id]?.[d]));
    if (!date) continue;
    const fut = c.futures.vwap[date];
    const pts = [];
    for (const d of c.basket) {
      const q = c.basis[d.id]?.[date];
      const mb = byId.get(d.id);
      if (!q || !mb) continue;
      const maturity = parseDate(d.maturity);
      const clean = fut * d.cf + q.c / 100;
      const implied = yieldFromPrice(pricer(d.coupon, maturity, settle, market.freq).price, clean);
      pts.push({ id: d.id, name: mb.name, contract: code, date, futures: fut, cf: d.cf, basis: q.c, lots: q.lots,
        t: yearsBetween(settle, maturity), close: mb.yield, implied, shift: implied - mb.yield });
    }
    if (!pts.length) continue;
    dates[c.product] = date;
    points.push(...pts);
    const lots = pts.reduce((a, p) => a + p.lots, 0);
    perContract.push({ contract: code, date, t: pts.reduce((a, p) => a + p.t * p.lots, 0) / lots,
      shift: pts.reduce((a, p) => a + p.shift * p.lots, 0) / lots, lots });
  }
  if (!points.length) return null;
  perContract.sort((a, b) => a.t - b.t);
  const shift = linear(perContract.map((p) => p.t), perContract.map((p) => p.shift));
  const own = new Map();
  for (const p of points) (own.get(p.id) ?? own.set(p.id, []).get(p.id)).push(p);
  // A bond traded against two contracts takes the lot-weighted average of its implied shifts.
  const exact = new Map([...own].map(([id, ps]) => {
    const lots = ps.reduce((a, p) => a + p.lots, 0);
    return [id, ps.reduce((a, p) => a + p.shift * p.lots, 0) / lots];
  }));
  return { points, perContract, dates, shift, bondShift: (id, t) => exact.get(id) ?? shift(t) };
}

// The market with its bond yields and generic curve points moved onto the futures anchor (closing yields kept
// as `closeYield`). Markets without Eurex futures data come back unchanged.
export function anchorMarket(market, contracts) {
  const anchor = curveAnchor(contracts, market);
  if (!anchor) return { ...market, anchor: null };
  const settle = parseDate(market.settle);
  return {
    ...market, anchor,
    bonds: market.bonds.map((b) => ({ ...b, closeYield: b.yield, yield: b.yield + anchor.bondShift(b.id, yearsBetween(settle, parseDate(b.maturity))) })),
    nodes: market.nodes.map((n) => ({ ...n, closeYield: n.yield, yield: n.yield + anchor.shift(n.t) })),
  };
}

// Front-contract summary used by the monitor and hedge pages: CTD, DV01 and net basis
// (market if a futures price exists, else the model's fair value). Pass the anchored market
// (anchorMarket) so that the net basis is the CTD page's: anchored gross basis − carry.
export function contractSummary(code, contract, market, opts = {}) {
  const model = prepare(contract, market, opts);
  if (!model.bonds.length) return null;
  const curve = curveDynamics(market.nodes);
  const res = evaluate(model, curve);
  const i = ctdIndex(model);
  const ctd = model.bonds[i];
  const mkt = marketFutures(contract, market);
  const fut = mkt?.price ?? res.fair;
  return {
    code, contract, model, ctd, prob: res.prob[i],
    futures: fut, futuresSource: mkt ? "market" : "model", futuresDate: mkt?.date,
    netBasis: ctd.fwdClean - fut * ctd.cf,
    fairNetBasis: res.nbFair[i],
    dv01: futuresDV01(ctd, contract.face),
  };
}

// ---------------------------------------------------------------- options within the delivery month (UST)
//
// The fair price above assumes delivery on the last day. Within the delivery month the short holds two more options:
//
// Wildcard. On each intention day while the futures still trades, the invoice price is fixed at the 2pm Chicago
// settlement, but the short can declare delivery hours later. A basis position hedged with 1/CF bonds per futures
// is then long (1/CF − 1) bonds against a fixed futures price. Delivering that day pays a × ΔP − B against waiting,
// with a = |1/CF − 1|, ΔP the CTD's price move after 2pm in the favourable direction (a rally when CF < 1) and
// B the CTD's gross basis: carry still to come plus CF × the value of the options still left. So each day is a
// call on ΔP ~ N(0, σ) struck at B / a, σ = DV01 × daily yield vol × √(share of the day's variance after 2pm),
// valued backward from the last trading day (later days' options raise B and so the strike of earlier ones).
//
// End of month. After the last trading day the futures price is fixed and the short, holding the CTD, can still
// deliver another bond on any day until the last delivery day. Valued as the switch option at the end of that
// window: E[(P_ctd − F × CF_ctd) − min_j (P_j − F × CF_j)], yields moving along the driver over the window.
//
// Values are per 100 futures face (futures price points), undiscounted.

const DAYS_PER_YEAR = 252;
const day = 864e5;

// Normal (bp) yield vol per trading day of each deliverable along the model's driver(s).
function dailyVolBp(model, curve) {
  return model.bonds.map((b) => {
    if (model.pc) return Math.sqrt(b.load.reduce((a, l, k) => a + (l * (model.pc.vol[k] ?? 0)) ** 2, 0)) / Math.sqrt(DAYS_PER_YEAR);
    const v = model.anchorT != null ? curve.vol(model.anchorT) : curve.vol(b.t);
    return (b.beta * v) / Math.sqrt(DAYS_PER_YEAR);
  });
}

export function deliveryOptions(model, curve, contract, { afterHours = 0.2, asOf } = {}) {
  if (!contract.wildcardDays) return null;
  const { bonds } = model;
  const c = ctdIndex(model), ctd = bonds[c];
  const vol = dailyVolBp(model, curve);
  // End of month: one driver move over the window (PC1 for the PC model), each bond by its own loading.
  const eomAll = contract.eomDays ?? [];
  const eomLeft = eomAll.filter((d) => d > asOf).length;
  let eom = 0;
  if (eomLeft > 0) {
    const sq = Math.sqrt(eomLeft);
    const s = bonds.map((b, i) => (model.pc ? (b.load[0] * (model.pc.vol[0] ?? 0)) / Math.sqrt(DAYS_PER_YEAR) : vol[i]) * sq / 100);
    const F = ctd.fwdClean / ctd.cf;
    const n = 400, zMax = 5, h = (2 * zMax) / n;
    for (let k = 0; k <= n; k++) {
      const z = -zMax + k * h;
      const g = bonds.map((b, i) => b.price(b.fwdYield + s[i] * z) - F * b.cf);
      const w = (k === 0 || k === n ? 1 : k % 2 ? 4 : 2) * phi(z);
      eom += w * (g[c] - Math.min(...g));
    }
    eom *= h / 3;
  }
  // Wildcard: backward from the last trading day.
  const a = Math.abs(1 / ctd.cf - 1);
  const sigmaP = (sh) => ctd.dv01 * vol[c] * Math.sqrt(sh);
  const delivery = model.delivery;
  const carryAt = (d) => (model.T > 0 ? (ctd.carry * Math.max((delivery - new Date(`${d}T00:00:00Z`)) / day / 365.25, 0)) / model.T : 0);
  const days = contract.wildcardDays.filter((d) => d > asOf);
  const rows = [];
  let later = eom;
  for (const d of [...days].reverse()) {
    const carry = carryAt(d);
    const B = Math.max(carry, 0) + ctd.cf * later;
    const sd = a * sigmaP(afterHours);
    const k = sd > 0 ? B / sd : Infinity;
    const value = sd > 0 ? sd * (phi(k) - k * (1 - Phi(k))) : 0;
    rows.unshift({ date: d, carry, strike: B, sd, prob: sd > 0 ? 1 - Phi(k) : 0, value });
    later += value;
  }
  const wildcard = rows.reduce((s, r) => s + r.value, 0);
  return {
    ctd, a, volBp: vol[c], afterHours, eom, eomDays: eomLeft, wildcard, rows,
    lastTrading: contract.lastTrading, firstIntention: contract.firstIntention,
    inMonth: asOf >= contract.firstIntention,
  };
}
