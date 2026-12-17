# Opening Study

Learn an opening repertoire by rebuilding its move tree from memory.

- **The tree is the UI.** The whole repertoire is shown as one tree, chesstree-style.
  A move's colour covers the move *and every move after it*: **green** = mastered (all of them
  studied), **orange** = something in that line needs review (missed last time), **grey** = something
  in it isn't studied yet. So the ends of lines turn green first and earlier moves follow. A green
  arc round a move shows how much of its line is studied. Light shades are White's moves, dark are Black's.
- **Collapse branches.** Hover a move and click **−** (or press `c`) to hide what follows; click the
  **+N** label to open one more layer, Shift+click it (or press `e`, or the **»** button) to open the
  whole line. *Collapse all* / *Expand all* in the bar; Shift+C toggles.
- **Transpositions.** Where a line stops in a position the repertoire continues by another move
  order, a **↪** link jumps to where it continues.
- **Pick the lines to test (optional).** By default the test is the whole repertoire. Right-click a
  move and choose *Add this line to the test* (or press `a`) to test that line; add as many as you
  like, so you can drill several parallel lines without the rest. *Test only this line* (`s`)
  replaces them with one. The lines show as chips in the bar (× removes one; click one to jump to it).
- **Pick X.** Choose how many moves to practise after each line's start move (−/+, or click a
  move number above the tree when there's one line), or tick *to the end*. Moves outside the
  test are dimmed.
- **Practice.** Always from a blank board at the initial position: you also play the moves that
  lead to each line's start, and those are tested too. Play every line X moves on, for both sides.
  There's no move count and no feedback while you play. Your moves are just recorded.
  Repertoire moves that aren't part of the test are fine to play; they aren't scored.
- **Submit.** The diff shows correct moves, missed moves (dashed) and moves that aren't in the
  repertoire (red). Every tested move gets its colour updated.

- **Copy / analyse.** Right-click any move for *Copy PGN* (the line up to that move), *Copy FEN*,
  or *Open in chess.com analysis* (opens the position in a new tab). Works in practice and results too.
- **Names.** Select a move and press `n` (or **Name** under the board, or double-click the move) to
  name the position, e.g. "Open Sicilian". The name appears above the move in the tree, as a
  breadcrumb over the line under the board, and in the start chip. Names belong to positions, so
  every move order that reaches one shows it. They're hidden while practising.

- **Comments and tags.** Under the board, every move has a tag row and a comment box (`t` jumps to
  tags, `m` to the comment). Type a tag and press Enter, or pick one you've used before from the
  suggestions; × or Backspace removes one. Comments save as you type. Moves with a comment get a
  filled dot in the tree, moves with tags only a hollow one, and both show in the tooltip. Notes
  belong to the move (its move order), live with the repertoire in `data/`, and are hidden while
  practising.

- **Engine evals.** Click **Analyse** in the header to run Stockfish over every position in the
  repertoire in the background (depth set in Settings, default 22). Toggle **Evals** (or `v`) to show
  each move's eval in the tree, marked `?!` / `?` / `??` when it loses 0.5 / 1 / 2 pawns, plus an eval
  bar, the engine's best move (arrow) and its line under the board. Evals are hidden during practice.
  They're cached per position in `data/evals.db`, shared by all repertoires; re-running skips
  positions already analysed that deep. Stockfish lives at `engine/stockfish` (or set
  `OPENING_STUDY_ENGINE`, or have `stockfish` on PATH).

You can also build the tree elsewhere (e.g. chesstree.com) and use **Paste PGN…** during practice.

## Run

    ./run.sh            # http://127.0.0.1:8742  (PORT=... to change)

Tests: `.venv/bin/pip install -r requirements-dev.txt && .venv/bin/python -m pytest tests`

## Notes

- Trees are compared by move order: a transposition into the same position via a different
  move order counts as a different line (the ↪ links only help you navigate).
- Study state lives in `data/<id>.json`. An unfinished practice tree is kept in the browser,
  and is resumed when you reopen the page.
- The board is [chessground](https://github.com/lichess-org/chessground) (GPL-3.0), vendored in `static/vendor/`.

## Web version (no server): `web/`

`web/` is the same app as a static site: everything runs in the browser, so it can be hosted for
free and used on a phone. Nothing is sent anywhere; your data lives in the browser (IndexedDB).

- **Chess logic:** [chessops](https://github.com/niklasf/chessops) (bundled in `web/vendor/chessops.js`)
  instead of python-chess. `web/core.js` is a port of `opening_study/tree.py` and the scoring in
  `server.py`; it produces identical trees (same SAN/UCI/FENs), so data carries over.
- **The old API, locally:** `web/api.js` answers the same `/api/...` calls the UI made to the
  Python server, so `web/app.js` is nearly the same as `static/app.js`.
- **Storage and sync:** `web/store.js`. **Data → Export file** saves everything (repertoires,
  progress, names, notes, evals) as one JSON file; **Import file** merges one in. Merging keeps
  the newer record of each move, note and name, so importing in either direction never loses
  study. Deleting a repertoire and "Reset study colours" carry over too. A dot on **Data** means
  there are changes since your last export. On phones that support it, **Share…** sends the file
  straight to another app.
- **Engine:** Stockfish 19's lite single-threaded WebAssembly build in a Web Worker
  (`web/vendor/stockfish/`). It needs no special server headers. It's weaker and slower than the
  native binary, so the default depth is 16. Evals travel in the export file, so you can analyse
  on a computer and just read them on the phone.
- **Phone:** below 860px wide the board goes on top, then the line, the tree (its own scroll
  box) and the notes. Press and hold a move for the menu that right-click opens on a computer.
- **Offline / install:** a service worker caches the app, and the manifest makes it installable
  (Add to Home Screen).

**Move your current data over:** `.venv/bin/python tools/export_local_data.py` writes
`data/opening-study-<date>.json` from the Python app's `data/` folder (nothing there changes).
Open the web app and use **Data → Import file** (or *Import a backup file* on the start screen).

**Run it locally:** `cd web && python3 -m http.server 8744`, then open http://127.0.0.1:8744.
(It has to be served over HTTP; opening `index.html` as a file won't work.)

**Deploy:** publish the `web/` folder as-is to any static host, for example
Cloudflare Pages (build command: none, output directory: `web`), Netlify (publish directory:
`web`) or GitHub Pages. The site ships empty: your repertoires come from your own export file.

**Tests:** `node --test web/tests/app.test.mjs` (Node 20+).

**Licences:** chessops, chessground and stockfish.js are GPL-3.0 (see `web/vendor/`).


## Android app: `android/`

The same `web/` files wrapped as an Android app with [Capacitor](https://capacitorjs.com). Data lives in the
app's private storage (kept until the app is uninstalled, never cleared by the browser), and the app also writes
`Documents/OpeningStudy/opening-study-autobackup.json` a few seconds after each change, which survives an
uninstall. Export saves to `Documents/OpeningStudy/`, and Share opens Android's share sheet.

**Install:** download the APK from the GitHub releases page on the phone and open it (allow "install unknown
apps" for your browser once). Later versions install over it and keep the data.

**Build** (JDK 21, Node 24+, Android SDK with `platforms;android-37` and `build-tools;37.0.0`):

```
npm install
npx cap sync android                      # copies web/ into the Android project
cd android && ./gradlew assembleRelease   # -> app/build/outputs/apk/release/app-release.apk
```

`android/local.properties` points at the SDK (`sdk.dir=...`). Release builds are signed with the key described in
`~/.config/opening-study/keystore.properties` (not in the repo). Keep that key: Android only installs an update
signed with the same key as the installed app. Without it the release APK is built unsigned.
