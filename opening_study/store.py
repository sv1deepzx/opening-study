"""Repertoires and per-move study state, one JSON file per repertoire under ``data/``.

``rec["nodes"]`` maps a move's path key (space-joined UCI line from the start)
to ``{"last": "correct"|"missing", "correct": n, "missed": n, "at": ts}``.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
import uuid
from pathlib import Path

DATA_DIR = Path(os.environ.get("OPENING_STUDY_DATA", Path(__file__).resolve().parent.parent / "data"))


def _path(rep_id: str) -> Path:
    if not re.fullmatch(r"[a-f0-9]{12}", rep_id):
        raise KeyError(rep_id)
    return DATA_DIR / f"{rep_id}.json"


def _normalize(rec: dict) -> dict:
    rec.setdefault("nodes", {})
    rec.setdefault("sessions", [])
    rec.setdefault("notes", {})  # move path key -> {"comment": str, "tags": [str]}
    rec.setdefault("names", {})  # position key (first 4 FEN fields) -> name, e.g. "Open Sicilian"
    for old in ("progress", "start_depth", "step"):  # from the stage-ladder version
        rec.pop(old, None)
    return rec


def _write(rec: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=DATA_DIR, suffix=".tmp")
    with os.fdopen(fd, "w") as f:
        json.dump(rec, f, indent=1)
    os.replace(tmp, _path(rec["id"]))


def create(name: str, pgn: str, orientation: str) -> dict:
    rec = _normalize({
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "pgn": pgn,
        "orientation": orientation,
        "created": time.time(),
    })
    _write(rec)
    return rec


def get(rep_id: str) -> dict:
    p = _path(rep_id)
    if not p.exists():
        raise KeyError(rep_id)
    return _normalize(json.loads(p.read_text()))


def save(rec: dict) -> None:
    _write(rec)


def delete(rep_id: str) -> None:
    _path(rep_id).unlink(missing_ok=True)


def all_records() -> list[dict]:
    if not DATA_DIR.exists():
        return []
    recs = [_normalize(json.loads(p.read_text())) for p in DATA_DIR.glob("*.json")]
    return sorted(recs, key=lambda r: r["created"])


def record_results(rec: dict, results: dict[str, str], session: dict) -> None:
    """``results`` maps path key -> "correct" | "missing"."""
    now = time.time()
    for key, status in results.items():
        st = rec["nodes"].setdefault(key, {"last": status, "correct": 0, "missed": 0, "at": now})
        st["last"] = status
        st["at"] = now
        st["correct" if status == "correct" else "missed"] += 1
    rec["sessions"].append({"at": now, **session})
    save(rec)
