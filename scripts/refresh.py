"""Refresh all site data (GitHub Actions: weekdays at 10:00, 19:00 and 23:30 London, see
.github/workflows/refresh.yml). Each step runs on its own: if a source fails, its previous file is kept
and the failure is recorded in data/meta.json (shown in the site's status bar).

Run: python scripts/refresh.py
     python scripts/refresh.py --check   (exit 1 if a step has kept failing for ALERT_HOURS, so the
                                          workflow run fails and GitHub sends its failure email)
"""

import json
import os
import sys
import traceback
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import auctions
import cftc
import curves
import dtcc
import eurex_trades
import futures
import history
import markets
import pca
import spreads
import wirp
from common import DATA, write_json

# Order matters: markets use the curves for asset swap spreads; the PCA curves, futures, WIRP and the GP history
# use the market and curve files; the DTCC check reads the archived par swap rates, and swap spreads the
# swap rates and DTCC histories.
STEPS = [
    ("Eurex trades", eurex_trades.build),
    ("Swap curves", curves.build),
    ("DTCC swaps", dtcc.build),
    ("Swap spreads", spreads.build),
    *[(f"Market {code}", lambda code=code: markets.build(code)) for code in markets.SOURCES],
    ("PCA curves", pca.build),
    ("Futures baskets", futures.build),
    ("Auctions", auctions.build),
    ("Policy pricing", wirp.build),
    ("GP history", history.build),
    ("CFTC positioning", cftc.build),
]

# A source that is down for one refresh (a 503, a file not yet published) is normal and only shown in
# the status bar. A step still failing after this long is more likely a bug, so --check alerts.
ALERT_HOURS = 20


def main():
    meta_path = DATA / "meta.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {"steps": {}}
    now = datetime.now(ZoneInfo("Europe/London")).strftime("%Y-%m-%d %H:%M %Z")
    now_utc = datetime.now(timezone.utc).isoformat(timespec="minutes")
    for name, step in STEPS:
        try:
            step()
            meta["steps"][name] = {"ok": True, "at": now}
        except Exception as e:
            traceback.print_exc()
            prev = meta["steps"].get(name, {})
            meta["steps"][name] = {"ok": False, "at": now, "error": f"{type(e).__name__}: {e}"[:300],
                                   "lastGood": prev.get("lastGood") or prev.get("at"),
                                   # first failure of the current run of failures, in UTC
                                   "failingSince": (prev.get("failingSince") if not prev.get("ok", True) else None) or now_utc}
            continue
        meta["steps"][name]["lastGood"] = now
    meta["refreshed"] = now
    # The workflow's slot (morning / evening / night) is done for the day once every step succeeded.
    slot, day = os.environ.get("REFRESH_SLOT"), os.environ.get("REFRESH_DAY")
    if slot and slot != "manual" and day and all(s["ok"] for s in meta["steps"].values()):
        meta.setdefault("slots", {})[slot] = day
    write_json(meta_path, meta)
    failed = [n for n, s in meta["steps"].items() if not s["ok"]]
    print("Refreshed", now, "| failed:", ", ".join(failed) or "none")


def check():
    """Exit 1 if a refresh step has been failing for ALERT_HOURS or more (run after the commit)."""
    meta = json.loads((DATA / "meta.json").read_text())
    cutoff = datetime.now(timezone.utc) - timedelta(hours=ALERT_HOURS)
    stuck = [(n, s) for n, s in meta["steps"].items()
             if not s["ok"] and s.get("failingSince") and datetime.fromisoformat(s["failingSince"]) <= cutoff]
    for name, s in stuck:
        print(f"::error title={name} failing since {s['failingSince']}::{s.get('error', '')}")
    if stuck:
        sys.exit(1)
    print(f"No step failing for {ALERT_HOURS}h or more")


if __name__ == "__main__":
    check() if "--check" in sys.argv else main()
