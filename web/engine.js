// Stockfish in the browser: the lite single-threaded WebAssembly build in a Web Worker, so
// it runs on any static host (no cross-origin isolation needed). One analysis run at a time;
// each result is stored per position, so a stopped run picks up where it left off.

import { posKey, sanLine, terminalEval } from './core.js';

const ENGINE_URL = new URL('./vendor/stockfish/stockfish-19-lite-single.js', import.meta.url);

class Engine {
  constructor() {
    this.worker = null;
    this.name = 'Stockfish';
    this.listeners = new Set();
  }

  async open() {
    if (this.worker) return;
    this.worker = new Worker(ENGINE_URL);
    this.worker.onmessage = (e) => { for (const f of [...this.listeners]) f(String(e.data)); };
    this.worker.onerror = (e) => { for (const f of [...this.listeners]) f(`error ${e.message || 'engine failed to load'}`); };
    const lines = await this.until('uci', (l) => l === 'uciok');
    const id = lines.find((l) => l.startsWith('id name '));
    if (id) this.name = id.slice(8).trim();
    this.worker.postMessage('setoption name Hash value 32');
    await this.until('isready', (l) => l === 'readyok');
  }

  /** Send a command and collect output lines until done(line) is true. */
  until(cmd, done) {
    return new Promise((resolve, reject) => {
      const lines = [];
      const f = (l) => {
        if (l.startsWith('error ')) { this.listeners.delete(f); reject(new Error(l.slice(6))); return; }
        lines.push(l);
        if (done(l)) { this.listeners.delete(f); resolve(lines); }
      };
      this.listeners.add(f);
      this.worker.postMessage(cmd);
    });
  }

  async analyse(fen, depth) {
    this.worker.postMessage('ucinewgame');
    this.worker.postMessage(`position fen ${fen}`);
    const lines = await this.until(`go depth ${depth}`, (l) => l.startsWith('bestmove'));
    let best = null;
    for (const l of lines) {
      if (!l.startsWith('info ') || !l.includes(' score ') || !l.includes(' pv ')) continue;
      if (/ (lower|upper)bound/.test(l) || / multipv (?!1 )/.test(l)) continue;
      const t = l.split(' ');
      const at = (k) => t[t.indexOf(k) + 1];
      best = { depth: Number(at('depth')), kind: at('score'), value: Number(t[t.indexOf('score') + 2]), pv: t.slice(t.indexOf('pv') + 1) };
    }
    return best;
  }

  stop() { this.worker?.postMessage('stop'); }
  close() { this.worker?.terminate(); this.worker = null; this.listeners.clear(); }
}

export class Job {
  constructor(store) {
    this.store = store;
    this.engine = new Engine();
    this.state = { running: false, rep_id: null, name: null, done: 0, total: 0, depth: 0, error: null, finished_at: null };
    this.stopping = false;
  }

  status() { return { ...this.state }; }

  async start(repId, name, fens, depth) {
    if (this.state.running) throw Object.assign(new Error('an analysis is already running'), { status: 409 });
    // one entry per position, shallowest first, skipping what's already analysed deep enough
    const seen = new Set(), todo = [];
    for (const f of fens) { const k = posKey(f); if (!seen.has(k)) { seen.add(k); todo.push(f); } }
    const have = await this.store.evals([...seen]);
    const left = todo.filter((f) => (have[posKey(f)]?.depth || 0) < depth);
    this.state = { running: true, rep_id: repId, name, done: 0, total: left.length, positions: seen.size, depth, error: null, finished_at: null };
    this.stopping = false;
    this.run(left, depth);   // in the background
    return this.status();
  }

  stop() { this.stopping = true; this.engine.stop(); }

  async run(fens, depth) {
    try {
      if (fens.length) await this.engine.open();
      for (const fen of fens) {
        if (this.stopping) break;
        const end = terminalEval(fen);
        let rec;
        if (end) {
          rec = { cp: end.cp, mate: end.mate, best: null, best_san: null, pv: '', depth };
        } else {
          const r = await this.engine.analyse(fen, depth);
          if (this.stopping) break;   // cut short: don't store a shallow result as if it were full depth
          if (!r) continue;
          const flip = fen.split(' ')[1] === 'b' ? -1 : 1;   // engine scores are from the side to move
          const san = sanLine(fen, r.pv.slice(0, 8));
          rec = {
            cp: r.kind === 'cp' ? r.value * flip : null,
            mate: r.kind === 'mate' ? r.value * flip : null,
            best: r.pv[0] || null, best_san: san[0] || null, pv: san.join(' '), depth: r.depth,
          };
        }
        await this.store.putEval(posKey(fen), { ...rec, engine: this.engine.name, at: Date.now() / 1000 });
        this.state.done++;
      }
    } catch (e) {
      this.state.error = e.message || String(e);
    } finally {
      this.engine.close();   // frees the engine's memory between runs
      Object.assign(this.state, { running: false, stopped: this.stopping, finished_at: Date.now() / 1000 });
    }
  }
}
