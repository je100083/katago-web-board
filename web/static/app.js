'use strict';
/* KataGo web board — talks to server.py (/api/send, /api/events). */

const LET = 'ABCDEFGHJKLMNOPQRSTUVWXYZ';
const $ = (s) => document.querySelector(s);
const UNLIMITED = 10000000;

// ------------------------------------------------------------------ prefs
const prefs = (() => {
  const d = { showCands: true, showOwner: false, showNums: false, showCoords: true,
              maxVisits: 0, rules: 'japanese', komi: 6.5, batchVisits: 500, qualBy: 'score',
              boardTheme: 'hinoki', deepKeyMax: 20 };
  let p = d;
  try { p = Object.assign(d, JSON.parse(localStorage.getItem('kgweb') || '{}')); } catch (e) {}
  if (!p.v2) { p.batchVisits = 500; p.v2 = true; }   // new default for the preliminary pass
  return p;
})();
function savePrefs() { try { localStorage.setItem('kgweb', JSON.stringify(prefs)); } catch (e) {} }

// ------------------------------------------------------------------ game tree
let nodeSeq = 0;
class Node {
  constructor(parent, move) {
    this.id = ++nodeSeq;
    this.parent = parent;
    this.children = [];
    this.move = move || null;   // {c:'B'|'W', x, y}; x = -1 means pass
    this.comment = '';
    this.analysis = null;       // deepest live result from the MAIN model (e.g. b18)
    this.pre = null;            // preliminary-pass result from the fast model (b10)
    this.state = null;          // cached {board, caps}
    this.next = null;           // remembered child for "forward"
    this.locked = false;        // part of the original record (SGF main line / live moves): cannot be deleted
  }
}
/* Lock the first `count` moves along the main line (children[0]); Infinity = the whole line. */
function lockMainLine(count = Infinity) {
  let k = 0;
  for (let n = game.root; n.children.length && k < count; k++) { n = n.children[0]; n.locked = true; }
}
/* Number of locked moves at the start of the main line (saved with the record). */
function lockedCount() {
  let k = 0;
  for (let n = game.root; n.children.length && n.children[0].locked; k++) n = n.children[0];
  return k;
}

let game;
function makeGame(size, komi, rules) {
  return { size, komi, rules, root: new Node(null, null), cur: null,
           setup: { B: [], W: [] }, pl: null, info: {},
           key: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
           moveOffset: 0 };   // moves played before our record starts (screen sync)
}

const opp = (c) => (c === 'B' ? 'W' : 'B');
function nextColor(node) {
  if (node.move) return opp(node.move.c);
  if (game.pl) return game.pl;
  return game.setup.B.length && !game.setup.W.length ? 'W' : 'B';
}
function pathTo(node) { const p = []; for (let n = node; n; n = n.parent) p.push(n); return p.reverse(); }
function mainLine() {
  const line = pathTo(game.cur);
  let n = game.cur;
  while (n.children.length) { n = n.next || n.children[0]; line.push(n); }
  return line;
}

// ------------------------------------------------------------------ rules
function neighbors(i, n) {
  const x = i % n, y = (i / n) | 0, r = [];
  if (x > 0) r.push(i - 1);
  if (x < n - 1) r.push(i + 1);
  if (y > 0) r.push(i - n);
  if (y < n - 1) r.push(i + n);
  return r;
}
function group(b, i, n) {
  const c = b[i], seen = new Set([i]), stack = [i], libs = new Set();
  while (stack.length) {
    const p = stack.pop();
    for (const q of neighbors(p, n)) {
      if (b[q] === 0) libs.add(q);
      else if (b[q] === c && !seen.has(q)) { seen.add(q); stack.push(q); }
    }
  }
  return { stones: [...seen], libs: libs.size };
}
/* Returns new state, or null if illegal (occupied / suicide). lenient: force it (SGF import). */
function applyMove(st, mv, n, lenient) {
  const b = st.board.slice(), caps = { ...st.caps };
  if (mv.x < 0) return { board: b, caps };
  const i = mv.y * n + mv.x;
  if (b[i] !== 0 && !lenient) return null;
  const me = mv.c === 'B' ? 1 : 2, op = 3 - me;
  b[i] = me;
  for (const q of neighbors(i, n)) {
    if (b[q] !== op) continue;
    const g = group(b, q, n);
    if (g.libs === 0) { for (const s of g.stones) b[s] = 0; caps[mv.c] += g.stones.length; }
  }
  const own = group(b, i, n);
  if (own.libs === 0) {
    if (!lenient) return null;
    for (const s of own.stones) b[s] = 0;
    caps[opp(mv.c)] += own.stones.length;
  }
  return { board: b, caps };
}
function rootState() {
  const n = game.size, b = new Array(n * n).fill(0);
  for (const [x, y] of game.setup.B) b[y * n + x] = 1;
  for (const [x, y] of game.setup.W) b[y * n + x] = 2;
  return { board: b, caps: { B: 0, W: 0 } };
}
function getState(node) {
  if (node.state) return node.state;
  const todo = [];
  let p = node;
  while (p && !p.state) { todo.push(p); p = p.parent; }
  let st = p ? p.state : null;
  for (let k = todo.length - 1; k >= 0; k--) {
    const nd = todo[k];
    nd.state = nd.parent ? applyMove(st, nd.move, game.size, true) : rootState();
    st = nd.state;
  }
  return node.state;
}
const sameBoard = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// ------------------------------------------------------------------ coords
function toGtp(mv) { return mv.x < 0 ? 'pass' : LET[mv.x] + (game.size - mv.y); }
function fromGtp(s) {
  if (!s || /^pass$/i.test(s)) return { x: -1, y: -1 };
  const x = LET.indexOf(s[0].toUpperCase()), row = parseInt(s.slice(1), 10);
  return { x, y: game.size - row };
}
const sgfC = (v) => String.fromCharCode(97 + v);

// ------------------------------------------------------------------ actions
function goTo(node) {
  for (let p = node; p.parent; p = p.parent) p.parent.next = p;
  game.cur = node;
  hoverPV = null;
  scheduleRender();
  requestAnalysis();
}
function play(x, y) {
  const cur = game.cur, c = nextColor(cur), n = game.size;
  const same = cur.children.find((ch) => ch.move.c === c && ch.move.x === x && ch.move.y === y);
  if (same) return goTo(same);
  const res = applyMove(getState(cur), { c, x, y }, n, false);
  if (!res) return toast('這裡不能落子');
  if (x >= 0 && cur.parent && sameBoard(getState(cur.parent).board, res.board))
    return toast('打劫：請先找劫材');
  const nd = new Node(cur, { c, x, y });
  nd.state = res;
  cur.children.push(nd);
  markDirty();
  goTo(nd);
}
function step(k) {
  let n = game.cur;
  if (k < 0) for (let i = 0; i < -k && n.parent; i++) n = n.parent;
  else for (let i = 0; i < k && n.children.length; i++) n = n.next || n.children[0];
  if (n !== game.cur) goTo(n);
}
function toEnd() { const l = mainLine(); goTo(l[l.length - 1]); }
function switchSibling(d) {
  const p = game.cur.parent;
  if (!p || p.children.length < 2) return;
  const i = p.children.indexOf(game.cur);
  goTo(p.children[(i + d + p.children.length) % p.children.length]);
}
function deleteCurrent() {
  const cur = game.cur, p = cur.parent;
  if (!p) return toast('開局不能刪除');
  if (cur.locked) return toast('這是棋譜的主線，不能刪除（只能刪除自己下的變化）');
  p.children.splice(p.children.indexOf(cur), 1);
  if (p.next === cur) p.next = null;
  markDirty();
  goTo(p);
}
/* What to show for a position: the main model's result once it has a reasonable
   number of visits, otherwise the preliminary (b10) result. */
function shown(node) {
  const a = node.analysis && node.analysis.rootInfo ? node.analysis : null;
  const p = node.pre && node.pre.rootInfo ? node.pre : null;
  if (a && (!p || a.rootInfo.visits >= Math.min(p.rootInfo.visits, 100))) return a;
  return p || a;
}
/* Move-quality values come from ONE model, so a b18 number is never compared with a
   b10 number. The main model (b18) is used once BOTH positions (before and after the
   move) have a deep enough b18 result -- the same rule as shown() -- so a label from
   the quick pre-pass gets corrected by deeper analysis. Otherwise the pre-pass is used. */
const deepEnough = (n) => !!(n.analysis && n.analysis.rootInfo &&
  (!n.pre || !n.pre.rootInfo || n.analysis.rootInfo.visits >= Math.min(n.pre.rootInfo.visits, 100)));
const modelShort = (m) => ((m || '').match(/b\d+/) || ['主模型'])[0];
/* Returns [before, after, source label]. Deep-analysis results (node.deep[visits], see
   「深度解析」) win, at the highest visit level that BOTH positions reached with the
   same model, so the label only moves up a level once both ends have been redone.
   `level` asks for exactly that deep level (used to pick key moves). */
function evalPair(node, level) {
  const pa = node.parent;
  if (!pa) return null;
  const atLevel = (lv) => {
    const a = pa.deep && pa.deep[lv], b = node.deep && node.deep[lv];
    return a && b && a.rootInfo && b.rootInfo && a.model === b.model ? [a, b, `${modelShort(a.model)}・${lv}`] : null;
  };
  if (level) return atLevel(level);
  if (node.deep && pa.deep) {
    const lvs = Object.keys(node.deep).filter((k) => pa.deep[k]).map(Number).sort((x, y) => y - x);
    for (const lv of lvs) { const r = atLevel(lv); if (r) return r; }
  }
  if (deepEnough(node) && deepEnough(pa)) return [pa.analysis, node.analysis, '主模型深入分析'];
  if (node.pre && pa.pre) return [pa.pre, node.pre, preName() + ' 初步分析'];
  if (node.analysis && pa.analysis) return [pa.analysis, node.analysis, '主模型'];
  return null;
}
const graphEval = (node) => node.pre || node.analysis;
const preName = () => (prepassModel || 'b10').replace(/\.(bin|txt)\.gz$/, '').replace(/^kata1-/, '').replace(/-s\d+.*$/, '');
function playBest() {
  const an = shown(game.cur);
  if (!an || !an.moveInfos || !an.moveInfos.length) return toast('還沒有分析結果');
  const { x, y } = fromGtp(an.moveInfos[0].move);
  play(x, y);
}

// ------------------------------------------------------------------ engine link
let engineStatus = 'connecting';
let qSeq = 0, liveId = null, reqTimer = null, analysisOn = true, batch = null, autoBatch = false;
/* Every open page shares one KataGo, and the server sends every result to every page,
   so query ids carry a per-page prefix: "<page>:q12" (live), "<page>:b13" (pre-pass), "<page>:t14" (terminate). */
const PAGE_ID = Math.random().toString(36).slice(2, 8);
const newId = (kind) => `${PAGE_ID}:${kind}${++qSeq}`;
const isPreId = (id) => typeof id === 'string' && id.startsWith(PAGE_ID + ':b');
let prepassModel = null, preStatus = { status: 'stopped', detail: '' };
const idToNode = new Map();

async function send(obj, engine) {
  try {
    const r = await fetch('/api/send' + (engine === 'pre' ? '?engine=pre' : ''), { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                          body: JSON.stringify(obj) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); toast(j.error || ('傳送失敗 ' + r.status)); }
  } catch (e) { toast('無法連到本機伺服器'); }
}
function buildQuery(node, id) {
  const moves = [];
  for (const nd of pathTo(node)) if (nd.move) moves.push([nd.move.c, toGtp(nd.move)]);
  const initialStones = [
    ...game.setup.B.map(([x, y]) => ['B', toGtp({ x, y })]),
    ...game.setup.W.map(([x, y]) => ['W', toGtp({ x, y })]),
  ];
  return {
    id, moves, initialStones,
    initialPlayer: moves.length ? moves[0][0] : nextColor(game.root),
    rules: game.rules, komi: game.komi,
    boardXSize: game.size, boardYSize: game.size,
    analyzeTurns: [moves.length],
    maxVisits: prefs.maxVisits > 0 ? prefs.maxVisits : UNLIMITED,
    includeOwnership: true,
    reportDuringSearchEvery: 0.5,
  };
}
function stopLive() {
  if (!liveId) return;
  send({ id: newId('t'), action: 'terminate', terminateId: liveId });
  liveId = null;
}
function requestAnalysis() {
  clearTimeout(reqTimer);
  reqTimer = setTimeout(() => {
    stopLive();
    // Pages keep analysing in the background, so several boards can be analysed at once.
    if (!analysisOn || engineStatus !== 'ready' || batch || deep) return scheduleRender();
    // Already analysed at least as deep as the current visit limit: keep it, don't recompute.
    const a = game.cur.analysis;
    if (prefs.maxVisits > 0 && a && a.rootInfo && a.rootInfo.visits >= prefs.maxVisits) return scheduleRender();
    const id = newId('q');
    liveId = id;
    idToNode.set(id, game.cur);
    send(buildQuery(game.cur, id));
  }, 90);
}
function onAnalysis(obj) {
  if (obj.error) {
    if (obj.id === liveId || (batch && obj.id === batch.id)) toast('KataGo：' + obj.error);
    if (deep && obj.id === deep.id) stopDeep('深度解析出錯：' + obj.error);
    return;
  }
  if (!obj.rootInfo) return;   // terminate acks, warnings, etc.
  if (deep && obj.id === deep.id) return onDeepResult(obj);
  let node;
  if (batch && obj.id === batch.id) {
    node = batch.line[obj.turnNumber];
    if (!obj.isDuringSearch) {
      batch.done++;
      $('#batchProg div').style.width = (100 * batch.done / batch.total) + '%';
      if (batch.done >= batch.total) finishBatch(true);
    }
  } else {
    node = idToNode.get(obj.id);
  }
  if (!node) return;
  // Keep the deepest result per model: a fresh search on a revisited move only
  // replaces the old one once it has searched further.
  const slot = isPreId(obj.id) ? 'pre' : 'analysis';
  const prev = node[slot];
  if (!prev || !prev.rootInfo || obj.rootInfo.visits >= prev.rootInfo.visits) {
    node[slot] = obj;
    markDirty();
  }
  if (node === game.cur || batch) scheduleRender();
}
/* Preliminary pass: every move of the current line at a fixed, small visit count,
   so the winrate graph and move-quality stats appear before any deep analysis. */
function startBatch(auto, lineOverride) {
  if (batch) {   // cancel
    send({ id: newId('t'), action: 'terminate', terminateId: batch.id }, 'pre');
    return finishBatch(false);
  }
  // Runs on the separate fast pre-pass engine (b10), which the server starts on demand.
  const line = Array.isArray(lineOverride) ? lineOverride : mainLine();
  const turns = line.map((_, i) => i).filter((i) => {
    const a = line[i].pre;
    return !(a && a.rootInfo && a.rootInfo.visits >= prefs.batchVisits);
  });
  if (!turns.length) {
    if (auto !== true) toast('每一手都已經分析過了');
    return requestAnalysis();
  }
  stopLive();
  batch = { id: newId('b'), line, done: 0, total: turns.length, quiet: turns.length <= 3 };
  const q = buildQuery(line[line.length - 1], batch.id);
  q.analyzeTurns = turns;
  q.maxVisits = prefs.batchVisits;
  q.includeOwnership = false;
  delete q.reportDuringSearchEvery;
  send(q, 'pre');
  $('#btnBatch').textContent = '停止全盤分析';
  $('#batchProg').hidden = false;
  $('#batchProg div').style.width = '0%';
  scheduleRender();
}
/* Start a pre-pass without cancelling one that is already running (live sync). */
let batchQueued = null;
function queueBatch(line) {
  if (batch) { batchQueued = line; return; }
  startBatch(true, line);
}
function finishBatch(done) {
  const quiet = batch && batch.quiet;   // a few new live moves: no toast
  batch = null;
  if (done && batchQueued) {   // moves arrived while we were busy: analyse them next
    const line = batchQueued;
    batchQueued = null;
    setTimeout(() => startBatch(true, line), 0);
  }
  batchQueued = done ? batchQueued : null;
  $('#btnBatch').textContent = '全盤初步分析';
  setTimeout(() => { $('#batchProg').hidden = true; }, done ? 800 : 0);
  if (done && !quiet && !deep) toast('全盤初步分析完成，開始深入分析目前這一手');
  scheduleRender();
  if (deep && deep.stage === 1) {   // stage 1 of 深度解析 was this pre-pass
    if (done) setTimeout(deepNext, 0); else stopDeep('初步分析被中止，深度解析已停止');
    return;
  }
  requestAnalysis();
}

// ------------------------------------------------------------------ 深度解析 (deep review)
/* Three stages over the line being viewed, every result kept, labels updated as it goes:
     1. b10 pre-pass (prefs.batchVisits) for the whole line -- the usual 全盤初步分析
     2. main model (b18), DEEP.mid visits for every position
     3. main model, DEEP.high visits, only for key moves (both the position before and after)
   Results are stored per visit level in node.deep[visits] (tagged with the model), so a
   move's label compares two searches of the same depth. KataGo can't resume a search, so
   stage 3 starts from scratch -- that's why it's limited to the moves that matter. */
const DEEP = { mid: 1000, high: 5000 };
let deep = null, mainModel = null;
const hasDeep = (n, lv, model) => !!(n.deep && n.deep[lv] && n.deep[lv].model === model);

function toggleDeep() {
  if (deep) return stopDeep('已停止深度解析（算完的部分都保留了，再按一次會接著算）');
  if (engineStatus !== 'ready' || !mainModel) return toast('KataGo 還沒就緒');
  const line = mainLine();
  if (line.length < 2) return toast('還沒有棋步可以分析');
  stopLive();
  deep = { line, stage: 0, model: mainModel, id: null, keys: null, started: Date.now() };
  $('#btnDeep').textContent = '停止深度解析';
  $('#deepBox').hidden = false;
  deepNext();
}
function deepNext() {
  const d = deep;
  if (!d) return;
  const line = d.line;
  if (d.stage < 1) {
    d.stage = 1;
    if (batch) return updateDeepUI();   // a pre-pass is already running: finishBatch calls us back
    const need = line.some((n) => !(n.pre && n.pre.rootInfo && n.pre.rootInfo.visits >= prefs.batchVisits));
    if (need) { startBatch(true, line); return updateDeepUI(); }
  }
  if (d.stage < 2) {
    d.stage = 2;
    if (runDeep(line.map((_, i) => i), DEEP.mid)) return;
  }
  if (d.stage < 3) {
    d.stage = 3;
    ({ keys: d.keys, matched: d.matched } = pickKeyMoves(line));
    const turns = new Set();
    for (const i of d.keys) { turns.add(i - 1); turns.add(i); }
    if (runDeep([...turns].sort((a, b) => a - b), DEEP.high)) return;
  }
  finishDeep();
}
/* Send one query covering every turn still missing this level. false = nothing to do. */
function runDeep(allTurns, level) {
  const d = deep;
  const turns = allTurns.filter((i) => i >= 0 && !hasDeep(d.line[i], level, d.model));
  if (!turns.length) return false;
  Object.assign(d, { level, id: newId('d'), done: 0, total: turns.length, t0: Date.now() });
  const q = buildQuery(d.line[d.line.length - 1], d.id);
  q.analyzeTurns = turns;
  q.maxVisits = level;
  delete q.reportDuringSearchEvery;   // final results only
  send(q);
  updateDeepUI();
  return true;
}
function onDeepResult(obj) {
  const d = deep, node = d.line[obj.turnNumber];
  if (node) {
    obj.model = d.model;
    (node.deep || (node.deep = {}))[d.level] = obj;
    // also the position's displayed analysis, if this search went deeper
    if (!node.analysis || !node.analysis.rootInfo || obj.rootInfo.visits >= node.analysis.rootInfo.visits) node.analysis = obj;
    markDirty();
  }
  d.done++;
  updateDeepUI();
  scheduleRender();
  if (d.done >= d.total) deepNext();
}
/* Moves worth a 5000-visit second look, judged on the stage-2 (DEEP.mid) results:
   already 不佳/惡手, close to the 一般|不佳 or 不佳|惡手 border (could become / stop being
   a mistake), or a big swing either way. Flips between 一選/好手/一般 are left alone --
   in a real game that was most moves (top candidates are often within a few tenths).
   At most prefs.deepKeyMax moves (0 = no limit), biggest loss first: those are the ones
   listed under 問題手, so they are the ones worth double-checking.
   Returns { keys: chosen move indexes in order, matched: how many qualified }. */
function pickKeyMoves(line) {
  const wr = prefs.qualBy === 'winrate', th = THRESH[prefs.qualBy];
  const cands = [];
  for (let i = 1; i < line.length; i++) {
    const nd = line[i];
    if (!nd.move) continue;
    const ev = moveEval(nd, DEEP.mid);
    if (!ev) continue;
    const loss = wr ? ev.wrLoss : ev.scoreLoss;
    const bad = ev.cls >= 3;                                                       // 不佳 / 惡手
    const border = [th[1], th[2]].some((t) => Math.abs(loss - t) <= t * 0.3);      // near a mistake border
    const swing = Math.abs(ev.wrLoss) >= 0.1 || Math.abs(ev.scoreLoss) >= th[2];  // big change either way
    if (bad || border || swing) cands.push({ i, prio: Math.abs(loss) });
  }
  const max = prefs.deepKeyMax > 0 ? prefs.deepKeyMax : Infinity;
  const keys = cands.sort((a, b) => b.prio - a.prio).slice(0, max).map((c) => c.i).sort((a, b) => a - b);
  return { keys, matched: cands.length };
}
function stopDeep(msg) {
  const d = deep;
  if (!d) return;
  deep = null;
  if (d.id && d.stage >= 2) send({ id: newId('t'), action: 'terminate', terminateId: d.id });
  if (d.stage === 1 && batch) startBatch();   // cancel its pre-pass too
  $('#btnDeep').textContent = '深度解析';
  updateDeepUI();
  if (msg) toast(msg);
  scheduleRender();
  requestAnalysis();
}
function finishDeep() {
  const d = deep;
  deep = null;
  $('#btnDeep').textContent = '深度解析';
  const mins = Math.round((Date.now() - d.started) / 60000);
  $('#deepStatus').textContent = `深度解析完成：全盤 ${modelShort(d.model)} 每手 ${DEEP.mid}，` +
    `關鍵手 ${d.keys ? d.keys.length : 0} 手加算到 ${DEEP.high}` +
    (d.keys && d.matched > d.keys.length ? `（共 ${d.matched} 手符合，上限 ${prefs.deepKeyMax} 手）` : '') + `，約 ${mins} 分鐘。`;
  $('#deepProg').hidden = true;
  toast('深度解析完成');
  scheduleRender();
  requestAnalysis();
}
function updateDeepUI() {
  const d = deep;
  if (!d) { $('#deepProg').hidden = true; if (!$('#deepStatus').textContent.startsWith('深度解析完成')) $('#deepBox').hidden = true; return; }
  $('#deepBox').hidden = false;
  let txt;
  if (d.stage === 1) {
    txt = `第 1/3 階段：${preName()} 初步分析全盤…`;
    $('#deepProg').hidden = true;
  } else {
    const capped = d.keys && d.matched > d.keys.length ? `，共 ${d.matched} 手符合，取損失最大的 ${d.keys.length} 手` : '';
    const what = d.stage === 2 ? `全盤每手 ${d.level}` : `關鍵手 ${d.keys.length} 手（${d.total} 個局面${capped}）每手 ${d.level}`;
    let eta = '';
    if (d.done >= 2) {
      const left = Math.round((Date.now() - d.t0) / d.done * (d.total - d.done) / 60000);
      eta = left < 1 ? ' · 不到 1 分鐘' : ` · 本階段剩約 ${left} 分鐘`;
    }
    txt = `第 ${d.stage}/3 階段：${modelShort(d.model)} ${what} · ${d.done}/${d.total}${eta}`;
    $('#deepProg').hidden = false;
    $('#deepProg div').style.width = (100 * d.done / d.total) + '%';
  }
  $('#deepStatus').textContent = txt;
}

function setStatus(s) {
  const prev = engineStatus;
  engineStatus = s.status;
  const chip = $('#status');
  const label = { ready: '就緒', starting: '啟動中…', stopped: '已停止', error: '錯誤', connecting: '連線中…' };
  chip.textContent = label[s.status] || s.status;
  chip.className = 'chip ' + s.status;
  const det = $('#statusDetail');
  det.hidden = !s.detail;
  det.textContent = s.detail || '';
  if (s.model && $('#model').value !== s.model) $('#model').value = s.model;
  if (s.model) mainModel = s.model;
  if (s.status !== 'ready' && deep && deep.stage >= 2) stopDeep('KataGo 重新啟動，深度解析已停止（再按一次會接著算）');
  if (s.status === 'ready' && prev !== 'ready') {
    liveId = null;
    if (autoBatch) { autoBatch = false; startBatch(true); } else requestAnalysis();
  }
  // A pre-pass only dies with the main engine when it was routed there (same model).
  if (s.status !== 'ready' && batch && s.model === prepassModel) finishBatch(false);
}
function connect() {
  const es = new EventSource('/api/events?page=' + PAGE_ID);
  es.addEventListener('status', (e) => setStatus(JSON.parse(e.data)));
  es.addEventListener('analysis', (e) => onAnalysis(JSON.parse(e.data)));
  es.addEventListener('live', (e) => onLive(JSON.parse(e.data)));
  es.addEventListener('prestatus', (e) => {
    preStatus = JSON.parse(e.data);
    if (preStatus.status === 'error') { toast('初步分析引擎：' + preStatus.detail); if (batch) finishBatch(false); }
    scheduleRender();
  });
  es.onerror = () => {
    // The server stops this page's queries when the connection drops; redo them after reconnecting.
    if (batch) { batchQueued = null; finishBatch(false); autoBatch = true; }
    setStatus({ status: 'connecting', detail: '與本機伺服器的連線中斷，重新連線中…' });
  };
}
async function loadState() {
  try {
    const s = await (await fetch('/api/state')).json();
    const sel = $('#model');
    sel.innerHTML = '';
    prepassModel = s.prepassModel || null;
    const label = (m) => m.replace(/\.(bin|txt)\.gz$|\.bin$/, '').replace(/^kata1-/, '').replace(/-s\d+-d\d+$/, '');
    for (const m of s.models) sel.add(new Option(label(m), m));
    setStatus(s);
  } catch (e) { setStatus({ status: 'error', detail: '找不到本機伺服器，請用「啟動KataGo網頁.bat」開啟。' }); }
}

// ------------------------------------------------------------------ board rendering
const svg = $('#board'), layer = $('#layer');
let hoverPt = null, hoverPV = null, renderQueued = false;

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}
function render() { renderBoard(); renderPanel(); renderGraph(); renderQuality(); renderLiveBar(); }

// ------------------------------------------------------------------ move quality
const QUAL = [
  { name: '一選', color: '#4cc2ff' },
  { name: '好手', color: '#7ce0a6' },
  { name: '一般', color: '#d5dc78' },
  { name: '不佳', color: '#ffb648' },
  { name: '惡手', color: '#ff6b6b' },
];
// Upper bounds for 好手 / 一般 / 不佳 (above the last one = 惡手).
const THRESH = { score: [0.5, 1.5, 4], winrate: [0.02, 0.05, 0.12] };
/* Compare the position before the move (parent) with the position after it (node),
   from the mover's point of view. */
function moveEval(node, level) {
  const pair = node.move ? evalPair(node, level) : null;
  if (!pair) return null;
  const [pa, ca, src] = pair;
  if (!pa.rootInfo || !ca.rootInfo) return null;
  const sgn = node.move.c === 'B' ? 1 : -1;
  const scoreLoss = sgn * (pa.rootInfo.scoreLead - ca.rootInfo.scoreLead);
  const wrLoss = sgn * (pa.rootInfo.winrate - ca.rootInfo.winrate);
  const best = pa.moveInfos && pa.moveInfos.length ? pa.moveInfos[0].move : null;
  const isTop = !!best && best.toUpperCase() === toGtp(node.move).toUpperCase();
  const loss = prefs.qualBy === 'winrate' ? wrLoss : scoreLoss;
  const th = THRESH[prefs.qualBy];
  // 0 一選 (KataGo's own first choice), then 1 好手 / 2 一般 / 3 不佳 / 4 惡手 by loss
  const cls = isTop ? 0 : loss <= th[0] ? 1 : loss <= th[1] ? 2 : loss <= th[2] ? 3 : 4;
  return { scoreLoss, wrLoss, isTop, cls, best, src, pa };
}
const lossText = (ev) => (prefs.qualBy === 'winrate'
  ? `勝率 −${Math.max(0, ev.wrLoss * 100).toFixed(1)}%`
  : `損失 ${Math.max(0, ev.scoreLoss).toFixed(1)} 目`);
let qualLine = [];
function renderQuality() {
  const line = qualLine = mainLine();
  const st = { B: { n: 0, cls: [0, 0, 0, 0, 0], loss: 0 }, W: { n: 0, cls: [0, 0, 0, 0, 0], loss: 0 } };
  const bad = [];
  let total = 0;
  line.forEach((nd, i) => {
    if (!nd.move) return;
    total++;
    const ev = moveEval(nd);
    if (!ev) return;
    const s = st[nd.move.c];
    s.n++;
    s.cls[ev.cls]++;
    s.loss += Math.max(0, prefs.qualBy === 'winrate' ? ev.wrLoss * 100 : ev.scoreLoss);
    if (ev.cls >= 3) bad.push({ i, nd, ev });
  });
  // percentage first, move count as the secondary figure
  const cell = (k, s) => (s.n ? `${Math.round(100 * k / s.n)}%<span class="pc">${k} 手</span>` : '—');
  let h = '';
  QUAL.forEach((q, k) => {
    h += `<tr><td><span class="dot" style="background:${q.color}"></span>${q.name}</td>` +
         `<td>${cell(st.B.cls[k], st.B)}</td><td>${cell(st.W.cls[k], st.W)}</td></tr>`;
  });
  const avg = (s) => (s.n ? (s.loss / s.n).toFixed(prefs.qualBy === 'winrate' ? 1 : 2) + (prefs.qualBy === 'winrate' ? '%' : ' 目') : '—');
  h += `<tr><td>平均損失</td><td>${avg(st.B)}</td><td>${avg(st.W)}</td></tr>`;
  $('#qualBody').innerHTML = h;

  const th = THRESH[prefs.qualBy];
  const u = prefs.qualBy === 'winrate' ? '%' : ' 目', f = (v) => (prefs.qualBy === 'winrate' ? v * 100 : v);
  const evaluated = st.B.n + st.W.n;
  $('#qualNote').textContent = total === 0 ? '還沒有棋步。' :
    `已評估 ${evaluated} / ${total} 手。一選＝與 KataGo 第一推薦相同；其餘依損失：好手 ≤${f(th[0])}${u}，一般 ≤${f(th[1])}${u}，不佳 ≤${f(th[2])}${u}，超過為惡手。` +
    (evaluated < total ? '（按「全盤初步分析」可補齊）' : '');

  bad.sort((a, b) => (prefs.qualBy === 'winrate' ? b.ev.wrLoss - a.ev.wrLoss : b.ev.scoreLoss - a.ev.scoreLoss));
  $('#worst').innerHTML = bad.slice(0, 15).map(({ i, nd, ev }) =>
    `<button data-qi="${i}"><span class="badge" style="background:${QUAL[ev.cls].color}">${QUAL[ev.cls].name}</span>` +
    `第 ${i + game.moveOffset} 手 ${nd.move.c === 'B' ? '⚫' : '⚪'} ${toGtp(nd.move)}` +
    `<span class="loss">${lossText(ev)}${ev.best ? ' · AI ' + ev.best : ''}</span></button>`).join('');
}
$('#worst').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-qi]');
  if (b && qualLine[+b.dataset.qi]) goTo(qualLine[+b.dataset.qi]);
});

function starPoints(n) {
  if (n === 19) return [3, 9, 15].flatMap((a) => [3, 9, 15].map((b) => [a, b]));
  if (n === 13) return [[3, 3], [3, 9], [9, 3], [9, 9], [6, 6]];
  if (n === 9) return [[2, 2], [2, 6], [6, 2], [6, 6], [4, 4]];
  return [];
}
const fmtV = (v) => (v >= 10000 ? (v / 1000).toFixed(0) + 'k' : v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v));
const pct = (w) => (w * 100).toFixed(1);
function candColor(mi, maxV) {
  if (mi.order === 0) return 'hsla(195, 95%, 60%, .92)';
  const r = Math.sqrt(mi.visits / maxV);
  return `hsla(${Math.round(r * 115)}, 85%, 55%, .86)`;
}
function stoneSvg(x, y, c, opacity) {
  const o = opacity != null ? ` opacity="${opacity}"` : '';
  return `<g${o}><circle cx="${x + .05}" cy="${y + .07}" r=".47" fill="rgba(0,0,0,.3)"/>` +
         `<circle cx="${x}" cy="${y}" r=".475" fill="url(#${c === 1 ? 'bst' : 'wst'})"` +
         (c === 2 ? ' stroke="rgba(0,0,0,.25)" stroke-width=".015"' : '') + '/></g>';
}
function numSvg(x, y, num, onBlack, color) {
  const fs = num >= 100 ? .34 : .42;
  return `<text x="${x}" y="${y + .015}" font-size="${fs}" font-weight="600" text-anchor="middle" ` +
         `dominant-baseline="central" fill="${color || (onBlack ? '#fff' : '#111')}">${num}</text>`;
}

function renderBoard() {
  const n = game.size, cur = game.cur;
  const m = prefs.showCoords ? 1.05 : 0.62;
  svg.setAttribute('viewBox', `${-m} ${-m} ${n - 1 + 2 * m} ${n - 1 + 2 * m}`);
  let st = getState(cur), b = st.board;
  const an = shown(cur);
  let s = '';

  // grid
  s += '<g class="grid">';
  for (let i = 0; i < n; i++) {
    s += `<line x1="0" y1="${i}" x2="${n - 1}" y2="${i}"/><line x1="${i}" y1="0" x2="${i}" y2="${n - 1}"/>`;
  }
  s += `<rect x="0" y="0" width="${n - 1}" height="${n - 1}"/></g>`;
  for (const [x, y] of starPoints(n)) s += `<circle class="star" cx="${x}" cy="${y}" r=".1"/>`;
  if (prefs.showCoords) {
    for (let i = 0; i < n; i++) {
      s += `<text class="coord" x="${i}" y="-.68">${LET[i]}</text><text class="coord" x="${i}" y="${n - 1 + .68}">${LET[i]}</text>`;
      s += `<text class="coord" x="-.7" y="${i}">${n - i}</text><text class="coord" x="${n - 1 + .7}" y="${i}">${n - i}</text>`;
    }
  }

  // PV preview: simulate the variation on top of the current position
  let pvNums = null;
  if (hoverPV) {
    pvNums = new Map();
    let ps = st, c = hoverPV.color;
    hoverPV.pv.slice(0, 20).forEach((mvs, k) => {
      const p = fromGtp(mvs);
      const r = applyMove(ps, { c, x: p.x, y: p.y }, n, false);
      if (r) { ps = r; if (p.x >= 0) pvNums.set(p.y * n + p.x, k + 1); }
      c = opp(c);
    });
    b = ps.board;
  }

  // ownership on empty points
  const own = prefs.showOwner && an && an.ownership && !hoverPV ? an.ownership : null;
  if (own) {
    for (let i = 0; i < n * n; i++) {
      if (b[i] !== 0) continue;
      const v = own[i], a = Math.min(1, Math.abs(v));
      if (a < 0.12) continue;
      const sz = 0.5;
      s += `<rect x="${(i % n) - sz / 2}" y="${((i / n) | 0) - sz / 2}" width="${sz}" height="${sz}" rx=".05" ` +
           `fill="${v > 0 ? '#000' : '#fff'}" opacity="${(a * 0.75).toFixed(2)}"/>`;
    }
  }

  // stones
  const numbers = new Map();
  if (prefs.showNums && !hoverPV) pathTo(cur).forEach((nd, k) => { if (nd.move && nd.move.x >= 0) numbers.set(nd.move.y * n + nd.move.x, k); });
  for (let i = 0; i < n * n; i++) {
    if (!b[i]) continue;
    const x = i % n, y = (i / n) | 0;
    const isPv = pvNums && pvNums.has(i);
    s += stoneSvg(x, y, b[i], isPv ? 0.88 : null);
    if (isPv) s += numSvg(x, y, pvNums.get(i), b[i] === 1, b[i] === 1 ? '#7fe0ff' : '#0077b6');
    else if (numbers.has(i)) s += numSvg(x, y, numbers.get(i), b[i] === 1);
    if (own && ((b[i] === 1 && own[i] < -0.4) || (b[i] === 2 && own[i] > 0.4))) {
      s += `<rect x="${x - .18}" y="${y - .18}" width=".36" height=".36" rx=".04" fill="${b[i] === 1 ? '#fff' : '#000'}" opacity=".85"/>`;
    }
  }

  // last move marker
  if (!hoverPV && !prefs.showNums && cur.move && cur.move.x >= 0) {
    const { x, y } = cur.move;
    s += `<circle cx="${x}" cy="${y}" r=".2" fill="none" stroke="${cur.move.c === 'B' ? '#fff' : '#111'}" stroke-width=".07"/>`;
  }

  // candidate moves
  const candPts = new Set();
  if (an && prefs.showCands && !hoverPV && an.moveInfos && an.moveInfos.length) {
    const toMove = an.rootInfo.currentPlayer || nextColor(cur);
    const maxV = Math.max(...an.moveInfos.map((m) => m.visits));
    const list = an.moveInfos.filter((mi) => mi.order < 15 && (mi.order === 0 || mi.visits >= maxV * 0.03));
    for (const mi of list.slice().reverse()) {
      const p = fromGtp(mi.move);
      if (p.x < 0 || b[p.y * n + p.x]) continue;
      candPts.add(p.y * n + p.x);
      const wr = toMove === 'B' ? mi.winrate : 1 - mi.winrate;
      s += `<g class="cand"><circle cx="${p.x}" cy="${p.y}" r=".47" fill="${candColor(mi, maxV)}"` +
           (mi.order === 0 ? ' stroke="#e9fbff" stroke-width=".05"' : '') + '/>' +
           `<text x="${p.x}" y="${p.y - .1}" font-size=".3" font-weight="700">${pct(wr)}</text>` +
           `<text x="${p.x}" y="${p.y + .2}" font-size=".21">${fmtV(mi.visits)}</text></g>`;
    }
  }

  // ghost stone under the mouse
  if (hoverPt && !hoverPV) {
    const i = hoverPt.y * n + hoverPt.x;
    if (!b[i] && !candPts.has(i)) s += stoneSvg(hoverPt.x, hoverPt.y, nextColor(cur) === 'B' ? 1 : 2, 0.45);
  }
  layer.innerHTML = s;
}

// ------------------------------------------------------------------ panel rendering
function renderPanel() {
  const cur = game.cur, an = shown(cur);
  const path = pathTo(cur), moveNum = path.length - 1;
  const mv = cur.move;
  $('#moveNo').textContent = moveNum === 0 ? '開局' :
    `第 ${moveNum + game.moveOffset} 手 · ${mv.c === 'B' ? '黑' : '白'} ${toGtp(mv) === 'pass' ? '虛手' : toGtp(mv)}`;
  if (moveNum === 0 && game.moveOffset) $('#moveNo').textContent = `第 ${game.moveOffset} 手（同步起點）`;

  // evaluation
  const vs = $('#vbScore');
  if (an) {
    const ri = an.rootInfo, w = ri.winrate;
    $('#vbBlack').style.height = (w * 100).toFixed(1) + '%';
    $('#vbB').textContent = pct(w) + '%';
    $('#vbW').textContent = pct(1 - w) + '%';
    const sl = ri.scoreLead, even = Math.abs(sl) < 0.05;
    vs.hidden = false;
    vs.innerHTML = even ? '持平' : `${sl > 0 ? '黑' : '白'}<br>+${Math.abs(sl).toFixed(1)}`;
    vs.style.bottom = Math.min(86, Math.max(14, w * 100)).toFixed(1) + '%';   // ride the boundary, clear of the labels
  } else {
    $('#vbB').textContent = '—'; $('#vbW').textContent = '—';
    $('#vbBlack').style.height = '50%';
    vs.hidden = true;
  }

  // candidates table
  const tb = $('#candBody');
  const toMove = an ? (an.rootInfo.currentPlayer || nextColor(cur)) : nextColor(cur);
  $('#toMove').textContent = (toMove === 'B' ? '黑' : '白') + '方下一手';
  if (an && an.moveInfos && an.moveInfos.length) {
    const maxV = Math.max(...an.moveInfos.map((m) => m.visits));
    tb.innerHTML = an.moveInfos.slice(0, 40).map((mi, k) => {
      const wr = toMove === 'B' ? mi.winrate : 1 - mi.winrate;
      const sc = toMove === 'B' ? mi.scoreLead : -mi.scoreLead;
      return `<tr data-k="${k}"><td><span class="dot" style="background:${candColor(mi, maxV)}"></span>${mi.move}</td>` +
             `<td>${pct(wr)}%</td><td>${sc >= 0 ? '+' : ''}${sc.toFixed(1)}</td><td>${fmtV(mi.visits)}</td>` +
             `<td class="pv">${(mi.pv || []).slice(1, 7).join(' ')}</td></tr>`;
    }).join('');
    // Show exactly the top 5; the rest scroll.
    const box = tb.closest('.cand-scroll'), rows = tb.rows;
    if (rows.length > 5) {
      let h = tb.parentElement.tHead.offsetHeight;
      for (let i = 0; i < 5; i++) h += rows[i].offsetHeight;
      box.style.maxHeight = h + 'px';
    } else box.style.maxHeight = '';
  } else {
    tb.innerHTML = `<tr><td colspan="5" class="empty">${analysisOn ? (engineStatus === 'ready' ? '分析中…' : '等待 KataGo…') : '分析已停止（按左上角「開始分析」或空白鍵）'}</td></tr>`;
  }

  // game info
  const st = getState(cur), inf = game.info;
  const ruleName = $('#rules').selectedOptions[0] ? $('#rules').selectedOptions[0].text : game.rules;
  let h = '';
  if (inf.PB || inf.PW) h += `<div class="players">⚫ ${esc(inf.PB || '黑')}　vs　⚪ ${esc(inf.PW || '白')}</div>`;
  h += `<div class="muted">${game.size}路 · ${ruleName} · 貼 ${game.komi} 目${inf.RE ? ' · 結果 ' + esc(inf.RE) : ''}${inf.DT ? ' · ' + esc(inf.DT) : ''}</div>`;
  h += `<div>提子　黑 ${st.caps.B}　·　白 ${st.caps.W}</div>`;
  const ev = cur.move ? moveEval(cur) : null;
  if (ev) {
    h += `<div class="eval-line">這一手：<span class="badge" style="background:${QUAL[ev.cls].color}">${QUAL[ev.cls].name}</span> ` +
         `${lossText(ev)}` + (!ev.isTop && ev.best ? ` · AI 推薦 ${ev.best}` : '') +
         `<span class="muted">（依 ${ev.src}）</span></div>`;
  }
  $('#gameInfo').innerHTML = h;

  const p = cur.parent, br = $('#branch');
  if (p && p.children.length > 1) {
    br.hidden = false;
    br.textContent = `變化 ${p.children.indexOf(cur) + 1} / ${p.children.length}　（↑ ↓ 切換）`;
  } else if (cur.children.length > 1) {
    br.hidden = false;
    br.textContent = `下一手有 ${cur.children.length} 個變化`;
  } else br.hidden = true;

  const cm = $('#comment');
  cm.hidden = !cur.comment;
  cm.textContent = cur.comment || '';

  const btn = $('#btnAnalyze');
  btn.classList.toggle('on', analysisOn || !!batch);
  btn.textContent = batch ? `停止初步分析（${batch.done}/${batch.total}）` : analysisOn ? '停止分析' : '▶ 開始分析';
  $('#graphHint').textContent = !batch ? '黑方勝率 · 點擊跳轉'
    : batch.done === 0 && preStatus.status === 'starting' ? `初步分析（${preName()}）載入中…`
    : `初步分析（${preName()}）${batch.done} / ${batch.total}`;
}
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ------------------------------------------------------------------ winrate graph
const graph = $('#graph');
let graphLine = [];
function renderGraph() {
  const dpr = window.devicePixelRatio || 1;
  const W = graph.clientWidth, H = 120;
  if (graph.width !== W * dpr) { graph.width = W * dpr; graph.height = H * dpr; }
  const g = graph.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const line = graphLine = mainLine();
  const N = Math.max(line.length - 1, 1), pad = 6;
  const X = (i) => pad + (W - 2 * pad) * i / N, Y = (w) => pad + (H - 2 * pad) * (1 - w);

  g.strokeStyle = 'rgba(255,255,255,.15)'; g.setLineDash([4, 4]); g.lineWidth = 1;
  g.beginPath(); g.moveTo(pad, Y(.5)); g.lineTo(W - pad, Y(.5)); g.stroke(); g.setLineDash([]);

  const pts = line.map((nd, i) => { const a = graphEval(nd); return a && a.rootInfo ? [i, a.rootInfo.winrate, a.rootInfo.scoreLead] : null; }).filter(Boolean);
  if (pts.length) {
    // score lead (secondary, scaled)
    const maxS = Math.max(10, ...pts.map((p) => Math.abs(p[2])));
    g.strokeStyle = 'rgba(214,120,255,.7)'; g.lineWidth = 1.2; g.beginPath();
    pts.forEach(([i, , s], k) => { const y = Y(.5 + s / maxS / 2); k ? g.lineTo(X(i), y) : g.moveTo(X(i), y); });
    g.stroke();
    // winrate area
    const grad = g.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, 'rgba(76,194,255,.35)'); grad.addColorStop(1, 'rgba(76,194,255,0)');
    g.fillStyle = grad; g.beginPath(); g.moveTo(X(pts[0][0]), Y(0));
    pts.forEach(([i, w]) => g.lineTo(X(i), Y(w)));
    g.lineTo(X(pts[pts.length - 1][0]), Y(0)); g.closePath(); g.fill();
    g.strokeStyle = '#4cc2ff'; g.lineWidth = 2; g.beginPath();
    pts.forEach(([i, w], k) => (k ? g.lineTo(X(i), Y(w)) : g.moveTo(X(i), Y(w))));
    g.stroke();
    // mark 不佳 / 惡手 moves
    for (const [i, w] of pts) {
      const ev = line[i].move ? moveEval(line[i]) : null;
      if (!ev || ev.cls < 3) continue;
      g.fillStyle = QUAL[ev.cls].color;
      g.beginPath(); g.arc(X(i), Y(w), ev.cls === 4 ? 3.5 : 2.5, 0, Math.PI * 2); g.fill();
    }
  }
  const ci = line.indexOf(game.cur);
  g.strokeStyle = 'rgba(255,182,72,.9)'; g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(X(ci), pad); g.lineTo(X(ci), H - pad); g.stroke();
}
graph.addEventListener('click', (e) => {
  const r = graph.getBoundingClientRect(), N = Math.max(graphLine.length - 1, 1);
  const i = Math.round((e.clientX - r.left - 6) / (r.width - 12) * N);
  const nd = graphLine[Math.max(0, Math.min(graphLine.length - 1, i))];
  if (nd) goTo(nd);
});

// ------------------------------------------------------------------ board input
function eventPoint(e) {
  const pt = svg.createSVGPoint();
  pt.x = e.clientX; pt.y = e.clientY;
  const p = pt.matrixTransform(svg.getScreenCTM().inverse());
  const x = Math.round(p.x), y = Math.round(p.y);
  if (x < 0 || y < 0 || x >= game.size || y >= game.size) return null;
  if (Math.hypot(p.x - x, p.y - y) > 0.55) return null;
  return { x, y };
}
function candidateAt(pt) {
  const an = shown(game.cur);
  if (!pt || !an || !an.moveInfos || !prefs.showCands) return null;
  return an.moveInfos.find((mi) => { const p = fromGtp(mi.move); return p.x === pt.x && p.y === pt.y; }) || null;
}
svg.addEventListener('mousemove', (e) => {
  const pt = eventPoint(e);
  const same = (pt && hoverPt && pt.x === hoverPt.x && pt.y === hoverPt.y) || (!pt && !hoverPt);
  if (same) return;
  hoverPt = pt;
  const mi = candidateAt(pt);
  const an = shown(game.cur);
  hoverPV = mi && !getState(game.cur).board[pt.y * game.size + pt.x]
    ? { pv: mi.pv, color: an.rootInfo.currentPlayer || nextColor(game.cur) } : null;
  scheduleRender();
});
svg.addEventListener('mouseleave', () => { hoverPt = null; hoverPV = null; scheduleRender(); });
svg.addEventListener('click', (e) => { const pt = eventPoint(e); if (pt) play(pt.x, pt.y); });
svg.addEventListener('wheel', (e) => { e.preventDefault(); step(e.deltaY > 0 ? 1 : -1); }, { passive: false });

$('#candBody').addEventListener('mouseover', (e) => {
  const tr = e.target.closest('tr[data-k]');
  const an = shown(game.cur);
  if (!tr || !an) return;
  const mi = an.moveInfos[+tr.dataset.k];
  hoverPV = { pv: mi.pv, color: an.rootInfo.currentPlayer || nextColor(game.cur) };
  renderBoard();
});
$('#candBody').addEventListener('mouseleave', () => { hoverPV = null; renderBoard(); });
$('#candBody').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-k]');
  const an = shown(game.cur);
  if (!tr || !an) return;
  const p = fromGtp(an.moveInfos[+tr.dataset.k].move);
  hoverPV = null;
  play(p.x, p.y);
});

// ------------------------------------------------------------------ SGF
function parseSGF(text) {
  let i = text.indexOf('(');
  if (i < 0) throw new Error('不是 SGF 格式');
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const ident = /[A-Za-z]+/y;
  function props() {
    const out = {};
    for (;;) {
      ws();
      ident.lastIndex = i;
      const m = ident.exec(text);
      if (!m) return out;
      i = ident.lastIndex;
      const key = m[0].replace(/[a-z]/g, '');
      const vals = [];
      for (;;) {
        ws();
        if (text[i] !== '[') break;
        i++;
        let v = '';
        while (i < text.length && text[i] !== ']') {
          if (text[i] === '\\') { i++; if (text[i] === '\n' || text[i] === '\r') { i++; continue; } }
          v += text[i++];
        }
        i++;
        vals.push(v);
      }
      if (key) out[key] = (out[key] || []).concat(vals);
    }
  }
  function tree() {
    i++;   // '('
    const t = { nodes: [], vars: [] };
    while (i < text.length) {
      ws();
      const ch = text[i];
      if (ch === ';') { i++; t.nodes.push(props()); }
      else if (ch === '(') t.vars.push(tree());
      else if (ch === ')') { i++; return t; }
      else i++;
    }
    return t;
  }
  return tree();
}
const RULES_MAP = { japanese: 'japanese', jp: 'japanese', chinese: 'chinese', cn: 'chinese', korean: 'korean',
                    kr: 'korean', aga: 'aga', 'new zealand': 'new-zealand', nz: 'new-zealand', 'tromp-taylor': 'tromp-taylor' };
/* Build a new game from SGF text. Does not start analysis; see openSGFText / loadRecord. */
function loadSGF(text) {
  flushSave();
  const t = parseSGF(text);
  if (!t.nodes.length) throw new Error('棋譜是空的');
  const rp = t.nodes[0];
  const size = rp.SZ ? parseInt(rp.SZ[0], 10) : 19;
  if (!(size >= 2 && size <= 19)) throw new Error(`不支援 ${rp.SZ[0]} 路棋盤（最大 19 路）`);
  let komi = rp.KM ? parseFloat(rp.KM[0]) : (rp.HA && +rp.HA[0] > 1 ? 0.5 : 6.5);
  if (!isFinite(komi) || Math.abs(komi) > 150) komi = 6.5;
  komi = Math.round(komi * 2) / 2;
  const ru = rp.RU ? RULES_MAP[rp.RU[0].trim().toLowerCase()] : null;

  game = makeGame(size, komi, ru || prefs.rules);
  const pt = (v) => (v === '' || (v === 'tt' && size <= 19) ? { x: -1, y: -1 } : { x: v.charCodeAt(0) - 97, y: v.charCodeAt(1) - 97 });
  const expand = (vals) => vals.flatMap((v) => {
    if (!v.includes(':')) { const p = pt(v); return p.x < 0 ? [] : [[p.x, p.y]]; }
    const [a, b] = v.split(':').map(pt), r = [];
    for (let x = Math.min(a.x, b.x); x <= Math.max(a.x, b.x); x++)
      for (let y = Math.min(a.y, b.y); y <= Math.max(a.y, b.y); y++) r.push([x, y]);
    return r;
  });
  for (const k of ['PB', 'PW', 'RE', 'DT', 'GN', 'EV', 'BR', 'WR']) if (rp[k]) game.info[k] = rp[k][0];
  if (rp.AB) game.setup.B = expand(rp.AB);
  if (rp.AW) game.setup.W = expand(rp.AW);
  if (rp.PL) game.pl = /^w/i.test(rp.PL[0]) ? 'W' : 'B';
  if (rp.C) game.root.comment = rp.C[0];

  let skippedSetup = false;
  function addNode(parent, p) {
    const c = p.B ? 'B' : p.W ? 'W' : null;
    if (!c) {
      if (p.AB || p.AW || p.AE) skippedSetup = true;
      if (p.C) parent.comment = (parent.comment ? parent.comment + '\n' : '') + p.C[0];
      return parent;
    }
    const { x, y } = pt(p[c][0] || '');
    let nd = parent.children.find((ch) => ch.move.c === c && ch.move.x === x && ch.move.y === y);
    if (!nd) { nd = new Node(parent, { c, x, y }); parent.children.push(nd); }
    if (p.C) nd.comment = p.C[0];
    return nd;
  }
  function walk(tr, parent, skipFirst) {
    let p = parent;
    tr.nodes.forEach((props, k) => {
      if (skipFirst && k === 0) { if (props.B || props.W) p = addNode(p, props); return; }
      p = addNode(p, props);
    });
    for (const v of tr.vars) walk(v, p, false);
  }
  walk(t, game.root, true);
  game.cur = game.root;
  game.key = 's' + fingerprint();
  return { skippedSetup };
}
/* Same board + same main line => same key, so reopening a file finds its saved analysis. */
function fingerprint() {
  let s = `${game.size}|${game.setup.B.join(';')}|${game.setup.W.join(';')}|`;
  for (let n = game.root; n.children.length;) { n = n.children[0]; s += n.move.c + n.move.x + ',' + n.move.y + ';'; }
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;   // cyrb53
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
async function openSGFText(text) {
  let info;
  try { info = loadSGF(text); } catch (e) { return toast('無法讀取棋譜：' + e.message); }
  const rec = await fetchGame(game.key);
  if (rec) return loadRecord(game.key, rec, '這盤棋之前分析過，已恢復先前的分析');
  lockMainLine();   // the file's own main line is the game record
  afterGameChange();
  markDirty();
  const nMoves = mainLine().length - 1;
  toast(`已載入棋譜：${nMoves} 手` + (info.skippedSetup ? '（棋局中途的擺子已略過）' : ''));
  if (nMoves > 0) startBatch(true);   // preliminary whole-game pass first
}
function toSGF() {
  const e = (v) => String(v).replace(/\\/g, '\\\\').replace(/]/g, '\\]');
  const c = (x, y) => (x < 0 ? '' : sgfC(x) + sgfC(y));
  const ruName = { japanese: 'Japanese', chinese: 'Chinese', korean: 'Korean', aga: 'AGA', 'tromp-taylor': 'Tromp-Taylor', 'new-zealand': 'NZ' };
  let s = `(;GM[1]FF[4]CA[UTF-8]AP[KataGoWeb:1.0]SZ[${game.size}]KM[${game.komi}]RU[${ruName[game.rules] || game.rules}]`;
  for (const [k, v] of Object.entries(game.info)) s += `${k}[${e(v)}]`;
  if (game.setup.B.length) s += 'AB' + game.setup.B.map(([x, y]) => `[${c(x, y)}]`).join('');
  if (game.setup.W.length) s += 'AW' + game.setup.W.map(([x, y]) => `[${c(x, y)}]`).join('');
  if (game.pl) s += `PL[${game.pl}]`;
  if (game.root.comment) s += `C[${e(game.root.comment)}]`;
  const one = (nd) => `;${nd.move.c}[${c(nd.move.x, nd.move.y)}]` + (nd.comment ? `C[${e(nd.comment)}]` : '');
  function rest(nd) {
    let out = '', p = nd;
    while (p.children.length === 1) { p = p.children[0]; out += one(p); }
    if (p.children.length > 1) for (const ch of p.children) out += '(' + one(ch) + rest(ch) + ')';
    return out;
  }
  return s + rest(game.root) + ')';
}
async function readSgfFile(file) {
  const buf = await file.arrayBuffer();
  const head = new TextDecoder('latin1').decode(buf.slice(0, 4000));
  const m = /CA\[([^\]]+)\]/i.exec(head);
  const encs = [...(m ? [m[1].trim().toLowerCase()] : []), 'utf-8', 'big5', 'gb18030'];
  for (const enc of encs) {
    try { return new TextDecoder(enc, { fatal: true }).decode(buf); } catch (e) { /* try next */ }
  }
  return new TextDecoder('utf-8').decode(buf);
}
async function openFile(file) {
  let text;
  try { text = await readSgfFile(file); } catch (e) { return toast('無法讀取棋譜：' + e.message); }
  openSGFText(text);
}

// ------------------------------------------------------------------ saved games (data/ on disk)
function dfsNodes() { const out = []; (function f(n) { out.push(n); n.children.forEach(f); })(game.root); return out; }
const r4 = (v) => Math.round(v * 1e4) / 1e4, r2 = (v) => Math.round(v * 100) / 100;
function packAn(a) {
  if (!a || !a.rootInfo) return null;
  const ri = a.rootInfo;
  const p = {
    r: [r4(ri.winrate), r2(ri.scoreLead), ri.visits, ri.currentPlayer || ''],
    m: (a.moveInfos || []).slice(0, 20).map((mi) => [mi.move, mi.visits, r4(mi.winrate), r2(mi.scoreLead), (mi.pv || []).slice(0, 12).join(' ')]),
  };
  if (a.ownership) p.o = a.ownership.map((v) => Math.round(v * 100));
  return p;
}
function unpackAn(p) {
  if (!p) return null;
  return {
    rootInfo: { winrate: p.r[0], scoreLead: p.r[1], visits: p.r[2], currentPlayer: p.r[3] || undefined },
    moveInfos: p.m.map((m, i) => ({ move: m[0], visits: m[1], winrate: m[2], scoreLead: m[3], order: i, pv: m[4] ? m[4].split(' ') : [] })),
    ownership: p.o ? p.o.map((v) => v / 100) : undefined,
  };
}
/* 深度解析 results: {visits: analysis} per node, saved without ownership (only the label needs them). */
function packDeep(dp) {
  if (!dp) return null;
  const out = {};
  for (const [lv, a] of Object.entries(dp)) {
    const p = packAn({ ...a, ownership: undefined });
    if (p) { p.md = a.model; out[lv] = p; }
  }
  return out;
}
function unpackDeep(p) {
  if (!p) return null;
  const out = {};
  for (const [lv, a] of Object.entries(p)) { const u = unpackAn(a); if (u) { u.model = a.md; out[lv] = u; } }
  return Object.keys(out).length ? out : null;
}
function gamePayload() {
  const nodes = dfsNodes();
  if (nodes.length < 2) return null;   // nothing played yet
  let moves = 0;
  for (let n = game.root; n.children.length; n = n.children[0]) moves++;
  const inf = game.info;
  const title = inf.PB || inf.PW ? `${inf.PB || '黑'} vs ${inf.PW || '白'}` : (inf.GN || '自行對局');
  return {
    meta: { title, moves },
    // v2: `an` = main-model results, `pre` = preliminary (b10) results
    record: { v: 2, sgf: toSGF(), an: nodes.map((n) => packAn(n.analysis)), pre: nodes.map((n) => packAn(n.pre)), cur: nodes.indexOf(game.cur), moveOffset: game.moveOffset || 0, locked: lockedCount(),
              ...(nodes.some((n) => n.deep) ? { dp: nodes.map((n) => packDeep(n.deep)) } : {}) },
  };
}
let dirty = false, saveTimer = null;
function markDirty() {
  dirty = true;
  if (!saveTimer) saveTimer = setTimeout(saveGame, 10000);
}
async function saveGame() {
  saveTimer = null;
  if (!dirty) return;
  dirty = false;
  const p = gamePayload();
  if (!p) return;
  try {
    const r = await fetch('/api/games/' + game.key, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    if (!r.ok) throw new Error(r.status);
    const d = new Date();
    $('#saveState').textContent = `已自動儲存 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    refreshHistory();
  } catch (e) { dirty = true; }
}
/* Synchronous-ish save for page close / switching games. */
function flushSave() {
  if (!dirty || !game) return;
  const p = gamePayload();
  dirty = false;
  clearTimeout(saveTimer); saveTimer = null;
  if (p) navigator.sendBeacon('/api/games/' + game.key, new Blob([JSON.stringify(p)], { type: 'application/json' }));
}
async function fetchGame(key) {
  try { const r = await fetch('/api/games/' + key); return r.ok ? await r.json() : null; } catch (e) { return null; }
}
function loadRecord(key, rec, msg) {
  loadSGF(rec.sgf);
  game.key = key;
  const nodes = dfsNodes();
  if ((rec.v || 1) < 2) {
    // v1 records were analysed with b10 (pre-pass + live), so treat them as preliminary results.
    (rec.an || []).forEach((p, i) => { if (nodes[i] && p) nodes[i].pre = unpackAn(p); });
  } else {
    (rec.an || []).forEach((p, i) => { if (nodes[i] && p) nodes[i].analysis = unpackAn(p); });
    (rec.pre || []).forEach((p, i) => { if (nodes[i] && p) nodes[i].pre = unpackAn(p); });
    (rec.dp || []).forEach((p, i) => { if (nodes[i] && p) nodes[i].deep = unpackDeep(p); });
  }
  game.cur = nodes[rec.cur] || game.root;
  game.moveOffset = rec.moveOffset || 0;
  // Records saved before main-line locking: lock the whole main line, except for self-played games ('g' keys).
  if (typeof rec.locked === 'number') lockMainLine(rec.locked);
  else if (!String(key).startsWith('g')) lockMainLine();
  afterGameChange();
  if (msg) toast(msg);
  startBatch(true);   // fills in only the moves that still lack analysis
  refreshHistory();
}
async function refreshHistory() {
  let list = [];
  try { list = await (await fetch('/api/games')).json(); } catch (e) { return []; }
  const sel = $('#history'), pad = (v) => String(v).padStart(2, '0');
  sel.innerHTML = '<option value="">最近的棋譜（含分析）</option>';
  for (const g of list) {
    const d = new Date(g.updated * 1000);
    const o = new Option(`${g.title} · ${g.moves} 手 · ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`, g.key);
    sel.add(o);
  }
  sel.value = list.some((g) => g.key === game.key) ? game.key : '';
  return list;
}
async function openHistory(key) {
  if (!key || key === game.key) return;
  flushSave();
  const rec = await fetchGame(key);
  if (!rec) { toast('找不到這筆紀錄'); return refreshHistory(); }
  loadRecord(key, rec, '已開啟紀錄');
}
async function deleteHistory() {
  const key = $('#history').value;
  if (!key) return toast('請先在清單中選一筆紀錄');
  if (!confirm('確定要刪除這筆棋譜和它的分析紀錄嗎？')) return;
  await fetch('/api/games/' + key + '/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (key === game.key) { dirty = false; clearTimeout(saveTimer); saveTimer = null; }
  refreshHistory();
  toast('已刪除');
}

// ------------------------------------------------------------------ live sync (星陣, via golaxy-bridge.user.js)
/* The userscript forwards 星陣's own "situation" responses to server.py, which relays
   them here as `live` events: { liveId, moves: "73,288,…", info: {pb, pw, komi, …} }.
   Each move is a point index: row * size + col, counted from the top-left. */
let liveState = null;
let screenRunning = false, screenAutoOpen = false;
// 星陣: key "golaxy-<id>" (kept for saved games); screen sync: liveId is already "screen-<time>".
const liveKey = (s) => (s.source === 'golaxy' ? 'golaxy-' + s.liveId : s.liveId);
const isLiveGame = () => !!liveState && !!game && game.key === liveKey(liveState);
function liveMoves(s) {
  const n = +s.info.boardSize || 19;
  if (Array.isArray(s.moves)) {   // screen sync: [["B", index], …] with explicit colours
    return s.moves.map(([c, i]) => ({ c, x: i % n, y: Math.floor(i / n) }));
  }
  let c = (+s.info.handicap || 0) > 1 ? 'W' : 'B';
  return (s.moves ? s.moves.split(',') : []).filter((v) => v !== '').map((v) => {
    const i = +v;
    const mv = i >= 0 && i < n * n ? { c, x: i % n, y: Math.floor(i / n) } : { c, x: -1, y: -1 };
    c = opp(c);
    return mv;
  });
}
function liveInfo(s) {
  const i = s.info, info = {}, pad = (v) => String(v).padStart(2, '0');
  if (i.pb) info.PB = i.pb;
  if (i.pw) info.PW = i.pw;
  if (i.name) info.GN = i.name;
  const d = i.startTime && i.startTime.date;
  if (d) info.DT = `${d.year}-${pad(d.month)}-${pad(d.day)}`;
  if (i.gameResult) info.RE = i.gameResult;
  return info;
}
function onLive(s) {
  liveState = s;
  if (isLiveGame()) applyLive(s, false);
  // Screen sync: open the first session automatically, and follow a restarted session
  // if we were already watching a screen-sync game.
  else if (s.source === 'screen' && (screenAutoOpen || (screenRunning && String(game.key).startsWith('screen-')))) {
    screenAutoOpen = false;
    openLive();
  }
  renderLiveBar();
}
/* Merge the live move list into the tree. Live moves always become the main line
   (children[0]); the user's own variations are kept. */
function applyLive(s, jump) {
  const mvs = liveMoves(s), prevTip = game.liveTip;
  const wasAtTip = !prevTip || game.cur === prevTip;
  let n = game.root, added = 0;
  for (const mv of mvs) {
    let ch = n.children.find((c) => c.move.c === mv.c && c.move.x === mv.x && c.move.y === mv.y);
    if (!ch) { ch = new Node(n, mv); n.children.unshift(ch); added++; }
    else if (n.children[0] !== ch) { n.children.splice(n.children.indexOf(ch), 1); n.children.unshift(ch); }
    ch.locked = true;   // live moves are the game record
    n = ch;
  }
  game.liveTip = n;
  Object.assign(game.info, liveInfo(s));
  if (added) markDirty();
  // Follow the game only if you were watching the latest move; otherwise stay put.
  if (jump || wasAtTip) goTo(n); else scheduleRender();
  if (added || jump) queueBatch(pathTo(n));   // b10 pass for the new moves, then b18 on the current one
}
async function openLive() {
  const s = liveState;
  if (!s) return;
  if (isLiveGame()) return goTo(game.liveTip || game.cur);
  flushSave();
  const key = liveKey(s), rec = await fetchGame(key);
  if (rec) {
    loadRecord(key, rec, null);   // reopening: keep the analysis done so far
  } else {
    const n = +s.info.boardSize || 19;
    const k = parseFloat(s.info.komi);
    const komi = isFinite(k) ? Math.round(k * 2) / 2 : (s.source === 'screen' ? prefs.komi : 7.5);
    const rules = RULES_MAP[String(s.info.rule || '').toLowerCase()] || (s.source === 'screen' ? prefs.rules : 'chinese');
    game = makeGame(n, komi, rules);
    game.key = key;
    if (s.setup) {   // screen sync starts from the position on screen
      const xy = (i) => [i % n, Math.floor(i / n)];
      game.setup.B = s.setup.B.map(xy);
      game.setup.W = s.setup.W.map(xy);
      game.pl = s.firstColor || null;
      game.info.GN = (s.info.name && s.info.name !== '畫面同步' ? s.info.name + ' · ' : '畫面同步 ') + new Date().toLocaleString();
      game.moveOffset = +s.info.startMove || 0;   // 野狐 was at this move when sync began
    } else {
      const h = +s.info.handicap || 0;
      if (h > 1) { game.setup.B = handicapPoints(n, h); game.pl = 'W'; }
    }
    game.cur = game.root;
    afterGameChange();
  }
  applyLive(s, true);
  toast(s.source === 'screen' ? '已開始畫面同步（從目前盤面開始記錄）' : `已開啟星陣直播：${s.info.pb} vs ${s.info.pw}`);
}
function renderLiveBar() {
  const bar = $('#liveBar'), s = liveState;
  if (!s || !game) { bar.hidden = true; return; }
  bar.hidden = false;
  const i = s.info, screen = s.source === 'screen';
  const who = screen ? '畫面同步' : `${i.pb} vs ${i.pw}`;
  const ended = !!i.gameResult;
  // Screen sync only publishes on change, so "no news" is not a sign of trouble there.
  const stale = !ended && !screen && Date.now() / 1000 - s.updated > 90;
  if (screen && !screenRunning) { bar.hidden = true; return; }
  bar.classList.toggle('ended', ended);
  bar.classList.toggle('stale', stale);
  const btn = $('#liveBtn');
  if (isLiveGame()) {
    const tipNo = game.liveTip ? pathTo(game.liveTip).length - 1 : 0;
    $('#liveText').textContent = ended ? `直播已結束：${who} · ${i.gameResult}`
      : stale ? `星陣同步中斷（請保持星陣直播頁開著）· ${who}`
      : screen ? `畫面同步中 · 第 ${tipNo + game.moveOffset} 手`
      : `星陣直播：${who} · 第 ${tipNo} 手`;
    btn.textContent = '跳到最新';
    btn.hidden = !game.liveTip || game.cur === game.liveTip;
  } else {
    $('#liveText').textContent = screen ? `畫面同步中 · 第 ${i.moveNum} 手`
      : `星陣${ended ? '直播已結束' : '直播中'}：${who} · 第 ${i.moveNum} 手`;
    btn.textContent = '開啟';
    btn.hidden = false;
  }
}
setInterval(renderLiveBar, 5000);

// ------------------------------------------------------------------ screen sync (野狐 / 騰訊 desktop programs)
/* server.py captures the 野狐 WINDOW directly (works while it is covered by other windows,
   not when minimized), finds the board, and publishes `live` events (source "screen"),
   handled by the live-sync code above. */
let detectImg = null, dragFrom = null, dragBox = null;
async function postJSON(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}
async function refreshScreenState() {
  let s;
  try { s = await (await fetch('/api/screen/state')).json(); } catch (e) { return; }
  screenRunning = !!s.running;
  const btn = $('#btnScreen');
  btn.disabled = !s.calibrated || s.status === 'unavailable';
  btn.textContent = s.running ? '停止同步' : '開始同步';
  const st = $('#screenStatus');
  if (s.status === 'unavailable') st.textContent = '這台電腦無法使用畫面同步。';
  else if (!s.calibrated) st.textContent = '開著野狐的觀戰畫面，按「偵測野狐」。野狐可以被這個網頁蓋住，但不要縮小。';
  else if (!s.running) st.textContent = '已找到野狐的棋盤，按「開始同步」。';
  else st.textContent = s.detail || '同步中';
  st.style.color = !s.running ? '' : s.status === 'replay' ? 'var(--accent)' : s.status !== 'running' ? 'var(--warn)' : '';
  renderLiveBar();
}
setInterval(() => { if (screenRunning || !$('#screenDlg').open) refreshScreenState(); }, 2000);

function drawShotRect(el, b) {
  Object.assign(el.style, { left: b.x + 'px', top: b.y + 'px', width: b.w + 'px', height: b.h + 'px' });
  el.hidden = false;
}
/* Show the captured 野狐 window with the detected grid outlined. */
async function showDetectResult(res) {
  const img = $('#shotImg');
  const r = await fetch('/api/screen/preview');
  if (r.ok) {
    const url = URL.createObjectURL(await r.blob());
    await new Promise((ok) => { img.onload = ok; img.src = url; });
    URL.revokeObjectURL(url);
  }
  $('#shotWrap').hidden = false;
  detectImg = res.image;
  $('#shotBox').hidden = true;
  const s = img.getBoundingClientRect().width / res.image.w, g = res.grid, n = g.size;
  drawShotRect($('#shotGrid'), { x: g.x0 * s, y: g.y0 * s, w: (g.x1 - g.x0) * s, h: (g.y1 - g.y0) * s });
  const lm = res.last != null ? `，最後一手 ${LET[res.last % n]}${n - Math.floor(res.last / n)}` : '';
  const where = res.window.room || res.window.title || res.window.exe, at = res.window.move != null ? `（第 ${res.window.move} 手）` : '';
  $('#detectMsg').textContent = `找到「${where}」${at}的 ${n} 路棋盤：黑 ${res.black}、白 ${res.white}${lm}` +
    (res.unknown ? `；有 ${res.unknown} 個點看不清楚` : '') +
    (res.restored ? '。野狐原本是縮小的，已幫你還原到其他視窗後面（之後請不要縮小它）' : '');
  $('#manualHint').hidden = false;
  $('#manualBtn').hidden = false;
  $('#manualBtn').disabled = true;
  $('#screenStartBtn').disabled = false;
  refreshScreenState();
}
async function detectFox(hwnd) {
  $('#detectMsg').textContent = '偵測中…';
  $('#screenStartBtn').disabled = true;
  $('#winPick').hidden = true;
  try {
    const body = { size: +$('#screenSize').value };
    if (hwnd != null) body.hwnd = hwnd;
    const res = await postJSON('/api/screen/detect', body);
    if (!res.found) {   // no 野狐 window: let the user pick one
      $('#shotWrap').hidden = true;
      $('#manualHint').hidden = true; $('#manualBtn').hidden = true;
      const list = $('#winList');
      list.innerHTML = '';
      for (const w of res.windows) list.add(new Option(`${w.title}（${w.exe || '?'}）`, w.hwnd));
      $('#winPick').hidden = !res.windows.length;
      $('#detectMsg').textContent = res.windows.length
        ? '沒有找到野狐的視窗。請先開啟野狐觀戰畫面再按「重新偵測」，或從清單選擇要同步的視窗：'
        : '沒有找到任何可以同步的視窗，請先開啟野狐。';
      return;
    }
    await showDetectResult(res);
  } catch (e) {
    $('#shotWrap').hidden = true;
    $('#manualHint').hidden = true; $('#manualBtn').hidden = true;
    $('#detectMsg').textContent = '偵測失敗：' + e.message;
  }
}
// Fallback: drag a box around the board on the preview.
function shotPoint(e) {
  const r = $('#shotImg').getBoundingClientRect();
  return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)) };
}
$('#shotWrap').addEventListener('mousedown', (e) => { if (detectImg) { dragFrom = shotPoint(e); e.preventDefault(); } });
window.addEventListener('mousemove', (e) => {
  if (!dragFrom) return;
  const p = shotPoint(e);
  dragBox = { x: Math.min(p.x, dragFrom.x), y: Math.min(p.y, dragFrom.y), w: Math.abs(p.x - dragFrom.x), h: Math.abs(p.y - dragFrom.y) };
  drawShotRect($('#shotBox'), dragBox);
});
window.addEventListener('mouseup', () => {
  if (!dragFrom) return;
  dragFrom = null;
  $('#manualBtn').disabled = !(dragBox && dragBox.w > 40 && dragBox.h > 40);
});
async function manualCalibrate() {
  const s = detectImg.w / $('#shotImg').getBoundingClientRect().width;
  const box = [dragBox.x, dragBox.y, dragBox.w, dragBox.h].map((v) => Math.round(v * s));
  $('#detectMsg').textContent = '偵測中…';
  try { await showDetectResult(await postJSON('/api/screen/calibrate', { box, size: +$('#screenSize').value })); }
  catch (e) { $('#detectMsg').textContent = '偵測失敗：' + e.message; }
}
async function startScreen() {
  try {
    screenAutoOpen = true;
    prefs.screenReplay = $('#replayOpt').checked;
    savePrefs();
    await postJSON('/api/screen/start', { replay: prefs.screenReplay });
    screenRunning = true;
    $('#screenDlg').close();
  } catch (e) { screenAutoOpen = false; toast('無法開始同步：' + e.message); }
  refreshScreenState();
}
async function toggleScreen() {
  if (screenRunning) {
    await postJSON('/api/screen/stop').catch(() => {});
    screenRunning = false;
    toast('已停止畫面同步');
  } else return startScreen();
  refreshScreenState();
}
$('#replayOpt').checked = prefs.screenReplay !== false;
$('#redetectBtn').addEventListener('click', () => detectFox());
$('#winPickBtn').addEventListener('click', () => { if ($('#winList').value) detectFox(+$('#winList').value); });
$('#manualBtn').addEventListener('click', manualCalibrate);
$('#screenStartBtn').addEventListener('click', startScreen);
$('#screenClose').addEventListener('click', () => $('#screenDlg').close());
refreshScreenState();

// ------------------------------------------------------------------ board themes
/* Wood textures are drawn procedurally (no image files): straight, fine "柾目" grain,
   soft colour bands, pores and a light sheen. */
const THEMES = {
  hinoki:   { name: '檜木（柾目）', base: ['#f5e2b8', '#eed6a4', '#e4c891'], grain: [150, 105, 50], alpha: [0.05, 0.15], gap: [2, 6], wobble: 1.2, bands: 0.06, grid: '#4a3418', coord: '#6e5028' },
  kaya:     { name: '本榧', base: ['#f1c983', '#e5b366', '#d69f4e'], grain: [140, 80, 20], alpha: [0.06, 0.2], gap: [2, 7], wobble: 1.6, bands: 0.08, grid: '#3a2810', coord: '#5a3f1c' },
  shinkaya: { name: '新榧（雲杉）', base: ['#f7df9f', '#f0d28c', '#e7c67c'], grain: [170, 120, 50], alpha: [0.06, 0.2], gap: [5, 14], wobble: 2.5, bands: 0.06, grid: '#4b3716', coord: '#6c5226' },
  katsura:  { name: '桂木', base: ['#eabd86', '#dda972', '#ce965e'], grain: [120, 60, 25], alpha: [0.04, 0.12], gap: [4, 11], wobble: 4, bands: 0.09, grid: '#3b2412', coord: '#5b3a1e' },
  plain:    { name: '簡約（純色）', base: ['#e2b66f', '#dcae66'], plain: true, grid: '#3a2810', coord: '#5a3f1c' },
};
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const woodCache = {};
function woodTexture(key) {
  if (woodCache[key]) return woodCache[key];
  const t = THEMES[key], S = 1024, rnd = mulberry32(20261205);
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const lg = g.createLinearGradient(0, 0, S, S * 0.35);
  t.base.forEach((col, i, a) => lg.addColorStop(i / (a.length - 1), col));
  g.fillStyle = lg; g.fillRect(0, 0, S, S);
  if (!t.plain) {
    const [r, gg, b] = t.grain;
    for (let i = 0; i < 18; i++) {   // soft colour bands along the grain
      const x = rnd() * S, w = 30 + rnd() * 160, a = rnd() * t.bands;
      const col = rnd() < 0.6 ? `rgba(${r},${gg},${b},` : 'rgba(255,246,222,';
      const bg = g.createLinearGradient(x, 0, x + w, 0);
      bg.addColorStop(0, col + '0)'); bg.addColorStop(0.5, col + a + ')'); bg.addColorStop(1, col + '0)');
      g.fillStyle = bg; g.fillRect(x, 0, w, S);
    }
    let x = -30;
    while (x < S + 30) {             // fine, nearly straight grain lines
      x += t.gap[0] + rnd() * (t.gap[1] - t.gap[0]);
      g.strokeStyle = `rgba(${r},${gg},${b},${t.alpha[0] + rnd() * (t.alpha[1] - t.alpha[0])})`;
      g.lineWidth = 0.5 + rnd() * 1.6;
      const ph = rnd() * 6.283, f = 0.003 + rnd() * 0.004, amp = t.wobble * (0.4 + rnd());
      g.beginPath();
      for (let y = -8; y <= S + 8; y += 8) {
        const xx = x + amp * Math.sin(y * f + ph) + amp * 0.35 * Math.sin(y * f * 2.7 + ph * 1.7);
        if (y < 0) g.moveTo(xx, y); else g.lineTo(xx, y);
      }
      g.stroke();
    }
    const img = g.getImageData(0, 0, S, S), d = img.data;   // pores / fine noise
    for (let i = 0; i < d.length; i += 4) { const n = (rnd() - 0.5) * 9; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
    g.putImageData(img, 0, 0);
  }
  const sh = g.createRadialGradient(S * 0.3, S * 0.2, 0, S * 0.3, S * 0.2, S * 0.95);   // sheen
  sh.addColorStop(0, 'rgba(255,255,255,.16)'); sh.addColorStop(1, 'rgba(0,0,0,.07)');
  g.fillStyle = sh; g.fillRect(0, 0, S, S);
  return (woodCache[key] = c.toDataURL('image/jpeg', 0.92));
}
function applyTheme() {
  if (!THEMES[prefs.boardTheme]) prefs.boardTheme = 'hinoki';
  const t = THEMES[prefs.boardTheme];
  svg.style.setProperty('--grid', t.grid);
  svg.style.setProperty('--coord', t.coord);
  svg.style.backgroundImage = `url(${woodTexture(prefs.boardTheme)})`;
}
function download() {
  const blob = new Blob([toSGF()], { type: 'application/x-go-sgf' });
  const a = document.createElement('a');
  const d = new Date(), pad = (v) => String(v).padStart(2, '0');
  a.href = URL.createObjectURL(blob);
  a.download = `katago-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.sgf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ new game
function handicapPoints(n, h) {
  const lo = n >= 13 ? 3 : 2, hi = n - 1 - lo, mid = (n - 1) / 2;
  const D4 = [lo, hi], Q16 = [hi, lo], D16 = [lo, lo], Q4 = [hi, hi];
  const D10 = [lo, mid], Q10 = [hi, mid], K4 = [mid, hi], K16 = [mid, lo], C = [mid, mid];
  const sets = {
    2: [D4, Q16], 3: [D4, Q16, D16], 4: [D4, Q16, D16, Q4], 5: [D4, Q16, D16, Q4, C],
    6: [D4, Q16, D16, Q4, D10, Q10], 7: [D4, Q16, D16, Q4, D10, Q10, C],
    8: [D4, Q16, D16, Q4, D10, Q10, K4, K16], 9: [D4, Q16, D16, Q4, D10, Q10, K4, K16, C],
  };
  return (sets[h] || []).filter(([x, y]) => Number.isInteger(x) && Number.isInteger(y));
}
function newGame(size, komi, rules, handi) {
  flushSave();
  game = makeGame(size, komi, rules);
  if (handi > 1) { game.setup.B = handicapPoints(size, handi); game.pl = 'W'; }
  game.cur = game.root;
  afterGameChange();
}
function afterGameChange() {
  idToNode.clear();
  if (deep) stopDeep(null);   // it belonged to the previous game
  $('#deepBox').hidden = true; $('#deepStatus').textContent = '';
  if (batch) startBatch();   // cancels
  $('#saveState').textContent = '';
  $('#komi').value = game.komi;
  $('#rules').value = game.rules;
  hoverPV = null; hoverPt = null;
  goTo(game.cur);
}

// ------------------------------------------------------------------ UI wiring
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
function toggleAnalysis() {
  if (batch) {   // stop the preliminary pass too
    analysisOn = false;
    startBatch();   // cancels
    return scheduleRender();
  }
  analysisOn = !analysisOn;
  if (!analysisOn) stopLive();
  requestAnalysis();
  scheduleRender();
}
const ACTIONS = {
  first: () => goTo(game.root), back10: () => step(-10), back: () => step(-1),
  fwd: () => step(1), fwd10: () => step(10), last: toEnd,
  pass: () => play(-1, -1), ai: playBest, del: deleteCurrent, analyze: toggleAnalysis,
  new: () => { $('#newRules').value = prefs.rules; $('#newKomi').value = prefs.komi; $('#newDlg').showModal(); },
  open: () => $('#fileInput').click(),
  paste: () => { $('#pasteText').value = ''; $('#pasteDlg').showModal(); },
  save: download, batch: startBatch, deep: toggleDeep, delHistory: deleteHistory, live: openLive,
  screenSetup: () => { $('#screenDlg').showModal(); detectFox(); },
  screenToggle: toggleScreen,
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b && ACTIONS[b.dataset.act]) ACTIONS[b.dataset.act]();
});
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || document.querySelector('dialog[open]')) return;
  const map = {
    ArrowLeft: () => step(-1), ArrowRight: () => step(1), ArrowUp: () => switchSibling(-1),
    ArrowDown: () => switchSibling(1), Home: () => goTo(game.root), End: toEnd,
    PageUp: () => step(-10), PageDown: () => step(10), ' ': toggleAnalysis, Enter: playBest, Delete: deleteCurrent,
  };
  if (map[e.key]) { e.preventDefault(); map[e.key](); }
});

$('#fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openFile(f); e.target.value = ''; });
$('#pasteDlg').addEventListener('close', () => {
  if ($('#pasteDlg').returnValue !== 'ok') return;
  openSGFText($('#pasteText').value);
});
$('#newDlg').addEventListener('close', () => {
  if ($('#newDlg').returnValue !== 'ok') return;
  const size = +$('#newSize').value, h = +$('#newHandi').value;
  let komi = Math.round(parseFloat($('#newKomi').value) * 2) / 2;
  if (!isFinite(komi)) komi = 6.5;
  prefs.rules = $('#newRules').value; prefs.komi = komi; savePrefs();
  newGame(size, komi, prefs.rules, h);
});
$('#newHandi').addEventListener('change', (e) => { $('#newKomi').value = +e.target.value > 1 ? 0.5 : prefs.komi; });

$('#model').addEventListener('change', async (e) => {
  stopLive();
  const r = await fetch('/api/model', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                         body: JSON.stringify({ model: e.target.value }) });
  if (!r.ok) toast('切換模型失敗');
});
$('#maxVisits').value = String(prefs.maxVisits);
$('#maxVisits').addEventListener('change', (e) => { prefs.maxVisits = +e.target.value; savePrefs(); requestAnalysis(); });
$('#batchVisits').value = String(prefs.batchVisits);
$('#deepKeyMax').value = String(prefs.deepKeyMax);
$('#deepKeyMax').addEventListener('change', (e) => { prefs.deepKeyMax = +e.target.value; savePrefs(); });
$('#batchVisits').addEventListener('change', (e) => { prefs.batchVisits = +e.target.value; savePrefs(); });
$('#qualBy').value = prefs.qualBy;
$('#qualBy').addEventListener('change', (e) => { prefs.qualBy = e.target.value; savePrefs(); scheduleRender(); });
$('#rules').addEventListener('change', (e) => { game.rules = e.target.value; prefs.rules = game.rules; savePrefs(); clearAnalyses(); });
$('#komi').addEventListener('change', (e) => {
  const k = Math.round(parseFloat(e.target.value) * 2) / 2;
  if (!isFinite(k)) { e.target.value = game.komi; return; }
  game.komi = k; e.target.value = k; prefs.komi = k; savePrefs(); clearAnalyses();
});
function clearAnalyses() {
  const walk = (n) => { n.analysis = null; n.pre = null; n.children.forEach(walk); };
  walk(game.root);
  markDirty();
  requestAnalysis();
  scheduleRender();
}
for (const [id, key] of [['#optCands', 'showCands'], ['#optOwner', 'showOwner'], ['#optNums', 'showNums'], ['#optCoords', 'showCoords']]) {
  const el = $(id);
  el.checked = prefs[key];
  el.addEventListener('change', () => { prefs[key] = el.checked; savePrefs(); scheduleRender(); });
}

// drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const f = e.dataTransfer.files[0];
  if (f) openFile(f);
});

// A hidden page keeps analysing (several boards at once); just save, and redraw when shown again.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushSave(); else scheduleRender();
});
/* Closing / reloading this page: stop ITS queries so they don't keep a KataGo slot busy
   while other pages are still open. (sendBeacon still gets through during unload.) */
function terminateOnUnload() {
  const beacon = (obj, engine) => navigator.sendBeacon('/api/send' + (engine === 'pre' ? '?engine=pre' : ''),
    new Blob([JSON.stringify(obj)], { type: 'application/json' }));
  if (liveId) { beacon({ id: newId('t'), action: 'terminate', terminateId: liveId }); liveId = null; }
  if (batch) beacon({ id: newId('t'), action: 'terminate', terminateId: batch.id }, 'pre');
}
window.addEventListener('pagehide', () => { flushSave(); terminateOnUnload(); });
window.addEventListener('resize', scheduleRender);

$('#history').addEventListener('change', (e) => openHistory(e.target.value));
const themeSel = $('#theme');
for (const [k, t] of Object.entries(THEMES)) themeSel.add(new Option(t.name, k));
themeSel.value = prefs.boardTheme in THEMES ? prefs.boardTheme : 'hinoki';
themeSel.addEventListener('change', () => { prefs.boardTheme = themeSel.value; savePrefs(); applyTheme(); });

// ------------------------------------------------------------------ start
applyTheme();
newGame(19, prefs.komi, prefs.rules, 0);
loadState();
connect();
refreshHistory().then((list) => {   // reopen the most recent game with its saved analysis
  if (list && list.length && game.root.children.length === 0) openHistory(list[0].key);
});
