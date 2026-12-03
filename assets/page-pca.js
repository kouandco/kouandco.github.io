import { $, el, fmt, footnotes, frame, hashParam, plot, segmented, setHash, showError, signClass } from "./common.js";
import { CURVES, PC_NAMES, PC_SHORT, WINDOWS, loadPCA, pcaWindow, setPcaWindow } from "./pca.js";

// Principal components of daily changes in government curves (fitted, all bonds) and swap curves (DTCC par swap
// VWAPs) at the key-rate tenors (data/pca/<code>.json). The same factors drive the PC options on CTD and BLOT.

frame("PCA");
const app = $("#app");
const PC_COLOURS = ["#ff9e1b", "#5fa8ff", "#3ddc84"];
const ROLL = 63;                    // rolling window of the variance-split chart (days of changes)
const curveOf = (c) => CURVES.find((x) => x.code === c);

let mcode = hashParam("m", "UST", CURVES.map((m) => m.code));
let win = hashParam("w", pcaWindow(), WINDOWS.map((w) => w.code));
let kFit = 3;                       // factors in the rich / cheap fit

const marketTabs = el("div"), windowTabs = el("div", { class: "row" });
const tiles = el("div", { class: "tiles" });
const loadChart = el("div", { class: "plot" }), varChart = el("div", { class: "plot" });
const histChart = el("div", { class: "plot" }), rollChart = el("div", { class: "plot" });
const residCtl = el("div", { class: "row", style: { marginBottom: "6px" } });
const residChart = el("div", { class: "plot" }), residTable = el("div");
const tenorTable = el("div"), compare = el("div");
app.append(
  el("div", { class: "page-title" }, el("h1", {}, "Curve PCA"),
    el("span", { class: "muted" }, "principal components of daily changes in government and swap curves: level, slope, curvature")),
  el("div", { class: "row", style: { marginBottom: "8px" } }, marketTabs, windowTabs),
  tiles,
  el("div", { class: "grid cols-2", style: { marginTop: "10px" } },
    el("section", { class: "panel" }, el("h2", {}, "Loadings"), loadChart),
    el("section", { class: "panel" }, el("h2", {}, "Variance explained"), varChart,
      footnotes("Share of the variance of daily changes over the window; Σ = cumulative. The remaining components (the rest to 100%) are left out."))),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, `Variance split over time: rolling ${ROLL} days`), rollChart,
    footnotes(`PCA of each ${ROLL}-day window of daily changes ending on the date: PC1's share on the left axis, PC2 and PC3 on the right. `
      + "A falling PC1 share means level moves explain less and curve moves more. The chosen window is shaded.")),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Factor levels: the curve's distance from its window average"), histChart,
    footnotes("Each day's curve minus the window's average curve, projected on the factors (bp, in loading units). PC1 on the left axis, PC2 and PC3 on the right.",
      "The window is shaded; earlier days use the same factors.")),
  el("section", { class: "panel", style: { marginTop: "10px" } }, el("h2", {}, "Rich / cheap to the factors: today's curve minus its factor fit"), residCtl,
    el("div", { class: "grid cols-2", style: { alignItems: "start" } }, residChart, residTable)),
  el("div", { class: "grid cols-2", style: { marginTop: "10px", alignItems: "start" } },
    el("section", { class: "panel" }, el("h2", {}, "By tenor"), tenorTable),
    el("section", { class: "panel" }, el("h2", {}, "All curves, same window"), compare)),
  methodNote());

// Two groups of curve buttons; picking one in either group selects that curve.
function renderTabs() {
  const group = (kind, label) => [el("span", { class: "amber" }, label),
    segmented(CURVES.filter((c) => c.kind === kind), mcode, (m) => { mcode = m; setHash({ m }); renderTabs(); draw(); })];
  marketTabs.replaceChildren(el("div", { class: "row" }, ...group("govt", "Bonds"), ...group("irs", "IRS")));
}
renderTabs();
windowTabs.append(el("span", { class: "amber" }, "Window"), segmented(WINDOWS, win, (w) => { win = w; setPcaWindow(w); setHash({ w }); draw(); }));
setHash({ m: mcode, w: win });
draw();

async function draw() {
  let P;
  try {
    P = await loadPCA(mcode, win);
  } catch (e) {
    showError(app, e);
    return;
  }
  const winLabel = WINDOWS.find((w) => w.code === win)?.label;
  tiles.replaceChildren(
    tile("Curve", curveOf(mcode).name, `${P.kind === "irs" ? "DTCC par swap VWAPs" : "fitted curve"} at ${P.tenors.join(", ")}Y`),
    tile("Window", `${P.days} days`, `${P.from} – ${P.to}${P.days < (+win || 9e9) ? ` (all the history there is; ${winLabel} asked)` : ""}`),
    ...PC_NAMES.map((n, k) => tile(n, `${(100 * P.explained[k]).toFixed(1)}%`, `vol ${P.volDay[k].toFixed(1)}bp/day · ${P.volYear[k].toFixed(0)}bp/yr`)),
    tile("PC1–3 together", `${(100 * P.cumulative[2]).toFixed(1)}%`, "of the variance of daily changes"));

  // ---- loadings
  plot(loadChart, P.loadings.map((L, k) => ({
    type: "scatter", mode: "lines+markers", name: PC_NAMES[k], x: P.tenors, y: L, line: { color: PC_COLOURS[k], width: 2 },
    hovertemplate: `${PC_SHORT[k]} %{y:.2f} at %{x}Y<extra></extra>`,
  })), { hovermode: "x unified", xaxis: { title: { text: "Maturity (years)" } }, yaxis: { title: { text: "Loading (max |loading| = 1)" }, zeroline: true } }, 340);

  // ---- explained variance: PC1-PC3, each labelled with its share and the cumulative share
  const ev = P.explained.slice(0, 3).map((x) => 100 * x);
  const cum = ev.map((_, k) => ev.slice(0, k + 1).reduce((a, x) => a + x, 0));
  plot(varChart, [{
    type: "bar", x: ev.map((_, k) => `PC${k + 1}`), y: ev, marker: { color: ev.map((_, k) => PC_COLOURS[k] ?? "#5c5c5c") },
    text: ev.map((x, k) => `${x.toFixed(x < 1 ? 2 : 1)}%<br>Σ ${cum[k].toFixed(1)}%`), textposition: "outside", cliponaxis: false,
    hovertemplate: "%{x}: %{y:.2f}% of the variance<extra></extra>",
  }], {
    showlegend: false, margin: { t: 30 },
    yaxis: { title: { text: "% of the variance of daily changes" }, range: [0, 115], tickvals: [0, 20, 40, 60, 80, 100] },
  }, 340);

  // ---- variance split over time
  const roll = P.rolling(ROLL);
  plot(rollChart, [0, 1, 2].map((k) => ({
    type: "scatter", mode: "lines", name: `${PC_NAMES[k]} share`, x: roll.map((r) => r.date), y: roll.map((r) => 100 * r.share[k]), yaxis: k ? "y2" : "y",
    line: { color: PC_COLOURS[k], width: k ? 1.5 : 2 }, hovertemplate: `${PC_SHORT[k]} %{y:.1f}%<extra></extra>`,
  })), {
    hovermode: "x unified",
    shapes: [{ type: "rect", xref: "x", yref: "paper", x0: P.from, x1: P.to, y0: 0, y1: 1, fillcolor: "rgba(255,158,27,0.06)", line: { width: 0 } }],
    yaxis: { title: { text: "PC1 share (%)" } }, yaxis2: { overlaying: "y", side: "right", title: { text: "PC2, PC3 share (%)" }, showgrid: false, rangemode: "tozero" },
  }, 320);

  // ---- factor history
  const wStart = P.dates[P.dates.length - 1 - P.days];
  plot(histChart, P.loadings.map((_, k) => ({
    type: "scatter", mode: "lines", name: PC_NAMES[k], x: P.dates, y: P.scores.map((s) => s[k]), yaxis: k ? "y2" : "y",
    line: { color: PC_COLOURS[k], width: k ? 1.5 : 2 }, hovertemplate: `${PC_SHORT[k]} %{y:+.1f}bp<extra></extra>`,
  })), {
    hovermode: "x unified",
    shapes: [{ type: "rect", xref: "x", yref: "paper", x0: wStart, x1: P.dates.at(-1), y0: 0, y1: 1, fillcolor: "rgba(255,158,27,0.06)", line: { width: 0 } }],
    yaxis: { title: { text: "PC1 (bp)" } }, yaxis2: { overlaying: "y", side: "right", title: { text: "PC2, PC3 (bp)" }, showgrid: false },
  }, 360);

  // ---- rich / cheap
  const today = P.yields.at(-1);
  const res = P.residual(today, kFit);
  // Residual history over the window, for a z-score per tenor.
  const hist = P.yields.slice(-(P.days + 1)).map((r) => P.residual(r, kFit));
  const sd = P.tenors.map((_, j) => Math.sqrt(hist.reduce((a, r) => a + r[j] ** 2, 0) / Math.max(hist.length - 1, 1)));
  residCtl.replaceChildren(el("span", { class: "amber" }, "Fit with"),
    segmented([1, 2, 3].map((k) => ({ code: String(k), label: PC_SHORT.slice(0, k).join("+") })), String(kFit), (k) => { kFit = +k; draw(); }),
    el("span", { class: "muted small" }, `today ${P.to}`));
  plot(residChart, [{
    type: "bar", x: P.tenors.map((t) => `${t}Y`), y: res, marker: { color: res.map((x) => (x > 0 ? "#3ddc84" : "#ff5c5c")) },
    text: res.map((x, j) => `${fmt.s(x, 1)} (z ${fmt.s(sd[j] ? x / sd[j] : 0, 1)})`), textposition: "outside", cliponaxis: false,
    hovertemplate: "%{x}: %{y:+.1f}bp<extra></extra>",
  }], { yaxis: { title: { text: "Yield − factor fit (bp); + = cheap" }, zeroline: true }, showlegend: false }, 320);
  residTable.replaceChildren(el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Tenor", "Yield %", "Window avg %", "Fit bp", "Residual bp", "z"].map((h, i) => el("th", { class: i ? "" : "l" }, h)))),
    el("tbody", {}, P.tenors.map((t, j) => {
      const dev = (today[j] - P.avgLevel[j]) * 100;
      return el("tr", {}, el("td", { class: "l" }, `${t}Y`), el("td", {}, today[j].toFixed(3)), el("td", {}, P.avgLevel[j].toFixed(3)),
        el("td", {}, fmt.s(dev - res[j], 1)), el("td", { class: signClass(res[j], 0.5) }, fmt.s(res[j], 1)),
        el("td", { class: Math.abs(res[j] / (sd[j] || 1)) >= 2 ? "amber" : "" }, fmt.s(sd[j] ? res[j] / sd[j] : 0, 2)));
    })))),
  footnotes(`Today's curve less the window average, minus its projection on ${PC_SHORT.slice(0, kFit).join(", ")}: what the factors do not explain. `
      + "Positive = the tenor's yield is above the fit (cheap), negative = rich.",
    "z: the residual over its standard deviation across the window.",
    P.kind === "irs" ? "Swap curve points are daily trade VWAPs, so a residual can also be one day's unusual prints at a tenor." : null,
    P.kind === "irs" ? null : "The curve points come from a four-parameter Svensson fit (decays held fixed), so the curve has only four independent shapes (PC5–9 explain nothing). "
      + "With three factors the residual is that fourth shape alone, which is why every tenor then shows the same |z|. It is a rich / cheap of the curve's shape, not of single bonds (see BMNT for those)."));

  // ---- by tenor: loadings, vol of daily changes and the share the factors explain
  const D = P.yields.slice(-(P.days + 1));
  const ch = D.slice(1).map((r, i) => r.map((v, j) => (v - D[i][j]) * 100));
  const varT = P.tenors.map((_, j) => { const m = ch.reduce((a, r) => a + r[j], 0) / ch.length; return ch.reduce((a, r) => a + (r[j] - m) ** 2, 0) / (ch.length - 1); });
  const r2 = P.tenors.map((_, j) => P.loadings.reduce((a, L, k) => a + (L[j] * P.volDay[k]) ** 2, 0) / varT[j]);
  tenorTable.replaceChildren(el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Tenor", ...PC_SHORT.map((s) => `${s} loading`), "Vol bp/day", "Explained by PC1–3"].map((h, i) => el("th", { class: i ? "" : "l" }, h)))),
    el("tbody", {}, P.tenors.map((t, j) => el("tr", {}, el("td", { class: "l" }, `${t}Y`),
      ...P.loadings.map((L) => el("td", { class: signClass(L[j], 0.005) }, fmt.s(L[j], 2))),
      el("td", {}, Math.sqrt(varT[j]).toFixed(2)), el("td", {}, `${(100 * Math.min(r2[j], 1)).toFixed(1)}%`)))))),
  footnotes("A tenor's daily change ≈ Σ loading × factor move. Explained: the share of the tenor's variance the three factors account for."));

  // ---- every market on the same window
  const all = await Promise.all(CURVES.map((m) => loadPCA(m.code, win).catch(() => null)));
  compare.replaceChildren(el("div", { class: "table-wrap" }, el("table", { class: "compact" },
    el("thead", {}, el("tr", {}, ["Curve", "Days", ...PC_SHORT.map((s) => `${s} %`), ...PC_SHORT.map((s) => `${s} bp/day`)].map((h, i) => el("th", { class: i ? "" : "l" }, h)))),
    el("tbody", {}, CURVES.map((m, i) => {
      const Q = all[i];
      if (!Q) return el("tr", {}, el("td", { class: "l" }, m.label), el("td", { colspan: 7, class: "muted" }, "unavailable"));
      return el("tr", { class: m.code === mcode ? "hl" : null }, el("td", { class: "l" }, m.label), el("td", {}, String(Q.days)),
        ...Q.explained.slice(0, 3).map((x) => el("td", {}, (100 * x).toFixed(1))), ...Q.volDay.map((v) => el("td", {}, v.toFixed(1))));
    })))),
  footnotes("Bunds: the curve history starts in July 2026, so longer windows use all of it. Swap curves: DTCC history from November 2024."));
}

function tile(k, v, n) {
  return el("div", { class: "tile" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v), el("div", { class: "n" }, n));
}

function methodNote() {
  return el("details", { class: "method panel" }, el("summary", {}, "Method and data"),
    el("ul", { class: "small" },
      el("li", {}, "Curve: each day, the all-bond Svensson curve of the market (the decays held at today's) at 1, 2, 3, 5, 7, 10, 15, 20 and 30 years, fitted as the GP page's generic yields: "
        + "TreasuryDirect (UST), Bundesbank (Bunds), Borsa Italiana closing prices (OATs, BTPs)."),
      el("li", {}, "Swap curves: the daily VWAP of spot-starting par swaps at the same tenors reported to the DTCC repository (SOFR: the 14:30–16:30 New York window, else the day; €STR, 6M Euribor, SONIA: the day). "
        + "Gaps of up to two days are interpolated. Single prints make these noisier than a fitted curve, so each tenor's daily changes are clipped to the median ± 5 robust standard deviations before the PCA."),
      el("li", {}, "PCA: eigenvectors of the covariance of daily changes (bp) over the window. Each loading vector is scaled so its largest |loading| is 1, so a factor's unit and vol are in bp at the tenor that moves most. "
        + "Signs: PC1 up = yields up; PC2 up = long end up relative to the short end (steepener); PC3 up = belly (3–10Y) up relative to the wings."),
      el("li", {}, "Factor levels: today's and each past day's curve minus the window's average curve, projected on the factors."),
      el("li", {}, "Rich / cheap: the part of that distance the chosen factors do not explain, with a z-score against its own history over the window."),
      el("li", {}, "The same factors (and the window chosen here, kept in this browser) drive the PC option on CTD (government curves: CTD probabilities and fair futures from up to three factors) and on BLOT (government or swap curves: risk on PC1–3 and a factor hedge).")));
}
