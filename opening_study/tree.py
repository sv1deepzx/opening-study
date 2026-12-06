"""Move trees: PGN parsing, depth stages, attempt comparison, PGN export.

A tree is a nested dict.  The root is ``{"fen": <start fen>, "children": [...]}``
and every other node is ``{"san", "uci", "move_no", "color", "children"}``
(``annotate_fens`` adds a ``fen`` per node for the UI)
where ``move_no`` is the full-move number the move was played on and ``color``
is the side that played it ("w"/"b").  Trees are keyed by path (move order):
two lines that transpose into the same position are still different nodes.
"""

from __future__ import annotations

import io
from dataclasses import dataclass, field

import chess
import chess.pgn

STANDARD_FEN = chess.STARTING_FEN


class TreeError(ValueError):
    pass


# --------------------------------------------------------------------- building

def _new_node(board: chess.Board, move: chess.Move) -> dict:
    return {
        "san": board.san(move),
        "uci": move.uci(),
        "move_no": board.fullmove_number,
        "color": "w" if board.turn == chess.WHITE else "b",
        "children": [],
    }


def _child(node: dict, uci: str) -> dict | None:
    for c in node["children"]:
        if c["uci"] == uci:
            return c
    return None


def _add_game_node(src: chess.pgn.GameNode, dst: dict, board: chess.Board) -> None:
    for var in src.variations:
        move = var.move
        if move is None or move == chess.Move.null() or not board.is_legal(move):
            continue  # null moves ("--") and anything odd: skip the branch
        child = _child(dst, move.uci())
        if child is None:
            child = _new_node(board, move)
            dst["children"].append(child)
        board.push(move)
        _add_game_node(var, child, board)
        board.pop()


def tree_from_pgn(pgn_text: str) -> dict:
    """Merge every game in ``pgn_text`` (all variations) into one tree."""
    stream = io.StringIO(pgn_text)
    root: dict | None = None
    errors: list[str] = []
    games = 0
    while True:
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        games += 1
        for err in game.errors:
            errors.append(f"game {games}: {err}")
        fen = game.board().fen()
        if root is None:
            root = {"fen": fen, "children": []}
        elif fen != root["fen"]:
            raise TreeError(f"game {games} starts from a different position than game 1")
        _add_game_node(game, root, game.board())
    if errors:
        raise TreeError("PGN has errors:\n" + "\n".join(errors[:20]))
    if root is None or not root["children"]:
        raise TreeError("No moves found in the PGN")
    return root


def tree_from_ucis(start_fen: str, attempt: dict) -> dict:
    """Rebuild an attempt sent as ``{"children": [{"uci", "children"}, ...]}``,
    checking legality and filling in SAN.  Duplicate siblings are merged."""
    root = {"fen": start_fen, "children": []}
    board = chess.Board(start_fen)

    def walk(src: dict, dst: dict) -> None:
        for c in src.get("children", []):
            try:
                move = chess.Move.from_uci(c["uci"])
            except (KeyError, ValueError):
                raise TreeError(f"bad move {c.get('uci')!r}")
            if not board.is_legal(move):
                raise TreeError(f"illegal move {c['uci']} in {board.fen()}")
            child = _child(dst, move.uci())
            if child is None:
                child = _new_node(board, move)
                dst["children"].append(child)
            board.push(move)
            walk(c, child)
            board.pop()

    walk(attempt, root)
    return root


def annotate_fens(root: dict) -> dict:
    """Return a copy of the tree with a ``fen`` on every node."""
    board = chess.Board(root["fen"])

    def walk(node: dict) -> dict:
        out = {k: v for k, v in node.items() if k != "children"}
        out["fen"] = board.fen()
        kids = []
        for c in node["children"]:
            board.push_uci(c["uci"])
            kids.append(walk(c))
            board.pop()
        out["children"] = kids
        return out

    return walk(root)


# ----------------------------------------------------------------------- utils

def iter_nodes(root: dict):
    stack = list(root["children"])
    while stack:
        n = stack.pop()
        yield n
        stack.extend(n["children"])


def max_move_no(root: dict) -> int:
    return max((n["move_no"] for n in iter_nodes(root)), default=0)


def truncate(root: dict, depth: int) -> dict:
    """Keep moves played on full-move numbers ``<= depth``."""

    def walk(node: dict) -> dict:
        out = {k: v for k, v in node.items() if k != "children"}
        out["children"] = [walk(c) for c in node["children"] if c["move_no"] <= depth]
        return out

    return walk(root)


def count_nodes(root: dict, depth: int | None = None) -> int:
    return sum(1 for n in iter_nodes(root) if depth is None or n["move_no"] <= depth)


def subtree(root: dict, path: list[str]) -> dict:
    """The part of the tree after the line ``path`` (UCI moves), as a new root
    ``{"fen", "children"}``.  Raises TreeError if the line isn't in the tree."""
    board = chess.Board(root["fen"])
    node = root
    for uci in path:
        node = _child(node, uci)
        if node is None:
            raise TreeError("the start position isn't in the repertoire")
        board.push_uci(uci)
    return {"fen": board.fen(), "children": node["children"]}


def walk_paths(root: dict, path: tuple = ()):
    """Yield (path_key, node) for every move; the key is the space-joined UCI line."""
    for c in root["children"]:
        p = path + (c["uci"],)
        yield " ".join(p), c
        yield from walk_paths(c, p)


# ------------------------------------------------------------------- comparing

@dataclass
class Tally:
    correct: int = 0
    missing: int = 0
    extra: int = 0
    by_color: dict = field(default_factory=lambda: {
        "w": {"correct": 0, "missing": 0, "extra": 0},
        "b": {"correct": 0, "missing": 0, "extra": 0},
    })

    def add(self, status: str, color: str) -> None:
        setattr(self, status, getattr(self, status) + 1)
        self.by_color[color][status] += 1


TO_END = 10**6


def scope_for(reference: dict, starts: list[list[str]], x: int | None) -> dict[str, int]:
    """Which reference moves a practice run tests, as ``path key -> last move number tested
    below it`` (``""`` is the root).

    Each start contributes the moves leading to it and the moves after it, up to ``x`` full
    moves on (``None``: to the end of every line). ``[]`` as a start means the whole tree.
    """
    limits: dict[str, int] = {}

    def put(key: str, end: int) -> None:
        limits[key] = max(limits.get(key, 0), end)

    for path in starts or [[]]:
        node = subtree(reference, path)  # raises TreeError if the line isn't in the repertoire
        nxt = int(node["fen"].split()[5])  # move number of the first move after the start
        end = TO_END if x is None else nxt + x - 1
        for i in range(len(path) + 1):  # the line to the start, the start included
            put(" ".join(path[:i]), end)

        def below(n: dict, key: tuple) -> None:
            for c in n["children"]:
                if c["move_no"] <= end:
                    k = key + (c["uci"],)
                    put(" ".join(k), end)
                    below(c, k)

        below(node, tuple(path))
    return limits


def compare(reference: dict, attempt: dict, depth: int | None = None,
            scope: dict[str, int] | None = None) -> dict:
    """Diff an attempt against the reference.

    What's tested is either every move up to ``depth`` full moves, or ``scope`` (see
    :func:`scope_for`). Returns a merged tree where each node has a ``status``:
      correct  – tested, and in both
      missing  – tested, but not in the attempt
      extra    – in the attempt, not in the repertoire, within the tested range
      beyond   – in the attempt but not tested (past the range, or a repertoire move
                 that isn't part of this test); not scored
    Children keep reference order first, then attempt-only moves.
    """
    if scope is None:
        scope = {"": depth}
        for k, n in walk_paths(reference):
            if n["move_no"] <= depth:
                scope[k] = depth
    tally = Tally()
    join = lambda key, uci: f"{key} {uci}" if key else uci

    def mark_all(node: dict, status: str, limit: int, key: str | None = None) -> dict:
        """A whole subtree with one status; ``key`` (missing moves) keeps it to the scope."""
        out = {k: v for k, v in node.items() if k != "children"}
        if node["move_no"] > limit:
            status = "beyond"
        out["status"] = status
        if status != "beyond":
            tally.add(status, node["color"])
        kids = node["children"]
        if status == "missing":  # don't reveal repertoire moves outside the test
            kids = [c for c in kids if join(key, c["uci"]) in scope]
            out["children"] = [mark_all(c, status, limit, join(key, c["uci"])) for c in kids]
        else:
            out["children"] = [mark_all(c, status, limit) for c in kids]
        return out

    def walk(ref: dict | None, att: dict | None, key: str) -> list[dict]:
        kids: list[dict] = []
        limit = scope.get(key, 0)
        all_ref = {c["uci"] for c in ref["children"]} if ref else set()
        ref_kids = [c for c in (ref["children"] if ref else []) if join(key, c["uci"]) in scope]
        att_kids = att["children"] if att else []
        att_by_uci = {c["uci"]: c for c in att_kids}
        seen = set()
        for r in ref_kids:
            k = join(key, r["uci"])
            a = att_by_uci.get(r["uci"])
            if a is None:
                kids.append(mark_all(r, "missing", scope[k], k))
                continue
            seen.add(r["uci"])
            out = {k2: v for k2, v in r.items() if k2 != "children"}
            out["status"] = "correct"
            tally.add("correct", r["color"])
            out["children"] = walk(r, a, k)
            kids.append(out)
        for a in att_kids:
            if a["uci"] not in seen:
                # a repertoire move that isn't part of this test is fine, just not scored
                kids.append(mark_all(a, "beyond" if a["uci"] in all_ref else "extra", limit))
        return kids

    merged = {"fen": reference["fen"], "children": walk(reference, attempt, "")}
    total = tally.correct + tally.missing
    return {
        "tree": merged,
        "depth": max(scope.values()) if depth is None else depth,
        "correct": tally.correct,
        "missing": tally.missing,
        "extra": tally.extra,
        "total": total,
        "by_color": tally.by_color,
        # wrong moves count against you as much as forgotten ones
        "score": round(tally.correct / (total + tally.extra), 4) if total + tally.extra else 1.0,
        "passed": tally.missing == 0 and tally.extra == 0,
    }


# ---------------------------------------------------------------------- export

def tree_to_pgn(root: dict, headers: dict | None = None) -> str:
    game = chess.pgn.Game()
    if root["fen"] != STANDARD_FEN:
        game.setup(chess.Board(root["fen"]))
    for k, v in (headers or {}).items():
        game.headers[k] = v

    def walk(src: dict, dst: chess.pgn.GameNode) -> None:
        for c in src["children"]:
            walk(c, dst.add_variation(chess.Move.from_uci(c["uci"])))

    walk(root, game)
    return str(game.accept(chess.pgn.StringExporter(headers=True, variations=True, comments=False)))
