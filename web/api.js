// The app's former HTTP API, answered locally: the UI calls api('/api/...') exactly as it did
// against the Python server, and this routes each call to core.js + store.js + engine.js.

import * as core from './core.js';
import { Store, indexedDbBackend, memoryBackend } from './store.js';
import { Job } from './engine.js';

export let store = null;
export let storageError = null;   // why the device's storage couldn't be opened, if it couldn't
let job = null;

export async function init({ backend } = {}) {
  let b = backend;
  storageError = null;
  if (!b) {
    try { b = await indexedDbBackend(); } catch (e) {
      storageError = e?.message || String(e);   // shown to the user: their data may still be there
      b = memoryBackend();
    }
  }
  store = new Store(b);
  await store.load();
  job = new Job(store);
  return store;
}

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// parsed trees, by PGN text (parsing is the slow part)
const trees = new Map();
function treeOf(rec) {
  let t = trees.get(rec.pgn);
  if (!t) {
    t = core.treeFromPgn(rec.pgn);
    if (trees.size > 16) trees.clear();
    trees.set(rec.pgn, t);
  }
  return t;
}
const load = (id) => {
  try { return store.get(id); } catch { throw new ApiError(404, 'repertoire not found'); }
};
const summary = (rec) => core.summary(rec, treeOf(rec));

async function attachEvals(tree) {
  const nodes = [];
  (function walk(n) { nodes.push(n); n.children.forEach(walk); })(tree);
  const found = await store.evals(nodes.filter((n) => n.fen).map((n) => core.posKey(n.fen)));
  for (const n of nodes) {
    const e = n.fen && found[core.posKey(n.fen)];
    if (e) n.eval = { cp: e.cp, mate: e.mate, best: e.best, best_san: e.best_san, pv: e.pv, depth: e.depth };
  }
  return tree;
}

const check = (cond, msg) => { if (!cond) throw new ApiError(400, msg); };
const str = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
const orient = (v) => v === 'white' || v === 'black';
const now = () => Date.now() / 1000;

// ------------------------------------------------------------------ routes

const routes = [
  ['GET', /^\/api\/repertoires$/, () => store.list().map(summary)],

  ['POST', /^\/api\/repertoires$/, async (_, b) => {
    check(str(b.name, 1, 120) && str(b.pgn, 1, 5_000_000), 'name and PGN are required');
    check(!b.orientation || orient(b.orientation), 'orientation must be white or black');
    try { core.treeFromPgn(b.pgn); } catch (e) { throw new ApiError(400, e.message); }
    return summary(await store.create(b.name, b.pgn, b.orientation || 'white'));
  }],

  ['GET', /^\/api\/repertoires\/(\w+)$/, ([id]) => summary(load(id))],

  ['PATCH', /^\/api\/repertoires\/(\w+)$/, async ([id], b) => {
    const rec = load(id);
    if (b.name != null) { check(str(b.name, 1, 120), 'bad name'); rec.name = b.name; }
    if (b.orientation != null) { check(orient(b.orientation), 'bad orientation'); rec.orientation = b.orientation; }
    await store.save(rec);
    return summary(rec);
  }],

  ['DELETE', /^\/api\/repertoires\/(\w+)$/, async ([id]) => { load(id); await store.remove(id); return { ok: true }; }],

  ['POST', /^\/api\/repertoires\/(\w+)\/reset$/, async ([id]) => {
    const rec = load(id);
    Object.assign(rec, { nodes: {}, sessions: [], reset_at: now() });
    await store.save(rec);
    return summary(rec);
  }],

  // full reference tree with FENs and each move's study status
  ['GET', /^\/api\/repertoires\/(\w+)\/tree$/, async ([id]) => {
    const rec = load(id);
    const tree = core.annotateFens(treeOf(rec));
    const line = core.lineStatus(rec, tree);
    for (const [key, node] of core.walkPaths(tree)) {
      Object.assign(node, line.get(key));
      const note = core.liveNote(rec.notes[key]);
      if (note) node.note = { comment: note.comment, tags: note.tags };
      const st = rec.nodes[key];
      if (st) node.stats = { correct: st.correct, missed: st.missed };
    }
    return attachEvals(tree);
  }],

  // name a position; an empty name removes it (kept as a dated blank, for merging)
  ['PUT', /^\/api\/repertoires\/(\w+)\/names$/, async ([id], b) => {
    const rec = load(id);
    check(str(b.fen, 1, 120), 'bad FEN');
    try { core.posFromFen(b.fen); } catch { throw new ApiError(400, 'bad FEN'); }
    const name = String(b.name || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 80);
    rec.names[core.posKey(b.fen)] = { name, at: now() };
    await store.save(rec);
    return summary(rec);
  }],

  // a move's comment and tags; empty both to remove the note
  ['PUT', /^\/api\/repertoires\/(\w+)\/notes$/, async ([id], b) => {
    const rec = load(id);
    check(str(b.path, 4, 4000), 'bad move');
    let found = false;
    for (const [k] of core.walkPaths(treeOf(rec))) if (k === b.path) { found = true; break; }
    if (!found) throw new ApiError(404, 'no such move in this repertoire');
    check(Array.isArray(b.tags || []) && (b.tags || []).length <= 50, 'too many tags');
    check(String(b.comment || '').length <= 20000, 'comment too long');
    const tags = core.tidyTags(b.tags || [], core.tagCounts(rec));
    const comment = String(b.comment || '').trim();
    rec.notes[b.path] = { comment, tags, at: now() };
    await store.save(rec);
    return { summary: summary(rec), note: comment || tags.length ? { comment, tags } : null };
  }],

  // score a practice run (always played from the initial position) and record it
  ['POST', /^\/api\/repertoires\/(\w+)\/submit$/, async ([id], b) => {
    const rec = load(id);
    const ref = treeOf(rec);
    let scope, att;
    try {
      scope = core.scopeFor(ref, b.starts || [], b.x ?? null);
      if (b.pgn) {
        att = core.treeFromPgn(b.pgn);
        if (att.fen !== ref.fen) throw new core.TreeError('the pasted PGN has to start from the initial position');
      } else {
        att = core.treeFromUcis(ref.fen, b.tree || { children: [] });
      }
    } catch (e) { throw new ApiError(400, e.message); }
    const result = core.compare(ref, att, { scope });
    const results = {};
    for (const [k, n] of core.walkPaths(result.tree)) if (n.status === 'correct' || n.status === 'missing') results[k] = n.status;
    core.recordResults(rec, results, { starts: b.starts || [], x: b.x ?? null, correct: result.correct, missing: result.missing, extra: result.extra });
    await store.save(rec);
    result.tree = await attachEvals(core.annotateFens(result.tree));
    result.summary = summary(rec);
    return result;
  }],

  // turn a saved {uci, children} draft back into a full tree
  ['POST', /^\/api\/repertoires\/(\w+)\/replay$/, ([id], b) => {
    const ref = treeOf(load(id));
    try { return core.annotateFens(core.treeFromUcis(b.fen || ref.fen, b.tree)); } catch (e) { throw new ApiError(400, e.message); }
  }],

  ['GET', /^\/api\/engine$/, () => ({ available: typeof Worker !== 'undefined', job: job.status() })],

  ['POST', /^\/api\/repertoires\/(\w+)\/analyse$/, async ([id], b) => {
    const rec = load(id);
    const depth = Math.max(8, Math.min(30, Number(b.depth) || 16));
    try {
      return await job.start(id, rec.name, core.fensBreadthFirst(core.annotateFens(treeOf(rec))), depth);
    } catch (e) { throw new ApiError(e.status || 500, e.message); }
  }],

  ['POST', /^\/api\/engine\/stop$/, () => { job.stop(); return job.status(); }],

  ['POST', /^\/api\/dests$/, (_, b) => {
    try { return core.dests(b.fen); } catch (e) { throw new ApiError(400, e.message); }
  }],

  ['POST', /^\/api\/move$/, (_, b) => {
    try { return core.move(b.fen, b.uci); } catch (e) { throw new ApiError(400, e.message); }
  }],
];

/** Same signature as the old fetch() helper: api(path, {method, body}). */
export async function api(path, opts = {}) {
  const method = opts.method || (opts.body ? 'POST' : 'GET');
  const [p] = path.split('?');
  for (const [m, re, fn] of routes) {
    if (m !== method) continue;
    const match = p.match(re);
    if (match) return structuredClone(await fn(match.slice(1), opts.body || {}));
  }
  throw new ApiError(404, `no route for ${method} ${p}`);
}
