"""Build data/pca/<code>.json: daily curves at the key-rate tenors, the input of the PCA page and of the PC-factor
options on CTD and BLOT (the PCA itself runs in the browser, so the look-back window can be chosen there).

Government curves (UST, DE, FR, IT): the daily all-bond curve at the key-rate tenors, built as below.
Swap curves (SOFR, ESTR, EUR6M, SONIA): the daily VWAP of spot-starting par swaps at the same tenors from the DTCC
repository (data/history/dtcc.csv, kept by the DTCC step); USD SOFR from the 14:30-16:30 New York window (closest
to the Treasury close, and the cleanest), the day's VWAP where that is missing. Gaps of up to two days are
interpolated and days still incomplete dropped. Single trade prints make these noisier than a fitted curve: a day
more than max(10bp, 6 robust sd) from the median of its neighbours (±2 days) is treated as a bad print and
re-interpolated, and the files ask the browser to clip daily changes at 5 robust standard deviations ("clip").

Works from files only (no network): the yield history kept by the market step (data/history/<market>.csv), the bonds'
maturities (data/history/UST_bonds.csv for Treasuries, data/gp/<market>.json otherwise) and today's Svensson decays
(data/markets/<market>.json), held fixed so the curve points move with the bonds and not with a re-chosen shape.
Each day's curve is fitted exactly as the GP page's generic yields (markets.fit_history).

Run: python scripts/pca.py [UST DE FR IT SOFR]   (any swap code rebuilds all four swap files)
"""

import json

import pandas as pd

from common import DATA, write_json
from markets import fit_history

TENORS = [1, 2, 3, 5, 7, 10, 15, 20, 30]
CODES = ["UST", "DE", "FR", "IT"]
SWAPS = {"SOFR": "USD SOFR", "ESTR": "EUR €STR", "EUR6M": "EUR 6M", "SONIA": "GBP SONIA"}   # code: DTCC index
SWAP_CLIP = 5


def drop_spikes(s, floor=0.10, k=6):
    """NaN out one-day spikes in a level series (%): points far from the median of the surrounding five days."""
    dev = s - s.rolling(5, center=True, min_periods=3).median()
    sd = 1.4826 * (dev - dev.median()).abs().median()
    return s.mask(dev.abs() > max(floor, k * sd))


def bonds_of(code):
    if code == "UST":
        static = pd.read_csv(DATA / "history" / "UST_bonds.csv", dtype={"cusip": str})
        return pd.DataFrame({"id": static.cusip, "maturity": static.maturity})   # UST history columns are CUSIPs
    gp = json.loads((DATA / "gp" / f"{code}.json").read_text())
    return pd.DataFrame([{"id": b["id"], "maturity": b["maturity"]} for b in gp["bonds"]])


def build_swaps():
    dtcc = pd.read_csv(DATA / "history" / "dtcc.csv", index_col=0, parse_dates=True).sort_index()
    for c, ix in SWAPS.items():
        cols = {}
        for t in TENORS:
            day = dtcc.get(f"{ix} {t}Y")
            ny = dtcc.get(f"{ix} {t}Y @NY")
            cols[t] = ny.combine_first(day) if ny is not None and day is not None else day
        df = pd.DataFrame(cols).apply(drop_spikes).interpolate(limit=2, limit_area="inside").dropna()
        write_json(DATA / "pca" / f"{c}.json", {
            "market": c, "kind": "irs", "index": ix, "tenors": TENORS, "clip": SWAP_CLIP,
            "dates": [str(d.date()) for d in df.index],
            "yields": [[round(float(v), 4) for v in row] for row in df.values],
        })
        print(f"PCA {c}: {len(df)} days of {ix} at {len(TENORS)} tenors")


def build(code=None):
    if code in SWAPS:
        return build_swaps()
    if code is None:
        build_swaps()
    for c in [code] if code else CODES:
        yields = pd.read_csv(DATA / "history" / f"{c}.csv", index_col=0, parse_dates=True).dropna(how="all").sort_index()
        curve = json.loads((DATA / "markets" / f"{c}.json").read_text())["curve"]
        taus = tuple(curve["tau"]) if curve["kind"] == "sv" else None
        nodes = fit_history(bonds_of(c), yields, taus, TENORS)
        rows = [[nodes[t][i] for t in TENORS] for i in range(len(yields))]
        keep = [i for i, r in enumerate(rows) if all(v is not None for v in r)]
        write_json(DATA / "pca" / f"{c}.json", {
            "market": c, "kind": "govt", "tenors": TENORS,
            "dates": [str(yields.index[i].date()) for i in keep],
            "yields": [rows[i] for i in keep],
        })
        print(f"PCA {c}: {len(keep)} days of the curve at {len(TENORS)} tenors")


if __name__ == "__main__":
    import sys
    for c in sys.argv[1:] or [None]:
        build(c)
