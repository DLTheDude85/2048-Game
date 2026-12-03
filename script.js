// 2048 — slide tiles with the same number together to make bigger tiles. Reach 2048 to win!
//
// HOW THIS FILE IS ORGANISED (top to bottom):
//   1. constants + saved data (localStorage)    4. game state + tile DOM helpers
//   2. sound effects (Web Audio, no files)      5. starting/loading, moving, undo, game over
//   3. rendering (score, stats, overlays)       6. input (keyboard + swipe) and button wiring
//
// KEY IDEA: every tile on the board is an absolutely-positioned <div>. Its row/column are CSS
// variables (--r / --c), so moving a tile is just changing those numbers and letting the CSS
// transition in style.css animate the slide. The 'grid' array remembers which tile is where.
// Everything is wrapped in (() => { ... })() so nothing leaks into the page's global scope.

(() => {
  // Game settings you can tweak:
  const TARGET = 2048;               // tile that wins the game
  const SIZES = [4, 5, 6];           // board sizes offered
  const GAPS = { 4: 10, 5: 8, 6: 6 };   // pixel gap between tiles for each size
  const SWIPE_MIN = 24;              // px a finger/mouse must travel to count as a swipe
  const HISTORY_MAX = 30;            // how many moves can be undone

  // Saving: localStorage keeps best scores, stats and each board size's game between visits.
  // The try/catch makes it safe if the browser blocks storage (e.g. private mode) — the game still works, it just won't remember.
  /* ---------- storage ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  // 'prefs' = settings (board size, sound on/off). Defaults are overridden by anything saved earlier.
  const prefs = Object.assign({ n: 4, sound: true }, store.get('g2048-prefs', {}));
  if (!SIZES.includes(prefs.n)) prefs.n = 4;
  // 'data' = the scoreboard (best score per size, games played, biggest tile, times 2048 reached).
  const saved = store.get('g2048-data', {});
  const data = {
    best: Object.assign({ 4: 0, 5: 0, 6: 0 }, saved.best),
    played: saved.played || 0, maxTile: saved.maxTile || 0, wins: saved.wins || 0
  };
  const savePrefs = () => store.set('g2048-prefs', prefs);
  const saveData = () => store.set('g2048-data', data);
  // Each board size saves its own in-progress game under its own key.
  const gameKey = n => 'g2048-game-' + n;

  // Shorthand for document.getElementById.
  const $ = id => document.getElementById(id);

  /* ---------- sound (Web Audio, no files needed) ---------- */
  // The AudioContext is created lazily (browsers only allow sound after a user gesture).
  let actx = null;
  function audio() {
    if (!prefs.sound) return null;
    try {
      if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null; actx = new AC(); }
      if (actx.state === 'suspended') actx.resume();
      return actx;
    } catch (e) { return null; }
  }
  // Plays one synthesized note: frequency, duration, and options (wave type, volume, delay, pitch slide).
  function tone(freq, dur, o = {}) {
    const a = audio(); if (!a) return;
    const { type = 'sine', vol = .15, delay = 0, slide = null } = o;
    const t = a.currentTime + delay;
    const osc = a.createOscillator(), g = a.createGain();
    osc.type = type; osc.frequency.setValueAtTime(freq, t);
    if (slide) osc.frequency.exponentialRampToValueAtTime(slide, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + .01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g); g.connect(a.destination);
    osc.start(t); osc.stop(t + dur + .03);
  }
  // Named sound effects built from tone(). merge() gets higher-pitched for bigger tiles.
  const sfx = {
    click() { tone(480, .05, { type: 'square', vol: .04 }); },
    move()  { tone(240, .07, { type: 'sine', vol: .07, slide: 170 }); },
    merge(v) { const f = 330 * Math.pow(2, Math.min(10, Math.log2(v)) / 5); tone(f, .14, { type: 'triangle', vol: .17 }); tone(f * 1.5, .12, { type: 'triangle', vol: .09, delay: .05 }); },
    undo()  { tone(520, .09, { type: 'sine', vol: .08, slide: 300 }); },
    bad()   { tone(150, .08, { type: 'square', vol: .04 }); },
    win()   { [523, 659, 784, 1047, 1319].forEach((f, i) => tone(f, .24, { type: 'triangle', vol: .2, delay: i * .1 })); },
    lose()  { [392, 330, 262, 196].forEach((f, i) => tone(f, .3, { type: 'sawtooth', vol: .09, delay: i * .18 })); }
  };
  // Unlock audio on the first tap/click (required by mobile browsers).
  document.addEventListener('pointerdown', () => audio(), { once: true });
  // Short vibration on phones that support it (win / game over). Ignored elsewhere.
  const buzz = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} };

  /* ---------- game state ---------- */
  // n = board size. grid = 2D array [row][col] holding tile objects {v: value, r, c, el: DOM node} or null.
  // history = snapshots before each move, used by Undo. won/keepGoing track the 2048 'Keep going' choice.
  let n, grid, score, moves, over, won, keepGoing, winCounted, counted, history = [];
  const tilesEl = $('tiles');

  // Helpers: make an empty n×n grid / flatten the grid into a plain list of values (for saving).
  const empty2D = () => Array.from({ length: n }, () => Array(n).fill(null));
  const flat = () => grid.flat().map(t => t ? t.v : 0);

  /* ---------- tiles (DOM) ---------- */
  // Create a tile: a positioned outer <div> (slides) holding an inner <div> (pop/appear animation).
  // 'kind' is 'fresh' (newly spawned) or 'merged' (just combined) and picks the CSS animation.
  function makeTile(v, r, c, kind) {
    const el = document.createElement('div');
    const inner = document.createElement('div'); inner.className = 'in'; inner.textContent = v;
    el.className = 'tile' + (v > TARGET ? ' super' : '') + (kind ? ' ' + kind : '') + (kind === 'merged' ? ' top' : '');
    el.dataset.v = v; el.dataset.d = String(v).length;
    el.style.setProperty('--r', r); el.style.setProperty('--c', c);
    el.appendChild(inner); tilesEl.appendChild(el);
    return { v, r, c, el };
  }
  // Move an existing tile — changing --r/--c triggers the CSS slide transition.
  function placeTile(t, r, c) { t.r = r; t.c = c; t.el.style.setProperty('--r', r); t.el.style.setProperty('--c', c); }
  function retire(t) { t.el.dataset.gone = '1'; setTimeout(() => t.el.remove(), 140); }   // remove once it has slid into place

  // Draw the empty background cells and tell CSS how big the grid is (--n) and the gap between cells.
  function buildBoard() {
    const board = $('board');
    board.style.setProperty('--n', n); board.style.setProperty('--gap', GAPS[n] + 'px');
    const bg = $('bg'); bg.textContent = '';
    for (let i = 0; i < n * n; i++) bg.appendChild(document.createElement('i'));
  }

  // Rebuild every tile from a flat list of values (used when loading a save or undoing).
  function loadValues(values) {
    tilesEl.textContent = '';
    grid = empty2D();
    values.forEach((v, i) => { if (v) { const r = Math.floor(i / n), c = i % n; grid[r][c] = makeTile(v, r, c); } });
  }

  /* ---------- starting / loading ---------- */
  // Begin a fresh game: clear the old save, reset all counters and drop two starting tiles.
  function startNew() {
    finishGame();
    store.del(gameKey(n));
    score = 0; moves = 0; over = false; won = false; keepGoing = false; winCounted = false; counted = false; history = [];
    tilesEl.textContent = ''; grid = empty2D();
    spawn(); spawn();
    hideOverlay(); save(); render();
  }

  // Switch board size: resume that size's saved game if there is one, otherwise start a new one.
  function setSize(size) {
    save();
    grid = null;                 // the old game stays saved for later; don't count it as abandoned
    n = size; prefs.n = size; savePrefs();
    buildBoard();
    const s = store.get(gameKey(n), null);
    if (s && Array.isArray(s.cells) && s.cells.length === n * n) restore(s); else startNew();
  }

  // Load a saved game. If it was already stuck (no moves) show Game over; if won but not continued, show the win screen.
  function restore(s) {
    loadValues(s.cells);
    score = s.score || 0; moves = s.moves || 0; won = !!s.won; keepGoing = !!s.keepGoing;
    winCounted = !!s.winCounted; counted = !!s.counted; over = false; history = [];
    hideOverlay(); render();
    if (!hasMoves()) endGame(true);
    else if (won && !keepGoing) showOverlay('won');
  }

  // ask first when a long game is in progress, so a stray key press can't wipe it
  function requestNew() {
    const inProgress = !over && moves >= 10 && !(won && !keepGoing);
    if (inProgress && !confirm('Start a new game? Your current game will be lost.')) return;
    startNew();
  }

  // Write the current game to localStorage (called after every move).
  const save = () => { if (grid) store.set(gameKey(n), { cells: flat(), score, moves, won, keepGoing, winCounted, counted }); };

  // a game counts as played once you finish it, or abandon it after making at least one move
  function finishGame() {
    if (grid && !counted && moves > 0) { counted = true; data.played++; saveData(); renderStats(); }
  }

  /* ---------- moving ---------- */
  // Returns the cells of row/column k in the order tiles travel for a given direction.
  // Index 0 is the wall the tiles slide toward — that lets one loop handle all four directions.
  function linePositions(k, dir) {
    const out = [];
    for (let i = 0; i < n; i++) {
      if (dir === 'left') out.push([k, i]);
      else if (dir === 'right') out.push([k, n - 1 - i]);
      else if (dir === 'up') out.push([i, k]);
      else out.push([n - 1 - i, k]);
    }
    return out;
  }

  // THE HEART OF THE GAME. Slide every row/column toward 'dir'.
  // For each line: take the tiles in order; if two neighbours match, merge them into one doubled tile
  // (each tile can only merge once per move); otherwise just slide the tile as far as it will go.
  // Returns false (and does nothing) if no tile moved, so pressing a blocked direction costs nothing.
  function move(dir) {
    if (over || (won && !keepGoing)) return false;
    // Snapshot for Undo — taken now, but only stored once we know the move was valid.
    const before = { cells: flat(), score, won, keepGoing };
    // Build the new grid alongside the old one; 'retired' = tiles absorbed by a merge, to be removed after they slide in.
    const newGrid = empty2D(), retired = [], mergedVals = [];
    let moved = false, gained = 0;

    for (let k = 0; k < n; k++) {
      const line = linePositions(k, dir);
      const tiles = line.map(([r, c]) => grid[r][c]).filter(Boolean);
      let idx = 0, i = 0;
      while (i < tiles.length) {
        const [tr, tc] = line[idx];
        // Two matching tiles in a row → merge: both slide to the same cell and a new doubled tile appears there.
        if (i + 1 < tiles.length && tiles[i].v === tiles[i + 1].v) {
          const a = tiles[i], b = tiles[i + 1], v = a.v * 2;
          placeTile(a, tr, tc); placeTile(b, tr, tc); retired.push(a, b);
          newGrid[tr][tc] = makeTile(v, tr, tc, 'merged');
          gained += v; mergedVals.push(v); moved = true; i += 2;
        } else {
          const a = tiles[i];
          if (a.r !== tr || a.c !== tc) { moved = true; placeTile(a, tr, tc); }
          newGrid[tr][tc] = a; i++;
        }
        idx++;
      }
    }
    // Nothing changed: play the 'bad move' sound and stop (no new tile, no score, no undo entry).
    if (!moved) { sfx.bad(); return false; }

    // The move is valid: save the undo snapshot (keeping only the most recent HISTORY_MAX), then update the board.
    history.push(before); if (history.length > HISTORY_MAX) history.shift();
    retired.forEach(retire);
    grid = newGrid; moves++;
    if (gained) { score += gained; floatScore(gained); }
    // Track the biggest tile made this move (for the 'Best tile' stat) and the best score for this board size.
    const top = Math.max(0, ...mergedVals);
    if (top > data.maxTile) { data.maxTile = top; saveData(); }
    if (score > data.best[n]) { data.best[n] = score; saveData(); }
    spawn();

    if (gained) sfx.merge(top); else sfx.move();
    // Making a 2048 tile wins the game (counted once per game even if several 2048s are made).
    if (top >= TARGET && !won) {
      won = true;
      if (!winCounted) { winCounted = true; data.wins++; saveData(); }
    }
    save(); render();
    // Show the win screen after the slide animation; otherwise check whether the player is now stuck.
    if (won && !keepGoing) { setTimeout(() => { if (won && !keepGoing && !over) { showOverlay('won'); sfx.win(); buzz([60, 40, 60, 40, 120]); } }, 260); }
    else if (!hasMoves()) endGame();
    return true;
  }

  // Add a new tile (a 2 about 90% of the time, otherwise a 4) in a random empty cell.
  function spawn() {
    const free = [];
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (!grid[r][c]) free.push([r, c]);
    if (!free.length) return;
    const [r, c] = free[Math.floor(Math.random() * free.length)];
    const v = Math.random() < .9 ? 2 : 4;
    grid[r][c] = makeTile(v, r, c, 'fresh');
  }

  // True if any cell is empty or any two neighbours match — i.e. the game can continue.
  function hasMoves() {
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const t = grid[r][c];
      if (!t) return true;
      if (c + 1 < n && grid[r][c + 1] && grid[r][c + 1].v === t.v) return true;
      if (r + 1 < n && grid[r + 1][c] && grid[r + 1][c].v === t.v) return true;
    }
    return false;
  }

  // No moves left: mark the game over, count it as played, and show the Game over screen (silently when just reloading a stuck game).
  function endGame(silent) {
    over = true;
    if (!counted) { counted = true; data.played++; saveData(); }
    save(); render(); renderStats();
    setTimeout(() => { if (over) showOverlay('over'); }, silent ? 0 : 350);
    if (!silent) { sfx.lose(); buzz([120, 40, 120]); }
  }

  // Restore the snapshot taken before the last move.
  function undo() {
    if (!history.length) return;
    const s = history.pop();
    loadValues(s.cells);
    score = s.score; won = s.won; keepGoing = s.keepGoing; over = false; moves = Math.max(0, moves - 1);
    hideOverlay(); sfx.undo(); save(); render();
  }

  /* ---------- rendering ---------- */
  // Update the always-visible UI: score, best, size buttons, undo button state and sound button.
  function render() {
    $('score').textContent = score;
    $('best').textContent = data.best[n];
    $('bestLabel').textContent = `Best · ${n}×${n}`;
    document.querySelectorAll('#sizeSeg button').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.n === n)));
    $('undoBtn').disabled = history.length === 0;
    $('soundBtn').textContent = prefs.sound ? '🔊 Sound' : '🔇 Muted';
    $('soundBtn').setAttribute('aria-pressed', String(prefs.sound));
  }

  // Rebuild the six scoreboard tiles from the saved data.
  function renderStats() {
    const box = $('stats'); box.textContent = '';
    [['Best 4×4', data.best[4]], ['Best 5×5', data.best[5]], ['Best 6×6', data.best[6]],
     ['Games played', data.played], ['Best tile', data.maxTile || '–'], ['Reached 2048', data.wins]].forEach(([label, val]) => {
      const el = document.createElement('div'); el.className = 'stat';
      const b = document.createElement('b'); b.textContent = val;
      const sp = document.createElement('span'); sp.textContent = label;
      el.append(b, sp); box.appendChild(el);
    });
  }

  // The little '+8' that floats up from the score box when tiles merge.
  function floatScore(v) {
    const s = document.createElement('div'); s.className = 'plus'; s.textContent = '+' + v;
    $('scoreBox').appendChild(s); setTimeout(() => s.remove(), 850);
  }

  // Tiny helper to create an element with a class and text.
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  // The card over the board: 'won' (Keep going / New game) or 'over' (Try again / Undo).
  function showOverlay(kind) {
    const o = $('overlay'); o.textContent = ''; o.hidden = false;
    const row = el('div', 'row');
    if (kind === 'won') {
      o.append(el('h3', '', 'You made 2048! 🎉'), el('p', '', `Score ${score}. Keep going to chase a bigger tile?`));
      const keep = el('button', 'btn', 'Keep going'); keep.addEventListener('click', () => { keepGoing = true; save(); hideOverlay(); });
      const again = el('button', 'btn alt', 'New game'); again.addEventListener('click', startNew);
      row.append(keep, again);
    } else {
      const best = data.best[n] === score && score > 0;
      o.append(el('h3', '', 'Game over'), el('p', '', best ? `🏆 New best score: ${score}` : `Score ${score}`));
      const again = el('button', 'btn', 'Try again'); again.addEventListener('click', startNew);
      const un = el('button', 'btn alt', '↶ Undo'); un.addEventListener('click', undo);
      row.append(again, un);
    }
    o.append(row);
  }
  function hideOverlay() { $('overlay').hidden = true; }

  /* ---------- input: keyboard + swipe ---------- */
  // Keyboard: arrows or WASD move; Z/U undo; N new game. Ignored when Ctrl/Cmd/Alt is held so browser shortcuts still work.
  const KEYS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', a: 'left', d: 'right', w: 'up', s: 'down' };
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const dir = KEYS[e.key] || KEYS[e.key.toLowerCase && e.key.toLowerCase()];
    if (dir) { e.preventDefault(); move(dir); }
    else if (e.key === 'z' || e.key === 'Z' || e.key === 'u' || e.key === 'U') undo();
    else if (e.key === 'n' || e.key === 'N') { sfx.click(); requestNew(); }
  });

  // Touch/mouse swipes: remember where the pointer went down; on release, the longer of the horizontal/vertical
  // distance decides the direction. Shorter than SWIPE_MIN is treated as a tap and ignored.
  const wrap = $('boardWrap');
  let swipe = null;
  wrap.addEventListener('pointerdown', e => {
    if (e.target.closest('.overlay')) return;
    swipe = { x: e.clientX, y: e.clientY };
    try { wrap.setPointerCapture(e.pointerId); } catch (err) {}
  });
  wrap.addEventListener('pointerup', e => {
    if (!swipe) return;
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y; swipe = null;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_MIN) return;
    move(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
  });
  wrap.addEventListener('pointercancel', () => { swipe = null; });
  // After a mouse click, un-focus the button so pressing arrow keys / Space doesn't re-trigger it.
  document.addEventListener('click', e => { const b = e.target.closest('button'); if (b && e.detail > 0) b.blur(); });

  // Wire up the buttons.
  /* ---------- controls ---------- */
  document.querySelectorAll('#sizeSeg button').forEach(b => b.addEventListener('click', () => { if (+b.dataset.n !== n) { sfx.click(); setSize(+b.dataset.n); } }));
  $('newBtn').addEventListener('click', () => { sfx.click(); requestNew(); });
  $('undoBtn').addEventListener('click', undo);
  $('soundBtn').addEventListener('click', () => { prefs.sound = !prefs.sound; savePrefs(); render(); sfx.click(); });
  $('resetScores').addEventListener('click', () => {
    if (confirm('Reset your scoreboard?')) { data.best = { 4: 0, 5: 0, 6: 0 }; data.played = 0; data.maxTile = 0; data.wins = 0; saveData(); render(); renderStats(); }
  });

  renderStats();
  // Start-up: draw the scoreboard, then load the saved board size (and its saved game, or a new one).
  n = 0; grid = null;
  setSize(prefs.n);
})();
