import pytest
from fastapi.testclient import TestClient

from opening_study.tree import (
    TreeError, compare, count_nodes, tree_from_pgn, tree_from_ucis, tree_to_pgn, truncate,
)

REP = """[Event "t"]
1. e4 c5 2. Nf3 Nc6 (2... d6 3. d4) 3. d4 cxd4 4. Nxd4 g6 5. Nc3 (5. c4 Nf6) 5... Bg7 6. Be3 (6. Nxc6 bxc6) 6... Nf6 *
"""


def tree():
    return tree_from_pgn(REP)


def ucis(*lines):
    root = {"children": []}
    for line in lines:
        node = root
        for u in line.split():
            nxt = next((c for c in node["children"] if c["uci"] == u), None)
            if nxt is None:
                nxt = {"uci": u, "children": []}
                node["children"].append(nxt)
            node = nxt
    return root


def test_parse_and_count():
    t = tree()
    assert count_nodes(t) == 18
    assert [c["san"] for c in t["children"][0]["children"][0]["children"][0]["children"]] == ["Nc6", "d6"]


def test_null_moves_and_multiple_games_merge():
    t = tree_from_pgn("1. e4 -- 2. d4 *\n\n1. e4 e5 *\n\n1. d4 d5 *")
    assert count_nodes(t) == 4  # e4, e5, d4, d5 (null branch dropped)


def test_bad_pgn():
    with pytest.raises(TreeError):
        tree_from_pgn("1. e4 e4 *")
    with pytest.raises(TreeError):
        tree_from_pgn("")


def test_compare_perfect_missing_extra_beyond():
    ref = tree()
    att = tree_from_ucis(ref["fen"], ucis(
        "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4",       # correct
        "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4",       # 3...cxd4 doesn't exist at all in ref: extra
        "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4",  # 4.Nxd4 beyond depth 3
    ))
    r = compare(ref, att, 3)
    assert r["missing"] == 0 and r["extra"] == 1 and not r["passed"]
    assert r["correct"] == count_nodes(truncate(ref, 3))
    perfect = tree_from_ucis(ref["fen"], ucis("e2e4 c7c5 g1f3 b8c6 d2d4 c5d4", "e2e4 c7c5 g1f3 d7d6 d2d4"))
    assert compare(ref, perfect, 3)["passed"]
    empty = compare(ref, {"fen": ref["fen"], "children": []}, 3)
    assert empty["correct"] == 0 and empty["missing"] == empty["total"] and empty["score"] == 0

    def deepest(n):
        return max([c["move_no"] for c in n["children"]] + [deepest(c) for c in n["children"]] + [0])
    assert deepest(empty["tree"]) == 3  # missing branches stop at the stage depth


def test_illegal_attempt():
    with pytest.raises(TreeError):
        tree_from_ucis(tree()["fen"], ucis("e2e5"))


def test_pgn_roundtrip():
    t = tree()
    assert count_nodes(tree_from_pgn(tree_to_pgn(t))) == count_nodes(t)


def test_api_flow(tmp_path, monkeypatch):
    from opening_study import store
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    from opening_study.server import app
    c = TestClient(app)
    assert c.post("/api/repertoires", json={"name": "x", "pgn": "1. e4 e4 *"}).status_code == 400
    rep = c.post("/api/repertoires", json={"name": "Dragon", "pgn": REP, "orientation": "black"}).json()
    rid = rep["id"]
    assert rep["counts"] == {"studied": 0, "review": 0, "untouched": 18}

    # moves 1-3, with 2...d6 3.d4 forgotten
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 3, "tree": ucis("e2e4 c7c5 g1f3 b8c6 d2d4 c5d4")}).json()
    assert not r["passed"] and r["correct"] == 6 and r["missing"] == 2
    # a move is only green once it and everything after it is studied; a miss below makes it orange
    assert r["summary"]["counts"] == {"studied": 0, "review": 5, "untouched": 13}
    t = c.get(f"/api/repertoires/{rid}/tree").json()
    nf3 = t["children"][0]["children"][0]["children"][0]
    assert nf3["own"] == "studied" and nf3["status"] == "review" and (nf3["done"], nf3["total"]) == (4, 16)
    assert [(x["own"], x["status"]) for x in nf3["children"]] == [("studied", "untouched"), ("review", "review")]

    # pasted PGN path; fixing the forgotten line flips it to studied
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 3, "pgn": "1. e4 c5 2. Nf3 Nc6 (2... d6 3. d4) 3. d4 cxd4 *"}).json()
    assert r["passed"] and r["summary"]["counts"] == {"studied": 2, "review": 0, "untouched": 16}
    t = c.get(f"/api/repertoires/{rid}/tree").json()
    d6 = t["children"][0]["children"][0]["children"][0]["children"][1]
    assert d6["status"] == "studied" and d6["children"][0]["status"] == "studied"  # the whole 2...d6 line is done

    m = c.post("/api/move", json={"fen": rep["start_fen"], "uci": "e2e4"}).json()
    assert m["node"]["san"] == "e4"
    assert "1. e4" in c.get(f"/api/repertoires/{rid}/pgn?depth=1").text
    assert c.post(f"/api/repertoires/{rid}/reset").json()["counts"]["studied"] == 0


def test_submit_from_start_position(tmp_path, monkeypatch):
    """Practice always starts from the initial position: the moves leading to the start are tested too."""
    from opening_study import store
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    from opening_study.server import app
    c = TestClient(app)
    rid = c.post("/api/repertoires", json={"name": "D", "pgn": REP}).json()["id"]
    chain = "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6"
    start = chain.split()  # after 4...g6, next is move 5
    # one move on: 5.Nc3 Bg7 and 5.c4 Nf6; forget 5.c4. 2...d6 is a repertoire move but not tested.
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 1, "starts": [start],
               "tree": ucis(chain + " b1c3 f8g7", "e2e4 c7c5 g1f3 d7d6")}).json()
    assert (r["correct"], r["missing"], r["extra"]) == (10, 2, 0)
    d6 = r["tree"]["children"][0]["children"][0]["children"][0]["children"][1]
    assert d6["san"] == "d6" and d6["status"] == "beyond"
    t = c.get(f"/api/repertoires/{rid}/tree").json()
    n = t
    for u in start:
        n = next(x for x in n["children"] if x["uci"] == u)
    assert [(x["own"], x["status"]) for x in n["children"]] == [("studied", "untouched"), ("review", "review")]
    # going wrong on the way to the start is an error
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 1, "starts": [start], "tree": ucis("e2e4 c7c5 b1c3")}).json()
    assert (r["correct"], r["missing"], r["extra"]) == (2, 10, 1)
    # a pasted PGN works the same way
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 1, "starts": [start],
               "pgn": "1. e4 c5 2. Nf3 Nc6 3. d4 cxd4 4. Nxd4 g6 5. Nc3 (5. c4 Nf6) 5... Bg7 *"}).json()
    assert r["passed"]
    assert c.post(f"/api/repertoires/{rid}/submit", json={"x": 1, "starts": [["e2e4", "e7e5"]]}).status_code == 400


def test_several_lines(tmp_path, monkeypatch):
    """Several start moves: each one's line, plus x moves after it; other lines aren't tested."""
    from opening_study import store
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    from opening_study.server import app
    c = TestClient(app)
    rid = c.post("/api/repertoires", json={"name": "D", "pgn": REP}).json()["id"]
    starts = [["e2e4", "c7c5", "g1f3", "d7d6"], "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 c2c4".split()]
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 1, "starts": starts, "tree": {"children": []}}).json()
    assert r["missing"] == 12  # e4 c5 Nf3 | d6 3.d4 | Nc6 d4 cxd4 Nxd4 g6 c4 Nf6
    perfect = ucis("e2e4 c7c5 g1f3 d7d6 d2d4", "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 c2c4 g8f6",
                   "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 b1c3 f8g7")  # 5.Nc3 Bg7: not tested, not wrong
    r = c.post(f"/api/repertoires/{rid}/submit", json={"x": 1, "starts": starts, "tree": perfect}).json()
    assert r["passed"] and r["correct"] == 12
    # to the end
    r = c.post(f"/api/repertoires/{rid}/submit", json={"starts": starts[:1], "tree": {"children": []}}).json()
    assert r["missing"] == 5


@pytest.mark.skipif(__import__("opening_study.engine", fromlist=["x"]).engine_path() is None, reason="no Stockfish")
def test_analysis_job(tmp_path, monkeypatch):
    import time
    from opening_study import store
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    from opening_study.server import app
    c = TestClient(app)
    rid = c.post("/api/repertoires", json={"name": "D", "pgn": REP}).json()["id"]
    job = c.post(f"/api/repertoires/{rid}/analyse", json={"depth": 8}).json()
    assert job["running"] and job["total"] == 19  # 18 moves + the initial position, all distinct
    assert c.post(f"/api/repertoires/{rid}/analyse", json={"depth": 8}).status_code == 409
    for _ in range(300):
        if not c.get("/api/engine").json()["job"]["running"]:
            break
        time.sleep(0.1)
    st = c.get("/api/engine").json()["job"]
    assert st["done"] == 19 and not st["error"]
    t = c.get(f"/api/repertoires/{rid}/tree").json()
    assert t["eval"]["depth"] >= 8 and t["eval"]["best"]
    assert t["children"][0]["eval"]["cp"] is not None
    # already analysed deep enough: nothing to do
    assert c.post(f"/api/repertoires/{rid}/analyse", json={"depth": 8}).json()["total"] == 0


def test_position_names(tmp_path, monkeypatch):
    from opening_study import store
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    from opening_study.server import app
    c = TestClient(app)
    rid = c.post("/api/repertoires", json={"name": "Dragon", "pgn": REP}).json()["id"]
    fen = "rnbqkbnr/pp1ppppp/8/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2"  # 1.e4 c5 2.Nf3
    r = c.put(f"/api/repertoires/{rid}/names", json={"fen": fen, "name": "  Open   Sicilian "}).json()
    assert r["names"] == {" ".join(fen.split()[:4]): "Open Sicilian"}  # keyed by position, move counters ignored
    assert c.get(f"/api/repertoires/{rid}").json()["names"] == r["names"]
    assert c.put(f"/api/repertoires/{rid}/names", json={"fen": "nonsense", "name": "x"}).status_code == 400
    assert c.put(f"/api/repertoires/{rid}/names", json={"fen": fen, "name": ""}).json()["names"] == {}


def test_notes_and_tags(tmp_path, monkeypatch):
    from opening_study import store
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    from opening_study.server import app
    c = TestClient(app)
    rid = c.post("/api/repertoires", json={"name": "Dragon", "pgn": REP}).json()["id"]
    url = f"/api/repertoires/{rid}/notes"
    r = c.put(url, json={"path": "e2e4 c7c5 g1f3", "comment": " Main line ", "tags": ["Open Sicilian", " key  move", "open sicilian"]}).json()
    assert r["note"] == {"comment": "Main line", "tags": ["Open Sicilian", "key move"]}  # tidied, no duplicates
    # an existing tag keeps its spelling when reused with different case
    r = c.put(url, json={"path": "e2e4 c7c5", "tags": ["KEY MOVE"]}).json()
    assert r["note"]["tags"] == ["key move"] and r["summary"]["tags"] == {"key move": 2, "Open Sicilian": 1}
    t = c.get(f"/api/repertoires/{rid}/tree").json()
    assert t["children"][0]["children"][0]["children"][0]["note"]["comment"] == "Main line"
    assert c.put(url, json={"path": "e2e4 e7e5", "comment": "x"}).status_code == 404
    assert c.put(url, json={"path": "e2e4 c7c5", "comment": "", "tags": []}).json()["note"] is None
