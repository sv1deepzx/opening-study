// Persistence for the static app: IndexedDB on the device, plus export / import of one JSON
// file that carries everything (repertoires, progress, names, notes, evals).
//
// A repertoire record is the same shape the Python app keeps in data/<id>.json, with a few
// additions so two copies can be merged:
//   updated    – last change of any kind (seconds); the newer copy's name/orientation win
//   deleted    – a deleted repertoire is kept as a dated tombstone, so a merge can't revive it
//   reset_at   – "Reset study colours" time; older progress is dropped when merging
//   names      – position key -> {name, at}   (a cleared name is kept as {name: "", at})
//   notes      – move path -> {comment, tags, at} (a cleared note is kept with both empty)

const DB_NAME = 'opening-study';
const STORES = ['reps', 'evals', 'meta'];
export const FORMAT = 'opening-study';
export const VERSION = 1;

const now = () => Date.now() / 1000;

// ------------------------------------------------------------------ backends

/** In-memory backend (tests, and a fallback when IndexedDB is unavailable). */
export function memoryBackend() {
  const data = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  return {
    kind: 'memory',
    async get(store, key) { return structuredClone(data[store].get(key)); },
    async put(store, key, value) { data[store].set(key, structuredClone(value)); },
    async del(store, key) { data[store].delete(key); },
    async all(store) { return [...data[store].entries()].map(([k, v]) => [k, structuredClone(v)]); },
    async putMany(store, entries) { for (const [k, v] of entries) data[store].set(k, structuredClone(v)); },
    async clear() { for (const s of STORES) data[s].clear(); },
  };
}

// Opening the database can fail or stall for a moment, notably on iPhones when an installed
// app wakes after a long sleep; a second try a little later usually works. So: a timeout on
// each try, a few tries, and an error (never a silent empty store) if they all fail.
function openDb(timeoutMs) {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => { late = true; reject(new Error('storage took too long to open')); }, timeoutMs);
    let req;
    try { req = indexedDB.open(DB_NAME, 1); } catch (e) { clearTimeout(timer); reject(e); return; }
    req.onupgradeneeded = () => { for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s); };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (late) { req.result.close(); return; }   // gave up on this try already
      resolve(req.result);
    };
    req.onerror = () => { clearTimeout(timer); reject(req.error || new Error('storage failed to open')); };
    req.onblocked = () => { /* another tab holds an old version; onsuccess follows when it closes */ };
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function openWithRetry({ tries = 4, timeoutMs = 3000 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(400 * i);
    try { return await openDb(timeoutMs); } catch (e) { last = e; }
  }
  throw last;
}

export async function indexedDbBackend(opts) {
  let db = null;
  const connect = async () => {
    db = await openWithRetry(opts);
    // the system can close the connection while the app sleeps: reopen on next use
    db.onclose = () => { db = null; };
    db.onversionchange = () => { db?.close(); db = null; };
    return db;
  };
  await connect();
  const once = (store, mode, fn) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);   // throws if the connection has gone
    const out = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('storage transaction aborted'));
  });
  // one retry on a fresh connection if the old one was lost
  const run = async (store, mode, fn) => {
    if (!db) await connect();
    try {
      return await once(store, mode, fn);
    } catch (e) {
      if (!/InvalidState|UnknownError|connection|closing/i.test(`${e?.name} ${e?.message}`)) throw e;
      db = null;
      await connect();
      return once(store, mode, fn);
    }
  };
  // ask the browser not to evict our data under storage pressure (best effort)
  try { await navigator.storage?.persist?.(); } catch { /* not supported */ }
  return {
    kind: 'indexeddb',
    get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
    put: (store, key, value) => run(store, 'readwrite', (s) => { s.put(value, key); }),
    del: (store, key) => run(store, 'readwrite', (s) => { s.delete(key); }),
    async all(store) {
      // keys and values in one transaction, so they can't disagree
      return run(store, 'readonly', (s) => {
        const out = { result: [] };
        s.openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { out.result.push([c.key, c.value]); c.continue(); } };
        return out;
      });
    },
    putMany: (store, entries) => run(store, 'readwrite', (s) => { for (const [k, v] of entries) s.put(v, k); }),
    clear: () => Promise.all(STORES.map((st) => run(st, 'readwrite', (s) => { s.clear(); }))),
  };
}

// ------------------------------------------------------------------ records

/** Fill in defaults, and convert records from the Python app (string names, undated notes). */
export function normalize(rec) {
  rec.nodes ||= {};
  rec.sessions ||= [];
  rec.notes ||= {};
  rec.names ||= {};
  rec.created ||= now();
  rec.updated ||= rec.created;
  for (const [k, v] of Object.entries(rec.names)) if (typeof v === 'string') rec.names[k] = { name: v, at: 0 };
  for (const n of Object.values(rec.notes)) { n.at ||= 0; n.comment ||= ''; n.tags ||= []; }
  for (const old of ['progress', 'start_depth', 'step']) delete rec[old];
  return rec;
}

export function newId() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ merging

const newer = (a, b, at = (x) => x?.at || 0) => (at(b) > at(a) ? b : a);

function mergeMaps(a = {}, b = {}) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in out ? newer(out[k], v) : v;
  return out;
}

/** Merge two copies of one repertoire. Nothing studied on either side is lost. */
export function mergeRep(a, b) {
  if (!a) return b;
  if (!b) return a;
  const top = newer(a, b, (r) => r.updated || 0);   // name, orientation, pgn, deleted
  if (top.deleted) return { ...top };
  const reset = Math.max(a.reset_at || 0, b.reset_at || 0);
  const nodes = mergeMaps(a.nodes, b.nodes);
  for (const [k, v] of Object.entries(nodes)) if ((v.at || 0) < reset) delete nodes[k];
  const seen = new Set(), sessions = [];
  for (const s of [...(a.sessions || []), ...(b.sessions || [])].sort((x, y) => x.at - y.at)) {
    const key = JSON.stringify(s);
    if (s.at >= reset && !seen.has(key)) { seen.add(key); sessions.push(s); }
  }
  return {
    ...top,
    updated: Math.max(a.updated || 0, b.updated || 0),
    reset_at: reset || undefined,
    nodes, sessions,
    names: mergeMaps(a.names, b.names),
    notes: mergeMaps(a.notes, b.notes),
  };
}

/** Evals: the deeper analysis wins. */
export const mergeEval = (a, b) => (!a ? b : !b ? a : (b.depth || 0) > (a.depth || 0) ? b : a);

// ------------------------------------------------------------------ the store

export class Store {
  constructor(backend) {
    this.b = backend;
    this.cache = new Map();   // id -> record (the working copy)
  }

  async load() {
    this.cache = new Map((await this.b.all('reps')).map(([k, v]) => [k, normalize(v)]));
  }

  list() { return [...this.cache.values()].filter((r) => !r.deleted).sort((a, b) => a.created - b.created); }

  get(id) {
    const r = this.cache.get(id);
    if (!r || r.deleted) throw Object.assign(new Error('repertoire not found'), { status: 404 });
    return r;
  }

  async save(rec, { touch = true } = {}) {
    if (touch) rec.updated = now();
    this.cache.set(rec.id, rec);
    await this.b.put('reps', rec.id, rec);
    await this.markDirty();
  }

  async create(name, pgn, orientation) {
    const rec = normalize({ id: newId(), name, pgn, orientation, created: now() });
    await this.save(rec);
    return rec;
  }

  async remove(id) {
    const rec = this.get(id);
    await this.save({ id, deleted: true, created: rec.created, name: rec.name });
  }

  // --- evals
  async evals(keys) {
    const out = {};
    await Promise.all([...new Set(keys)].map(async (k) => { const v = await this.b.get('evals', k); if (v) out[k] = v; }));
    return out;
  }
  async putEval(key, value) { await this.b.put('evals', key, value); await this.markDirty(); }

  // --- export / import
  async markDirty() {
    const m = (await this.b.get('meta', 'sync')) || {};
    m.changed_at = now();
    await this.b.put('meta', 'sync', m);
  }
  async syncInfo() { return (await this.b.get('meta', 'sync')) || {}; }

  /** Everything, as one object for a JSON file. `mark` records it as exported (the Data dot). */
  async exportAll({ mark = true } = {}) {
    const evals = Object.fromEntries(await this.b.all('evals'));
    const out = {
      format: FORMAT, version: VERSION, exported_at: now(),
      repertoires: [...this.cache.values()], evals,
    };
    if (mark) {
      const m = await this.syncInfo();
      m.exported_at = out.exported_at;
      await this.b.put('meta', 'sync', m);
    }
    return out;
  }

  /**
   * Merge a file into this device: an export from this app, or one repertoire file from the
   * Python app's data/ folder (or a list of them). Returns what changed.
   */
  async importAll(data) {
    let reps, evals = {};
    if (data && data.format === FORMAT) {
      if ((data.version || 1) > VERSION) throw new Error('This file is from a newer version of the app. Update the app first.');
      reps = data.repertoires || [];
      evals = data.evals || {};
    } else if (Array.isArray(data)) reps = data;
    else if (data && data.id && data.pgn) reps = [data];
    else throw new Error("This doesn't look like an Opening Study file.");
    const stats = { added: 0, merged: 0, deleted: 0, evals: 0 };
    for (const raw of reps) {
      if (!raw || !/^[a-f0-9]{12}$/.test(raw.id || '')) continue;
      const inc = raw.deleted ? raw : normalize(structuredClone(raw));
      const cur = this.cache.get(raw.id);
      const merged = mergeRep(cur, inc);
      if (!cur) { if (!merged.deleted) stats.added++; }
      else if (merged.deleted && !cur.deleted) stats.deleted++;
      else stats.merged++;
      this.cache.set(merged.id, merged);
      await this.b.put('reps', merged.id, merged);
    }
    const keys = Object.keys(evals);
    const have = await this.evals(keys);
    const better = keys.filter((k) => mergeEval(have[k], evals[k]) !== have[k]).map((k) => [k, evals[k]]);
    if (better.length) await this.b.putMany('evals', better);
    stats.evals = better.length;
    return stats;   // not marked as a local change: it came from a file you already have
  }

  async wipe() { await this.b.clear(); this.cache.clear(); }
}
