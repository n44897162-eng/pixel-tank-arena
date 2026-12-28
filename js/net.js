/**
 * js/net.js —— 联机对战客户端
 *
 * 设计：服务器权威模拟（tools/server.js，30 tick/s），本文件只做四件事：
 *   1. 大厅里的联机面板：连接、创建/加入房间、准备/开始
 *   2. 把服务器快照（15Hz）镜像成引擎形状的 state，交给现有渲染器/HUD 复用
 *   3. 快照插值（渲染晚 2.5 个快照 ≈ 167ms），让画面在 15Hz 数据下依然顺滑
 *   4. 以 30Hz 上报“鼠标世界坐标 + 左键状态”，服务器用和单机一样的 humanAction 驱动
 *
 * 依赖 app.js 暴露的 App.internal（见 app.js 里 window.__PTA = App 之后的挂载）。
 */
(function () {
  'use strict';

  // app.js 先于本文件加载，并把 App 挂到 window.__PTA 上；这里取同一个引用
  const App = window.__PTA;

  const SNAP_HZ = 15;
  const SNAP_MS = 1000 / SNAP_HZ;
  const RENDER_DELAY = SNAP_MS * 2.5;
  // 网络越好，回放缓冲越小（最低 1.6 帧 ≈ 107ms），操作更跟手
  function interpDelay() { return rtt > 150 ? SNAP_MS * 2.5 : rtt > 80 ? SNAP_MS * 2 : SNAP_MS * 1.6; }
  const INPUT_HZ = 30;   // 服务器 30 tick/s，60Hz 上报纯属浪费带宽（还会挤占消息预算）
  const PING_EVERY_MS = 5000;

  let ws = null;
  let netUrl = '';
  let myId = 0;
  let myName = '';
  let connected = false;
  let everConnected = false;
  let room = null;          // 服务器下发的 room 快照
  let roomCode = '';
  let roomList = [];
  let aiList = [];   // 服务器内置策略清单（欢迎消息里下发）
  let pendingStart = null;  // 收到 start 但还没收到地图
  let startInfo = null;     // {tanks[], config, you}
  let battle = null;        // 联机对局运行时
  let rtt = 0;
  let pingSentAt = 0;
  let pingTimer = 0;
  const chatLines = [];
  let roomListTimer = 0;
  let inputTimer = 0;
  let aim = { x: NaN, y: NaN, fire: false, throttle: null };
  // 断线重连：token 存 sessionStorage，同一标签页重连后服务器凭它把原来的坦克还给你。
  // 用 CSPRNG 生成（crypto.getRandomValues 在非 HTTPS 的局域网页面也可用），避免被预测后顶号/抢座。
  function randomToken() {
    try {
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const buf = new Uint8Array(16);
        crypto.getRandomValues(buf);
        return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
      }
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    } catch (e) { /* 回退到弱随机（仅极端环境） */ }
    return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  }
  const TOKEN = (function () {
    try {
      let t = sessionStorage.getItem('pta.net.token');
      if (!t) { t = randomToken(); sessionStorage.setItem('pta.net.token', t); }
      return t;
    } catch (e) { return randomToken(); }
  })();
  let reconnectTries = 0;
  let reconnectTimer = 0;   // 退避重连的定时器：离开对局/连接恢复时要清掉，否则会“偷偷连回去”
  let wantReconnect = false;
  let reconnectCode = '';
  let leavingNow = false;
  let lastGlobalErrorAt = 0;

  // 邀请链接：?room=ABCD（或 ?join=ABCD）打开即自动连接并加入房间
  const INVITE_CODE = (function () {
    try {
      const q = new URLSearchParams(location.search);
      return (q.get('room') || q.get('join') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    } catch (e) { return ''; }
  })();
  let pendingJoin = INVITE_CODE;
  let inviteAuto = '';   // 邀请链接来的房间码：满员/进行中时自动转观战

  function inviteUrl() {
    return location.origin + location.pathname + '?room=' + roomCode;
  }

  // 非 HTTPS 页面没有 navigator.clipboard，退回到 textarea + execCommand，再不行弹窗让用户手动复制
  function copyText(text, done) {
    const legacy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) done(); else window.prompt('复制邀请链接：', text);
      } catch (e) { window.prompt('复制邀请链接：', text); }
    };
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, legacy);
    } else legacy();
  }

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const r2 = (v) => Math.round(v * 100) / 100;

  function toast(msg, kind) {
    if (App.internal && App.internal.toast) App.internal.toast(msg, kind);
    else console.log('[net] ' + msg);
  }

  // ============================================================ 服务器地址
  function candidateUrl() {
    const box = $('netServer');
    const raw = box ? box.value.trim() : '';
    if (raw) {
      let u = raw;
      if (!/^wss?:\/\//.test(u)) u = (location.protocol === 'https:' ? 'wss://' : 'ws://') + u;
      if (!/\/ws(\?|$)/.test(u)) u = u.replace(/\/+$/, '') + '/ws';
      return u;
    }
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    }
    return 'ws://127.0.0.1:8931/ws';
  }

  function setStatus(text, cls) {
    const el = $('netStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'net-status' + (cls ? ' ' + cls : '');
  }

  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) { updateUi(); return; }
    if (ws) {
      // 旧连接已进入 CLOSING/CLOSED：先解绑处理器再关闭，避免旧 onclose 覆盖新连接状态
      const old = ws;
      old.onopen = null; old.onmessage = null; old.onclose = null; old.onerror = null;
      try { old.close(); } catch (e) { /* 忽略 */ }
      ws = null;
    }
    netUrl = candidateUrl();
    setStatus('连接中…', 'wait');
    let sock;
    try { sock = new WebSocket(netUrl); } catch (e) { setStatus('地址无效', 'bad'); return; }
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      connected = true; everConnected = true;
      myName = ($('netName').value || '').trim().slice(0, 12);
      send({ t: 'hello', name: myName, token: TOKEN });
      setStatus('已连接', 'good');
      updateUi();
      if (wantReconnect && reconnectTries > 0) {
        const code = reconnectCode || roomCode;
        if (code) send({ t: 'join', code, token: TOKEN });
      } else if (pendingJoin) {
        inviteAuto = pendingJoin;
        joinRoom(pendingJoin);
        pendingJoin = '';
      }
    };
    sock.onmessage = (e) => {
      if (ws !== sock) return;
      let msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      onMessage(msg);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      connected = false;
      if (inputTimer) { clearInterval(inputTimer); inputTimer = 0; }
      // 对局中断线：先不退局，尝试凭 token 回到原座位
      if (battle && !leavingNow) {
        reconnectCode = roomCode;
        setStatus('断线，正在重连…', 'wait');
        tryReconnect();
        return;
      }
      if (battle) {
        const b = battle; battle = null;
        if (b.interpTimer) { clearInterval(b.interpTimer); b.interpTimer = 0; }
        try { App.internal.endBattle(); } catch (err) {}
        toast('与服务器断开连接，对局已结束', 'err');
      }
      setStatus(everConnected ? '连接已断开' : '连不上服务器', 'bad');
      updateUi();
    };
    sock.onerror = () => { if (ws !== sock) return; setStatus('连接出错', 'bad'); };
  }

  function disconnect() {
    leavingNow = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = 0; }
    wantReconnect = false; reconnectTries = 0; reconnectCode = '';
    const old = ws;
    ws = null;
    if (old) {
      old.onopen = null; old.onmessage = null; old.onclose = null; old.onerror = null;
      try { old.close(); } catch (e) { /* 忽略 */ }
    }
    connected = false; room = null; roomCode = '';
    if (inputTimer) { clearInterval(inputTimer); inputTimer = 0; }
    if (battle) {
      const b = battle; battle = null;
      if (b.interpTimer) { clearInterval(b.interpTimer); b.interpTimer = 0; }
      try { App.internal.endBattle(); } catch (e) { /* 忽略 */ }
    }
    setStatus('未连接', '');
    updateUi();
  }

  // 对局中断线：退避重连（最多 6 次），失败才真正结束对局
  function tryReconnect() {
    if (reconnectTries >= 6) {
      wantReconnect = false;
      const b = battle; battle = null;
      if (b && b.interpTimer) { clearInterval(b.interpTimer); b.interpTimer = 0; }
      try { App.internal.endBattle(); } catch (e) {}
      toast('重连失败，对局已结束', 'err');
      setStatus('连接已断开', 'bad');
      updateUi();
      return;
    }
    reconnectTries++;
    updateHint();
    // 退避上限：700ms × 次数会长到 4.2 秒，玩家体感是“卡住不动”，封顶 3 秒
    const delay = Math.min(700 * reconnectTries, 3000);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0;
      // 已经离开对战（点返回/结算后回大厅）就不要再偷偷连回去
      if (leavingNow) return;
      if (battle || reconnectCode) { wantReconnect = true; connect(); }
    }, delay);
  }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }

  // ============================================================ 大厅/房间面板
  function renderRooms() {
    const host = $('netRooms');
    if (!host) return;
    if (!roomList.length) {
      host.innerHTML = '<div class="net-empty">还没有公开房间。创建一个，或者输入房间码加入。</div>';
      return;
    }
    host.innerHTML = roomList.map((r) => (
      '<button class="net-room" data-code="' + escapeHtml(r.code) + '">' +
      '<b>' + escapeHtml(r.code) + '</b><span>' + escapeHtml(modeLabel(r.mode)) + ' · ' + escapeHtml(r.tankCount) + ' 辆</span>' +
      '<em>' + escapeHtml(r.players) + ' 人 · 房主 ' + escapeHtml(r.host || '—') + '</em></button>'
    )).join('');
  }

  const modeLabel = (mode) => (mode === 'arena' ? '限时混战' : mode === 'score' ? '♾ 无限积分' : '淘汰赛');

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function playerRow(p, you, host) {
    const cls = 'net-player' + (you ? ' you' : '') + (p.spec ? ' spec' : '');
    return '<div class="' + cls + '"><span class="dot ' + (p.ready ? 'ok' : '') + '"></span>' +
      '<b>' + escapeHtml(p.name) + '</b>' + (host ? '<em>房主</em>' : '') + (you ? '<em>你</em>' : '') +
      '<span class="tag">' + (p.spec ? '👀 观战' : host ? '无需准备' : (p.ready ? '已准备' : '未准备')) + '</span></div>';
  }

  function renderAiPicker(room) {
    const box = $('netAi');
    if (!box) return;
    const chosen = (room.settings.ai || []).slice();
    if (room.youAreHost && room.phase !== 'playing') {
      const all = !chosen.length;
      box.innerHTML = '<div class="net-ai-title">电脑玩家策略<span>' + (all ? '不勾选 = 全部随机' : '已选 ' + chosen.length + ' 种') + '</span></div>' +
        '<div class="net-ai-list">' + aiList.map((a) =>
          '<label class="net-ai-item"><input type="checkbox" value="' + escapeHtml(a.id) + '"' + (all || chosen.indexOf(a.id) >= 0 ? ' checked' : '') + '>' +
          '<span>' + escapeHtml(a.name) + '</span><em>' + escapeHtml(a.author || 'AI') + '</em></label>').join('') + '</div>';
      box.querySelectorAll('input').forEach((cb) => cb.addEventListener('change', () => {
        if (!roomCode) return;
        const ids = Array.prototype.map.call(box.querySelectorAll('input:checked'), (x) => x.value);
        send({ t: 'ai', ids });
      }));
    } else {
      const names = aiList.filter((a) => chosen.indexOf(a.id) >= 0).map((a) => a.name);
      box.innerHTML = names.length
        ? '<div class="net-ai-title">电脑玩家策略</div><div class="net-ai-names">' + escapeHtml(names.join('、')) + '</div>'
        : '';
    }
  }

  function renderRoomSettings(room) {
    const box = $('netRoomSettings');
    if (!box) return;
    const editable = room.youAreHost && room.phase !== 'playing' && connected;
    box.classList.toggle('hidden', !editable);
    if (!editable) return;
    box.querySelectorAll('[data-mode]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.mode === room.settings.mode);
      btn.onclick = () => {
        if (!roomCode || room.settings.mode === btn.dataset.mode) return;
        send({ t: 'settings', settings: { mode: btn.dataset.mode } });
      };
    });
    const cap = $('netScoreCap');
    if (cap && document.activeElement !== cap) cap.value = room.settings.scoreCap || 0;
    if (cap && !cap.__bound) {
      cap.__bound = true;
      cap.addEventListener('change', () => {
        const v = Math.max(0, Math.min(999, Math.round(Number(cap.value) || 0)));
        cap.value = v;
        if (roomCode) send({ t: 'settings', settings: { scoreCap: v } });
      });
    }
    box.classList.toggle('score-mode', room.settings.mode === 'score');

    // 数值/下拉项：显示时回填，change 时发给服务器（服务器负责最终夹取）
    const s = room.settings;
    const setVal = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = v; };
    setVal('netTankCount', s.tankCount);
    setVal('netMapSize', s.mapSize);
    setVal('netLavaSpeed', String(s.lavaSpeed));
    setVal('netDuration', s.duration);
    setVal('netRounds', s.rounds);
    setVal('netRoundTime', s.roundTime);
    const dBox = $('netDurationBox'), rBox = $('netRoundBox');
    if (dBox) dBox.classList.toggle('hidden', s.mode !== 'arena');
    if (rBox) rBox.classList.toggle('hidden', s.mode !== 'survival');
    const numFields = [
      ['netTankCount', 'tankCount', Number, 2, 300],
      ['netDuration', 'duration', Number, 30, 1800],
      ['netRounds', 'rounds', Number, 1, 20],
      ['netRoundTime', 'roundTime', Number, 15, 600],
      ['netLavaSpeed', 'lavaSpeed', Number, 0.5, 3],
    ];
    numFields.forEach(([id, key, cast, lo, hi]) => {
      const el = $(id);
      if (!el || el.__bound) return;
      el.__bound = true;
      el.addEventListener('change', () => {
        let v = cast(el.value);
        if (!isFinite(v)) return;
        v = clamp(v, lo, hi);
        if (key === 'rounds' || key === 'tankCount') v = Math.round(v);
        el.value = v;
        if (roomCode) send({ t: 'settings', settings: { [key]: v } });
      });
    });
    const mapSel = $('netMapSize');
    if (mapSel && !mapSel.__bound) {
      mapSel.__bound = true;
      mapSel.addEventListener('change', () => {
        if (roomCode) send({ t: 'settings', settings: { mapSize: mapSel.value } });
      });
    }
    [['netItems', 'items'], ['netLava', 'lava']].forEach(([id, key]) => {
      const el = $(id);
      if (!el) return;
      el.checked = !!s[key];
      if (el.__bound) return;
      el.__bound = true;
      el.addEventListener('change', () => {
        if (roomCode) send({ t: 'settings', settings: { [key]: el.checked } });
      });
    });
  }

  function renderRoom() {
    const panel = $('netRoom');
    const lobby = $('netLobby');
    if (!panel) return;
    const inRoom = !!(room && roomCode && connected);
    panel.classList.toggle('hidden', !inRoom);
    if (lobby) lobby.classList.toggle('hidden', inRoom);
    if (!inRoom) return;
    $('netRoomCode').textContent = room.code;
    const linkEl = $('netLink');
    if (linkEl) linkEl.textContent = inviteUrl();
    $('netPlayers').innerHTML = room.players.length
      ? room.players.map((p) => playerRow(p, p.id === myId, p.id === room.hostId)).join('')
      : '<div class="net-empty">等待玩家加入…</div>';
    renderAiPicker(room);
    renderRoomSettings(room);
    $('netRoomMeta').textContent = modeLabel(room.settings.mode) +
      ' · ' + room.settings.tankCount + ' 辆（真人最多 ' + room.maxPlayers + '）' +
      (room.settings.mode === 'arena'
        ? ' · ' + room.settings.duration + ' 秒'
        : room.settings.mode === 'score'
          ? (room.settings.scoreCap > 0 ? ' · 目标 ' + room.settings.scoreCap + ' 分' : ' · 不限分，一直打') + ' · 独存 5 秒结束一局'
          : ' · ' + room.settings.rounds + ' 回合×' + room.settings.roundTime + ' 秒') +
      (room.settings.lava ? ' · 熔岩 ' + room.settings.lavaSpeed + '×' : ' · 熔岩关闭') +
      (room.phase === 'playing' ? ' · 对局中' : room.phase === 'ended' ? ' · 上一局已结束' : '');
    const me = room.players.find((p) => p.id === myId);
    const waiting = room.players.filter((p) => !p.spec && p.id !== room.hostId && !p.ready);
    const readyBtn = $('netReady');
    if (readyBtn) {
      readyBtn.classList.toggle('hidden', room.youAreHost || room.youAreSpectator);
      readyBtn.textContent = me && me.ready ? '✓ 已准备' : '准备';
      readyBtn.classList.toggle('accent', !(me && me.ready));
    }
    const startBtn = $('netStart');
    if (startBtn) {
      startBtn.classList.toggle('hidden', !room.youAreHost);
      startBtn.textContent = (room.phase === 'ended' ? '再来一局' : '开始对局') + (waiting.length ? '（' + waiting.length + ' 人未准备）' : '');
      startBtn.disabled = waiting.length > 0;
      startBtn.title = waiting.length ? '等这些玩家点准备：' + waiting.map((p) => p.name).join('、') : '';
    }
    const tip = $('netRoomTip');
    if (tip) {
      tip.textContent = room.youAreHost
        ? (waiting.length
          ? '还有 ' + waiting.length + ' 人没准备：' + waiting.map((p) => p.name).join('、') + '。他们点“准备”后就能开始。'
          : '你是房主：其他人准备好了，点“开始对局”。空位由内置策略 AI 补齐；对局中掉线的玩家也会被 AI 接管。')
        : '等待房主开始。对局开始后不再接受新玩家中途加入，房间里的其他人下一局才能进来。';
    }
  }

  function updateUi() {
    const badge = $('netBadge');
    if (badge) {
      badge.textContent = connected ? (roomCode ? '房间 ' + roomCode : '已连接') : (everConnected ? '已断开' : '未连接');
      badge.className = 'net-badge ' + (connected ? 'good' : '');
    }
    const btn = $('netConnect');
    if (btn) btn.textContent = connected ? '断开' : '连接';
    for (const id of ['netCreate', 'netJoin', 'netRefresh']) {
      const el = $(id);
      if (el) el.disabled = !connected;
    }
    renderRooms();
    renderRoom();
  }

  // ============================================================ 服务器消息
  function onMessage(msg) {
    switch (msg.t) {
      case 'welcome':
        myId = msg.id;
        if (msg.name) myName = msg.name;
        if (!roomCode && msg.rooms) roomList = msg.rooms;
        if (msg.ais) aiList = msg.ais;
        updateUi();
        if (pendingJoin && !roomCode) { const code = pendingJoin; pendingJoin = ''; joinRoom(code); }
        break;
      case 'rooms':
        roomList = msg.rooms || [];
        renderRooms();
        break;
      case 'room':
        room = msg.room;
        roomCode = room.code;
        updateUi();
        break;
      case 'chat':
        onChat(msg);
        break;
      case 'left':
        room = null; roomCode = '';
        updateUi();
        openModal();
        break;
      case 'err': {
        const text = msg.msg || '服务器拒绝了操作';
        // 邀请链接进满员/进行中的房间：自动转成观战，别把人挡在门外
        if (inviteAuto && /满|已经在打/.test(text)) {
          const code = inviteAuto;
          inviteAuto = '';
          send({ t: 'join', code, spectator: true, token: TOKEN });
          toast('房间正在对战，以观战身份进入', 'warn');
          break;
        }
        inviteAuto = '';
        if (pendingJoin) pendingJoin = '';
        if (msg.fatal) {          // 服务器把房间关了 / 同账号在别处登录：必须退出，且不能再自动重连
          reconnectTries = 0; wantReconnect = false; reconnectCode = '';
          if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = 0; }
          const b = battle; battle = null;
          if (b && b.interpTimer) { clearInterval(b.interpTimer); b.interpTimer = 0; }
          try { App.internal.endBattle(); } catch (e) {}
          try { App.internal.switchView('lobby'); } catch (e) {}
          room = null; roomCode = '';
          updateUi();
        }
        toast(text, 'err');
        break;
      }
      case 'pong':
        if (pingSentAt) rtt = Math.round(performance.now() - pingSentAt);
        updateHint();
        break;
      case 'start':
        startInfo = msg;
        break;
      case 'map':
        if (startInfo) { const s = startInfo; startInfo = null; beginBattle(s, msg.map); }
        else if (battle) { battle.state.map = normalizeMap(msg.map); }
        break;
      case 'snap':
        if (battle) onSnap(battle, msg);
        break;
      case 'stats':
        if (battle) applyStats(battle, msg);
        break;
      case 'over':
        if (battle) onOver(battle, msg);
        break;
      default:
        break;
    }
  }

  // ============================================================ 状态镜像
  function normalizeMap(m) {
    return {
      cols: m.cols, rows: m.rows, cellSize: m.cellSize, width: m.width, height: m.height,
      open: !!m.open, walls: (m.walls || []).map((w) => ({ x: w[0], y: w[1], w: w[2], h: w[3] })),
      v: [], h: [],
    };
  }

  function makeTankDef(t) {
    return {
      id: t.id, name: t.name, author: t.author, color: t.color, human: !!t.human,
      x: 0, y: 0, angle: 0, vx: 0, vy: 0, move: 0,
      hp: 3, maxHp: 3, alive: true, cooldown: 0, idle: 0, burn: 0, protect: 0, flash: 0, respawn: 0,
      kills: 0, deaths: 0, selfKills: 0, wins: 0, damageDealt: 0, items: 0, shots: 0, hits: 0,
      effects: {}, disabled: false, disabledReason: '',
    };
  }

  function makeStubBrain(t, you) {
    return {
      name: t.name, status: you ? '真人' : 'AI', error: '', errors: 0, timeouts: 0,
      lastAction: null, lastDebug: [], lastLogs: [], dead: false, readyPromise: Promise.resolve(),
      think() { return null; }, newRound() {}, dispose() { this.dead = true; },
    };
  }

  function beginBattle(startMsg, mapMsg) {
    const hooks = App.internal;
    if (!hooks) return;
    const cfg = startMsg.config;
    const spectator = !startMsg.you || !startMsg.you.tankId;
    leavingNow = false;
    wantReconnect = false;
    reconnectTries = 0;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = 0; }
    inviteAuto = '';
    if (battle) {
      if (battle.interpTimer) { clearInterval(battle.interpTimer); battle.interpTimer = 0; }
      try { hooks.endBattle(); } catch (e) {}
    }
    const tanks = (startMsg.tanks || []).map(makeTankDef);
    const state = {
      tick: 0, time: 0, dt: 1 / 30, round: 1, roundTime: cfg.roundTime, phase: 'playing',
      mode: cfg.mode, config: {
        mode: cfg.mode, mapSize: cfg.mapSize, seed: cfg.seed, rounds: cfg.rounds, roundTime: cfg.roundTime,
        duration: cfg.duration, items: cfg.items, lava: cfg.lava, lavaSpeed: cfg.lavaSpeed, cols: cfg.cols, rows: cfg.rows,
        scoreCap: cfg.scoreCap || 0, winBonus: cfg.winBonus != null ? cfg.winBonus : 3, soloHold: cfg.soloHold || 5,
      },
      map: mapMsg ? normalizeMap(mapMsg) : null,
      zone: null, sudden: null, solo: null, tanks, byId: {}, bullets: [], items: [], beams: [], events: [],
      result: null,
    };
    for (const t of tanks) state.byId[t.id] = t;
    const myTankId = spectator ? 0 : startMsg.you.tankId;
    const brains = tanks.map((t) => makeStubBrain(t, t.id === myTankId));
    const b = {
      state, brains, running: true, paused: false, speed: 1, selectedId: 0, showDebug: false,
      showEffects: false, feed: [], selDebug: [], selLogs: [], humanId: myTankId, env: {},
      net: true, spectate: spectator, snaps: [], statRows: null,
    };
    battle = b;
    App.battle = b;
    hooks.switchView('battle');
    if (spectator) {
      try { App.internal.renderer.setSelf(null); } catch (e) {}
      $('battleView').classList.remove('human-mode');
      const hint = $('humanHint');
      if (hint) {
        hint.classList.remove('hidden');
        hint.textContent = '👀 观战中 · 聊天请打开房间面板（🌐 联机对战）';
      }
    } else {
      try { App.internal.renderer.setSelf(b.humanId); App.internal.renderer.pingSelf(); } catch (e) {}
      $('battleView').classList.add('human-mode');
      const hint = $('humanHint');
      if (hint) { hint.classList.remove('hidden'); hint.textContent = '🌐 联机 · 🖱 移动：朝光标 · 左键：开火 · 空格：标记我'; }
    }
    const pb = $('btnPause');
    if (pb) { pb.disabled = true; pb.textContent = '🌐 联机中'; }
    const speedSeg = $('segSpeed');
    if (speedSeg) speedSeg.classList.add('net-locked');
    if (App.hudTimer) clearInterval(App.hudTimer);
    App.hudTimer = setInterval(() => { try { hooks.updateHud(); } catch (e) {} }, 200);
    // 首帧的 HUD
    try { hooks.updateBattleInfo(); hooks.renderStandings(); hooks.renderFeed(); hooks.renderInspector(); } catch (e) {}
    // 输入上报（观战者不上报）
    if (inputTimer) clearInterval(inputTimer);
    if (!spectator) inputTimer = setInterval(sendInput, Math.round(1000 / INPUT_HZ));
    // 标签页在后台时 rAF 会被节流/暂停，镜像位置不能只靠渲染帧推进：
    // 用 30Hz 定时器做插值，保证 HUD/状态始终是“现在”的
    if (b.interpTimer) clearInterval(b.interpTimer);
    b.interpTimer = setInterval(() => { if (battle === b && b.snaps.length) interpolate(b, performance.now()); }, 33);
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        if (!connected) return;
        pingSentAt = performance.now();
        send({ t: 'ping', n: Date.now() });
      }, PING_EVERY_MS);
    }
    bindBattleInput(b);
    aim = { x: NaN, y: NaN, fire: false, throttle: null };
    closeModal();
  }

  function updateHint() {
    const hint = $('humanHint');
    if (!hint || !battle) return;
    hint.textContent = '🌐 联机' + (rtt ? ' · 延迟 ' + rtt + 'ms' : '') + ' · 🖱 移动：朝光标 · 左键：开火 · 空格：标记我';
  }

  function applyStats(b, msg) {
    b.statRows = Array.isArray(msg.rows) ? msg.rows : [];
    for (const row of b.statRows) {
      if (!Array.isArray(row)) continue;
      const t = b.tanksById && b.tanksById[row[0]] || b.state.byId[row[0]];
      if (!t) continue;
      t.kills = row[1]; t.deaths = row[2]; t.wins = row[3]; t.damageDealt = row[4];
      t.shots = row[5]; t.hits = row[6]; t.items = row[7]; t.selfKills = row[8];
      if (Array.isArray(row[9])) {
        const ef = {};
        for (const pair of row[9]) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && Number.isFinite(pair[1])) ef[pair[0]] = pair[1];
        }
        t.effects = ef;
      } else {
        t.effects = {};
      }
    }
  }

  function tankRowMap(rows) {
    const m = new Map();
    for (const r of Array.isArray(rows) ? rows : []) if (Array.isArray(r)) m.set(r[0], r);
    return m;
  }
  function bulletRowMap(rows) {
    const m = new Map();
    for (const r of Array.isArray(rows) ? rows : []) if (Array.isArray(r)) m.set(r[0], r);
    return m;
  }

  function onSnap(b, s) {
    b.snaps.push({ rx: performance.now(), d: s, tanks: tankRowMap(s.tanks), bullets: bulletRowMap(s.bullets) });
    if (b.snaps.length > 8) b.snaps.shift();
    const st = b.state;
    st.tick = s.tick; st.round = s.round; st.roundTime = s.roundTime; st.phase = s.phase;
    st.time = s.time;
    // 倒计时类的显示值以“本快照的原始值”为基准，由 interpolate 按 age 重建；
    // 存一份原始基准，避免对已扣减的镜像重复扣（表现就是倒计时随刷新频率加速）
    // zone[2] 为 null 只代表“本 tick 没有下一圈倒计时”：必须区分“playing 且已收完”
    // 与“roundEnd/ended”（服务端 zoneNextIn 在非 playing 也返回 null）。
    // 否则回合结束的 2.5 秒里客户端会把熔岩铺满整张图。
    const zoneDone = s.zone && s.zone[2] == null && s.phase === 'playing';
    st.zone = s.zone ? (zoneDone
      ? { level: s.zone[1], maxLevel: s.zone[1], startAt: 0, interval: 0, timer: 0, done: true }
      : { level: s.zone[0], maxLevel: s.zone[1], startAt: 0, interval: s.zone[2] || 0, timer: 0, done: false }) : null;
    st.sudden = s.sudden ? { left: s.sudden[0], nextDrain: s.sudden[1], drainEvery: 5 } : null;
    st.solo = s.solo == null ? null : s.solo;
    // 先重建道具/激光镜像，再从“新”镜像取基准。
    // 旧实现先取基准再替换数组，基准里装的是上一帧的 items/beams，倒计时会整体错一格
    // （道具消失时还能残留一个不存在的倒计时）。
    const bulletSpeed = (App.internal && App.internal.engine && App.internal.engine.PHYS && App.internal.engine.PHYS.bulletSpeed) || 120;
    st.bullets = (Array.isArray(s.bullets) ? s.bullets : []).filter(Array.isArray).map((r) => {
      const angle = Number.isFinite(r[4]) ? r[4] : 0;
      const kind = r[5] === 2 ? 'missile' : r[5] === 1 ? 'big' : 'bullet';
      const speed = kind === 'missile' ? 80 : bulletSpeed;
      return {
        id: r[0], owner: r[1],
        x: Number.isFinite(r[2]) ? r[2] : 0, y: Number.isFinite(r[3]) ? r[3] : 0, angle,
        vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        kind, big: r[5] === 1, ghost: !!r[6],
      };
    });
    st.items = (Array.isArray(s.items) ? s.items : []).filter(Array.isArray).map((r) => ({ type: r[0], x: r[1], y: r[2], id: r[3], ttl: r[4] }));
    st.beams = (Array.isArray(s.beams) ? s.beams : []).filter(Array.isArray).map((r) => ({
      owner: r[0], ttl: r[1], maxTtl: 0.3,
      points: (Array.isArray(r[2]) ? r[2] : []).filter(Array.isArray).map((p) => ({ x: p[0], y: p[1] })),
    }));
    st._countersBase = {
      rx: performance.now(),
      suddenLeft: st.sudden ? s.sudden[0] : null,
      items: st.items.map((it) => ({ id: it.id, ttl: it.ttl })),
      beams: st.beams.map((bm, i) => ({ i, ttl: bm.ttl })),
    };
    // 离散状态（位置由 beforeDraw 插值）
    for (const row of Array.isArray(s.tanks) ? s.tanks : []) {
      if (!Array.isArray(row)) continue;
      const t = st.byId[row[0]];
      if (!t) continue;
      t.hp = row[4];
      t.alive = !!(row[5] & 1);
      t.cooldown = row[6]; t.idle = row[7]; t.burn = row[8]; t.protect = row[9]; t.flash = row[10]; t.move = row[11];
      t.respawn = Number.isFinite(row[12]) ? row[12] : 0;
      // 快照只带四个标志位：合并进 applyStats 下发的完整效果表，不能整体覆盖（否则 spread/big/laser 等会闪没）
      const ef = t.effects && typeof t.effects === 'object' ? t.effects : {};
      const flagBits = { shield: 2, cloak: 4, rapid: 8, speed: 16 };
      for (const k in flagBits) {
        if (row[5] & flagBits[k]) { if (!(ef[k] > 0)) ef[k] = 1; }
        else delete ef[k];
      }
      t.effects = ef;
    }
    st.events = Array.isArray(s.ev) ? s.ev : [];
    if (st.events.length) {
      for (const ev of st.events) {
        if (ev.type === 'netLeave') toast((ev.name || '玩家') + ' 掉线了，' + (ev.bot || 'AI') + ' 接管了它的坦克', 'warn');
      }
      try { App.internal.renderer.handleEvents(st.events); } catch (e) {}
      try { App.internal.processEvents(st.events); } catch (e) { console.error('[net] processEvents', e); }
    }
  }

  // 两帧快照之间做插值：位置/朝向线性插，离散字段取较新的一帧
  function interpolate(b, now) {
    const snaps = b.snaps;
    if (!snaps.length) return;
    const st = b.state;
    const target = now - interpDelay();
    let a = snaps[0], c = snaps[snaps.length - 1];
    for (let i = snaps.length - 1; i > 0; i--) {
      if (snaps[i - 1].rx <= target) { a = snaps[i - 1]; c = snaps[i]; break; }
    }
    const span = c.rx - a.rx;
    const alpha = span > 0 ? clamp((target - a.rx) / span, 0, 1) : 1;
    const next = c.d;
    st.time = a.d.time + (next.time - a.d.time) * alpha;
    st.roundTime = a.d.roundTime + (next.roundTime - a.d.roundTime) * alpha;
    st.tick = Math.round(a.d.tick + (next.tick - a.d.tick) * alpha);
    // 坦克
    for (const t of st.tanks) {
      const r1 = a.tanks.get(t.id) || c.tanks.get(t.id);
      const r2 = c.tanks.get(t.id) || r1;
      if (!r1 || !r2) continue;
      const px = t.x, py = t.y;
      t.x = r1[1] + (r2[1] - r1[1]) * alpha;
      t.y = r1[2] + (r2[2] - r1[2]) * alpha;
      let da = r2[3] - r1[3];
      da = ((da + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
      t.angle = r1[3] + da * alpha;
      // 渲染器用 vx/vy 判断履带动画；用两帧位移近似
      if (b.lastFrameAt && now > b.lastFrameAt) {
        const k = 1000 / (now - b.lastFrameAt);
        t.vx = (t.x - px) * k; t.vy = (t.y - py) * k;
      }
      t.flash = r2[10]; t.move = r2[11];
    }
    // 子弹
    for (const bu of st.bullets) {
      const r1 = a.bullets.get(bu.id), r2b = c.bullets.get(bu.id);
      if (r1 && r2b) {
        bu.x = r1[2] + (r2b[2] - r1[2]) * alpha;
        bu.y = r1[3] + (r2b[3] - r1[3]) * alpha;
      }
    }
    // 时间类倒计时：以最新快照里的原始值为基准、按“距快照的秒数”重建显示值。
    // 不能在镜像上累减——插值定时器(30Hz)和绘制帧都会调用这里，重复扣会让倒计时随帧率加速。
    const age = (now - snaps[snaps.length - 1].rx) / 1000;
    const base = st._countersBase;
    if (st.sudden && base && base.suddenLeft != null) st.sudden.left = Math.max(0, base.suddenLeft - age);
    if (base) {
      for (const it of st.items) {
        const b0 = base.items.find((x) => x.id === it.id);
        if (b0) it.ttl = Math.max(0, b0.ttl - age);
      }
      for (let i = 0; i < st.beams.length && i < base.beams.length; i++) {
        st.beams[i].ttl = Math.max(0, base.beams[i].ttl - age);
      }
    }
    // 本地玩家预测：画面延迟 107ms，但自己的坦克要立刻响应
    if (b.humanId) {
      const lt = st.byId[b.humanId];
      if (lt) b.predTarget = { x: lt.x, y: lt.y, angle: lt.angle };
    }
    predictLocal(b, now);
    b.lastFrameAt = now;
  }

  // 用鼠标目标点按引擎物理步进本地坦克，再用快照纠偏（误差越大拉得越快，超过 80px 直接归位）
  function predictLocal(b, now) {
    if (!b.humanId || b.spectate) return;
    const P = App.internal && App.internal.engine && App.internal.engine.PHYS;
    const st = b.state;
    const t = st.byId[b.humanId];
    if (!P || !t) { b.pred = null; return; }
    if (!t.alive) { b.pred = null; return; }
    if (!b.pred) { b.pred = { x: t.x, y: t.y, angle: t.angle }; b.predAt = now; }
    let dt = (now - (b.predAt || now)) / 1000;
    b.predAt = now;
    if (!(dt > 0)) return;
    if (dt > 0.12) dt = 0.12;
    const px = b.pred.x, py = b.pred.y;
    if (isFinite(aim.x) && isFinite(aim.y)) {
      const dx = aim.x - b.pred.x, dy = aim.y - b.pred.y;
      const dist = Math.hypot(dx, dy);
      let d = Math.atan2(dy, dx) - b.pred.angle;
      d = ((d + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
      const dAngle = clamp(d, -P.turnSpeed * dt, P.turnSpeed * dt);
      b.pred.angle += dAngle;
      // 角度差大时先原地转（和 humanAction 一致）
      const thr = typeof aim.throttle === 'number' && isFinite(aim.throttle) ? aim.throttle : (dist > 12 ? 1 : 0);
      const move = thr <= 0.02 ? 0 : Math.min(1, thr) * (Math.abs(d) > 1.15 ? 0.35 : 1);
      if (move) {
        b.pred.x += Math.cos(b.pred.angle) * P.tankSpeed * move * dt;
        b.pred.y += Math.sin(b.pred.angle) * P.tankSpeed * move * dt;
      }
    }
    if (b.predTarget) {
      const ex = b.predTarget.x - b.pred.x, ey = b.predTarget.y - b.pred.y;
      const err = Math.hypot(ex, ey);
      if (err > 80) { b.pred.x = b.predTarget.x; b.pred.y = b.predTarget.y; b.pred.angle = b.predTarget.angle; }
      else if (err > 1) { const k = Math.min(0.35, dt * 3); b.pred.x += ex * k; b.pred.y += ey * k; }
    }
    t.x = b.pred.x; t.y = b.pred.y; t.angle = b.pred.angle;
    t.vx = dt > 0 ? (t.x - px) / dt : 0; t.vy = dt > 0 ? (t.y - py) / dt : 0;
    t.move = 1;
  }

  // ============================================================ 房间聊天
  function escHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  function renderChat() {
    const host = $('netChatLog');
    if (!host) return;
    host.innerHTML = chatLines.length
      ? chatLines.slice(-30).map((m) => `<div class="net-chat-line"><b>${escHtml(m.from)}</b>${escHtml(m.text)}</div>`).join('')
      : '<div class="net-empty">还没有人说话，打个招呼吧</div>';
    host.scrollTop = host.scrollHeight;
  }

  function pushChat(from, text) {
    chatLines.push({ from, text });
    while (chatLines.length > 60) chatLines.shift();
    renderChat();
  }

  function onChat(msg) {
    const from = msg.from || '玩家', text = String(msg.text || '').slice(0, 120);
    if (!text) return;
    pushChat(from, text);
    if (battle) toast(`💬 ${from}：${text}`);
  }

  function sendChat(text) {
    const s = String(text || '').trim().slice(0, 120);
    if (!s || !roomCode) return;
    send({ t: 'chat', text: s });
  }

  function bindChat() {
    const input = $('netChatInput'), btn = $('netChatSend');
    if (input && !input.__chatBound) {
      input.__chatBound = true;
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); sendChat(input.value); input.value = ''; }
      });
    }
    if (btn && !btn.__chatBound) { btn.__chatBound = true; btn.addEventListener('click', () => { sendChat(input && input.value); if (input) input.value = ''; }); }
    document.querySelectorAll('.net-quick').forEach((el) => {
      if (el.__chatBound) return;
      el.__chatBound = true;
      el.addEventListener('click', () => sendChat(el.dataset.text || el.textContent));
    });
  }

  // ============================================================ 结算
  function onOver(b, msg) {
    if (b.interpTimer) { clearInterval(b.interpTimer); b.interpTimer = 0; }
    b.state.phase = 'ended';
    b.running = false;
    const r = msg.result || {};
    b.state.result = {
      reason: r.reason || 'time',
      time: r.time || b.state.time,
      standings: r.standings || [],
      winnerId: r.standings && r.standings[0] ? r.standings[0].id : null,
    };
    if (r.env) b.env = r.env;
    try { App.internal.showResult(); } catch (e) { console.error('[net] showResult', e); }
    const pb = $('btnPause');
    if (pb) { pb.disabled = false; pb.textContent = '⏸ 暂停'; }
    const speedSeg = $('segSpeed');
    if (speedSeg) speedSeg.classList.remove('net-locked');
    if (inputTimer) { clearInterval(inputTimer); inputTimer = 0; }
    const hint = $('humanHint');
    if (hint) hint.textContent = '🏁 对局结束 · 由房主在房间里点“再来一局”';
  }

  // ============================================================ 输入
  function bindBattleInput(b) {
    const canvas = $('gameCanvas');
    if (!canvas || canvas.__netBound) return;
    canvas.__netBound = true;
    const toWorld = (clientX, clientY) => {
      const tr = App.internal.renderer.transform;
      if (!tr) return null;
      const rect = canvas.getBoundingClientRect();
      return {
        x: (clientX - rect.left - tr.ox) / tr.scale - tr.margin,
        y: (clientY - rect.top - tr.oy) / tr.scale - tr.margin,
      };
    };
    canvas.addEventListener('mousemove', (e) => {
      if (!battle) return;
      const p = toWorld(e.clientX, e.clientY);
      if (p) { aim.x = p.x; aim.y = p.y; aim.throttle = null; }
    });
    canvas.addEventListener('mouseenter', (e) => {
      if (!battle) return;
      const p = toWorld(e.clientX, e.clientY);
      if (p) { aim.x = p.x; aim.y = p.y; aim.throttle = null; }
    });
    canvas.addEventListener('mouseleave', () => { aim.x = NaN; aim.y = NaN; aim.fire = false; aim.throttle = null; });
    canvas.addEventListener('mousedown', (e) => {
      if (!battle || e.button !== 0) return;
      e.preventDefault();
      aim.fire = true;
      aim.throttle = null;
      sendInput();
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 0) return;
      aim.fire = false;
      if (battle) sendInput();
    });
    window.addEventListener('blur', () => { aim.fire = false; aim.x = NaN; aim.y = NaN; aim.throttle = null; });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function sendInput() {
    if (!battle || !connected || battle.spectate) return;
    const msg = { t: 'in', x: aim.x, y: aim.y, fire: aim.fire };
    if (typeof aim.throttle === 'number' && isFinite(aim.throttle)) msg.throttle = aim.throttle;
    send(msg);
  }

  // 手机摇杆用：直接给世界坐标 + 油门（throttle 0..1），不走鼠标那套
  function setWorldAim(x, y, fire, throttle) {
    aim.x = x; aim.y = y; aim.fire = !!fire;
    aim.throttle = (typeof throttle === 'number' && isFinite(throttle)) ? throttle : null;
    sendInput();
  }

  // ============================================================ 房间动作
  function createRoom() {
    if (!connected) { toast('先连接服务器', 'err'); return; }
    const s = App.settings;
    send({ t: 'create', settings: {
      mode: s.mode === 'arena' ? 'arena' : 'survival',
      mapSize: s.mapSize, tankCount: s.tankCount, items: s.items, lava: s.lava,
      lavaSpeed: s.lavaSpeed, rounds: s.rounds, roundTime: s.roundTime, duration: s.duration,
    } });
  }

  function joinRoom(code, spectator) {
    if (!connected) { toast('先连接服务器', 'err'); return; }
    const c = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{3,8}$/.test(c)) { toast('房间码是 4 位字母数字', 'err'); return; }
    send({ t: 'join', code: c, spectator: !!spectator, token: TOKEN });
  }

  function leaveRoom() {
    send({ t: 'leave' });
    room = null; roomCode = '';
    updateUi();
  }

  function leaveBattle() {
    leavingNow = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = 0; }
    wantReconnect = false; reconnectTries = 0;
    send({ t: 'leave' });
    if (inputTimer) { clearInterval(inputTimer); inputTimer = 0; }
    const b = battle;
    if (b && b.interpTimer) clearInterval(b.interpTimer);
    battle = null;
    try { App.internal.endBattle(); } catch (e) {}
    try { App.internal.switchView('lobby'); } catch (e) {}
    room = null; roomCode = '';
    updateUi();
    openModal();
  }

  function backToRoom() {
    leavingNow = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = 0; }
    wantReconnect = false; reconnectTries = 0;
    if (inputTimer) { clearInterval(inputTimer); inputTimer = 0; }
    if (battle && battle.interpTimer) clearInterval(battle.interpTimer);
    battle = null;
    try { App.internal.endBattle(); } catch (e) {}
    try { App.internal.switchView('lobby'); } catch (e) {}
    openModal();
    // 回到房间不是“离开”：连接和座位都保留，恢复自动重连开关
    leavingNow = false;
  }

  function again() {
    if (!room || !room.youAreHost) { toast('只有房主能开始下一局', 'err'); return false; }
    if (!connected) { toast('还没有连接服务器', 'err'); return false; }
    send({ t: 'start' });
    return true;
  }

  // ============================================================ 弹窗
  function openModal() {
    const m = $('netModal');
    if (!m) return;
    m.classList.remove('hidden');
    renderChat();
    if (!roomListTimer) {
      // 房间列表每 3 秒自动刷新一次（只在“还没进房间”时发，避免打扰）
      roomListTimer = setInterval(() => {
        if (connected && !roomCode && !$('netModal').classList.contains('hidden')) send({ t: 'rooms' });
      }, 3000);
    }
    updateUi();
  }
  function closeModal() {
    const m = $('netModal');
    if (m) m.classList.add('hidden');
    if (roomListTimer) { clearInterval(roomListTimer); roomListTimer = 0; }
  }

  // ============================================================ 初始化
  function init() {
    const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
    bind('netConnect', () => { if (connected) disconnect(); else connect(); });
    bindChat();
    bind('netCreate', createRoom);
    bind('netJoin', () => joinRoom($('netCode').value));
    bind('netWatch', () => joinRoom($('netCode').value, true));
    bind('netRefresh', () => send({ t: 'rooms' }));
    bind('netReady', () => { if (room) send({ t: 'ready', on: !(room.players.find((p) => p.id === myId) || {}).ready }); });
    bind('netStart', () => { if (room && room.youAreHost) { closeModal(); send({ t: 'start' }); } });
    bind('netLeave', leaveRoom);
    bind('netClose', () => { if (!roomCode) closeModal(); else toast('先离开房间再关闭面板', 'err'); });
    bind('netCopy', () => {
      if (!roomCode) return;
      const url = inviteUrl();
      copyText(url, () => toast('邀请链接已复制：' + url));
    });
    const rooms = $('netRooms');
    if (rooms) rooms.addEventListener('click', (e) => {
      const btn = e.target.closest ? e.target.closest('.net-room') : null;
      if (btn) joinRoom(btn.dataset.code);
    });
    const codeInput = $('netCode');
    if (codeInput) {
      codeInput.addEventListener('input', () => { codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4); });
      codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(codeInput.value); });
    }
    const nameInput = $('netName');
    if (nameInput) {
      try { nameInput.value = localStorage.getItem('pta.net.name') || ''; } catch (e) {}
      nameInput.addEventListener('change', () => { try { localStorage.setItem('pta.net.name', nameInput.value.slice(0, 12)); } catch (e) {} });
    }
    const serverInput = $('netServer');
    if (serverInput) {
      try { serverInput.value = localStorage.getItem('pta.net.server') || ''; } catch (e) {}
      serverInput.addEventListener('change', () => {
        try { localStorage.setItem('pta.net.server', serverInput.value.trim()); } catch (e) {}
        if (connected) { toast('地址已保存，断开重连后生效'); }
      });
    }
    updateUi();
    if (INVITE_CODE && !connected) { openModal(); setTimeout(connect, 250); }
  }
  window.TankNet = {
    init,
    openModal,
    isConnected: () => connected,
    beforeDraw: function () { if (battle && battle.snaps.length) interpolate(battle, performance.now()); },
    leaveBattle,
    backToRoom,
    again,
    setWorldAim,
    // 调试用：断开底层连接，验证自动重连（正常玩法不会调）
    _drop: function () { if (ws) { try { ws.close(); } catch (e) {} } },
    _state: function () { return { connected, roomCode, reconnecting: reconnectTries, battle: !!battle, tankId: battle && battle.humanId }; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();