import { Chessground } from './vendor/chessground.min.js';
import { api as localApi, init, store, storageError } from './api.js';
import { isNative, saveToDocuments, shareFile, BACKUP_NAME, FOLDER } from './native.js';

// ------------------------------------------------------------------ helpers
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const local = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch { } },
};

// Everything runs in the browser: api() answers what the Python server used to (see api.js).
// After a change, the Data button shows whether there's anything not yet exported.
async function api(path, opts = {}) {
  const r = await localApi(path, opts);
  if ((opts.method || (opts.body ? 'POST' : 'GET')) !== 'GET') { updateSyncBadge(); scheduleBackup(); }
  return r;
}

// Android app: a backup file in Documents/OpeningStudy, rewritten a few seconds after each
// change and when the app goes to the background. It outlives the app, even an uninstall.
let backupTimer = null;
function scheduleBackup(delay = 4000) {
  if (!isNative) return;
  clearTimeout(backupTimer);
  backupTimer = setTimeout(autoBackup, delay);
}
async function autoBackup() {
  clearTimeout(backupTimer);
  if (!isNative || storageError || !store || !store.list().length) return;
  const last = local.get('os:backup');
  const { changed_at = 0 } = await store.syncInfo();
  if (last && last.at >= changed_at) return;   // nothing new since the last backup
  try {
    const at = Date.now() / 1000;
    // keep rewriting the same file (after a reinstall that's a new one: see saveToDocuments)
    const name = last?.path?.split('/').pop() || BACKUP_NAME;
    const path = await saveToDocuments(name, JSON.stringify(await store.exportAll({ mark: false })));
    local.set('os:backup', { at, path });
  } catch (e) {
    local.set('os:backup', { ...(last || {}), error: e.message || String(e), failed_at: Date.now() / 1000 });
  }
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ------------------------------------------------------------------ trees
// Node: {id, san, uci, fen, move_no, color, status?, stats?, children, parent}
let nextId = 1;
function link(tree, parent = null) {
  tree.id = nextId++;
  tree.parent = parent;
  tree.children = tree.children || [];
  for (const c of tree.children) link(c, tree);
  return tree;
}
const bare = (n) => ({ uci: n.uci, children: n.children.map(bare) });
const pathOf = (node) => { const p = []; for (let n = node; n && n.parent; n = n.parent) p.unshift(n.uci); return p; };
function follow(tree, path) {
  let n = tree;
  for (const u of path) { const c = n.children.find((x) => x.uci === u); if (!c) break; n = c; }
  return n;
}

// ------------------------------------------------------------------ state
const S = {
  reps: [],
  rep: null,        // summary
  ref: null,        // reference tree with statuses
  mode: 'browse',   // browse | practice | results
  x: 3,             // how many moves forward from the start position
  starts: [],       // UCI lines to each start move being tested ([] = the whole repertoire)
  attempt: null,
  result: null,
  cur: null,
  flipped: false,
  toEnd: false,     // study every move after the start position instead of X moves
  evals: false,     // show engine evals (never during practice)
  folds: { browse: new Set(), practice: new Set(), results: new Set() },  // collapsed nodes, by path key
};
const active = () => (S.mode === 'practice' ? S.attempt : S.mode === 'results' ? S.result.tree : S.ref);
const draftKey = () => `os:draft:${S.rep.id}`;
const saveDraft = () => local.set(draftKey(), { x: S.x, toEnd: S.toEnd, starts: S.starts, tree: bare(S.attempt).children });

// The test: one or more start moves ("lines"). Practice always begins at the initial position,
// so each line's moves up to its start are tested, plus X moves after it (or to the end).
const startNodes = () => (S.starts.length ? S.starts.map((p) => follow(S.ref, p)) : [S.ref]);
const startNode = () => startNodes()[0];
const nextMoveNo = (fen) => Number(fen.split(' ')[5]) || 1;      // move number of the next move
const pathKey = (p) => p.join(' ');
const isStart = (n) => S.starts.some((p) => pathKey(p) === pathKey(pathOf(n)));
function lastMoveBelow(node) {
  let m = nextMoveNo(node.fen);
  (function walk(n) { for (const c of n.children) { m = Math.max(m, c.move_no); walk(c); } })(node);
  return m;
}
// last move number tested after a start move
const endOf = (n) => (S.toEnd ? lastMoveBelow(n) : nextMoveNo(n.fen) + S.x - 1);
const firstMove = () => Math.min(...startNodes().map((n) => nextMoveNo(n.fen)));
const endMove = () => Math.max(...startNodes().map(endOf));
// reference moves in the test -> the last move number tested below them (mirrors scope_for on the server)
function scopeMap() {
  const m = new Map();
  const put = (n, end) => m.set(n, Math.max(m.get(n) || 0, end));
  for (const s of startNodes()) {
    const end = endOf(s);
    for (let n = s; n; n = n.parent) put(n, end);
    (function below(n) { for (const c of n.children) if (c.move_no <= end) { put(c, end); below(c); } })(s);
  }
  return m;
}
function setToEnd(on) {
  S.toEnd = on;
  local.set(`os:toend:${S.rep.id}`, on);
}
const maxX = () => Math.max(1, ...startNodes().map((n) => S.rep.max_depth - nextMoveNo(n.fen) + 1));
function lineText(path, root = S.ref) {
  const out = [];
  let n = root;
  path.forEach((u, i) => {
    n = n.children.find((c) => c.uci === u);
    if (n.color === 'w') out.push(`${n.move_no}.${n.san}`);
    else out.push(i === 0 ? `${n.move_no}…${n.san}` : n.san);
  });
  return out.join(' ');
}
// the end of a line is what identifies it: "… g6 5.Nc3 Bg7 6.Be3"
function shortLine(path, plies = 4, root = S.ref) {
  const tokens = lineText(path, root).split(' ');   // one token per ply
  return tokens.length <= plies ? tokens.join(' ') : `… ${tokens.slice(-plies).join(' ')}`;
}
function setX(v) {
  S.x = Math.max(1, Math.min(maxX(), v || 1));
  local.set(`os:x:${S.rep.id}`, S.x);
}
function setStarts(list) {
  // a start that's the initial position means the whole repertoire
  S.starts = list.some((p) => !p.length) ? [] : list;
  local.set(`os:starts:${S.rep.id}`, S.starts);
  setX(S.x);
}
const setStart = (path) => setStarts([path]);
function toggleStart(path) {
  const k = pathKey(path);
  if (S.starts.some((p) => pathKey(p) === k)) setStarts(S.starts.filter((p) => pathKey(p) !== k));
  else setStarts([...S.starts, path]);
}
// how a line is called in the bar: its name, else its last few moves
const lineLabel = (p) => (p.length ? nameOf(follow(S.ref, p)) || shortLine(p) : 'whole repertoire');

// collapsing: a folded node keeps its own circle but hides everything after it.
// Keys are UCI paths from the active tree's root; only the browse tree's folds are remembered.
const foldKey = (n) => pathOf(n).join(' ');
const folds = () => S.folds[S.mode];
const isFolded = (n) => n.children.length > 0 && folds().has(foldKey(n));
function saveFolds() { if (S.mode === 'browse') local.set(`os:fold:${S.rep.id}`, [...S.folds.browse]); }
// opening a folded move shows one more layer: its replies, each collapsed in turn
function openLayer(n) {
  folds().delete(foldKey(n));
  for (const c of n.children) if (c.children.length) folds().add(foldKey(c));
}
function setFold(n, on) {
  if (!n.children.length) return;
  if (on) folds().add(foldKey(n)); else openLayer(n);
  saveFolds();
}
// collapse at every branch point, so only the first fork of each line shows
function foldAll() {
  folds().clear();
  (function walk(n) { if (n.children.length > 1 && n.parent) folds().add(foldKey(n)); n.children.forEach(walk); })(active());
  // keep the selected move visible
  for (let n = S.cur?.parent; n; n = n.parent) folds().delete(foldKey(n));
  saveFolds();
}
function unfoldAll() { folds().clear(); saveFolds(); }
// expand everything that descends from n
function expandLine(n) {
  (function walk(x) { folds().delete(foldKey(x)); x.children.forEach(walk); })(n);
  saveFolds();
}
const hasFoldBelow = (n) => isFolded(n) || n.children.some(hasFoldBelow);
// make sure a node isn't hidden inside a folded branch
// (open folded moves on the way down one layer at a time, keeping the line itself open)
function reveal(node) {
  const line = [];
  for (let n = node.parent; n; n = n.parent) line.unshift(n);
  if (!line.some(isFolded)) return;
  for (const n of line) if (isFolded(n)) openLayer(n);
  for (const n of line) folds().delete(foldKey(n));
  saveFolds();
}
function findNode(id, n = active()) {
  if (n.id === id) return n;
  for (const c of n.children) { const f = findNode(id, c); if (f) return f; }
  return null;
}
const countBelow = (n) => n.children.reduce((a, c) => a + 1 + countBelow(c), 0);
function hiddenSummary(n) {
  const c = {};
  (function walk(x) { for (const k of x.children) { c[k.status || 'mine'] = (c[k.status || 'mine'] || 0) + 1; walk(k); } })(n);
  const names = { studied: 'studied', review: 'need review', untouched: 'not studied yet', correct: 'correct',
    missing: 'missed', extra: 'not in repertoire', beyond: 'past the depth', mine: 'yours' };
  return Object.entries(c).map(([k, v]) => `${v} ${names[k] || k}`).join(', ');
}

// ------------------------------------------------------------------ engine evals
// n.eval = {cp|mate (White's view), best, best_san, pv, depth} for the position after n
const showEvals = () => S.evals && S.mode !== 'practice';
function fmtEval(e, digits = 1) {
  if (!e) return '';
  if (e.mate != null) return e.mate === 0 ? '#' : `${e.mate > 0 ? '' : '−'}#${Math.abs(e.mate)}`;
  const v = e.cp / 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;
}
const cpOf = (e) => (e.mate != null ? (e.mate > 0 ? 1000 : -1000) : Math.max(-1000, Math.min(1000, e.cp)));
// how much the move cost the side that played it, in centipawns, and the usual ?! ? ?? labels
function moveLoss(n) {
  const p = n.parent;
  if (!p || !p.eval || !n.eval) return null;
  const before = cpOf(p.eval), after = cpOf(n.eval);
  return n.color === 'w' ? before - after : after - before;
}
function judgement(n) {
  const loss = moveLoss(n);
  if (loss == null) return null;
  if (loss >= 200) return { mark: '??', cls: 'blunder', text: 'blunder' };
  if (loss >= 100) return { mark: '?', cls: 'mistake', text: 'mistake' };
  if (loss >= 50) return { mark: '?!', cls: 'inacc', text: 'inaccuracy' };
  return null;
}
function evalLabel(n) {
  if (!showEvals() || !n.eval || !n.parent) return '';
  const j = judgement(n);
  return `<text class="ev ${j ? j.cls : ''}" x="${R - 5}" y="${-R + 1}">${fmtEval(n.eval)}${j ? j.mark : ''}</text>`;
}
function renderEvalBox() {
  const box = $('#evalbox'), n = S.cur;
  if (!showEvals() || !n) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const e = n.eval;
  if (!e) { box.innerHTML = '<span class="muted">No eval for this position yet. Click <b>Analyse</b>.</span>'; return; }
  const white = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cpOf(e))) - 1);   // win-chance curve, like lichess
  const j = n.parent ? judgement(n) : null, loss = n.parent ? moveLoss(n) : null;
  const pb = n.parent?.eval;
  const alt = j && pb?.best_san && pb.best !== n.uci ? ` · engine preferred <b>${esc(pb.best_san)}</b> (${fmtEval(pb, 2)})` : '';
  box.innerHTML = `
    <div class="evbar" title="White ${white.toFixed(0)}%"><i style="width:${white}%"></i></div>
    <div><b class="evnum">${fmtEval(e, 2)}</b> <span class="muted small">depth ${e.depth}</span>
      ${j ? `<span class="evj ${j.cls}">${esc(n.san)}${j.mark} ${j.text} (−${(loss / 100).toFixed(1)})</span>${alt}` : ''}</div>
    ${e.best_san ? `<div class="small">Best: <b>${esc(e.best_san)}</b> <span class="muted">${esc(e.pv || '')}</span></div>` : ''}`;
}
function setEvals(on) {
  S.evals = on;
  local.set('os:evals', on);
  $('#btn-evals').setAttribute('aria-pressed', String(on));
  renderTree(false);
  renderEvalBox();
  renderBoard();
}

// analysis job: one button starts it; a chip shows progress until it finishes
// the browser engine is the lite build and runs single-threaded, so the default is a bit lower
const DEFAULT_DEPTH = 16;
let pollTimer = null;
async function pollEngine() {
  clearTimeout(pollTimer);
  let st;
  try { st = await api('/api/engine'); } catch { return; }
  const chip = $('#engine-chip'), btn = $('#btn-analyse'), j = st.job;
  btn.classList.toggle('hidden', j.running || !st.available);
  if (!st.available) btn.title = "Stockfish can't run in this browser";
  if (j.running) {
    chip.classList.remove('hidden');
    chip.innerHTML = `<span class="spin"></span>Analysing ${esc(j.name || '')} · ${j.done}/${j.total} <button id="b-stop" class="ghost small">Stop</button>`;
    $('#b-stop').onclick = async () => { await api('/api/engine/stop', { method: 'POST' }); pollEngine(); };
    pollTimer = setTimeout(pollEngine, 2000);
    // refresh evals now and then while it runs
    if (S.rep && j.rep_id === S.rep.id && S.mode === 'browse' && S.evals && j.done - (pollEngine.shown || 0) >= 25) {
      pollEngine.shown = j.done;
      refreshEvals();
    }
  } else {
    chip.classList.add('hidden');
    if (j.finished_at && j.finished_at !== pollEngine.lastFinished) {
      const first = pollEngine.lastFinished === undefined;
      pollEngine.lastFinished = j.finished_at;
      if (!first) {
        toast(j.error ? `Analysis failed: ${j.error}` : `Analysis ${j.stopped ? 'stopped' : 'done'}: ${j.done} position${j.done === 1 ? '' : 's'}`);
        if (S.rep && j.rep_id === S.rep.id) refreshEvals();
      }
    } else if (pollEngine.lastFinished === undefined) pollEngine.lastFinished = j.finished_at;
  }
}
// pull fresh evals into the current trees without disturbing the view
async function refreshEvals() {
  if (S.mode !== 'browse') return;
  const path = pathOf(S.cur);
  S.ref = link(await api(`/api/repertoires/${S.rep.id}/tree`));
  S.cur = follow(S.ref, path);
  renderTree(false); renderEvalBox(); renderBoard();
}
async function startAnalysis() {
  const depth = Number(local.get('os:depth')) || DEFAULT_DEPTH;
  try {
    const j = await api(`/api/repertoires/${S.rep.id}/analyse`, { body: { depth } });
    if (!j.total) { toast(`All ${j.positions} positions are already analysed to depth ${depth}`); return; }
    if (!S.evals) setEvals(true);
    toast(`Analysing ${j.total} positions. Keep this page open; a stopped run carries on where it left off.`);
    pollEngine.lastFinished = null;
    pollEngine.shown = 0;
    pollEngine();
  } catch (e) { toast(e.message); }
}

// ------------------------------------------------------------------ board
const destCache = new Map();
async function destsFor(fen) {
  if (!destCache.has(fen)) destCache.set(fen, await api('/api/dests', { body: { fen } }));
  return destCache.get(fen);
}

const cg = Chessground($('#board'), {
  coordinates: true,
  animation: { duration: 150 },
  highlight: { lastMove: true, check: true },
  movable: { free: false, showDests: true, events: { after: onBoardMove } },
  premovable: { enabled: false },
});

async function renderBoard() {
  const n = S.cur;
  const info = await destsFor(n.fen);
  if (n !== S.cur) return;
  const canMove = S.mode !== 'results';
  const base = S.rep.orientation;
  cg.set({
    fen: n.fen,
    orientation: S.flipped ? (base === 'white' ? 'black' : 'white') : base,
    turnColor: info.turn,
    lastMove: n.uci ? [n.uci.slice(0, 2), n.uci.slice(2, 4)] : undefined,
    check: info.check ? info.turn : false,
    movable: { color: canMove ? info.turn : undefined, dests: canMove ? new Map(Object.entries(info.dests)) : new Map() },
  });
  const best = showEvals() && n.eval?.best;
  cg.setAutoShapes(best ? [{ orig: best.slice(0, 2), dest: best.slice(2, 4), brush: 'paleBlue' }] : []);
}

async function onBoardMove(orig, dest) {
  const n = S.cur;
  const uci = orig + dest;
  const existing = n.children.find((c) => c.uci.slice(0, 4) === uci);
  if (existing) return select(existing);
  if (S.mode === 'browse') { toast('Not in the repertoire'); return renderBoard(); }
  try {
    const r = await api('/api/move', { body: { fen: n.fen, uci } });
    if (r.node.move_no > endMove()) { toast(`Practice stops at move ${endMove()}`); return renderBoard(); }
    const child = link({ ...r.node, children: [] }, n);
    n.children.push(child);
    saveDraft();
    select(child);
  } catch (e) {
    toast(e.message);
    renderBoard();
  }
}

// ------------------------------------------------------------------ navigation
function select(node, { scroll = true } = {}) {
  if (!node) return;
  if (node !== S.cur && $('#tag-input').value.trim()) commitTagInput();   // a half-typed tag belongs to the old move
  reveal(node);
  S.cur = node;
  renderBoard();
  renderTree(scroll);
  renderLine();
  renderEvalBox();
  renderNotes();
  $('#btn-delete').disabled = S.mode !== 'practice' || !node.parent;
  $('#btn-name').disabled = S.mode === 'practice' || !node.fen;
  const sb = $('#b-setstart');
  if (sb) sb.disabled = S.starts.length === 1 && isStart(node);
  const ab = $('#b-addline');
  if (ab) { ab.disabled = !node.parent; ab.textContent = isStart(node) ? '− Remove line' : '+ Add line'; }
}
function nav(where) {
  const n = S.cur;
  if (where === 'back') select(n.parent || n);
  else if (where === 'fwd') select(n.children[0] || n);
  else if (where === 'start') select(active());
  else if (where === 'end') { let x = n; while (x.children[0]) x = x.children[0]; select(x); }
  else if (where === 'up' || where === 'down') {
    if (!n.parent) return;
    const sib = n.parent.children, i = sib.indexOf(n);
    select(sib[i + (where === 'up' ? -1 : 1)] || n);
  } else if (where === 'flip') { S.flipped = !S.flipped; renderBoard(); }
}
function deleteCurrent() {
  if (S.mode !== 'practice' || !S.cur.parent) return;
  const n = S.cur, p = n.parent;
  p.children.splice(p.children.indexOf(n), 1);
  saveDraft();
  select(p);
}

// ------------------------------------------------------------------ header + bar
function renderReps() {
  const sel = $('#rep-select');
  sel.innerHTML = S.reps.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  if (S.rep) sel.value = S.rep.id;
  const has = S.reps.length > 0;
  $('#empty').classList.toggle('hidden', has);
  $('#app').classList.toggle('hidden', !has);
  $('#bar').classList.toggle('hidden', !has);
  sel.classList.toggle('hidden', !has);
  $('#btn-settings').classList.toggle('hidden', !has);
  $('#btn-history').classList.toggle('hidden', !has);
  document.querySelector('header .engine').classList.toggle('hidden', !has);
  if (!has) $('#legend').innerHTML = '';
}

const sw = (cls, label, n) => `<span><i class="sw split" style="--a:var(--${cls}-w);--b:var(--${cls}-b)"></i>${label}${n != null ? ` <b>${n}</b>` : ''}</span>`;

function renderLegend() {
  const L = $('#legend');
  if (S.mode === 'browse') {
    const c = S.rep.counts;
    L.innerHTML = sw('ok', 'Mastered', c.studied) + sw('rv', 'Needs review', c.review) + sw('un', 'Not done yet', c.untouched)
      + `<span title="A move turns green when it and every move after it are studied. The arc shows how much of the line from that move is done."><i class="sw ring"></i>Line progress</span>`;
  } else if (S.mode === 'practice') {
    L.innerHTML = sw('new', 'Your moves');
  } else {
    L.innerHTML = sw('ok', 'Correct') + `<span><i class="sw ghost"></i>Missed</span>` + sw('x', 'Not in repertoire');
  }
}

function renderBar() {
  const bar = $('#bar');
  bar.className = `bar ${S.mode}`;
  if (S.mode === 'browse') {
    const atRoot = !S.starts.length, many = S.starts.length > 1;
    const canSet = !(S.starts.length === 1 && isStart(S.cur));
    const chips = atRoot
      ? `<span class="start-chip" title="Every line, from the initial position">whole repertoire</span>`
      : S.starts.map((p, i) => `<span class="start-chip set" title="${esc(lineText(p))}"><span data-goline="${i}">${esc(lineLabel(p))}</span><button type="button" data-unline="${i}" aria-label="Remove this line from the test" title="Remove this line">×</button></span>`).join('');
    bar.innerHTML = `
      <span class="msg">Test</span>
      <span class="start-chips">${chips}</span>
      <button id="b-setstart" ${canSet ? '' : 'disabled'} title="Test only the line to the selected move and what follows it (s)">Only this line</button>
      <button id="b-addline" ${S.cur?.parent ? '' : 'disabled'} title="Add the line to the selected move to the test, alongside the others (a, or right-click a move)">${S.cur && isStart(S.cur) ? '− Remove line' : '+ Add line'}</button>
      ${atRoot ? '' : `<button id="b-clearstart" class="ghost" title="Test the whole repertoire">Reset</button>`}
      <span class="sep"></span>
      <label class="msg" for="x-input">then play</label>
      <span class="x-group ${S.toEnd ? 'off' : ''}">
        <button id="x-dec" aria-label="One move less" ${S.toEnd ? 'disabled' : ''}>−</button>
        <input id="x-input" type="number" min="1" max="${maxX()}" value="${S.x}" ${S.toEnd ? 'disabled' : ''}>
        <button id="x-inc" aria-label="One move more" ${S.toEnd ? 'disabled' : ''}>+</button>
        <span class="msg">move${S.x > 1 ? 's' : ''} ${many ? 'after each' : 'forward'}</span>
      </span>
      <label class="toend" title="Study every move after the start position, down to the end of each line">
        <input type="checkbox" id="x-end" ${S.toEnd ? 'checked' : ''}> to the end</label>
      <span class="msg small">${many ? `(${S.starts.length} lines)` : `(moves ${firstMove()}–${endMove()})`}</span>
      <button id="b-start" class="primary">Start practice</button>
      <span class="grow"></span>${foldButtons()}`;
    const upd = (v) => { setX(v); renderBar(); renderTree(false); };
    $('#x-input').onchange = (e) => upd(Number(e.target.value));
    $('#x-dec').onclick = () => upd(S.x - 1);
    $('#x-inc').onclick = () => upd(S.x + 1);
    $('#x-end').onchange = (e) => { setToEnd(e.target.checked); renderBar(); renderTree(false); };
    $('#b-setstart').onclick = () => { setStart(pathOf(S.cur)); renderBar(); renderTree(false); };
    $('#b-addline').onclick = () => { toggleStart(pathOf(S.cur)); renderBar(); renderTree(false); };
    if ($('#b-clearstart')) $('#b-clearstart').onclick = () => { setStarts([]); renderBar(); renderTree(false); };
    bar.querySelector('.start-chips').onclick = (e) => {
      const un = e.target.closest('[data-unline]'), go = e.target.closest('[data-goline]');
      if (un) { setStarts(S.starts.filter((_, i) => i !== Number(un.dataset.unline))); renderBar(); renderTree(false); }
      else if (go) select(follow(S.ref, S.starts[Number(go.dataset.goline)]));
    };
    $('#b-start').onclick = () => startPractice();
  } else if (S.mode === 'practice') {
    bar.innerHTML = `
      <span class="msg"><b>Practice · ${testDesc()}.</b>
        From the initial position, play every line you know, for both sides.</span>
      <span class="grow"></span>${foldButtons()}<span class="sep"></span>
      <button id="b-paste">Paste PGN…</button>
      <button id="b-discard" class="danger-ghost">Discard</button>
      <button id="b-submit" class="primary">Submit</button>`;
    $('#b-submit').onclick = () => submit();
    $('#b-paste').onclick = () => { $('#paste-err').textContent = ''; $('#dlg-paste').showModal(); };
    $('#b-discard').onclick = () => {
      if (S.attempt.children.length && !confirm('Discard this practice tree?')) return;
      local.del(draftKey());
      browse();
    };
  } else {
    const r = S.result;
    bar.innerHTML = `
      <span class="msg"><b>${testDesc()}${r.passed ? ': perfect' : ''}.</b>
        <b>${r.correct}</b> correct · <b>${r.missing}</b> missed · <b>${r.extra}</b> not in repertoire</span>
      <span class="grow"></span>${foldButtons()}<span class="sep"></span>
      <button id="b-again">Practice again</button>
      <button id="b-back" class="primary">Back to tree</button>`;
    $('#b-back').onclick = () => browse(pathOf(S.cur));
    $('#b-again').onclick = () => startPractice();
  }
  $('#b-foldall').onclick = () => { foldAll(); renderTree(true); };
  $('#b-unfoldall').onclick = () => { unfoldAll(); renderTree(true); };
  renderLegend();
}
// what's being tested, for the practice and results bars (the chosen lines are no secret)
function testDesc() {
  const depth = S.toEnd ? 'to the end of every line' : `${S.x} move${S.x > 1 ? 's' : ''} after ${S.starts.length > 1 ? 'each' : 'it'}`;
  if (!S.starts.length) return `whole repertoire, moves 1–${endMove()}${S.toEnd ? ' (to the end)' : ''}`;
  const lines = S.starts.map((p) => `<span title="${esc(lineText(p))}">${esc(lineLabel(p))}</span>`).join(', ');
  return `${S.starts.length > 1 ? `${S.starts.length} lines` : 'line'}: ${lines} · ${depth}`;
}
const foldButtons = () => `<span class="fold-btns">
  <button id="b-foldall" class="ghost" title="Collapse every branch to its first fork (Shift+C toggles)">Collapse</button>
  <button id="b-unfoldall" class="ghost" title="Show every move (Shift+C toggles)">Expand</button></span>`;

// ------------------------------------------------------------------ tree
// Horizontal layout like chesstree: x = ply, first child continues the row,
// other children open new rows underneath.
const DX = 46, DY = 42, R = 18, PAD = 24;
let nodeIndex = new Map();

// Transpositions: a line that stops in a position the repertoire continues elsewhere
// (reached by another move order) gets a "↪" link to where it continues.
let links = new Map();   // node -> node to jump to
const posKey = (n) => n.fen.split(' ').slice(0, 4).join(' ');
function findTranspositions(root) {
  links = new Map();
  if (S.mode === 'practice') return;   // no hints while practising
  const best = new Map(), size = new Map();
  (function walk(n) {
    let k = 0;
    for (const c of n.children) k += 1 + walk(c);
    size.set(n, k);
    if (n.children.length && n.fen) {
      const key = posKey(n);
      if (!best.has(key) || size.get(best.get(key)) < k) best.set(key, n);
    }
    return k;
  })(root);
  (function walk(n) {
    if (!n.children.length && n.parent && n.fen) {
      const t = best.get(posKey(n));
      if (t && t !== n) links.set(n, t);
    }
    n.children.forEach(walk);
  })(root);
}
function linkLabel(t) {
  const tokens = lineText(pathOf(t), active()).split(' ');
  return `↪ ${tokens.length > 3 ? '… ' : ''}${tokens.slice(-3).join(' ')}`;
}
const linkWidth = (n) => 14 + linkLabel(links.get(n)).length * 6.2;

function layout(root) {
  let row = 0, maxPly = 0, right = 0;
  nodeIndex = new Map();
  const placed = [], rows = [];   // rows[r] = named nodes on row r
  (function place(n, ply) {
    nodeIndex.set(String(n.id), n);
    placed.push(n);
    n._x = PAD + R + ply * DX;
    maxPly = Math.max(maxPly, ply);
    if (!n.children.length || isFolded(n)) {
      n._row = row++;
      if (n.children.length) right = Math.max(right, n._x + R + 4 + pillWidth(n));   // the "+N" label
      else if (links.has(n)) right = Math.max(right, n._x + R + 4 + linkWidth(n));   // the "↪" link
    } else {
      for (const c of n.children) place(c, ply + 1);
      n._row = n.children[0]._row;
    }
    if (nameOf(n)) (rows[n._row] ||= []).push(n);
  })(root, prefixLen());
  // a row with a name gets extra room above it for the label
  const rowY = [];
  for (let r = 0, y = PAD + R; r < row; r++) {
    if (r > 0) y += DY + (rows[r] ? NAME_H : 0);
    rowY.push(y);
  }
  for (const n of placed) n._y = rowY[n._row];
  // each label may run up to the next named move on its row
  for (const list of rows) {
    if (!list) continue;
    list.sort((a, b) => a._x - b._x);
    list.forEach((n, i) => {
      n._nameMax = list[i + 1] ? list[i + 1]._x - n._x - 6 : Infinity;
      right = Math.max(right, n._x - R + Math.min(n._nameMax, nameWidth(nameOf(n))));
    });
  }
  return { maxPly, right, h: rowY[row - 1] + R + PAD };
}

// Names ("Open Sicilian") belong to positions, so every move order that reaches one shows it.
// Hidden while practising: they would be hints.
const NAME_H = 24;
const nameOf = (n) => (S.mode !== 'practice' && n.fen && S.rep?.names?.[posKey(n)]) || '';
const nameWidth = (t) => 12 + t.length * 6.3;
function nameLabel(n) {
  const name = nameOf(n);
  if (!name) return '';
  let t = name;
  while (t.length > 1 && nameWidth(t) > n._nameMax) t = t.slice(0, -2) + '…';
  const w = nameWidth(t);
  return `<g class="name" data-name="${n.id}" transform="translate(${-R},${-R - 23})">
    <title>${esc(`${name} · double-click or press n to rename`)}</title>
    <rect width="${w}" height="15" rx="4"/><text x="6" y="7.5">${esc(t)}</text></g>`;
}
// the names along the line to a node, outermost first
function namesTo(node) {
  const out = [];
  for (let n = node; n; n = n.parent) { const t = nameOf(n); if (t && t !== out[0]) out.unshift(t); }
  return out;
}
// ------------------------------------------------------------------ notes: comment + tags per move
// Browse mode only; keyed by the move's UCI path, so a note belongs to this move order.
const noteOf = (n) => (S.mode === 'browse' && n.parent && n.note) || null;
function noteMark(n) {
  const note = noteOf(n);
  if (!note) return '';
  return `<circle class="note-mark${note.comment ? '' : ' tags-only'}" r="4" cx="${R - 4}" cy="${R - 4}"/>`;
}
const noteTip = (n) => {
  const note = noteOf(n);
  if (!note) return '';
  const c = note.comment.length > 240 ? note.comment.slice(0, 240) + '…' : note.comment;
  return (note.tags.length ? `\n🏷 ${note.tags.join(', ')}` : '') + (c ? `\n\n${c}` : '');
};
let notePending = null;   // { node, timer }: a comment edit not yet saved
function renderNotes() {
  flushNote();
  const n = S.cur, box = $('#notes');
  const show = S.mode === 'browse' && n && n.parent;
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const note = n.note || { comment: '', tags: [] };
  $('#note-tags').innerHTML = note.tags.map((t, i) => `<span class="tag">${esc(t)}<button type="button" data-untag="${i}" aria-label="Remove tag ${esc(t)}" title="Remove">×</button></span>`).join('');
  $('#note-comment').value = note.comment;
  $('#tag-list').innerHTML = Object.keys(S.rep.tags || {}).filter((t) => !note.tags.includes(t))
    .map((t) => `<option value="${esc(t)}">${S.rep.tags[t]} move${S.rep.tags[t] > 1 ? 's' : ''}</option>`).join('');
  $('#note-status').textContent = '';
}
async function saveNote(node, patch) {
  const cur = node.note || { comment: '', tags: [] };
  const body = { path: pathOf(node).join(' '), comment: cur.comment, tags: cur.tags, ...patch };
  try {
    const r = await api(`/api/repertoires/${S.rep.id}/notes`, { method: 'PUT', body });
    if (r.note) node.note = r.note; else delete node.note;
    S.rep = { ...r.summary };
    if (node === S.cur && $('#note-status')) $('#note-status').textContent = 'Saved';
    renderTree(false);
  } catch (err) { toast(`Note not saved: ${err.message}`); }
}
function flushNote() {
  if (!notePending) return;
  clearTimeout(notePending.timer);
  const { node, comment } = notePending;
  notePending = null;
  saveNote(node, { comment });
}
// add one or more tags (comma-separated) to the selected move; calls are queued so quick adds don't race
let tagQueue = Promise.resolve();
function addTag(raw) {
  const n = S.cur;
  const wanted = String(raw).split(',').map((t) => t.split(/\s+/).join(' ').trim()).filter(Boolean);
  if (!wanted.length || !n?.parent) return tagQueue;
  return (tagQueue = tagQueue.then(async () => {
    const tags = [...(n.note?.tags || [])];
    for (const t of wanted) {
      if (tags.some((x) => x.toLowerCase() === t.toLowerCase())) continue;
      // reuse an existing tag's spelling
      tags.push(Object.keys(S.rep.tags || {}).find((x) => x.toLowerCase() === t.toLowerCase()) || t);
    }
    if (tags.length === (n.note?.tags || []).length) return;
    flushNote();
    await saveNote(n, { comment: n === S.cur ? $('#note-comment').value : n.note?.comment || '', tags });
    if (n === S.cur) renderNotes();
  }).catch((err) => toast(`Tag not saved: ${err.message}`)));
}
// whatever is typed in the tag box becomes a tag (Enter, Done, comma, Add, or leaving the box)
function commitTagInput() {
  const inp = $('#tag-input'), v = inp.value;
  inp.value = '';
  $('#tag-add').hidden = true;
  return addTag(v);
}
async function removeTag(i) {
  const n = S.cur, tags = [...(n.note?.tags || [])];
  tags.splice(i, 1);
  flushNote();
  await saveNote(n, { comment: $('#note-comment').value, tags });
  if (n === S.cur) renderNotes();
}

function editName(n = S.cur) {
  if (S.mode === 'practice' || !n?.fen) return;
  S.naming = n;
  const name = nameOf(n);
  $('#name-input').value = name;
  $('#name-move').textContent = n.parent ? lineText(pathOf(n), active()) : 'Start position';
  $('#name-remove').classList.toggle('hidden', !name);
  $('#dlg-name').showModal();
  $('#name-input').select();
}
async function saveName(name) {
  const n = S.naming;
  S.rep = await api(`/api/repertoires/${S.rep.id}/names`, { method: 'PUT', body: { fen: n.fen, name } });
  $('#dlg-name').close();
  if (S.mode === 'browse') renderBar();
  select(S.cur, { scroll: false });
}

// Practice and results trees start at the start position; the moves that led there are
// drawn in front of them (greyed out, read-only), so columns count from the initial position.
const prefixLen = () => 0;   // practice now starts at the initial position, so there's no greyed-out lead-in
const prefixChain = () => [];

// Move number and side for ply column p (1-based), counted from column 0's position.
function plyInfo(p) {
  const parts = (prefixLen() ? S.ref : active()).fen.split(' ');
  const blackFirst = parts[1] === 'b', first = Number(parts[5]) || 1;
  const k = p - 1 + (blackFirst ? 1 : 0);
  return { move: first + Math.floor(k / 2), color: k % 2 ? 'b' : 'w' };
}
const colX = (p) => PAD + R + p * DX;

// last ply column that belongs to move number x
function plyOfMoveEnd(x) {
  let p = 1;
  while (plyInfo(p + 1).move <= x && p < 600) p++;
  return p;
}

function renderTree(scroll = false) {
  const root = active();
  const el = $('#tree');
  findTranspositions(root);
  const { maxPly, right, h } = layout(root);
  const end = endMove();
  const plies = Math.max(maxPly, S.mode === 'practice' ? plyOfMoveEnd(end) : 0);
  // browse: a move is "in range" if the test covers it (the lines to the starts and what follows them)
  const inRange = S.mode === 'browse' ? scopeMap() : new Map();
  const starts = new Set(S.mode === 'browse' ? startNodes() : []);
  const onStartLine = inRange;
  const w = Math.max(colX(plies) + R, right) + PAD;
  const showCut = S.mode === 'browse';

  // ruler: one button per move number, centred over its two columns
  const rulerBtns = [];
  for (let p = 1; p <= plies; p++) {
    const { move, color } = plyInfo(p);
    if (color === 'b' && p !== 1) continue;
    const x = color === 'w' && p < plies ? (colX(p) + colX(p + 1)) / 2 : colX(p);
    const ok = S.mode === 'browse' && S.starts.length <= 1 && move >= firstMove();
    const cls = [move >= firstMove() && move <= end ? 'in' : '', move === end && S.mode !== 'results' ? 'x' : ''].join(' ');
    rulerBtns.push(`<button class="${cls}" style="left:${x}px" data-x="${move}" ${ok ? '' : 'disabled'}
      title="${ok ? `Practice up to move ${move}` : S.starts.length > 1 && S.mode === 'browse' ? 'Several lines: set how many moves after each with the box above' : ''}">${move}</button>`);
  }

  const edges = [], nodes = [];
  // the line up to the start position
  const chain = prefixChain();
  chain.forEach((n, i) => {
    const x = colX(i), y = root._y, isRoot = !n.parent;
    edges.push(`<path class="edge pre" d="M${x + R},${y} L${colX(i + 1) - R},${y}"/>`);
    const label = isRoot ? '0.' : n.san;
    nodes.push(`<g class="node pre ${isRoot ? 'root' : n.color}" transform="translate(${x},${y})">
      <title>${esc(isRoot ? 'Initial position' : `${n.move_no}${n.color === 'w' ? '.' : '…'} ${n.san} · the line to your start position`)}</title>
      <circle r="${R}"/><text${label.length > 4 ? ' style="font-size:9.5px"' : ''}>${esc(label)}</text></g>`);
  });
  (function draw(n) {
    const folded = isFolded(n);
    for (const c of folded ? [] : n.children) {
      const out = showCut && !inRange.has(c) && !onStartLine.has(c);
      const cls = [c.status === 'missing' ? 'missing' : c.status === 'extra' ? 'extra' : '', out ? 'out' : ''].join(' ');
      const d = c._y === n._y
        ? `M${n._x + R},${n._y} L${c._x - R},${c._y}`
        : `M${n._x + R * 0.7},${n._y + R * 0.7} C${n._x + DX * 0.6},${c._y} ${c._x - DX * 0.6},${c._y} ${c._x - R},${c._y}`;
      edges.push(`<path class="edge ${cls}" d="${d}"/>`);
      draw(c);
    }
    const isRoot = !n.parent;
    const status = isRoot ? '' : S.mode === 'practice' ? 'mine' : n.status;
    const cls = ['node', isRoot ? (n.san ? `root ${n.color}` : 'root') : n.color, status,
      showCut && !isRoot && !inRange.has(n) && !onStartLine.has(n) ? 'out' : '',
      starts.has(n) ? 'start' : '',
      n === S.cur ? 'sel' : ''].join(' ');
    const label = isRoot ? (n.san || '0.') : n.san;
    const fs = label.length > 4 ? ' style="font-size:9.5px"' : '';
    nodes.push(`<g class="${cls}" data-id="${n.id}" transform="translate(${n._x},${n._y})">
      <title>${isRoot ? 'Start position' : tip(n)}</title><circle r="${R}"/><text${fs}>${esc(label)}</text>
      ${progressRing(n)}${evalLabel(n)}${cls.includes(' start') && !nameOf(n) ? `<text class="flag" y="${-R - 7}">start</text>` : ''}${nameLabel(n)}${noteMark(n)}${foldToggle(n, folded)}${transLink(n)}</g>`);
  })(root);

  const cutX = colX(plyOfMoveEnd(end)) + DX / 2;
  const cut = showCut && S.starts.length <= 1 && plyOfMoveEnd(end) < maxPly ? `<line class="cut" x1="${cutX}" x2="${cutX}" y1="0" y2="${h}"/>` : '';
  const msg = S.mode === 'practice' && !root.children.length
    ? `<div class="tree-msg">Blank page. Play the first move on the board.</div>` : '';
  el.innerHTML = `<div class="ruler" style="width:${w}px">${rulerBtns.join('')}</div>
    <svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${cut}${edges.join('')}${nodes.join('')}</svg>${msg}`;

  if (scroll && S.cur && S.cur._x != null) {
    const x = S.cur._x, y = S.cur._y + 26;
    if (x < el.scrollLeft + 60 || x > el.scrollLeft + el.clientWidth - 60) el.scrollLeft = x - el.clientWidth / 2;
    if (y < el.scrollTop + 60 || y > el.scrollTop + el.clientHeight - 40) el.scrollTop = y - el.clientHeight / 2;
  }
}

// browse: how much of the line from this move is studied, as an arc round the circle
function progressRing(n) {
  if (S.mode !== 'browse' || !n.total || n.status === 'studied' || !n.done) return '';
  const r = R - 1.5, C = 2 * Math.PI * r;
  return `<circle class="prog" r="${r}" stroke-dasharray="${(C * n.done / n.total).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90)"/>`;
}
function transLink(n) {
  const t = links.get(n);
  if (!t) return '';
  const label = linkLabel(t), w = linkWidth(n);
  return `<g class="trans" data-goto="${t.id}" transform="translate(${R + 4},${-9})">
    <title>${esc(`Transposes: this position continues after ${lineText(pathOf(t), active())}. Click to go there.`)}</title>
    <rect width="${w}" height="18" rx="9"/><text x="${w / 2}" y="9">${esc(label)}</text></g>`;
}
const pillWidth = (n) => 10 + `+${countBelow(n)}`.length * 6.5;
function foldToggle(n, folded) {
  if (!n.children.length) return '';
  return (hasFoldBelow(n) ? expandButton(n) : '') + foldPill(n, folded);
}
const expandButton = (n) => `<g class="fold open expand" data-expand="${n.id}" transform="translate(${-R + 2},${-R + 2})">
  <title>Expand the entire line: everything after this move (e)</title><circle r="7.5"/>
  <path d="M-4,-3 L-1,0 L-4,3 M0.5,-3 L3.5,0 L0.5,3"/></g>`;
function foldPill(n, folded) {
  if (folded) {
    const k = countBelow(n), label = `+${k}`, w = pillWidth(n);
    return `<g class="fold closed" data-fold="${n.id}" transform="translate(${R + 4},${-9})">
      <title>${esc(`Show the next move${n.children.length > 1 ? 's' : ''} of ${k} hidden (${hiddenSummary(n)}) · c\nShift+click: expand the entire line`)}</title>
      <rect width="${w}" height="18" rx="9"/><text x="${w / 2}" y="9">${label}</text></g>`;
  }
  return `<g class="fold open" data-fold="${n.id}" transform="translate(${R - 2},${-R + 2})">
    <title>Collapse the moves after this one (c)</title><circle r="7.5"/><path d="M-3.5,0 H3.5"/></g>`;
}

function tip(n) {
  const nm = nameOf(n) ? `${nameOf(n)}\n` : '';
  return esc(nm) + tipEval(n) + esc(noteTip(n));
}
function tipEval(n) {
  const ev = showEvals() && n.eval ? `\nEval ${fmtEval(n.eval, 2)}${judgement(n) ? ` (${judgement(n).text})` : ''}` : '';
  return tipBase(n) + esc(ev);
}
function tipBase(n) {
  const mv = `${n.move_no}${n.color === 'w' ? '.' : '…'} ${n.san}`;
  const label = { studied: 'studied', review: 'needs review', untouched: 'not studied yet', correct: 'correct',
    missing: 'missed', extra: 'not in repertoire', beyond: 'past the practice depth' }[n.status];
  const stats = n.stats ? ` · ${n.stats.correct}✓ ${n.stats.missed}✗` : '';
  if (S.mode === 'browse' && n.total) {
    const own = { studied: 'studied', review: 'needs review', untouched: 'not studied yet' }[n.own];
    const line = n.total > 1 ? `\nThis move: ${own}${stats} · line from here: ${n.done}/${n.total} studied` : stats;
    return esc(`${mv} · ${n.status === 'studied' ? 'mastered' : label}${line}`);
  }
  return esc(S.mode === 'practice' ? mv : `${mv} · ${label}${stats}`);
}

function renderLine() {
  const path = [];
  for (let n = S.cur; n && n.parent; n = n.parent) path.unshift(n);
  const prefix = '';
  const names = namesTo(S.cur);
  const crumbs = names.length ? `<div class="names">${names.map(esc).join(' <span class="muted">›</span> ')}</div>` : '';
  if (!path.length) { $('#line').innerHTML = crumbs + (prefix || '<span class="muted">Starting position</span>'); return; }
  $('#line').innerHTML = crumbs + prefix + path.map((n, i) => {
    const no = n.color === 'w' ? `<span class="no">${n.move_no}.</span>` : i === 0 && !prefix ? `<span class="no">${n.move_no}…</span>` : '';
    return `${no}<span class="mv ${n === S.cur ? 'cur' : ''}" data-id="${n.id}">${esc(n.san)}</span>`;
  }).join(' ');
}

// ------------------------------------------------------------------ flow
async function loadRef() {
  S.ref = link(await api(`/api/repertoires/${S.rep.id}/tree`));
  // drop remembered lines that are no longer in the repertoire
  const ok = S.starts.filter((p) => pathOf(follow(S.ref, p)).length === p.length);
  if (ok.length !== S.starts.length) setStarts(ok);
}

async function browse(path) {
  S.mode = 'browse';
  S.rep = await api(`/api/repertoires/${S.rep.id}`);
  await loadRef();
  renderBar();
  select(follow(S.ref, path || S.starts[0] || []));
}

// practice and results trees start at the initial position
const startRoot = (tree) => Object.assign(tree, { fen: S.ref.fen });

async function startPractice(draft) {
  S.mode = 'practice';
  S.result = null;
  S.folds.practice = new Set();
  S.attempt = link(startRoot({ children: [] }));
  if (draft?.tree?.length) {
    try {
      const t = await api(`/api/repertoires/${S.rep.id}/replay`, { body: { fen: S.ref.fen, tree: { children: draft.tree } } });
      S.attempt = link(startRoot(t));
    } catch { local.del(draftKey()); }
  } else {
    local.del(draftKey());
  }
  renderBar();
  select(S.attempt);
}

async function submit(pgn) {
  if (!pgn && !S.attempt.children.length && !confirm('Submit an empty tree? Every move up to this depth will be marked as missed.')) return;
  const base = { starts: S.starts, x: S.toEnd ? null : S.x };
  const body = pgn ? { ...base, pgn } : { ...base, tree: bare(S.attempt) };
  const r = await api(`/api/repertoires/${S.rep.id}/submit`, { body });
  const path = pathOf(S.cur);
  local.del(draftKey());
  S.result = r;
  S.result.tree = link(startRoot(r.tree));
  S.folds.results = new Set();   // results open fully, so every miss is visible
  S.rep = r.summary;
  S.mode = 'results';
  renderBar();
  select(follow(S.result.tree, path));
  showResult();
}

// The results popup: score, counts, and where the mistakes are (click one to go there).
// A run of missed moves is listed once, at its first move, with how many follow it.
function showResult() {
  const r = S.result, root = r.tree;
  const scored = r.correct + r.missing;
  const pct = scored ? Math.round((100 * r.correct) / scored) : 0;
  const perfect = r.passed || (r.missing === 0 && r.extra === 0 && r.correct > 0);
  $('#res-test').innerHTML = testDesc();
  $('#res-head').textContent = perfect ? 'Perfect run!' : pct >= 80 ? 'Nearly there' : pct >= 50 ? 'Getting there' : 'Keep at it';
  $('#res-pct').textContent = `${pct}%`;
  $('#form-result').classList.toggle('res-perfect', perfect);
  const [ok, miss] = $('#res-bar').children;
  ok.style.width = `${scored ? (100 * r.correct) / scored : 0}%`;
  miss.style.width = `${scored ? (100 * r.missing) / scored : 0}%`;
  for (const [id, n] of [['ok', r.correct], ['miss', r.missing], ['extra', r.extra]]) {
    $(`#res-${id}`).textContent = n;
    $(`#res-${id}`).parentElement.classList.toggle('zero', n === 0);
  }
  const items = [];
  const count = (n) => 1 + n.children.reduce((a, c) => a + (c.status === n.status ? count(c) : 0), 0);
  (function walk(n) {
    for (const c of n.children) {
      if ((c.status === 'missing' || c.status === 'extra') && c.parent?.status !== c.status) items.push({ node: c, more: count(c) - 1 });
      walk(c);
    }
  })(root);
  const SHOW = 40;
  $('#res-list-wrap').hidden = !items.length;
  $('#res-list-head').textContent = items.length
    ? `Where it went wrong${items.length > SHOW ? ` (first ${SHOW} of ${items.length})` : ''} — tap one to see it:`
    : '';
  $('#res-list').innerHTML = items.slice(0, SHOW).map(({ node: n, more }, i) => {
    const path = pathOf(n);
    const before = path.length > 1 ? shortLine(path.slice(0, -1), 4, root) : 'start';
    const mv = n.color === 'w' ? `${n.move_no}.${n.san}` : `${n.move_no}…${n.san}`;
    const what = n.status === 'missing' ? `missed${more ? ` +${more} after` : ''}` : `not in repertoire${more ? ` +${more}` : ''}`;
    return `<li><button type="button" data-i="${i}"><span class="mv">${esc(mv)}</span>
      <span class="res-line">after ${esc(before)}</span><span class="tag ${n.status}">${what}</span></button></li>`;
  }).join('');
  $('#res-list').onclick = (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    $('#dlg-result').close();
    select(items[Number(b.dataset.i)].node);
  };
  $('#res-again').onclick = () => { $('#dlg-result').close(); startPractice(); };
  $('#res-prev').textContent = '';
  previousRun().then((p) => {
    if (!p) return;
    const d = pct - pctOf(p);
    $('#res-prev').textContent = `Last time (${whenText(p.at)}): ${pctOf(p)}%${d > 0 ? ` · up ${d}` : d < 0 ? ` · down ${-d}` : ' · same score'}`;
  }).catch(() => {});
  $('#dlg-result').showModal();
}

// ------------------------------------------------------------------ history
const sameTest = (a, b) => a.rep_id === b.rep_id && a.to_end === b.to_end && (a.to_end || a.x === b.x)
  && JSON.stringify(a.starts) === JSON.stringify(b.starts);
const pctOf = (h) => (h.correct + h.missing ? Math.round((100 * h.correct) / (h.correct + h.missing)) : 0);
function whenText(t) {
  const d = new Date(t * 1000), today = new Date();
  const day = d.toDateString() === today.toDateString() ? 'Today'
    : d.toDateString() === new Date(today - 864e5).toDateString() ? 'Yesterday'
    : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  return `${day}, ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}
function histWhat(h) {
  const depth = h.to_end ? 'to the end' : `${h.x} move${h.x > 1 ? 's' : ''}${h.starts.length ? ` after ${h.starts.length > 1 ? 'each' : 'it'}` : ''}`;
  if (!h.starts.length) return `Whole repertoire · ${h.to_end ? 'to the end' : `moves 1–${h.x}`}`;
  const lines = h.lines.map((l) => (l ? `<span title="${esc(l.full)}">${esc(l.label)}</span>` : '<i>a line no longer in the repertoire</i>')).join(', ');
  return `${h.starts.length > 1 ? `${h.starts.length} lines` : 'Line'}: ${lines} · ${depth}`;
}

let histItems = [];
async function openHistory() {
  histItems = await api('/api/history');
  const scope = S.rep && histItems.some((h) => h.rep_id !== S.rep.id) ? 'rep' : 'all';
  $('#hist-filter').hidden = !S.rep || !histItems.some((h) => h.rep_id !== S.rep.id);
  $(`#hist-filter [value=${scope}]`).checked = true;
  renderHistory();
  $('#dlg-history').showModal();
}
function renderHistory() {
  const all = $('#hist-filter [value=all]').checked;
  const items = histItems.filter((h) => all || h.rep_id === S.rep?.id);
  $('#hist-empty').hidden = items.length > 0;
  $('#hist-list').hidden = !items.length;
  $('#hist-list').innerHTML = items.map((h) => {
    const scored = h.correct + h.missing, pct = pctOf(h);
    const perfect = h.missing === 0 && h.extra === 0 && h.correct > 0;
    const misses = h.misses?.length
      ? `<div class="h-miss">Missed ${h.misses.slice(0, 6).map((m) => `<span class="mv" title="${esc(m.full)}">${esc(m.move)}</span>`).join(', ')}${h.misses.length > 6 ? ` and ${h.misses.length - 6} more` : ''}</div>` : '';
    return `<li>
      <div class="h-when">${esc(whenText(h.at))}${all && S.reps.length > 1 ? ` · ${esc(h.rep_name)}` : ''}</div>
      <div class="h-act">${h.replay ? `<button type="button" data-again="${histItems.indexOf(h)}">Practice again</button>` : ''}</div>
      <div class="h-what">${histWhat(h)}</div>
      <div class="h-score"><span class="h-pct ${perfect ? 'perfect' : ''}">${pct}%</span>
        <span class="res-bar"><span class="ok" style="width:${scored ? (100 * h.correct) / scored : 0}%"></span><span class="miss" style="width:${scored ? (100 * h.missing) / scored : 0}%"></span></span>
        <span>${h.correct} correct · ${h.missing} missed · ${h.extra} not in rep.</span></div>
      ${misses}
    </li>`;
  }).join('');
}
$('#hist-filter').addEventListener('change', renderHistory);
$('#hist-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-again]');
  if (b) practiceAgain(histItems[Number(b.dataset.again)]);
});

// set up the same test as a past run and start it
async function practiceAgain(h) {
  const unsaved = S.rep?.id === h.rep_id && S.mode === 'practice' ? S.attempt.children.length
    : local.get(`os:draft:${h.rep_id}`)?.tree?.length;
  if (unsaved && !confirm('You have a practice run in progress for this repertoire. Discard it and start this one?')) return;
  $('#dlg-history').close();
  local.del(`os:draft:${h.rep_id}`);
  if (S.rep?.id !== h.rep_id) await openRep(h.rep_id);
  else if (S.mode !== 'browse') await browse();
  setToEnd(h.to_end);
  setStarts(h.starts.filter((p) => pathOf(follow(S.ref, p)).length === p.length));
  if (!h.to_end) setX(h.x);
  await startPractice();
}

// the last run of the same test, for the results popup
async function previousRun() {
  const hist = await api('/api/history');
  const [now, ...rest] = hist.filter((h) => h.rep_id === S.rep.id);
  return now && rest.find((h) => sameTest(h, now));
}

async function openRep(id) {
  S.rep = await api(`/api/repertoires/${id}`);
  S.flipped = false;
  S.x = local.get(`os:x:${id}`) || 3;
  S.toEnd = !!local.get(`os:toend:${id}`);
  const old = local.get(`os:start:${id}`);   // from when there was one start
  S.starts = local.get(`os:starts:${id}`) || (old?.length ? [old] : []);
  S.folds.browse = new Set(local.get(`os:fold:${id}`) || []);
  local.set('os:rep', id);
  renderReps();
  let draft = local.get(draftKey());
  if (draft && !draft.starts && draft.start?.length) { local.del(draftKey()); draft = null; }   // old draft, rooted at its start
  if (draft) {
    S.starts = draft.starts || [];
    S.x = draft.x;
    S.toEnd = !!draft.toEnd;
    await loadRef();
    await startPractice(draft);   // resume an unfinished practice run
  } else {
    await browse();
  }
}

async function refreshReps() {
  S.reps = await api('/api/repertoires');
  if (store.b.kind === 'indexeddb') local.set('os:seen', { reps: S.reps.length, at: Date.now() / 1000 });
  renderReps();
}

// Said plainly when saved data can't be read, instead of an empty app that looks like a
// fresh install: either storage didn't open (the data is most likely still there), or it
// opened empty although this device had repertoires before (the browser cleared it).
function storageNotice(seen = local.get('os:seen')) {
  const show = (head, body, { retry = false, imp = false } = {}) => {
    $('#storage-head').textContent = head;
    $('#storage-body').innerHTML = body;
    $('#storage-retry').classList.toggle('hidden', !retry);
    $('#storage-import').classList.toggle('hidden', !imp);
    $('#dlg-storage').showModal();
  };
  $('#storage-retry').onclick = () => location.reload();
  $('#storage-import').onclick = () => { $('#dlg-storage').close(); $('#data-import').click(); };
  if (storageError) {
    show("Couldn't open your saved data", `
      <p>The phone didn't let the app open its storage this time${seen?.reps ? ` (it had <b>${seen.reps}</b> repertoire${seen.reps === 1 ? '' : 's'} ${ago(seen.at)})` : ''}.
        This is usually temporary and <b>your data is most likely still there</b>.</p>
      <p>Tap <b>Try again</b>. If that doesn't work, close the app completely (swipe it away) and open it again.
        Don't import a file while this message shows: anything done now isn't saved.</p>
      <p class="muted">Error: <code>${esc(storageError)}</code></p>`, { retry: true });
    return;
  }
  if (!S.reps.length && seen?.reps) {
    show('Your saved data is gone', `
      <p>This device had <b>${seen.reps}</b> repertoire${seen.reps === 1 ? '' : 's'} ${ago(seen.at)}, but the app's storage is now empty.
        The browser or phone cleared this app's data (for example to free up space, or when the site's data was cleared).</p>
      <p>Import your most recent export to carry on.</p>`, { imp: true });
  }
}

// ------------------------------------------------------------------ events
document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => nav(b.dataset.nav)));
$('#btn-delete').addEventListener('click', deleteCurrent);
$('#tree').addEventListener('click', (e) => {
  const rb = e.target.closest('.ruler button[data-x]');
  if (rb && !rb.disabled && S.mode === 'browse') {
    setToEnd(false);
    setX(Number(rb.dataset.x) - firstMove() + 1);
    renderBar();
    renderTree(false);
    return;
  }
  const go = e.target.closest('[data-goto]');
  if (go) { select(nodeIndex.get(go.dataset.goto) || findNode(Number(go.dataset.goto))); return; }
  const xb = e.target.closest('[data-expand]');
  if (xb) { expandLine(nodeIndex.get(xb.dataset.expand)); renderTree(false); return; }
  const f = e.target.closest('[data-fold]');
  if (f) {
    const n = nodeIndex.get(f.dataset.fold);
    if (e.shiftKey && isFolded(n)) { expandLine(n); renderTree(false); return; }
    setFold(n, !isFolded(n));
    let inside = false;
    for (let x = S.cur.parent; x; x = x.parent) if (x === n) inside = true;
    if (inside) select(n, { scroll: false });   // the selection got hidden: move it to the folded move
    else renderTree(false);
    return;
  }
  const g = e.target.closest('g[data-id]');
  if (!g) return;
  // a click re-renders the tree, so the browser's dblclick never fires: spot the second click here
  const n = nodeIndex.get(g.dataset.id), now = Date.now();
  if (lastClick.n === n && now - lastClick.at < 450) { lastClick.n = null; editName(n); return; }
  Object.assign(lastClick, { n, at: now });
  select(n, { scroll: false });
});
const lastClick = { n: null, at: 0 };

// PGN of the line to a move: "1. e4 c5 2. Nf3 Nc6 *"
function linePgn(node) {
  const path = [];
  for (let n = node; n && n.parent; n = n.parent) path.unshift(n);
  return path.map((n, i) => (n.color === 'w' ? `${n.move_no}. ${n.san}` : i === 0 ? `${n.move_no}... ${n.san}` : n.san))
    .join(' ') + ' *';
}
async function copyText(text, what) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {   // no clipboard API: the old way
    const t = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  toast(`${what} copied`);
}

// right-click a move (browse): add its line to the test, test only it, name it, fold it
function hideMenu() { $('#ctx').classList.add('hidden'); }
$('#tree').addEventListener('contextmenu', (e) => {
  const g = e.target.closest('g[data-id]');
  if (!g) return;
  e.preventDefault();
  if (Date.now() - menuAt < 700) return;   // a long press already opened it
  openMenu(g, e.clientX, e.clientY, e.pointerType === 'touch');
});
// A menu opened by a long press appears under the finger, and lifting the finger would "tap"
// whatever item is there, so it only takes taps that start after it opened.
let menuAt = 0, menuByTouch = false, menuArmed = false;
function openMenu(g, x, y, byTouch = false) {
  menuAt = Date.now();
  menuByTouch = byTouch;
  menuArmed = false;
  const n = nodeIndex.get(g.dataset.id);
  if (n !== S.cur) select(n, { scroll: false });
  const inTest = isStart(n), root = !n.parent, br = S.mode === 'browse';
  const copy = [
    !root && ['pgn', 'Copy PGN to clipboard', ''],
    n.fen && ['fen', 'Copy FEN to clipboard', ''],
    n.fen && ['chesscom', 'Open in chess.com analysis ↗', ''],
  ];
  const items = !br ? copy : [
    ...copy,
    '-',
    !root && [inTest ? 'remove' : 'add', inTest ? 'Remove this line from the test' : 'Add this line to the test', 'a'],
    !root && !(S.starts.length === 1 && inTest) && ['only', 'Test only this line', 's'],
    S.starts.length && ['all', 'Test the whole repertoire', ''],
    '-',
    n.fen && ['name', nameOf(n) ? 'Rename position…' : 'Name position…', 'n'],
    !root && ['tag', 'Add a tag…', 't'],
    !root && ['comment', 'Comment…', 'm'],
    n.children.length && [isFolded(n) ? 'unfold' : 'fold', isFolded(n) ? 'Expand' : 'Collapse', 'c'],
    hasFoldBelow(n) && ['expand', 'Expand entire line', 'e'],
  ].filter(Boolean);
  const clean = items.filter(Boolean).filter((it, i, a) => it !== '-' || (i > 0 && a[i - 1] !== '-'));
  while (clean[0] === '-') clean.shift();
  while (clean.at(-1) === '-') clean.pop();
  items.length = 0; items.push(...clean);
  const m = $('#ctx');
  m.innerHTML = items.map((it) => (it === '-' ? '<hr>'
    : `<button type="button" role="menuitem" data-act="${it[0]}">${esc(it[1])}${it[2] ? `<span class="kbd">${it[2]}</span>` : ''}</button>`)).join('');
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  m.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
  if (matchMedia('(hover: hover)').matches) m.querySelector('button')?.focus();
}
// touch screens: press and hold a move for the menu
{
  let timer = null, at = null;
  const tree = $('#tree');
  const cancel = () => { clearTimeout(timer); timer = null; };
  tree.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const g = e.target.closest('g[data-id]');
    if (!g) return;
    at = [e.clientX, e.clientY];
    cancel();
    timer = setTimeout(() => {
      timer = null;
      if (Date.now() - menuAt < 700) return;   // the browser's own long-press menu event came first
      if (!nodeIndex.has(g.dataset.id)) return;
      select(nodeIndex.get(g.dataset.id), { scroll: false });
      openMenu(document.querySelector(`#tree g[data-id="${g.dataset.id}"]`) || g, at[0], at[1], true);
    }, 480);
  });
  tree.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - at[0], e.clientY - at[1]) > 10) cancel(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) tree.addEventListener(ev, cancel);
}
$('#ctx').addEventListener('pointerdown', () => { menuArmed = true; });
$('#ctx').addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || (menuByTouch && !menuArmed)) return;
  hideMenu();
  const n = S.cur, act = b.dataset.act;
  if (act === 'pgn') return copyText(linePgn(n), 'PGN');
  if (act === 'fen') return copyText(n.fen, 'FEN');
  if (act === 'chesscom') return void window.open(`https://www.chess.com/analysis?fen=${encodeURIComponent(n.fen)}`, '_blank', 'noopener');
  if (act === 'add' || act === 'remove') toggleStart(pathOf(n));
  else if (act === 'only') setStart(pathOf(n));
  else if (act === 'all') setStarts([]);
  else if (act === 'name') return editName(n);
  else if (act === 'tag') return $('#tag-input').focus();
  else if (act === 'comment') return $('#note-comment').focus();
  else if (act === 'fold' || act === 'unfold') setFold(n, act === 'fold');
  else if (act === 'expand') expandLine(n);
  renderBar();
  renderTree(false);
});
$('#ctx').addEventListener('keydown', (e) => {
  const btns = [...$('#ctx').querySelectorAll('button')], i = btns.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); btns[(i + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length].focus(); }
  else if (e.key === 'Escape') { e.stopPropagation(); hideMenu(); $('#tree').focus(); }
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ctx') && Date.now() - menuAt > 400) hideMenu(); });
// opening the menu re-renders the tree, which can nudge its scroll position: ignore that moment
window.addEventListener('blur', () => { if (Date.now() - menuAt > 400) hideMenu(); });
$('#tree').addEventListener('scroll', () => { if (Date.now() - menuAt > 400) hideMenu(); });
$('#btn-name').addEventListener('click', () => editName());
$('#form-name').addEventListener('submit', (e) => {
  if (e.submitter?.value === 'cancel') return;
  e.preventDefault();
  saveName($('#name-input').value.trim()).catch((err) => toast(err.message));
});
$('#tag-input').addEventListener('keydown', (e) => {
  const inp = e.target;
  if (e.key === 'Enter' || e.key === ',' || (e.key === 'Tab' && inp.value.trim())) {
    e.preventDefault();
    commitTagInput();
  } else if (e.key === 'Backspace' && !inp.value && S.cur.note?.tags?.length) {
    removeTag(S.cur.note.tags.length - 1);
  } else if (e.key === 'Escape') { inp.value = ''; inp.blur(); }
});
$('#tag-input').addEventListener('input', (e) => {
  const inp = e.target;
  // picking a suggestion from the list adds it straight away
  if (e.inputType === 'insertReplacementText' || (e.inputType == null && S.rep.tags?.[inp.value] != null)) { commitTagInput(); return; }
  // phone keyboards don't report the comma key, so look for it in the text
  if (inp.value.includes(',')) {
    const parts = inp.value.split(',');
    inp.value = parts.pop();
    addTag(parts.join(','));
  }
  $('#tag-add').hidden = !inp.value.trim();
});
// "Done" on a phone keyboard, or tapping elsewhere, just leaves the box: keep what was typed
$('#tag-input').addEventListener('blur', () => { if ($('#tag-input').value.trim()) commitTagInput(); });
// the Add button: pointerdown keeps the box from losing focus (and committing) first
$('#tag-add').addEventListener('pointerdown', (e) => e.preventDefault());
$('#tag-add').addEventListener('click', () => { commitTagInput(); $('#tag-input').focus(); });
// leaving the app: save a half-typed tag or comment now, and back it up
document.addEventListener('visibilitychange', async () => {
  if (!document.hidden) return;
  const typed = $('#tag-input')?.value.trim();
  flushNote();
  if (typed) await commitTagInput();
  if (isNative) autoBackup();
});
$('#note-tags').addEventListener('click', (e) => {
  const b = e.target.closest('[data-untag]');
  if (b) removeTag(Number(b.dataset.untag));
});
$('#note-comment').addEventListener('input', (e) => {
  const node = S.cur;
  if (notePending && notePending.node !== node) flushNote();
  clearTimeout(notePending?.timer);
  notePending = { node, comment: e.target.value, timer: setTimeout(flushNote, 700) };
  $('#note-status').textContent = 'Editing…';
});
$('#note-comment').addEventListener('blur', flushNote);
$('#note-comment').addEventListener('keydown', (e) => { if (e.key === 'Escape') e.target.blur(); });
window.addEventListener('beforeunload', flushNote);
$('#name-input').addEventListener('keydown', (e) => {   // Enter saves (the form's first button is Cancel)
  if (e.key !== 'Enter') return;
  e.preventDefault();
  saveName($('#name-input').value.trim()).catch((err) => toast(err.message));
});
$('#name-remove').addEventListener('click', () => saveName('').catch((err) => toast(err.message)));
$('#line').addEventListener('click', (e) => {
  const m = e.target.closest('[data-id]');
  if (m) select(nodeIndex.get(m.dataset.id));
});
document.addEventListener('keydown', (e) => {
  if (!S.cur || e.target.closest('input, textarea, select, dialog, [role=separator]')) return;
  const map = { ArrowLeft: 'back', ArrowRight: 'fwd', ArrowUp: 'up', ArrowDown: 'down', Home: 'start', End: 'end', f: 'flip' };
  if (map[e.key]) { e.preventDefault(); nav(map[e.key]); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteCurrent(); }
  else if (e.key === 's' && S.mode === 'browse') { setStart(pathOf(S.cur)); renderBar(); renderTree(false); }
  else if (e.key === 'a' && S.mode === 'browse' && S.cur.parent) { toggleStart(pathOf(S.cur)); renderBar(); renderTree(false); }
  else if (e.key === 'Escape') hideMenu();
  else if (e.key === 'v') setEvals(!S.evals);
  else if (e.key === 'h' && !e.ctrlKey && !e.metaKey && !e.altKey) openHistory();
  else if (e.key === 'n') { e.preventDefault(); editName(); }
  else if (e.key === 't' && S.mode === 'browse' && S.cur.parent) { e.preventDefault(); $('#tag-input').focus(); }
  else if (e.key === 'm' && S.mode === 'browse' && S.cur.parent) { e.preventDefault(); $('#note-comment').focus(); }
  else if (e.key === 'e') { expandLine(S.cur); renderTree(false); }
  else if (e.key === 'c') { setFold(S.cur, !isFolded(S.cur)); renderTree(false); }
  else if (e.key === 'C') { if (folds().size) unfoldAll(); else foldAll(); renderTree(true); }
});
$('#rep-select').addEventListener('change', (e) => openRep(e.target.value));
$('#btn-history').addEventListener('click', openHistory);

// new repertoire
function openNew() { $('#form-new').reset(); $('#new-err').textContent = ''; $('#dlg-new').showModal(); }
$('#btn-new').addEventListener('click', openNew);
$('#btn-new-2').addEventListener('click', openNew);
$('#new-file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  $('#new-pgn').value = await f.text();
  if (!$('#new-name').value) $('#new-name').value = f.name.replace(/\.(pgn|txt)$/i, '');
  $('#new-orient').value = /black/i.test(f.name) ? 'black' : 'white';
});
$('#form-new').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const pgn = $('#new-pgn').value.trim();
  if (!pgn) { $('#new-err').textContent = 'Choose a file or paste a PGN.'; return; }
  try {
    const rep = await api('/api/repertoires', { body: { name: $('#new-name').value.trim(), pgn, orientation: $('#new-orient').value } });
    $('#dlg-new').close();
    await refreshReps();
    await openRep(rep.id);
  } catch (err) { $('#new-err').textContent = err.message; }
});

$('#btn-evals').addEventListener('click', () => setEvals(!S.evals));
$('#btn-analyse').addEventListener('click', startAnalysis);
$('#set-depth').addEventListener('change', (e) => local.set('os:depth', Number(e.target.value)));

// settings
$('#btn-settings').addEventListener('click', () => {
  $('#set-depth').value = String(local.get('os:depth') || DEFAULT_DEPTH);
  $('#set-name').value = S.rep.name;
  $('#set-orient').value = S.rep.orientation;
  $('#dlg-settings').showModal();
});
$('#form-settings').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  S.rep = await api(`/api/repertoires/${S.rep.id}`, { method: 'PATCH', body: { name: $('#set-name').value.trim(), orientation: $('#set-orient').value } });
  $('#dlg-settings').close();
  await refreshReps();
  renderBoard();
});
$('#set-reset').addEventListener('click', async () => {
  if (!confirm('Mark every move as not studied yet?')) return;
  await api(`/api/repertoires/${S.rep.id}/reset`, { method: 'POST' });
  $('#dlg-settings').close();
  if (S.mode === 'browse') await browse(pathOf(S.cur));
});
$('#set-delete').addEventListener('click', async () => {
  if (!confirm(`Delete "${S.rep.name}" and its study history?`)) return;
  await api(`/api/repertoires/${S.rep.id}`, { method: 'DELETE' });
  local.del(draftKey());
  $('#dlg-settings').close();
  S.rep = null;
  await refreshReps();
  if (S.reps.length) await openRep(S.reps[0].id);
});

// paste a PGN as the practice tree
$('#form-paste').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  try { await submit($('#paste-pgn').value); $('#dlg-paste').close(); } catch (err) { $('#paste-err').textContent = err.message; }
});

// ------------------------------------------------------------------ data: export / import
// Everything lives in this browser (IndexedDB). A JSON file carries it to other devices;
// importing merges, so nothing studied on either side is lost.
const ago = (t) => {
  if (!t) return 'never';
  const s = Date.now() / 1000 - t;
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  if (s < 129600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
};
async function updateSyncBadge() {
  if (!store) return;
  const m = await store.syncInfo();
  const dirty = (m.changed_at || 0) > (m.exported_at || 0) && store.list().length > 0;
  $('#btn-data').classList.toggle('dirty', dirty);
  $('#btn-data').title = dirty ? `Changes since your last export (${ago(m.exported_at)}). Export to keep a copy.` : 'Export or import your data';
  return { ...m, dirty };
}
async function renderDataStatus() {
  const m = await updateSyncBadge();
  const n = store.list().length;
  let persisted = null;
  try { persisted = await navigator.storage?.persisted?.(); } catch { }
  $('#data-status').innerHTML = `<b>${n}</b> repertoire${n === 1 ? '' : 's'} on this device · last exported <b>${ago(m.exported_at)}</b>`
    + (m.dirty ? ` · <span class="warn">changes since then</span>` : n ? ' · nothing new since then' : '')
    + (persisted === false && !isNative ? `<br><span class="muted">The browser may clear this site's data if the device runs low on space, so export now and then.</span>` : '');
  if (isNative) {
    const b = local.get('os:backup');
    $('#data-status').innerHTML += `<br>Automatic backup: ${b?.at ? `<b>${ago(b.at)}</b> to <code>${esc(b.path)}</code>` : 'not yet'}`
      + (b?.error && (b.failed_at || 0) > (b.at || 0) ? `<br><span class="warn">Last backup failed: ${esc(b.error)}</span>` : '');
  }
}
const fileName = () => `opening-study-${new Date().toISOString().slice(0, 10)}.json`;
async function exportFile() {
  const data = await store.exportAll();
  return new File([JSON.stringify(data)], fileName(), { type: 'application/json' });
}
$('#btn-data').addEventListener('click', async () => {
  $('#data-msg').textContent = '';
  const probe = new File(['{}'], 'x.json', { type: 'application/json' });
  $('#data-share').classList.toggle('hidden', !isNative && !(navigator.canShare && navigator.canShare({ files: [probe] })));
  await renderDataStatus();
  $('#dlg-data').showModal();
});
$('#data-export').addEventListener('click', async () => {
  if (isNative) {
    try {
      const text = JSON.stringify(await store.exportAll());
      const path = await saveToDocuments(fileName(), text);
      $('#data-msg').textContent = `Saved to ${path} (${Math.max(1, Math.round(text.length / 1024))} KB).`;
    } catch (e) { $('#data-msg').textContent = `Couldn't save: ${e.message}`; }
    renderDataStatus();
    return;
  }
  const f = await exportFile();
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(f), download: f.name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  $('#data-msg').textContent = `Saved ${f.name} (${Math.max(1, Math.round(f.size / 1024))} KB). Import it on your other device.`;
  renderDataStatus();
});
$('#data-share').addEventListener('click', async () => {
  if (isNative) {
    try {
      await shareFile(fileName(), JSON.stringify(await store.exportAll()));
      $('#data-msg').textContent = 'Shared.';
    } catch (e) { if (!/cancel/i.test(e.message)) $('#data-msg').textContent = `Couldn't share: ${e.message}`; }
    renderDataStatus();
    return;
  }
  const f = await exportFile();
  try {
    await navigator.share({ files: [f], title: 'Opening Study data' });
    $('#data-msg').textContent = 'Shared.';
  } catch (e) { if (e.name !== 'AbortError') $('#data-msg').textContent = `Couldn't share: ${e.message}`; }
  renderDataStatus();
});
async function importFile(file) {
  if (storageError) {   // it would only go into a temporary store and vanish on close
    toast("Storage isn't open, so an import wouldn't be kept. Reopen the app first.");
    storageNotice();
    return;
  }
  try {
    const stats = await store.importAll(JSON.parse(await file.text()));
    const parts = [stats.added && `${stats.added} added`, stats.merged && `${stats.merged} merged`,
      stats.deleted && `${stats.deleted} deleted`, stats.evals && `${stats.evals} evals`].filter(Boolean);
    const msg = `Imported ${file.name}: ${parts.join(', ') || 'nothing new'}.`;
    $('#data-msg').textContent = msg;
    toast(msg);
    S.rep = S.rep && store.list().some((r) => r.id === S.rep.id) ? S.rep : null;
    await refreshReps();
    if (S.reps.length) await openRep(S.rep?.id || S.reps[0].id);
    scheduleBackup(500);
    renderDataStatus();
  } catch (e) {
    const msg = e instanceof SyntaxError ? "That file isn't valid JSON." : e.message;
    $('#data-msg').textContent = msg;
    toast(msg);
  }
}
$('#data-import').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importFile(f);
});
$('#btn-import-2').addEventListener('click', () => $('#data-import').click());
$('#data-wipe').addEventListener('click', async () => {
  if (!confirm('Erase every repertoire, all progress, notes and evals on this device? Export first if you want to keep them.')) return;
  if (!confirm('Really erase everything on this device? This cannot be undone.')) return;
  await store.wipe();
  try { for (const k of Object.keys(localStorage)) if (k.startsWith('os:')) localStorage.removeItem(k); } catch { }
  location.reload();
});

// resizable board dock (drag the handle on its left edge; width remembered)
const DOCK_DEFAULT = 340;
function setDock(w, persist = true) {
  // leave room for the tree on the left, and keep the board + nav buttons inside the window height
  const max = Math.max(260, Math.min(1000, window.innerWidth - 320, window.innerHeight - 146));
  w = Math.round(Math.max(240, Math.min(max, w)));
  document.documentElement.style.setProperty('--dock-w', `${w}px`);
  if (persist) local.set('os:dock', w);
  cg.redrawAll();
}
setDock(local.get('os:dock') || DOCK_DEFAULT, false);
{
  const h = $('#dock-resizer');
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add('dragging');
    document.body.classList.add('resizing');
    const startX = e.clientX, startW = $('.dock').getBoundingClientRect().width;
    const widthAt = (ev) => startW + (startX - ev.clientX);  // relative, so a plain click changes nothing
    const move = (ev) => setDock(widthAt(ev), false);
    const up = (ev) => {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      h.classList.remove('dragging');
      document.body.classList.remove('resizing');
      if (ev.clientX !== startX) setDock(widthAt(ev));
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
  });
  h.addEventListener('dblclick', () => setDock(DOCK_DEFAULT));
  h.addEventListener('keydown', (e) => {
    const cur = $('.dock').getBoundingClientRect().width;
    if (e.key === 'ArrowLeft') { e.preventDefault(); setDock(cur + 20); }
    if (e.key === 'ArrowRight') { e.preventDefault(); setDock(cur - 20); }
  });
  window.addEventListener('resize', () => setDock($('.dock').getBoundingClientRect().width, false));
}

// ------------------------------------------------------------------ boot
(async function boot() {
  await init();
  updateSyncBadge();
  if (isNative) {
    $('#data-import').setAttribute('accept', '');   // Android's picker often doesn't know .json files
    document.body.classList.add('native');
  } else if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* offline mode is optional */ });
  }
  S.evals = !!local.get('os:evals');
  $('#btn-evals').setAttribute('aria-pressed', String(S.evals));
  pollEngine();
  const seen = local.get('os:seen');   // read before refreshReps records the new count
  await refreshReps();
  storageNotice(seen);
  scheduleBackup(1500);   // Android app: catch up if something changed since the last backup
  if (!S.reps.length) return;
  const last = local.get('os:rep');
  await openRep(S.reps.some((r) => r.id === last) ? last : S.reps[0].id);
})();
