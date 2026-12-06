"""Stockfish analysis: a cache of evals keyed by position, and one background batch job.

Evals live in ``data/evals.db`` (SQLite), keyed by the first four FEN fields
(pieces, side to move, castling, en passant), so a position reached by several
move orders is analysed once and shared by every repertoire. Scores are stored
from White's point of view: ``cp`` in centipawns, or ``mate`` in moves.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import threading
import time
from pathlib import Path

import chess
import chess.engine

from . import store

ROOT = Path(__file__).resolve().parent.parent


def engine_path() -> str | None:
    """$OPENING_STUDY_ENGINE, else engine/stockfish in the project, else stockfish on PATH."""
    for p in (os.environ.get("OPENING_STUDY_ENGINE"), ROOT / "engine" / "stockfish"):
        if p and Path(p).is_file() and os.access(p, os.X_OK):
            return str(p)
    return shutil.which("stockfish")


def pos_key(fen: str) -> str:
    return " ".join(fen.split()[:4])


# ---------------------------------------------------------------------- cache

def _db() -> sqlite3.Connection:
    store.DATA_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(store.DATA_DIR / "evals.db", timeout=10)
    con.execute("""CREATE TABLE IF NOT EXISTS evals (
        pos TEXT PRIMARY KEY, cp INTEGER, mate INTEGER, best TEXT, best_san TEXT,
        pv TEXT, depth INTEGER, engine TEXT, at REAL)""")
    return con


def lookup(keys: list[str]) -> dict[str, dict]:
    out: dict[str, dict] = {}
    keys = list(set(keys))
    with _db() as con:
        for i in range(0, len(keys), 500):
            chunk = keys[i:i + 500]
            rows = con.execute(
                f"SELECT pos, cp, mate, best, best_san, pv, depth FROM evals WHERE pos IN ({','.join('?' * len(chunk))})",
                chunk)
            for pos, cp, mate, best, best_san, pv, depth in rows:
                out[pos] = {"cp": cp, "mate": mate, "best": best, "best_san": best_san, "pv": pv, "depth": depth}
    return out


def _save(key: str, info: dict, board: chess.Board, engine_name: str) -> None:
    score = info["score"].white()
    pv = info.get("pv") or []
    best = pv[0] if pv else None
    pv_san = board.variation_san(pv[:8]) if pv else ""
    with _db() as con:
        con.execute("INSERT OR REPLACE INTO evals VALUES (?,?,?,?,?,?,?,?,?)", (
            key, score.score(), score.mate(), best.uci() if best else None,
            board.san(best) if best else None, pv_san, info.get("depth"), engine_name, time.time()))


def attach(tree: dict) -> dict:
    """Add ``eval`` to every node of a tree that has ``fen``s (the root included)."""
    nodes = []

    def walk(n):
        nodes.append(n)
        for c in n["children"]:
            walk(c)

    walk(tree)
    found = lookup([pos_key(n["fen"]) for n in nodes if "fen" in n])
    for n in nodes:
        e = found.get(pos_key(n["fen"])) if "fen" in n else None
        if e:
            n["eval"] = e
    return tree


# ------------------------------------------------------------------------ job

class Job:
    """One analysis run at a time, in a background thread."""

    def __init__(self):
        self.lock = threading.Lock()
        self.state = {"running": False, "rep_id": None, "name": None, "done": 0, "total": 0,
                      "depth": 0, "error": None, "finished_at": None}
        self._stop = threading.Event()

    def status(self) -> dict:
        with self.lock:
            return dict(self.state)

    def start(self, rep_id: str, name: str, fens: list[str], depth: int) -> dict:
        path = engine_path()
        if not path:
            raise RuntimeError("Stockfish not found: put it at engine/stockfish or set OPENING_STUDY_ENGINE")
        with self.lock:
            if self.state["running"]:
                raise RuntimeError("an analysis is already running")
            # one entry per position, shallowest first, skipping what's already analysed deep enough
            seen, todo = set(), []
            for fen in fens:
                k = pos_key(fen)
                if k not in seen:
                    seen.add(k)
                    todo.append(fen)
            have = lookup(list(seen))
            todo = [f for f in todo if ((have.get(pos_key(f)) or {}).get("depth") or 0) < depth]
            self.state = {"running": True, "rep_id": rep_id, "name": name, "done": 0, "total": len(todo),
                          "positions": len(seen), "depth": depth, "error": None, "finished_at": None}
            self._stop.clear()
        threading.Thread(target=self._run, args=(path, todo, depth), daemon=True).start()
        return self.status()

    def stop(self) -> None:
        self._stop.set()

    def _run(self, path: str, todo: list[str], depth: int) -> None:
        eng = None
        try:
            eng = chess.engine.SimpleEngine.popen_uci(path)
            threads = max(1, (os.cpu_count() or 2) - 2)
            eng.configure({"Threads": threads, "Hash": 512})
            name = eng.id.get("name", "engine")
            for fen in todo:
                if self._stop.is_set():
                    break
                board = chess.Board(fen)
                if board.is_game_over():
                    score = (chess.engine.PovScore(chess.engine.MateGiven, not board.turn) if board.is_checkmate()
                             else chess.engine.PovScore(chess.engine.Cp(0), board.turn))
                    info = {"score": score, "depth": depth}
                else:
                    info = eng.analyse(board, chess.engine.Limit(depth=depth))
                _save(pos_key(fen), info, board, name)
                with self.lock:
                    self.state["done"] += 1
        except Exception as e:  # report it in the status instead of dying silently
            with self.lock:
                self.state["error"] = str(e) or type(e).__name__
        finally:
            if eng:
                try:
                    eng.quit()
                except Exception:
                    pass
            with self.lock:
                self.state["running"] = False
                self.state["stopped"] = self._stop.is_set()
                self.state["finished_at"] = time.time()


JOB = Job()
