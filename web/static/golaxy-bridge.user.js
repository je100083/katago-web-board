// ==UserScript==
// @name         星陣直播 → 本機 KataGo 棋盤
// @namespace    http://127.0.0.1:8765/
// @version      1.0.1
// @description  把你正在星陣網頁上觀看的直播棋步，轉送到本機的 KataGo 網頁棋盤。只讀取星陣頁面本來就會收到的資料，不會對星陣多發任何請求，也不會讀取或轉送你的登入資訊。
// @match        https://19x19.com/*
// @match        https://www.19x19.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// ==/UserScript==

(function () {
  'use strict';

  // 本機 KataGo 網頁棋盤的位址（與 web/config.json 的 port 相同）
  const LOCAL = 'http://127.0.0.1:8765/api/live';
  // 星陣直播頁每 10 秒左右會向這個網址要一次「這盤棋目前的棋步」
  // （api.19x19.com/api/engine/golives/situation/<id>；登入後可能改用 .../golives/cache/situation/<id>）
  const SITUATION = /\/api\/engine\/golives\/(?:cache\/)?situation\/(\d+)/;

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  let lastSig = '', lastSent = 0, badge = null;

  function forward(xhr) {
    let j;
    try { j = typeof xhr.response === 'object' && xhr.response ? xhr.response : JSON.parse(xhr.responseText); }
    catch (e) { return; }
    const d = j && j.data, m = d && d.liveMatch;
    if (!m || typeof d.moves !== 'string') return;

    // Only public game data is forwarded — never tokens, cookies or account info.
    const payload = {
      source: 'golaxy',
      liveId: String(m.liveId),
      moves: d.moves,
      info: {
        name: m.name, pb: m.pb, pw: m.pw, boardSize: m.boardSize, handicap: m.handicap,
        rule: m.rule, komi: m.komi, moveNum: m.moveNum, gameResult: m.gameResult,
        liveStatus: m.liveStatus, startTime: m.startTime,
      },
    };
    const sig = payload.liveId + '|' + d.moves.length + '|' + (m.gameResult || '');
    // Send on change, plus once a minute so a restarted local board catches up.
    if (sig === lastSig && Date.now() - lastSent < 60000) return;

    GM_xmlhttpRequest({
      method: 'POST',
      url: LOCAL,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(payload),
      timeout: 5000,
      onload: (r) => {
        if (r.status === 200) { lastSig = sig; lastSent = Date.now(); show(true, `${m.pb} vs ${m.pw} · 第 ${m.moveNum} 手`); }
        else show(false, '本機棋盤回應錯誤 ' + r.status);
      },
      onerror: () => show(false, '連不到本機棋盤（請先執行 啟動KataGo網頁.bat）'),
      ontimeout: () => show(false, '本機棋盤沒有回應'),
    });
  }

  // ok: true = synced (green), false = failed (red), 'wait' = script running, no moves yet (grey)
  function show(ok, text) {
    if (!document.body) return;
    if (!badge) {
      badge = document.createElement('div');
      badge.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;padding:6px 12px;border-radius:999px;' +
        'font:13px/1.4 "Microsoft JhengHei",sans-serif;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.4);pointer-events:none';
      document.body.appendChild(badge);
    }
    badge.dataset.state = ok === 'wait' ? 'wait' : ok ? 'ok' : 'err';
    badge.style.background = ok === 'wait' ? 'rgba(80,80,80,.92)' : ok ? 'rgba(20,120,60,.92)' : 'rgba(170,40,40,.92)';
    badge.textContent = (ok === 'wait' ? '● 本機 KataGo 同步腳本已啟用：' : ok ? '● 已同步到本機 KataGo：' : '● 同步失敗：') + text;
  }

  // On a live game page, show right away that the script is running (before the first poll arrives).
  setInterval(() => {
    const onLive = /\/live\/(data|list)\//.test(location.pathname);
    if (onLive && !badge) show('wait', '等待星陣傳來棋步…');
    else if (!onLive && badge && badge.dataset.state === 'wait') { badge.remove(); badge = null; }
  }, 2000);

  // Watch the page's own requests; add nothing of our own.
  const P = W.XMLHttpRequest.prototype, open = P.open, send = P.send;
  P.open = function (method, url) { this.__kgUrl = String(url); return open.apply(this, arguments); };
  P.send = function () {
    if (SITUATION.test(this.__kgUrl || '')) {
      this.addEventListener('load', () => { if (this.status === 200) forward(this); });
    }
    return send.apply(this, arguments);
  };
})();
