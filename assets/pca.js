// Principal components of daily changes in a curve at the key-rate tenors: government curves (UST, Bunds, OATs,
// BTPs: the all-bond fitted curve) and swap curves (SOFR, €STR, 6M Euribor, SONIA: DTCC par swap VWAPs).
// Input: data/pca/<code>.json (scripts/pca.py). Swap files carry "clip": daily changes are clipped to the median ±
// clip robust standard deviations (1.4826 × MAD) per tenor first, so a single off-market print cannot become a factor.
//
// Conventions, the same on every page:
//   - PCA of the covariance of daily changes (bp) over the chosen window.
//   - Each loading vector is scaled so its largest |loading| is 1: one unit of a factor moves the tenor that moves
//     most by 1bp. Signs: PC1 > 0 on average (rates up), PC2 long end − short end > 0 (steepener), PC3 belly −
//     wings > 0 (belly up).
//   - Factor vol is then in bp at that tenor; the factors are uncorrelated over the window by construction.
//   - Loadings at any maturity: linear between the tenors, flat beyond the first and last.

import { loadJSON } from "./common.js";

export const PC_NAMES = ["PC1 level", "PC2 slope", "PC3 curvature"];
// Every curve with a PCA: government curves, then swap curves.
export const CURVES = [
  { code: "UST", label: "UST", name: "US Treasuries", kind: "govt", ccy: "$" },
  { code: "DE", label: "Bund", name: "German Bunds", kind: "govt", ccy: "€" },
  { code: "FR", label: "OAT", name: "French OATs", kind: "govt", ccy: "€" },
  { code: "IT", label: "BTP", name: "Italian BTPs", kind: "govt", ccy: "€" },
  { code: "SOFR", label: "SOFR", name: "USD SOFR swaps", kind: "irs", ccy: "$" },
  { code: "ESTR", label: "€STR", name: "EUR €STR swaps", kind: "irs", ccy: "€" },
  { code: "EUR6M", label: "Euribor 6M", name: "EUR 6M Euribor swaps", kind: "irs", ccy: "€" },
  { code: "SONIA", label: "SONIA", name: "GBP SONIA swaps", kind: "irs", ccy: "£" },
];
export const PC_SHORT = ["PC1", "PC2", "PC3"];
export const WINDOWS = [
  { code: "63", label: "3m" },
  { code: "126", label: "6m" },
  { code: "252", label: "1y" },
  { code: "all", label: "2y" },
];

// Look-back window shared by the PCA, CTD and BLOT pages (this browser).
export function pcaWindow() {
  try { return localStorage.getItem("pcaWindow") ?? "252"; } catch { return "252"; }
}
export function setPcaWindow(w) {
  try { localStorage.setItem("pcaWindow", w); } catch { /* storage unavailable */ }
}

const cache = new Map();
// PCA of one market over a window ("63", "126", "252" or "all" days of changes); cached per market and window.
export function loadPCA(market, window = pcaWindow()) {
  const key = `${market}|${window}`;
  if (!cache.has(key)) cache.set(key, loadJSON(`data/pca/${market}.json`).then((raw) => pca(raw, window)));
  return cache.get(key);
}

export function pca(raw, window = "252") {
  const { tenors, dates } = raw;
  const Y = raw.yields;                                      // days x tenors, %
  const n = tenors.length;
  const allD = clipChanges(Y.slice(1).map((r, i) => r.map((v, j) => (v - Y[i][j]) * 100)), raw.clip);   // daily changes, bp
  const N = window === "all" ? allD.length : Math.min(+window, allD.length);
  const D = allD.slice(-N);
  const { values, vectors } = jacobi(covariance(D));
  const total = values.reduce((a, x) => a + Math.max(x, 0), 0);
  const K = Math.min(3, n);
  const mid = tenors.map((t) => t >= 3 && t <= 10);          // the belly, for the PC3 sign
  const loadings = [], unit = [];
  for (let k = 0; k < K; k++) {
    let v = vectors[k];
    const avg = (f) => v.reduce((a, x, j) => a + (f(j) ? x : 0), 0) / Math.max(1, tenors.filter((_, j) => f(j)).length);
    const sgn = k === 0 ? Math.sign(v.reduce((a, x) => a + x, 0))
      : k === 1 ? Math.sign(v[n - 1] - v[0])
        : Math.sign(avg((j) => mid[j]) - avg((j) => !mid[j]));
    v = v.map((x) => x * (sgn || 1));
    const m = Math.max(...v.map(Math.abs));
    unit.push(v);                               // orthonormal eigenvector, for projections
    const L = v.map((x) => x / m);              // scaled: max |loading| = 1
    L.scale = m;
    loadings.push(L);
  }
  // Factor k's score in loading units: f_k = (u_k · x) × m_k, so x ≈ Σ L_k f_k.
  const volDay = values.slice(0, K).map((lam, k) => Math.sqrt(Math.max(lam, 0)) * loadings[k].scale);
  const at = (k, t) => interp(tenors, loadings[k], t);
  // Factor levels (bp from the window's average curve) for every day of the history, and today's residual: the
  // curve minus its K-factor reconstruction at each tenor (bp; positive = the tenor's yield is high, i.e. cheap).
  const Ywin = Y.slice(-(N + 1));
  const avgLevel = Array.from({ length: n }, (_, j) => Ywin.reduce((a, r) => a + r[j], 0) / Ywin.length);
  const scores = Y.map((r) => unit.map((u, k) => u.reduce((a, x, j) => a + x * (r[j] - avgLevel[j]) * 100, 0) * loadings[k].scale));
  const residual = (r, kUsed = K) => {
    const dev = r.map((v, j) => (v - avgLevel[j]) * 100);
    const f = unit.slice(0, kUsed).map((u, k) => u.reduce((s, x, i) => s + x * dev[i], 0) * loadings[k].scale);
    return dev.map((x, j) => x - f.reduce((a, fk, k) => a + loadings[k][j] * fk, 0));
  };
  // Share of the variance of PC1..PC3 over a rolling window of `len` days of changes, ending on each date.
  const rolling = (len = 63) => {
    const out = [];
    for (let e = len; e <= allD.length; e++) {
      const ev = jacobi(covariance(allD.slice(e - len, e))).values;
      const tot = ev.reduce((a, x) => a + Math.max(x, 0), 0);
      out.push({ date: dates[e], share: ev.slice(0, K).map((x) => Math.max(x, 0) / tot) });
    }
    return out;
  };
  return {
    market: raw.market, kind: raw.kind ?? "govt", clip: raw.clip ?? null, rolling, tenors, dates, yields: Y, days: N, from: dates[dates.length - 1 - N], to: dates[dates.length - 1],
    eigen: values, explained: values.map((x) => Math.max(x, 0) / total),
    loadings, volDay, volYear: volDay.map((v) => v * Math.sqrt(252)), at, scores, avgLevel, residual,
    cumulative: values.slice(0, K).reduce((acc, x) => [...acc, (acc.at(-1) ?? 0) + Math.max(x, 0) / total], []),
  };
}

function covariance(D) {
  const n = D[0].length, N = D.length;
  const mean = Array.from({ length: n }, (_, j) => D.reduce((a, r) => a + r[j], 0) / N);
  return Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) =>
    D.reduce((s, r) => s + (r[a] - mean[a]) * (r[b] - mean[b]), 0) / (N - 1)));
}

// Clip each tenor's daily changes to its median ± k × 1.4826 × MAD (none when k is not set).
function clipChanges(D, k) {
  if (!k) return D;
  const n = D[0].length;
  const bounds = Array.from({ length: n }, (_, j) => {
    const col = D.map((r) => r[j]).sort((a, b) => a - b);
    const med = col[Math.floor(col.length / 2)];
    const dev = col.map((x) => Math.abs(x - med)).sort((a, b) => a - b);
    const sd = 1.4826 * dev[Math.floor(dev.length / 2)];
    return [med - k * sd, med + k * sd];
  });
  return D.map((r) => r.map((x, j) => Math.min(Math.max(x, bounds[j][0]), bounds[j][1])));
}

function interp(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
  let j = 1;
  while (xs[j] < x) j++;
  const w = (x - xs[j - 1]) / (xs[j] - xs[j - 1]);
  return ys[j - 1] * (1 - w) + ys[j] * w;
}

// Eigen-decomposition of a symmetric matrix by cyclic Jacobi rotations; values sorted high to low, vectors as rows.
export function jacobi(S) {
  const n = S.length;
  const A = S.map((r) => [...r]);
  const V = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p][q] ** 2;
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      if (Math.abs(A[p][q]) < 1e-300) continue;
      const theta = (A[q][q] - A[p][p]) / (2 * A[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) {
        const akp = A[k][p], akq = A[k][q];
        A[k][p] = c * akp - s * akq; A[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < n; k++) {
        const apk = A[p][k], aqk = A[q][k];
        A[p][k] = c * apk - s * aqk; A[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < n; k++) {
        const vkp = V[k][p], vkq = V[k][q];
        V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
      }
    }
  }
  const order = A.map((r, i) => [r[i], i]).sort((a, b) => b[0] - a[0]);
  return { values: order.map(([v]) => v), vectors: order.map(([, i]) => V.map((r) => r[i])) };
}
