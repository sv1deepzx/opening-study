// Tests for the static app's logic: node --test web/tests/
// Ported from tests/test_tree.py, plus storage merging and import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../core.js';
import { init, api } from '../api.js';
import { memoryBackend, mergeRep, Store } from '../store.js';

const REP = `[Event "t"]
1. e4 c5 2. Nf3 Nc6 (2... d6 3. d4) 3. d4 cxd4 4. Nxd4 g6 5. Nc3 (5. c4 Nf6) 5... Bg7 6. Be3 (6. Nxc6 bxc6) 6... Nf6 *
`;
const tree = () => core.treeFromPgn(REP);

function ucis(...lines) {
  const root = { children: [] };
  for (const line of lines) {
    let node = root;
    for (const u of line.split(' ')) {
      let nxt = node.children.find((c) => c.uci === u);
      if (!nxt) { nxt = { uci: u, children: [] }; node.children.push(nxt); }
      node = nxt;
    }
  }
  return root;
}
const fresh = () => init({ backend: memoryBackend() });
const rejects = async (p, re) => assert.rejects(p, re);

// ------------------------------------------------------------------ trees

test('parse and count', () => {
  const t = tree();
  assert.equal(core.countNodes(t), 18);
  assert.deepEqual(t.children[0].children[0].children[0].children.map((c) => c.san), ['Nc6', 'd6']);
});

test('null moves are skipped and several games merge', () => {
  const t = core.treeFromPgn('1. e4 -- 2. d4 *\n\n1. e4 e5 *\n\n1. d4 d5 *');
  assert.equal(core.countNodes(t), 4);
});

test('bad PGNs are refused', () => {
  assert.throws(() => core.treeFromPgn('1. e4 e4 *'), core.TreeError);
  assert.throws(() => core.treeFromPgn(''), core.TreeError);
});

test('castling uses standard UCI (e1g1), like python-chess', () => {
  const t = core.treeFromPgn('1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O *');
  const keys = [...core.walkPaths(t)].map(([k]) => k);
  assert.ok(keys.at(-1).endsWith('e1g1'));
  // a king move dropped on the rook (as chessground can report it) is castling too
  const fen = core.annotateFens(t).children[0].children[0].children[0].children[0].children[0].children[0].fen;
  assert.equal(core.move(fen, 'e1h1').node.uci, 'e1g1');
  assert.equal(core.move(fen, 'e1g1').node.san, 'O-O');
});

test('compare: perfect, missing, extra, beyond', () => {
  const ref = tree();
  const att = core.treeFromUcis(ref.fen, ucis(
    'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4',
    'e2e4 c7c5 g1f3 d7d6 d2d4 c5d4',
    'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4',
  ));
  const r = core.compare(ref, att, { depth: 3 });
  assert.equal(r.missing, 0); assert.equal(r.extra, 1); assert.equal(r.passed, false);
  assert.equal(r.correct, 8);
  const perfect = core.treeFromUcis(ref.fen, ucis('e2e4 c7c5 g1f3 b8c6 d2d4 c5d4', 'e2e4 c7c5 g1f3 d7d6 d2d4'));
  assert.ok(core.compare(ref, perfect, { depth: 3 }).passed);
  const empty = core.compare(ref, { fen: ref.fen, children: [] }, { depth: 3 });
  assert.equal(empty.correct, 0); assert.equal(empty.missing, empty.total); assert.equal(empty.score, 0);
  const deepest = (n) => Math.max(0, ...n.children.map((c) => Math.max(c.move_no, deepest(c))));
  assert.equal(deepest(empty.tree), 3);   // missing branches stop at the stage depth
});

test('illegal attempts are refused', () => {
  assert.throws(() => core.treeFromUcis(tree().fen, ucis('e2e5')), core.TreeError);
});

// ------------------------------------------------------------------ the local API

test('api flow: create, submit, line colours, reset', async () => {
  await fresh();
  await rejects(api('/api/repertoires', { body: { name: 'x', pgn: '1. e4 e4 *' } }), /PGN has errors/);
  const rep = await api('/api/repertoires', { body: { name: 'Dragon', pgn: REP, orientation: 'black' } });
  const id = rep.id;
  assert.deepEqual(rep.counts, { studied: 0, review: 0, untouched: 18 });

  let r = await api(`/api/repertoires/${id}/submit`, { body: { x: 3, tree: ucis('e2e4 c7c5 g1f3 b8c6 d2d4 c5d4') } });
  assert.equal(r.passed, false); assert.equal(r.correct, 6); assert.equal(r.missing, 2);
  assert.deepEqual(r.summary.counts, { studied: 0, review: 5, untouched: 13 });
  let t = await api(`/api/repertoires/${id}/tree`);
  const nf3 = t.children[0].children[0].children[0];
  assert.equal(nf3.own, 'studied'); assert.equal(nf3.status, 'review');
  assert.deepEqual([nf3.done, nf3.total], [4, 16]);
  assert.deepEqual(nf3.children.map((x) => [x.own, x.status]), [['studied', 'untouched'], ['review', 'review']]);

  r = await api(`/api/repertoires/${id}/submit`, { body: { x: 3, pgn: '1. e4 c5 2. Nf3 Nc6 (2... d6 3. d4) 3. d4 cxd4 *' } });
  assert.ok(r.passed);
  assert.deepEqual(r.summary.counts, { studied: 2, review: 0, untouched: 16 });
  t = await api(`/api/repertoires/${id}/tree`);
  const d6 = t.children[0].children[0].children[0].children[1];
  assert.equal(d6.status, 'studied'); assert.equal(d6.children[0].status, 'studied');

  const m = await api('/api/move', { body: { fen: rep.start_fen, uci: 'e2e4' } });
  assert.equal(m.node.san, 'e4');
  assert.equal((await api(`/api/repertoires/${id}/reset`, { method: 'POST' })).counts.studied, 0);
});

test('practice from the initial position up to a start line', async () => {
  await fresh();
  const { id } = await api('/api/repertoires', { body: { name: 'D', pgn: REP } });
  const chain = 'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6';
  const start = chain.split(' ');
  let r = await api(`/api/repertoires/${id}/submit`, { body: { x: 1, starts: [start], tree: ucis(`${chain} b1c3 f8g7`, 'e2e4 c7c5 g1f3 d7d6') } });
  assert.deepEqual([r.correct, r.missing, r.extra], [10, 2, 0]);
  const d6 = r.tree.children[0].children[0].children[0].children[1];
  assert.equal(d6.san, 'd6'); assert.equal(d6.status, 'beyond');
  r = await api(`/api/repertoires/${id}/submit`, { body: { x: 1, starts: [start], tree: ucis('e2e4 c7c5 b1c3') } });
  assert.deepEqual([r.correct, r.missing, r.extra], [2, 10, 1]);
  r = await api(`/api/repertoires/${id}/submit`, { body: { x: 1, starts: [start], pgn: '1. e4 c5 2. Nf3 Nc6 3. d4 cxd4 4. Nxd4 g6 5. Nc3 (5. c4 Nf6) 5... Bg7 *' } });
  assert.ok(r.passed);
  await rejects(api(`/api/repertoires/${id}/submit`, { body: { x: 1, starts: [['e2e4', 'e7e5']] } }), /isn't in the repertoire/);
});

test('several lines in one test', async () => {
  await fresh();
  const { id } = await api('/api/repertoires', { body: { name: 'D', pgn: REP } });
  const starts = [['e2e4', 'c7c5', 'g1f3', 'd7d6'], 'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 c2c4'.split(' ')];
  let r = await api(`/api/repertoires/${id}/submit`, { body: { x: 1, starts, tree: { children: [] } } });
  assert.equal(r.missing, 12);
  const perfect = ucis('e2e4 c7c5 g1f3 d7d6 d2d4', 'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 c2c4 g8f6', 'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 b1c3 f8g7');
  r = await api(`/api/repertoires/${id}/submit`, { body: { x: 1, starts, tree: perfect } });
  assert.ok(r.passed); assert.equal(r.correct, 12);
  r = await api(`/api/repertoires/${id}/submit`, { body: { starts: starts.slice(0, 1), tree: { children: [] } } });
  assert.equal(r.missing, 5);
});

test('position names', async () => {
  await fresh();
  const { id } = await api('/api/repertoires', { body: { name: 'D', pgn: REP } });
  const fen = 'rnbqkbnr/pp1ppppp/8/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
  const r = await api(`/api/repertoires/${id}/names`, { method: 'PUT', body: { fen, name: '  Open   Sicilian ' } });
  assert.deepEqual(r.names, { [fen.split(' ').slice(0, 4).join(' ')]: 'Open Sicilian' });
  assert.deepEqual((await api(`/api/repertoires/${id}`)).names, r.names);
  await rejects(api(`/api/repertoires/${id}/names`, { method: 'PUT', body: { fen: 'nonsense', name: 'x' } }), /bad FEN/);
  assert.deepEqual((await api(`/api/repertoires/${id}/names`, { method: 'PUT', body: { fen, name: '' } })).names, {});
});

test('notes and tags', async () => {
  await fresh();
  const { id } = await api('/api/repertoires', { body: { name: 'D', pgn: REP } });
  const url = `/api/repertoires/${id}/notes`;
  let r = await api(url, { method: 'PUT', body: { path: 'e2e4 c7c5 g1f3', comment: ' Main line ', tags: ['Open Sicilian', ' key  move', 'open sicilian'] } });
  assert.deepEqual(r.note, { comment: 'Main line', tags: ['Open Sicilian', 'key move'] });
  r = await api(url, { method: 'PUT', body: { path: 'e2e4 c7c5', tags: ['KEY MOVE'] } });
  assert.deepEqual(r.note.tags, ['key move']);
  assert.deepEqual(r.summary.tags, { 'key move': 2, 'Open Sicilian': 1 });
  const t = await api(`/api/repertoires/${id}/tree`);
  assert.equal(t.children[0].children[0].children[0].note.comment, 'Main line');
  await rejects(api(url, { method: 'PUT', body: { path: 'e2e4 e7e5', comment: 'x' } }), /no such move/);
  assert.equal((await api(url, { method: 'PUT', body: { path: 'e2e4 c7c5', comment: '', tags: [] } })).note, null);
  assert.equal((await api(`/api/repertoires/${id}/tree`)).children[0].children[0].note, undefined);
});

// ------------------------------------------------------------------ files and merging

test('export and import round trip onto another device', async () => {
  const phone = await fresh();
  const { id } = await api('/api/repertoires', { body: { name: 'D', pgn: REP } });
  await api(`/api/repertoires/${id}/submit`, { body: { x: 1, tree: ucis('e2e4 c7c5') } });
  await api(`/api/repertoires/${id}/notes`, { method: 'PUT', body: { path: 'e2e4', comment: 'hi', tags: [] } });
  const file = JSON.parse(JSON.stringify(await phone.exportAll()));

  const laptop = new Store(memoryBackend());
  const stats = await laptop.importAll(file);
  assert.deepEqual(stats, { added: 1, merged: 0, deleted: 0, evals: 0 });
  const rec = laptop.get(id);
  assert.equal(rec.nodes['e2e4'].last, 'correct');
  assert.equal(rec.notes['e2e4'].comment, 'hi');
  // importing the same file again changes nothing
  assert.deepEqual(await laptop.importAll(file), { added: 0, merged: 1, deleted: 0, evals: 0 });
  assert.deepEqual(laptop.get(id).nodes, rec.nodes);
});

test('merging keeps the newer record of each move from both sides', () => {
  const base = { id: 'aaaaaaaaaaaa', name: 'D', pgn: REP, orientation: 'white', created: 1, sessions: [], names: {}, notes: {} };
  const phone = { ...base, updated: 20, nodes: { a: { last: 'correct', at: 20 }, b: { last: 'missing', at: 5 } },
    sessions: [{ at: 20 }], notes: { a: { comment: 'phone', tags: [], at: 20 } } };
  const laptop = { ...base, name: 'Renamed', updated: 30, nodes: { b: { last: 'correct', at: 10 }, c: { last: 'correct', at: 30 } },
    sessions: [{ at: 30 }], notes: { a: { comment: 'old', tags: [], at: 3 } } };
  const m = mergeRep(phone, laptop);
  assert.equal(m.name, 'Renamed');   // the newer copy's settings
  assert.deepEqual(Object.fromEntries(Object.entries(m.nodes).map(([k, v]) => [k, v.last])), { a: 'correct', b: 'correct', c: 'correct' });
  assert.equal(m.notes.a.comment, 'phone');
  assert.equal(m.sessions.length, 2);
  // a reset on one side drops older progress from the other
  const reset = mergeRep({ ...laptop, nodes: {}, sessions: [], reset_at: 25, updated: 25 }, phone);
  assert.deepEqual(Object.keys(reset.nodes), []);
  // a deletion wins over an older copy, but not over a newer one
  assert.ok(mergeRep(phone, { id: base.id, deleted: true, updated: 40 }).deleted);
  assert.ok(!mergeRep(phone, { id: base.id, deleted: true, updated: 10 }).deleted);
});

test('a repertoire file from the Python app imports as is', async () => {
  const s = new Store(memoryBackend());
  const py = { id: '65b819dd3423', name: 'Dragon', pgn: REP, orientation: 'black', created: 5,
    nodes: { e2e4: { last: 'correct', correct: 1, missed: 0, at: 6 } }, sessions: [{ at: 6 }],
    names: { 'rnbqkbnr/pp1ppppp/8/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -': 'Open Sicilian' },
    notes: { e2e4: { comment: 'x', tags: ['t'] } } };
  assert.equal((await s.importAll(py)).added, 1);
  const rec = s.get('65b819dd3423');
  assert.equal(core.summary(rec, core.treeFromPgn(rec.pgn)).names['rnbqkbnr/pp1ppppp/8/2p5/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -'], 'Open Sicilian');
  await assert.rejects(s.importAll({ hello: 1 }), /doesn't look like/);
});

test('evals: the deeper one wins on import', async () => {
  const s = new Store(memoryBackend());
  await s.putEval('k', { cp: 10, depth: 20 });
  const st = await s.importAll({ format: 'opening-study', version: 1, repertoires: [], evals: { k: { cp: 99, depth: 12 }, j: { cp: 1, depth: 12 } } });
  assert.equal(st.evals, 1);
  assert.equal((await s.evals(['k'])).k.cp, 10);
});
