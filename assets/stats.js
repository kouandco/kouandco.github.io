// Trade statistics shared by the EURX and IVSP pages: robust outlier screens and the two-cluster split of EFS spreads.

export const sum = (xs) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs) => (xs.length ? sum(xs) / xs.length : undefined);
export function quantile(xs, p) {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return undefined;
  const i = (s.length - 1) * p, lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}
export const median = (xs) => quantile(xs, 0.5);

// Outliers are left out of the charts and VWAP but kept, flagged, in the trade table.
// Stage 1 (gross misprints): more than k median absolute deviations, and at least `floor`, from the series median.
export function grossSplit(rows, floor, k = 8) {
  const med = median(rows.map((r) => r.v));
  const mad = median(rows.map((r) => Math.abs(r.v - med))) || 0;
  const limit = Math.max(floor, k * mad);
  return { kept: rows.filter((r) => Math.abs(r.v - med) <= limit), dropped: rows.filter((r) => Math.abs(r.v - med) > limit) };
}
// Matched EFS print in two clusters ~15–30 bp apart on the same swap dates, consistent with €STR OIS vs 6m Euribor
// floating legs (the trade file has no index field). Split them with a 1-D two-means so each VWAP is like-for-like.
export function twoMeans(values) {
  let lo = quantile(values, 0.1), hi = quantile(values, 0.9);
  for (let k = 0; k < 20; k++) {
    const mid = (lo + hi) / 2;
    lo = mean(values.filter((v) => v <= mid)) ?? lo;
    hi = mean(values.filter((v) => v > mid)) ?? hi;
  }
  return { lo, hi, cut: (lo + hi) / 2, split: hi - lo >= 8 };
}

