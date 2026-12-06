"""FastAPI app: serves the UI and the JSON API."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

import chess
from fastapi import FastAPI, HTTPException
from fastapi.responses import HTMLResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import engine, store
from .tree import (
    TreeError,
    annotate_fens,
    compare,
    count_nodes,
    max_move_no,
    tree_from_pgn,
    tree_from_ucis,
    tree_to_pgn,
    truncate,
    subtree,
    scope_for,
    walk_paths,
)

STATIC = Path(__file__).resolve().parent.parent / "static"

app = FastAPI(title="Opening Study")


@app.middleware("http")
async def no_stale_assets(request, call_next):
    """Make the browser revalidate the page and its scripts, so edits show up on reload."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@lru_cache(maxsize=64)
def _tree(pgn: str) -> dict:
    return tree_from_pgn(pgn)


def _load(rep_id: str) -> dict:
    try:
        return store.get(rep_id)
    except KeyError:
        raise HTTPException(404, "repertoire not found")


def _status(rec: dict, key: str) -> str:
    st = rec["nodes"].get(key)
    if not st:
        return "untouched"
    return "studied" if st["last"] == "correct" else "review"


def _line_status(rec: dict, tree: dict) -> dict[str, dict]:
    """Each move's colour, judged on the move *and everything after it*.

    studied   -> this move and every move below it are studied
    review    -> this move or some move below it needs review
    untouched -> otherwise (something here hasn't been studied yet)
    So the ends of lines turn green first and earlier moves follow once
    their whole subtree is done. Also gives ``own`` (the move's own status)
    and ``done``/``total`` (studied moves in the subtree, the move included).
    """
    out: dict[str, dict] = {}

    def walk(node: dict, path: tuple) -> tuple[int, int, bool]:
        total = done = 0
        review = False
        for c in node["children"]:
            p = path + (c["uci"],)
            key = " ".join(p)
            own = _status(rec, key)
            t, d, r = walk(c, p)
            t, d, r = t + 1, d + (own == "studied"), r or own == "review"
            status = "studied" if d == t else "review" if r else "untouched"
            out[key] = {"status": status, "own": own, "done": d, "total": t}
            total, done, review = total + t, done + d, review or r
        return total, done, review

    walk(tree, ())
    return out


def _summary(rec: dict) -> dict:
    tree = _tree(rec["pgn"])
    counts = {"studied": 0, "review": 0, "untouched": 0}
    for st in _line_status(rec, tree).values():
        counts[st["status"]] += 1
    return {
        "id": rec["id"],
        "name": rec["name"],
        "orientation": rec["orientation"],
        "total_moves": count_nodes(tree),
        "max_depth": max_move_no(tree),
        "start_fen": tree["fen"],
        "counts": counts,
        "sessions": len(rec["sessions"]),
        "names": rec["names"],
        "tags": _tag_counts(rec),
    }


def _tag_counts(rec: dict) -> dict[str, int]:
    """Every tag in use, with how many moves carry it (for autocomplete)."""
    out: dict[str, int] = {}
    for note in rec["notes"].values():
        for t in note.get("tags", []):
            out[t] = out.get(t, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: kv[0].lower()))


# ------------------------------------------------------------------ repertoires

class NewRepertoire(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    pgn: str = Field(min_length=1, max_length=5_000_000)
    orientation: str = Field(default="white", pattern="^(white|black)$")


class Settings(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    orientation: str | None = Field(default=None, pattern="^(white|black)$")


@app.get("/api/repertoires")
def list_repertoires():
    return [_summary(r) for r in store.all_records()]


@app.post("/api/repertoires")
def create_repertoire(body: NewRepertoire):
    try:
        _tree(body.pgn)
    except TreeError as e:
        raise HTTPException(400, str(e))
    return _summary(store.create(body.name, body.pgn, body.orientation))


@app.get("/api/repertoires/{rep_id}")
def get_repertoire(rep_id: str):
    return _summary(_load(rep_id))


@app.patch("/api/repertoires/{rep_id}")
def update_repertoire(rep_id: str, body: Settings):
    rec = _load(rep_id)
    rec.update(body.model_dump(exclude_none=True))
    store.save(rec)
    return _summary(rec)


class NameIn(BaseModel):
    fen: str = Field(min_length=1, max_length=120)
    name: str = Field(default="", max_length=80)


@app.put("/api/repertoires/{rep_id}/names")
def set_name(rep_id: str, body: NameIn):
    """Name a position ("Open Sicilian"); an empty name removes it. Every move order that
    reaches the position shows the name."""
    rec = _load(rep_id)
    try:
        chess.Board(body.fen)
    except ValueError:
        raise HTTPException(400, "bad FEN")
    key, name = engine.pos_key(body.fen), " ".join(body.name.split())
    if name:
        rec["names"][key] = name
    else:
        rec["names"].pop(key, None)
    store.save(rec)
    return _summary(rec)


class NoteIn(BaseModel):
    path: str = Field(min_length=4, max_length=4000)   # space-joined UCI line of the move
    comment: str = Field(default="", max_length=20_000)
    tags: list[str] = Field(default_factory=list, max_length=50)


@app.put("/api/repertoires/{rep_id}/notes")
def set_note(rep_id: str, body: NoteIn):
    """A move's comment and tags; empty both to remove the note. A tag that matches an
    existing one apart from case or spacing takes the existing spelling."""
    rec = _load(rep_id)
    if body.path not in {k for k, _ in walk_paths(_tree(rec["pgn"]))}:
        raise HTTPException(404, "no such move in this repertoire")
    known = {t.lower(): t for t in _tag_counts(rec)}
    tags: list[str] = []
    for t in body.tags:
        t = " ".join(t.split())[:40]
        t = known.get(t.lower(), t)
        if t and t.lower() not in {x.lower() for x in tags}:
            tags.append(t)
    comment = body.comment.strip()
    if comment or tags:
        rec["notes"][body.path] = {"comment": comment, "tags": tags}
    else:
        rec["notes"].pop(body.path, None)
    store.save(rec)
    return {"summary": _summary(rec), "note": rec["notes"].get(body.path)}


@app.delete("/api/repertoires/{rep_id}")
def delete_repertoire(rep_id: str):
    _load(rep_id)
    store.delete(rep_id)
    return {"ok": True}


@app.post("/api/repertoires/{rep_id}/reset")
def reset_progress(rep_id: str):
    rec = _load(rep_id)
    rec["nodes"] = {}
    rec["sessions"] = []
    store.save(rec)
    return _summary(rec)


@app.get("/api/repertoires/{rep_id}/tree")
def get_tree(rep_id: str):
    """Full reference tree with FENs and each move's study status."""
    rec = _load(rep_id)
    tree = annotate_fens(_tree(rec["pgn"]))
    line = _line_status(rec, tree)
    for key, node in walk_paths(tree):
        node.update(line[key])
        if key in rec["notes"]:
            node["note"] = rec["notes"][key]
        st = rec["nodes"].get(key)
        if st:
            node["stats"] = {"correct": st["correct"], "missed": st["missed"]}
    return engine.attach(tree)


@app.get("/api/repertoires/{rep_id}/pgn", response_class=PlainTextResponse)
def get_pgn(rep_id: str, depth: int | None = None):
    rec = _load(rep_id)
    tree = _tree(rec["pgn"])
    if depth is not None:
        tree = truncate(tree, depth)
    return tree_to_pgn(tree, {"Event": rec["name"]})


class Attempt(BaseModel):
    # the lines being tested: UCI paths to each start move ([] or none = the whole repertoire)
    starts: list[list[str]] = Field(default_factory=list, max_length=200)
    x: int | None = Field(default=None, ge=1, le=300)  # full moves after each start; None = to the end
    tree: dict | None = None  # {"children": [{"uci", "children"}]}, rooted at the initial position
    pgn: str | None = Field(default=None, max_length=5_000_000)


@app.post("/api/repertoires/{rep_id}/submit")
def submit(rep_id: str, body: Attempt):
    """Score a practice run and update each tested move's status. The run is always played
    from the initial position, so the moves leading to each start are tested too."""
    rec = _load(rep_id)
    ref = _tree(rec["pgn"])
    try:
        scope = scope_for(ref, body.starts, body.x)
        if body.pgn:
            att = tree_from_pgn(body.pgn)
            if att["fen"] != ref["fen"]:
                raise TreeError("the pasted PGN has to start from the initial position")
        else:
            att = tree_from_ucis(ref["fen"], body.tree or {"children": []})
    except TreeError as e:
        raise HTTPException(400, str(e))
    result = compare(ref, att, scope=scope)
    results = {k: n["status"] for k, n in walk_paths(result["tree"])
               if n["status"] in ("correct", "missing")}
    store.record_results(rec, results, {
        "starts": body.starts, "x": body.x,
        "correct": result["correct"], "missing": result["missing"], "extra": result["extra"],
    })
    result["tree"] = engine.attach(annotate_fens(result["tree"]))
    result["summary"] = _summary(rec)
    return result


# ---------------------------------------------------------------------- engine

class AnalyseIn(BaseModel):
    depth: int = Field(default=22, ge=8, le=40)


@app.get("/api/engine")
def engine_status():
    return {"available": engine.engine_path() is not None, "job": engine.JOB.status()}


@app.post("/api/repertoires/{rep_id}/analyse")
def analyse(rep_id: str, body: AnalyseIn):
    """Start a background Stockfish run over every position in the repertoire (shallowest first)."""
    rec = _load(rep_id)
    tree = annotate_fens(_tree(rec["pgn"]))
    fens, level = [], [tree]
    while level:
        fens += [n["fen"] for n in level]
        level = [c for n in level for c in n["children"]]
    try:
        return engine.JOB.start(rep_id, rec["name"], fens, body.depth)
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@app.post("/api/engine/stop")
def stop_analysis():
    engine.JOB.stop()
    return engine.JOB.status()


class Replay(BaseModel):
    fen: str | None = None
    tree: dict


@app.post("/api/repertoires/{rep_id}/replay")
def replay(rep_id: str, body: Replay):
    """Turn a saved ``{uci, children}`` draft back into a full tree for the UI."""
    ref = _tree(_load(rep_id)["pgn"])
    try:
        _board(body.fen or ref["fen"])
        return annotate_fens(tree_from_ucis(body.fen or ref["fen"], body.tree))
    except TreeError as e:
        raise HTTPException(400, str(e))


# ------------------------------------------------------------------ board help

class Position(BaseModel):
    fen: str


class MoveIn(BaseModel):
    fen: str
    uci: str


def _board(fen: str) -> chess.Board:
    try:
        return chess.Board(fen)
    except ValueError:
        raise HTTPException(400, "bad FEN")


def _dests(board: chess.Board) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for m in board.legal_moves:
        out.setdefault(chess.square_name(m.from_square), []).append(chess.square_name(m.to_square))
    return out


@app.post("/api/dests")
def dests(body: Position):
    b = _board(body.fen)
    return {"dests": _dests(b), "turn": "white" if b.turn else "black", "check": b.is_check()}


@app.post("/api/move")
def move(body: MoveIn):
    b = _board(body.fen)
    try:
        m = chess.Move.from_uci(body.uci)
    except ValueError:
        raise HTTPException(400, "bad move")
    if m not in b.legal_moves and m.promotion is None:
        q = chess.Move(m.from_square, m.to_square, chess.QUEEN)  # auto-queen
        if q in b.legal_moves:
            m = q
    if m not in b.legal_moves:
        raise HTTPException(400, "illegal move")
    node = {"san": b.san(m), "uci": m.uci(), "move_no": b.fullmove_number, "color": "w" if b.turn else "b"}
    b.push(m)
    node["fen"] = b.fen()
    return {"node": node}


class ExportIn(BaseModel):
    start_fen: str = chess.STARTING_FEN
    tree: dict
    name: str = "My attempt"


@app.post("/api/export", response_class=PlainTextResponse)
def export(body: ExportIn):
    try:
        tree = tree_from_ucis(body.start_fen, body.tree)
    except TreeError as e:
        raise HTTPException(400, str(e))
    return tree_to_pgn(tree, {"Event": body.name})


# ---------------------------------------------------------------------- static

app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/", response_class=HTMLResponse)
def index():
    """index.html with ?v=<mtime> on our own assets, so a plain reload never shows stale files."""
    html = (STATIC / "index.html").read_text()
    for name in ("app.js", "style.css"):
        v = int((STATIC / name).stat().st_mtime)
        html = html.replace(f"/static/{name}", f"/static/{name}?v={v}")
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})
