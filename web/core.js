// Move trees and scoring: a port of opening_study/tree.py and the scoring parts of server.py.
// No DOM here, so it runs in Node for the tests too.
//
// A tree is nested objects. The root is {fen, children} and every other node is
// {san, uci, move_no, color, children}, where move_no is the full-move number the move was
// played on and color the side that played it ("w"/"b"). Trees are keyed by path (move
// order): the key of a move is its UCI line from the root, space-joined. UCI is standard
// (castling e1g1), the same as python-chess, so data from the Python app carries over.

import {
  Chess, castlingSide, normalizeMove, parseFen, makeFen, parseUci, makeUci, makeSan, parseSan,
  parsePgn, startingPosition, chessgroundDests,
} from './vendor/chessops.js';

export const STANDARD_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
export const TO_END = 1e6;

export class TreeError extends Error {}

// ------------------------------------------------------------------ positions

export function posFromFen(fen) {
  const setup = parseFen(String(fen));
  if (setup.isErr) throw new TreeError('bad FEN');
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) throw new TreeError('bad FEN');
  return pos.value;
}
export const fenOf = (pos) => makeFen(pos.toSetup());
/** The first four FEN fields: what identifies a position, whatever the move counters say. */
export const posKey = (fen) => fen.split(' ').slice(0, 4).join(' ');

// chessops writes castling as king-takes-rook (e1h1); everything else here uses e1g1
function stdUci(pos, move) {
  const side = castlingSide(pos, move);
  if (side) return makeUci({ from: move.from, to: (move.from & ~7) + (side === 'h' ? 6 : 2) });
  return makeUci(move);
}

/** A legal chessops move for a UCI string in this position, or undefined. Auto-queens. */
function legalMove(pos, uci) {
  const m = parseUci(String(uci));
  if (!m || !('from' in m)) return undefined;
  for (const cand of [m, m.promotion ? null : { ...m, promotion: 'queen' }]) {
    if (!cand) continue;
    const n = normalizeMove(pos, cand);
    if (pos.isLegal(n)) return n;
  }
  return undefined;
}

function newNode(pos, move) {
  return {
    san: makeSan(pos, move),
    uci: stdUci(pos, move),
    move_no: pos.fullmoves,
    color: pos.turn === 'white' ? 'w' : 'b',
    children: [],
  };
}
const child = (node, uci) => node.children.find((c) => c.uci === uci);

// ------------------------------------------------------------------ building

const NULL_MOVES = new Set(['--', 'Z0', '0000', '@@@@']);

/** Merge every game in a PGN (all variations) into one tree. */
export function treeFromPgn(text) {
  let root = null;
  const errors = [];
  const games = parsePgn(String(text));
  games.forEach((game, gi) => {
    const start = startingPosition(game.headers);
    if (start.isErr) { errors.push(`game ${gi + 1}: bad starting position`); return; }
    const fen = fenOf(start.value);
    if (!game.moves.children.length && !game.headers.size) return;   // nothing in it
    if (root === null) root = { fen, children: [] };
    else if (fen !== root.fen) throw new TreeError(`game ${gi + 1} starts from a different position than game 1`);
    (function add(src, dst, pos) {
      for (const v of src.children) {
        const san = v.data.san;
        if (NULL_MOVES.has(san)) continue;   // null moves: skip the branch
        const move = parseSan(pos, san);
        if (!move) { errors.push(`game ${gi + 1}: illegal san: '${san}' in ${fenOf(pos)}`); continue; }
        const uci = stdUci(pos, move);
        let c = child(dst, uci);
        if (!c) { c = newNode(pos, move); dst.children.push(c); }
        const next = pos.clone();
        next.play(move);
        add(v, c, next);
      }
    })(game.moves, root, start.value);
  });
  if (errors.length) throw new TreeError(`PGN has errors:\n${errors.slice(0, 20).join('\n')}`);
  if (!root || !root.children.length) throw new TreeError('No moves found in the PGN');
  return root;
}

/** Rebuild an attempt sent as {children: [{uci, children}]}, checking legality and adding SAN. */
export function treeFromUcis(startFen, attempt) {
  const root = { fen: startFen, children: [] };
  (function walk(src, dst, pos) {
    for (const c of src.children || []) {
      const move = legalMove(pos, c.uci);
      if (!move) throw new TreeError(`illegal move ${c.uci} in ${fenOf(pos)}`);
      const uci = stdUci(pos, move);
      let n = child(dst, uci);
      if (!n) { n = newNode(pos, move); dst.children.push(n); }
      const next = pos.clone();
      next.play(move);
      walk(c, n, next);
    }
  })(attempt, root, posFromFen(startFen));
  return root;
}

/** A copy of the tree with a fen on every node. */
export function annotateFens(root) {
  return (function walk(node, pos) {
    const out = { ...node, fen: fenOf(pos), children: [] };
    for (const c of node.children) {
      const next = pos.clone();
      next.play(legalMove(pos, c.uci));
      out.children.push(walk(c, next));
    }
    return out;
  })(root, posFromFen(root.fen));
}

// ------------------------------------------------------------------ utils

export function* iterNodes(root) {
  const stack = [...root.children];
  while (stack.length) {
    const n = stack.pop();
    yield n;
    stack.push(...n.children);
  }
}
export const maxMoveNo = (root) => { let m = 0; for (const n of iterNodes(root)) m = Math.max(m, n.move_no); return m; };
export const countNodes = (root) => { let k = 0; for (const _ of iterNodes(root)) k++; return k; };

/** [pathKey, node] for every move. */
export function* walkPaths(root, path = []) {
  for (const c of root.children) {
    const p = [...path, c.uci];
    yield [p.join(' '), c];
    yield* walkPaths(c, p);
  }
}

/** The part of the tree after a line (UCI moves), as a new root {fen, children}. */
export function subtree(root, path) {
  const pos = posFromFen(root.fen);
  let node = root;
  for (const uci of path) {
    node = child(node, uci);
    if (!node) throw new TreeError("the start position isn't in the repertoire");
    pos.play(legalMove(pos, uci));
  }
  return { fen: fenOf(pos), children: node.children };
}

// ------------------------------------------------------------------ scoring

/**
 * Which reference moves a practice run tests: pathKey -> last move number tested below it
 * ("" is the root). Each start adds the moves leading to it and the moves after it, up to
 * x full moves on (null: to the end). [] as a start, or no starts, means the whole tree.
 */
export function scopeFor(reference, starts, x) {
  const limits = new Map();
  const put = (k, end) => limits.set(k, Math.max(limits.get(k) || 0, end));
  for (const path of starts && starts.length ? starts : [[]]) {
    const node = subtree(reference, path);
    const nxt = Number(node.fen.split(' ')[5]);   // move number of the first move after the start
    const end = x == null ? TO_END : nxt + x - 1;
    for (let i = 0; i <= path.length; i++) put(path.slice(0, i).join(' '), end);
    (function below(n, key) {
      for (const c of n.children) {
        if (c.move_no > end) continue;
        const k = [...key, c.uci];
        put(k.join(' '), end);
        below(c, k);
      }
    })(node, path);
  }
  return limits;
}

/**
 * Diff an attempt against the reference. What's tested is every move up to `depth` full
 * moves, or `scope` (see scopeFor). Each node of the merged tree gets a status:
 *   correct – tested, and in both        missing – tested, not in the attempt
 *   extra   – in the attempt, not in the repertoire, within the tested range
 *   beyond  – in the attempt but not tested (past the range, or a repertoire move that
 *             isn't part of this test); not scored
 */
export function compare(reference, attempt, { depth = null, scope = null } = {}) {
  if (!scope) {
    scope = new Map([['', depth]]);
    for (const [k, n] of walkPaths(reference)) if (n.move_no <= depth) scope.set(k, depth);
  }
  const t = { correct: 0, missing: 0, extra: 0, by_color: { w: { correct: 0, missing: 0, extra: 0 }, b: { correct: 0, missing: 0, extra: 0 } } };
  const add = (status, color) => { t[status]++; t.by_color[color][status]++; };
  const join = (key, uci) => (key ? `${key} ${uci}` : uci);
  const strip = (n) => { const { children, ...rest } = n; return rest; };

  function markAll(node, status, limit, key = null) {
    const out = strip(node);
    if (node.move_no > limit) status = 'beyond';
    out.status = status;
    if (status !== 'beyond') add(status, node.color);
    if (status === 'missing') {   // don't reveal repertoire moves outside the test
      out.children = node.children.filter((c) => scope.has(join(key, c.uci)))
        .map((c) => markAll(c, status, limit, join(key, c.uci)));
    } else {
      out.children = node.children.map((c) => markAll(c, status, limit));
    }
    return out;
  }

  function walk(ref, att, key) {
    const kids = [];
    const limit = scope.get(key) || 0;
    const allRef = new Set(ref ? ref.children.map((c) => c.uci) : []);
    const attBy = new Map((att ? att.children : []).map((c) => [c.uci, c]));
    const seen = new Set();
    for (const r of ref ? ref.children : []) {
      const k = join(key, r.uci);
      if (!scope.has(k)) continue;
      const a = attBy.get(r.uci);
      if (!a) { kids.push(markAll(r, 'missing', scope.get(k), k)); continue; }
      seen.add(r.uci);
      const out = strip(r);
      out.status = 'correct';
      add('correct', r.color);
      out.children = walk(r, a, k);
      kids.push(out);
    }
    for (const a of att ? att.children : []) {
      // a repertoire move that isn't part of this test is fine, just not scored
      if (!seen.has(a.uci)) kids.push(markAll(a, allRef.has(a.uci) ? 'beyond' : 'extra', limit));
    }
    return kids;
  }

  const tree = { fen: reference.fen, children: walk(reference, attempt, '') };
  const total = t.correct + t.missing;
  return {
    tree,
    depth: depth == null ? Math.max(...scope.values()) : depth,
    correct: t.correct, missing: t.missing, extra: t.extra, total, by_color: t.by_color,
    // wrong moves count against you as much as forgotten ones
    score: total + t.extra ? Math.round((t.correct / (total + t.extra)) * 1e4) / 1e4 : 1,
    passed: t.missing === 0 && t.extra === 0,
  };
}

// ------------------------------------------------------------------ study state

const ownStatus = (rec, key) => {
  const st = rec.nodes[key];
  return !st ? 'untouched' : st.last === 'correct' ? 'studied' : 'review';
};

/**
 * Each move's colour, judged on the move and everything after it: studied (all of it
 * studied), review (something in it needs review) or untouched. Also own (the move's own
 * status) and done/total (studied moves in the subtree, the move included).
 */
export function lineStatus(rec, tree) {
  const out = new Map();
  (function walk(node, path) {
    let total = 0, done = 0, review = false;
    for (const c of node.children) {
      const p = [...path, c.uci], key = p.join(' ');
      const own = ownStatus(rec, key);
      let [tt, d, r] = walk(c, p);
      tt += 1; d += own === 'studied' ? 1 : 0; r = r || own === 'review';
      out.set(key, { status: d === tt ? 'studied' : r ? 'review' : 'untouched', own, done: d, total: tt });
      total += tt; done += d; review = review || r;
    }
    return [total, done, review];
  })(tree, []);
  return out;
}

/** Notes and names whose text was cleared are kept as dated blanks so a merge can't revive them. */
export const liveNote = (n) => n && (n.comment || (n.tags && n.tags.length)) ? n : null;
export const nameText = (v) => (typeof v === 'string' ? v : v?.name) || '';

export function tagCounts(rec) {
  const out = {};
  for (const note of Object.values(rec.notes || {})) {
    if (!liveNote(note)) continue;
    for (const t of note.tags || []) out[t] = (out[t] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => a[0].toLowerCase().localeCompare(b[0].toLowerCase())));
}

export function summary(rec, tree) {
  const counts = { studied: 0, review: 0, untouched: 0 };
  for (const st of lineStatus(rec, tree).values()) counts[st.status]++;
  const names = {};
  for (const [k, v] of Object.entries(rec.names || {})) if (nameText(v)) names[k] = nameText(v);
  return {
    id: rec.id, name: rec.name, orientation: rec.orientation,
    total_moves: countNodes(tree), max_depth: maxMoveNo(tree), start_fen: tree.fen,
    counts, sessions: (rec.sessions || []).length, names, tags: tagCounts(rec),
  };
}

/** Record a practice result: resultsByKey maps pathKey -> "correct" | "missing". */
export function recordResults(rec, resultsByKey, session, now = Date.now() / 1000) {
  for (const [key, status] of Object.entries(resultsByKey)) {
    const st = rec.nodes[key] || (rec.nodes[key] = { last: status, correct: 0, missed: 0, at: now });
    st.last = status;
    st.at = now;
    st[status === 'correct' ? 'correct' : 'missed']++;
  }
  rec.sessions.push({ at: now, ...session });
}

/** Tidy a tag list: trimmed, one space, max 40 chars, no case-duplicates, existing spellings reused. */
export function tidyTags(tags, known) {
  const byLower = new Map(Object.keys(known).map((t) => [t.toLowerCase(), t]));
  const out = [];
  for (let t of tags) {
    t = String(t).split(/\s+/).filter(Boolean).join(' ').slice(0, 40);
    t = byLower.get(t.toLowerCase()) || t;
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

// ------------------------------------------------------------------ board help

export function dests(fen) {
  const pos = posFromFen(fen);
  const d = {};
  for (const [from, tos] of chessgroundDests(pos)) d[from] = tos;
  return { dests: d, turn: pos.turn, check: pos.isCheck() };
}

export function move(fen, uci) {
  const pos = posFromFen(fen);
  const m = legalMove(pos, uci);
  if (!m) throw new TreeError('illegal move');
  const node = { ...newNode(pos, m) };
  delete node.children;
  pos.play(m);
  node.fen = fenOf(pos);
  return { node };
}

/** Positions in a tree, shallowest first (for analysis). */
export function fensBreadthFirst(tree) {
  const fens = [];
  let level = [tree];
  while (level.length) {
    fens.push(...level.map((n) => n.fen));
    level = level.flatMap((n) => n.children);
  }
  return fens;
}

/** Game-over evaluation, or null if the game goes on. Scores are from White's point of view. */
export function terminalEval(fen) {
  const pos = posFromFen(fen);
  if (pos.isCheckmate()) return { cp: null, mate: 0, winner: pos.turn === 'white' ? 'black' : 'white' };
  if (pos.isEnd()) return { cp: 0, mate: null };
  return null;
}

/** SAN for a UCI line from a position ("Nf3 Nc6 Bb5"). */
export function sanLine(fen, ucis) {
  const pos = posFromFen(fen);
  const out = [];
  for (const u of ucis) {
    const m = legalMove(pos, u);
    if (!m) break;
    out.push(makeSan(pos, m));
    pos.play(m);
  }
  return out;
}
