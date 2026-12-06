"""Bundle the Python app's data/ folder into one file the web app can import.

    .venv/bin/python tools/export_local_data.py [out.json]

Reads every data/<id>.json (repertoires, progress, names, notes) and data/evals.db (the
Stockfish cache) and writes them in the web app's export format. Nothing in data/ is changed.
Import the file in the web app with Data -> Import file.
"""

from __future__ import annotations

import json
import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else DATA / f"opening-study-{time.strftime('%Y-%m-%d')}.json"
    reps = []
    for p in sorted(DATA.glob("*.json")):
        try:
            rec = json.loads(p.read_text())
        except json.JSONDecodeError:
            continue
        if isinstance(rec, dict) and rec.get("id") and rec.get("pgn"):
            rec.setdefault("updated", rec.get("created", 0))
            reps.append(rec)
    evals = {}
    db = DATA / "evals.db"
    if db.exists():
        con = sqlite3.connect(db)
        for pos, cp, mate, best, best_san, pv, depth, engine, at in con.execute(
                "SELECT pos, cp, mate, best, best_san, pv, depth, engine, at FROM evals"):
            evals[pos] = {"cp": cp, "mate": mate, "best": best, "best_san": best_san, "pv": pv,
                          "depth": depth, "engine": engine, "at": at}
        con.close()
    bundle = {"format": "opening-study", "version": 1, "exported_at": time.time(),
              "repertoires": reps, "evals": evals}
    out.write_text(json.dumps(bundle))
    print(f"wrote {out}: {len(reps)} repertoires, {len(evals)} evals")


if __name__ == "__main__":
    main()
