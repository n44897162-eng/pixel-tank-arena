/**
 * app-battle.js —— 对战生命周期、人机输入、模拟循环、战报/排行榜/监视器 HUD 与渲染循环
 */
'use strict';

(function () {
  const App = (window.__TankApp = window.__PTA = window.__PTA || {});
  const { $, esc, toast, sleep, fmtTime, setText, setHtml, setStyle } = App.util;
  const { engine, renderer } = App.core;
  const {
    allStrategies, findStrategy, paletteColor, scoreOf, fmtScore,
    syncRosterLength, saveSettings,
  } = App.storage;

  // ============================================================ 对战控制
  function bindBattleControls() {
    $('btnBack').addEventListener('click', () => {
      if (App.battle && App.battle.net) { window.TankNet.leaveBattle(); return; }
      endBattle(); switchView('lobby');
    });
    // 排行榜点击用事件委托：行节点会被复用，不需要每次刷新都重新绑定
    $('standingsBody').addEventListener('click', (e) => {
      const tr = e.target.closest ? e.target.closest('tr[data-id]') : null;
      if (!tr || !App.battle) return;
      App.battle.selectedId = +tr.dataset.id;
      renderStandings();
    });
    // 键盘等价操作：行可 Tab 聚焦，回车/空格即选中（行已设 tabIndex=0）
    $('standingsBody').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest ? e.target.closest('tr[data-id]') : null;
      if (!tr || !App.battle) return;
      e.preventDefault();
      App.battle.selectedId = +tr.dataset.id;
      renderStandings();
    });
    $('btnPause').addEventListener('click', togglePause);
    $('btnNames').addEventListener('click', () => {
      App.settings.showNames = App.settings.showNames === false;
      saveSettings();
      App.lobby.applyShowNamesUI();
    });
    $('btnGiveUp').addEventListener('click', () => {
      const b = App.battle;
      if (b && b.net) { window.TankNet.leaveBattle(); return; }   // 联机：离开房间（这辆坦克交给 AI）
      if (b && !b.state.over) {
        engine.finish(b.state, 'manual');
        finishLocalBattle();       // 立即收尾 HUD 并弹出结算页，不等主循环下一拍
      }
    });
    $('segSpeed').addEventListener('click', (e) => {
      if (App.battle && App.battle.net) { toast('联机对战的节奏由服务器统一控制', 'warn'); return; }
      const v = parseFloat(e.target.dataset.v);
      if (!v || !App.battle) return;
      App.battle.speed = v;
      App.settings.speed = v; saveSettings();
      for (const btn of $('segSpeed').children) btn.classList.toggle('active', btn === e.target);
    });
    $('chkDebug').addEventListener('change', (e) => { if (App.battle) App.battle.showDebug = e.target.checked; });
    $('btnResultAgain').addEventListener('click', () => {
      if (App.battle && App.battle.net) {
        // 非房主点了也没用：保持结算弹窗打开，等房主在房间里开下一局
        if (window.TankNet.again()) $('resultModal').classList.add('hidden');
        return;
      }
      $('resultModal').classList.add('hidden'); endBattle(); startBattle();
    });
    $('btnResultLobby').addEventListener('click', () => {
      if (App.battle && App.battle.net) { $('resultModal').classList.add('hidden'); window.TankNet.backToRoom(); return; }
      $('resultModal').classList.add('hidden'); endBattle(); switchView('lobby');
    });
    window.addEventListener('keydown', (e) => {
      // 空格：AI 观战里是暂停；人机/联机里在 bindHumanInput 里作为定位脉冲。
      // 只在无文本焦点、非长按重复时生效。
      if (e.code !== 'Space' || e.repeat) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) return;
      // 焦点在按钮上时，空格的默认行为就是“点击该按钮”：再处理一次会暂停又立刻继续
      if (ae && (ae.tagName === 'BUTTON' || ae.getAttribute('role') === 'button')) return;
      if (!App.battle || $('battleView').classList.contains('hidden')) return;
      if (!$('editorModal').classList.contains('hidden') || !$('rulesModal').classList.contains('hidden')) return;
      if (App.battle.humanId) return;   // 人机对战：空格=定位，由 bindHumanInput 处理
      if (App.battle.net) return;       // 联机：节奏归服务器
      e.preventDefault();
      togglePause();
    });
  }

  function bindCanvasClick() {
    const canvas = $('gameCanvas');
    canvas.addEventListener('click', (e) => {
      const b = App.battle;
      if (!b) return;
      if (b.humanId) return;           // 人机对战里左键是开炮，点选坦克走排行榜
      const tr = renderer.transform;
      const rect = canvas.getBoundingClientRect();
      const wx = (e.clientX - rect.left - tr.ox) / tr.scale - tr.margin;
      const wy = (e.clientY - rect.top - tr.oy) / tr.scale - tr.margin;
      let best = null, bd = 22;
      for (const t of b.state.tanks) {
        if (!t.alive) continue;
        const d = Math.hypot(t.x - wx, t.y - wy);
        if (d < bd) { bd = d; best = t; }
      }
      b.selectedId = best ? best.id : null;
      renderStandings();
    });
  }

  // ---------------------------------------------------------- 人机对战：鼠标 / 键盘输入
  // 监听只在“本局有人类”时生效，并且只拦 canvas 上的事件体：
  // 左键 = 开炮（按住连发，冷却由引擎控制），右键菜单、拖拽选中、中键自动滚动、双击选中都拦掉；
  // 空格和方向键不再滚动页面。窗口失焦自动松开扳机，避免切回来还在开炮。
  const BLOCK_KEYS = [' ', 'Spacebar', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'];
  function humanModeOn() { return !!(App.battle && App.battle.humanId); }

  function bindHumanInput() {
    const canvas = $('gameCanvas');
    const p = App.pointer;
    canvas.addEventListener('mousemove', (e) => {
      if (!humanModeOn()) return;
      p.cx = e.clientX; p.cy = e.clientY; p.inside = true; p.throttle = null;
    });
    canvas.addEventListener('mouseenter', (e) => {
      if (!humanModeOn()) return;
      p.cx = e.clientX; p.cy = e.clientY; p.inside = true; p.throttle = null;
    });
    canvas.addEventListener('mouseleave', () => { p.inside = false; p.down = false; p.throttle = null; });
    canvas.addEventListener('mousedown', (e) => {
      if (!humanModeOn()) return;
      if (e.button === 0) p.down = true;
      p.cx = e.clientX; p.cy = e.clientY; p.inside = true; p.throttle = null;
      e.preventDefault();                       // 阻止拖拽选中文本 / 中键自动滚动
    });
    window.addEventListener('mouseup', (e) => { if (e.button === 0) p.down = false; });
    window.addEventListener('blur', () => { p.down = false; p.inside = false; p.throttle = null; });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('dragstart', (e) => e.preventDefault());
    canvas.addEventListener('selectstart', (e) => e.preventDefault());
    canvas.addEventListener('dblclick', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => {
      if (!humanModeOn()) return;
      if (e.repeat) return;                                            // 长按不重复触发
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) return;
      if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); renderer.pingSelf(); return; }   // 空格：闪一下自己的位置
      if (BLOCK_KEYS.indexOf(e.key) >= 0) { e.preventDefault(); return; }   // 方向键交给游戏，不滚动页面
      if (e.key === 'p' || e.key === 'P') { e.preventDefault(); togglePause(); }
    });
    // 手机：触屏指针活动后屏蔽随后补发的“合成鼠标事件”，否则一次点按会同时改 p.down 与触摸状态
    const touchMode = () => document.body.classList.contains('is-mobile');
    canvas.addEventListener('mousemove', (e) => { if (touchMode()) e.stopImmediatePropagation(); }, true);
    canvas.addEventListener('mouseenter', (e) => { if (touchMode()) e.stopImmediatePropagation(); }, true);
    canvas.addEventListener('mousedown', (e) => { if (touchMode()) e.stopImmediatePropagation(); }, true);
  }

  // 真人动作：坦克朝光标方向转；离得远就向前开，贴得太近就停住；大角度偏差时先原地转向
  const HUMAN_DEADZONE = 12;   // 光标离坦克这么近（世界像素，约半格）就停住
  const SWARM_TANKS = 80;    // 超过这个数量，AI 改用内置简易行为（不再跑策略代码），否则几百个沙箱会拖死浏览器
  function humanAction(state, t) {
    const p = App.pointer;
    const tr = renderer.transform;
    if (!p.inside || !tr || !tr.scale) return { move: 0, turn: 0, fire: false };
    const rect = $('gameCanvas').getBoundingClientRect();
    const wx = (p.cx - rect.left - tr.ox) / tr.scale - tr.margin;
    const wy = (p.cy - rect.top - tr.oy) / tr.scale - tr.margin;
    const dx = wx - t.x, dy = wy - t.y;
    const dist = Math.hypot(dx, dy);
    let turn = 0, move = 0;
    if (dist > 0.5) {
      let diff = Math.atan2(dy, dx) - t.angle;
      diff = ((diff + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
      turn = Math.max(-1, Math.min(1, diff / (engine.PHYS.turnSpeed * engine.DT)));
      if (dist > HUMAN_DEADZONE) {
        const ad = Math.abs(diff);
        const thr = (typeof p.throttle === 'number' && isFinite(p.throttle)) ? Math.max(0, Math.min(1, p.throttle)) : null;
        // 平滑油门：方向越准开得越快；目标在正后方且很近时先倒车拉开空间
        if (thr !== null) {
          // 手机摇杆：推得越轻开得越慢，朝向没对准时先慢慢转
          if (thr <= 0.02) move = 0;
          else if (ad > 2.6 && dist < 46) move = -0.5 * thr;
          else move = thr * (ad > 1.4 ? 0.35 : Math.max(0.45, 0.45 + 0.55 * Math.cos(ad)));
        } else if (ad > 2.6 && dist < 46) move = -0.6;
        else if (ad > 1.4) move = 0.35;
        else move = Math.max(0.45, Math.min(1, 0.45 + 0.55 * Math.cos(ad)));
      }
    }
    return { move, turn, fire: !!p.down };
  }

  // 真人没有策略代码：这个占位大脑让 brains 数组与坦克下标一一对应，
  // 动作由 gatherActions 里的 humanAction 直接给，不经过沙箱
  function makeHumanBrain(name) {
    return {
      name, status: '就绪', error: '', errors: 0, timeouts: 0,
      lastAction: null, lastDebug: [], lastLogs: [], dead: false,
      readyPromise: Promise.resolve(),
      think() { return null; },
      newRound() {},
      dispose() { this.dead = true; },
    };
  }

  // 大场面简易 AI：追最近的敌人、对准就开火；不跑用户策略，开销极小
  function swarmAction(state, t) {
    let best = null, bd = Infinity;
    for (const e of state.tanks) {
      if (!e.alive || e.id === t.id) continue;
      const dx = e.x - t.x, dy = e.y - t.y, d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = e; }
    }
    if (!best) return { move: 0.5, turn: 0.7, fire: false };
    const dx = best.x - t.x, dy = best.y - t.y;
    const dist = Math.sqrt(bd);
    let diff = Math.atan2(dy, dx) - t.angle;
    diff = ((diff + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    const ad = Math.abs(diff);
    const turn = Math.max(-1, Math.min(1, diff / (engine.PHYS.turnSpeed * engine.DT)));
    let move = ad > 1.2 ? 0.3 : dist > 90 ? 1 : 0.45;
    if (t.blocked) move = -0.5;
    const fire = ad < 0.16 && dist < 480;
    return { move, turn, fire };
  }

  // 大场面用的占位大脑：不编译、不执行策略代码
  function makeSimpleBrain(name) {
    return {
      name, status: '大场面简易 AI', error: '', errors: 0, timeouts: 0,
      lastAction: null, lastDebug: [], lastLogs: [], dead: false,
      readyPromise: Promise.resolve(),
      think() { return null; },
      newRound() {},
      dispose() { this.dead = true; },
    };
  }

  function switchView(v) {
    $('lobbyView').classList.toggle('hidden', v !== 'lobby');
    $('battleView').classList.toggle('hidden', v !== 'battle');
    if (v === 'battle') renderer.resize();
    // 回大厅时清掉“人机对战”专属的样式与提示：否则下一局进入前会短暂复用上一局的布局
    if (v === 'lobby') {
      $('battleView').classList.remove('human-mode');
      $('humanHint').classList.add('hidden');
    }
  }

  function togglePause() {
    const b = App.battle;
    if (!b) return;
    if (b.net) { toast('联机对战由服务器统一推进，不能暂停', 'warn'); return; }   // 联机：节奏在服务器手里
    b.paused = !b.paused;
    $('btnPause').textContent = b.paused ? '▶ 继续' : '⏸ 暂停';
  }

  let lastInfo = '';

  function startBattle() {
    if (App.battle) endBattle();
    const s = App.settings;
    const human = s.mode === 'human';
    const counts = {};
    const cfgs = [];
    const all = allStrategies();
    syncRosterLength();
    if (human) cfgs.push({ name: '你', author: '真人', human: true });   // 1 号位固定是真人
    for (const id of App.roster) {
      const strat = id === 'random' ? all[(Math.random() * all.length) | 0] : findStrategy(id);
      if (!strat) continue;
      counts[strat.name] = (counts[strat.name] || 0) + 1;
      cfgs.push({
        name: counts[strat.name] > 1 ? strat.name + '·' + counts[strat.name] : strat.name,
        author: strat.author, code: strat.code,
      });
    }
    if (cfgs.length < 2) {
      toast(human ? '至少需要 1 个 AI 对手（编队里选一个非随机策略）' : '至少需要 2 辆坦克（编队至少选 2 个非随机或直接随机填充）', 'err');
      return;
    }

    const seedRaw = String(s.seed || '').trim();
    const seed = seedRaw === '' ? (Date.now() % 1000000) : (isFinite(+seedRaw) ? +seedRaw : seedRaw);
    const state = engine.createMatch({
      seed, mapSize: s.mapSize, mode: human ? 'survival' : s.mode, duration: s.duration, rounds: s.rounds, roundTime: s.roundTime,
      items: s.items, lava: s.lava !== false, lavaSpeed: s.lavaSpeed, tanks: cfgs.map((c) => ({ name: c.name, author: c.author })),
    });
    const brainCfgs = [];
    for (let i = 0; i < cfgs.length; i++) {
      if (cfgs[i].human) continue;
      brainCfgs.push({ name: cfgs[i].name, code: cfgs[i].code, brainSeed: ((state.config.seed ^ ((i + 1) * 0x9e3779b9)) >>> 0) });
    }
    const swarm = brainCfgs.length > SWARM_TANKS;   // 数量太多：改用简易 AI（不跑策略代码），否则一 tick 要算好几秒
    const brains = swarm ? brainCfgs.map((c) => makeSimpleBrain(c.name)) : TankBrains.createBrains(brainCfgs, {
      matchSeed: state.config.seed, cols: state.config.cols, rows: state.config.rows, maze: state.config.maze, round: state.round,
    });
    if (human) brains.unshift(makeHumanBrain('你'));   // 与坦克下标对齐
    if (swarm) toast(`超过 ${SWARM_TANKS} 辆：为保持流畅，AI 已切换为大场面简易行为（不执行策略代码）`);

    lastInfo = '';
    App.pointer.down = false;
    App.pointer.inside = false;
    App.pointer.throttle = null;
    App.battle = {
      state, brains, running: true, paused: false,
      speed: App.settings.speed || 1, selectedId: null, showDebug: $('chkDebug').checked,
      feed: [], selDebug: [], selLogs: [], swarm,
      humanId: human ? state.tanks[0].id : 0,
      env: {},   // 每辆坦克被环境淘汰的次数：{ [坦克 id]: { lava, idle, sudden } }
    };
    for (const btn of $('segSpeed').children) btn.classList.toggle('active', parseFloat(btn.dataset.v) === App.battle.speed);
    $('btnPause').textContent = '⏸ 暂停';
    $('battleInfo').textContent = '策略编译中…';
    $('battleView').classList.toggle('human-mode', human);
    $('humanHint').classList.toggle('hidden', !human);
    // 新一局开始：先清掉上一次对战留下的鼠标状态，等玩家真的把光标移进画布再动
    App.pointer.inside = false; App.pointer.down = false; App.pointer.throttle = null;
    renderer.setSelf(human ? state.tanks[0].id : null);
    if (human) renderer.pingSelf();              // 开局先标一下自己在哪
    switchView('battle');
    renderFeed();

    Promise.all(brains.map((b) => (b.readyPromise || Promise.resolve()))).then(() => {
      if (!App.battle || App.battle.state !== state) return;   // 已经换了新对局
      renderStandings();
      App.hudTimer = setInterval(updateHud, 200);
      battleLoop();
    });
  }

  function endBattle() {
    const b = App.battle;
    if (!b) return;
    b.running = false;
    for (const brain of b.brains) brain.dispose();
    if (App.hudTimer) { clearInterval(App.hudTimer); App.hudTimer = 0; }
    App.battle = null;
    App.pointer.down = false;
    App.pointer.inside = false;
    App.pointer.throttle = null;
    $('battleView').classList.remove('human-mode');
    $('humanHint').classList.add('hidden');
    $('resultModal').classList.add('hidden');
    renderer.setSelf(null);
  }

  function tickMs() { return 1000 / engine.TICK_RATE / App.battle.speed; }

  function gatherActions() {
    const b = App.battle, state = b.state;
    if (b.swarm) {                                          // 大场面：不跑策略，直接给简易行为
      return state.tanks.map((t, i) => {
        if (!t.alive) return null;
        const act = b.humanId && t.id === b.humanId ? humanAction(state, t) : swarmAction(state, t);
        if (b.brains[i]) b.brains[i].lastAction = act;
        return act;
      });
    }
    const many = state.tanks.length > 60;                  // 大场面：大脑分帧思考，其余 tick 复用上次动作
    const stride = 3;
    // 回合间等待（roundEnd 颁奖画面）里引擎不读动作：此时还让策略思考只是白烧 CPU，
    // 而且策略卡顿时会把“连续 3 次超时”的计数刷满，在全场开新回合的一瞬间被误杀。
    // 暂停/结算同理。只保留“补发超时帧”的泵，让 Worker 不丢帧。
    const idle = state.over || b.paused || (state.phase !== 'playing' && state.phase !== 'over');
    const jobs = state.tanks.map((t, i) => {
      if (b.humanId && t.id === b.humanId) {              // 真人：直接用鼠标输入，不经过沙箱
        const act = humanAction(state, t);
        if (b.brains[i]) b.brains[i].lastAction = act;
        return Promise.resolve(act);
      }
      const brain = b.brains[i];
      if (!t.alive || !brain || brain.dead) return Promise.resolve(null);
      if (idle) return Promise.resolve(null);
      if (many && (state.tick + t.id) % stride !== 0 && brain.__cachedAct !== undefined) {
        return Promise.resolve(brain.__cachedAct);
      }
      const view = engine.getView(state, t.id);
      const wantDebug = b.showDebug && b.selectedId === t.id;
      return Promise.resolve(brain.think(view, wantDebug)).then((action) => {
        if (wantDebug) { b.selDebug = brain.lastDebug || []; b.selLogs = brain.lastLogs || []; }
        const act = action ? { move: +action.move || 0, turn: +action.turn || 0, fire: !!action.fire } : null;
        if (many) brain.__cachedAct = act;
        return act;
      });
    });
    return Promise.all(jobs);
  }

  async function battleLoop() {
    const b = App.battle;
    if (!b) return;
    let nextTickAt = performance.now();
    while (b.running && !b.state.over) {
      const now = performance.now();
      const wait = nextTickAt - now;
      if (wait > 0) await sleep(wait);
      if (!b.running || b.state.over) break;
      if (b.paused) { nextTickAt = performance.now() + 50; continue; }
      const actions = await gatherActions();
      if (!b.running || b.state.over) break;
      if (!b.state.map.open) renderer.crumble(b.state.map.walls);   // 拆墙前的隔墙位置，留给“决胜时刻”扬灰用
      engine.step(b.state, actions);
      renderer.handleEvents(b.state.events);
      processEvents(b.state.events);
      reportBrainStops(b);
      nextTickAt += tickMs();
      if (nextTickAt < performance.now() - 150) nextTickAt = performance.now() + tickMs();
    }
    // 对局结束（含手动结束）：无论从循环里哪条路径退出，都统一走一次收尾
    if (b.running && b.state.over) finishLocalBattle();
  }

  // 对局结束收尾：清 HUD 定时器、刷一帧 HUD、弹结算页。手动结束和自然结束共用，
  // 避免出现“引擎已 over 但结算页永远不弹”的岔路。
  function finishLocalBattle() {
    const b = App.battle;
    if (!b || !b.state.over) return;
    if (App.hudTimer) { clearInterval(App.hudTimer); App.hudTimer = 0; }
    updateHud();
    showResult();
  }

  // ============================================================ 事件、HUD 与结算
  function processEvents(events) {
    const b = App.battle;
    if (!Array.isArray(events)) return;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'kill' && (ev.kind === 'zone' || ev.kind === 'idle' || ev.kind === 'sudden')) {
        const slot = b.env[ev.victimId] || (b.env[ev.victimId] = { lava: 0, idle: 0, sudden: 0 });
        slot[ev.kind === 'zone' ? 'lava' : ev.kind === 'idle' ? 'idle' : 'sudden']++;   // 结算表里“被环境淘汰”的次数
      }
      if (ev.type === 'kill' && ev.kind === 'zone') {
        b.feed.unshift({
          t: b.state.time,
          html: `<span class="t">${fmtTime(b.state.time)}</span>🌋 <span class="dot" style="background:${paletteColor(ev.victimColor)}"></span>${esc(ev.victimName)} 被熔岩吞没`,
        });
      } else if (ev.type === 'kill' && ev.kind === 'idle') {
        b.feed.unshift({
          t: b.state.time,
          html: `<span class="t">${fmtTime(b.state.time)}</span>⏱ <span class="dot" style="background:${paletteColor(ev.victimColor)}"></span>${esc(ev.victimName)} 原地不动太久，被判定淘汰`,
        });
      } else if (ev.type === 'kill' && ev.kind === 'sudden') {
        b.feed.unshift({
          t: b.state.time,
          html: `<span class="t">${fmtTime(b.state.time)}</span>💔 <span class="dot" style="background:${paletteColor(ev.victimColor)}"></span>${esc(ev.victimName)} 在决胜时刻耗尽了生命`,
        });
      } else if (ev.type === 'idleWarn') {
        b.feed.unshift({
          t: b.state.time,
          html: `<span class="t">${fmtTime(b.state.time)}</span>⏱ <span class="dot" style="background:${paletteColor(ev.color)}"></span>${esc(ev.tankName)} 原地不动，再不挪开就要掉血`,
        });
      } else if (ev.type === 'kill') {
        const verb = ev.self ? '💀 自灭' : '⚔ 击毁';
        const kColor = paletteColor(ev.killerColor), vColor = paletteColor(ev.victimColor);
        b.feed.unshift({
          t: b.state.time,
          html: `<span class="t">${fmtTime(b.state.time)}</span>` +
            `<span class="dot" style="background:${kColor}"></span>${esc(ev.killerName)}` +
            `<span style="color:${ev.self ? 'var(--bad)' : 'var(--dim)'}"> ${verb} </span>` +
            `<span class="dot" style="background:${vColor}"></span>${esc(ev.victimName)}` +
            (ev.kind === 'laser' ? ' <span style="color:#73eff7">⚡</span>' : ''),
        });
      } else if (ev.type === 'pickup') {
        const def = engine.ITEM_TYPES[ev.item];
        b.feed.unshift({
          t: b.state.time,
          html: `<span class="t">${fmtTime(b.state.time)}</span>` +
            `<span class="dot" style="background:${paletteColor(ev.color)}"></span>${esc(ev.tankName)}` +
            ` 拾取 <b style="color:${def ? def.color : '#fff'}">${esc(def ? def.name : ev.item)}</b>`,
        });
      } else if (ev.type === 'shield') {
        b.feed.unshift({ t: b.state.time, html: `<span class="t">${fmtTime(b.state.time)}</span>🛡 护盾被击碎` });
      } else if (ev.type === 'roundStart') {
        const scoreMode = b.state.config.mode === 'score';
        b.feed.unshift({ t: b.state.time, html: scoreMode ? `—— 第 ${esc(ev.round)} 局开始（新地图） ——` : `—— 第 ${esc(ev.round)} 回合开始 ——` });
        for (const brain of b.brains) brain.newRound(ev.round);
        b.selDebug = []; b.selLogs = [];
        if (b.humanId) renderer.pingSelf();          // 新回合先把玩家的位置标出来
      } else if (ev.type === 'roundEnd') {
        const scoreMode = b.state.config.mode === 'score';
        const bonus = (b.state.config && b.state.config.winBonus != null) ? b.state.config.winBonus : engine.WIN_BONUS;
        const wt = ev.winnerId != null ? b.state.tanks.find((t) => t.id === ev.winnerId) : null;
        b.feed.unshift({ t: b.state.time, html: wt
          ? (scoreMode
            ? `🏆 ${esc(wt.name)} 活到了最后（第 ${esc(ev.round)} 局 +${esc(bonus)} 分）`
            : `🏆 ${esc(wt.name)} 赢了第 ${esc(ev.round)} 回合（场上只剩它一个，+${esc(bonus)} 分）`)
          : (scoreMode
            ? `—— 第 ${esc(ev.round)} 局结束：没有坦克存活，本局无人加分 ——`
            : `—— 第 ${esc(ev.round)} 回合时间到，没有胜者，无人加分 ——`) });
      } else if (ev.type === 'zone') {
        b.feed.unshift({ t: b.state.time, html: `<span class="t">${fmtTime(b.state.time)}</span>🌋 熔岩涌入：第 ${esc(ev.level)} 圈，安全区缩小了` });
      } else if (ev.type === 'wallsOpen') {
        b.feed.unshift({ t: b.state.time, html: `<span class="t">${fmtTime(b.state.time)}</span>💥 决胜时刻：迷宫隔墙全部消失，自由乱斗！每 ${engine.SUDDEN_DRAIN} 秒全场生命 −1` });
      } else if (ev.type === 'suddenDrain') {
        b.feed.unshift({ t: b.state.time, html: `<span class="t">${fmtTime(b.state.time)}</span>💔 决胜时刻掉血：${ev.lastStand ? `所有人同时耗尽生命，战功最高的 ${esc(ev.stayName)} 撑到了最后` : '所有坦克生命 −1'}` });
      } else if (ev.type === 'matchEnd') {
        b.feed.unshift({ t: b.state.time, html: '—— 对局结束 ——' });
      }
    }
    while (b.feed.length > 40) b.feed.pop();
    renderFeed();
  }

  let feedHead = null, feedBattle = null;
  // 策略被停用（报错/超时过多）时，往战报里写一条，避免只看到一个 ⛔ 不知道为什么
  function reportBrainStops(b) {
    if (!b || !b.brains || !b.state) return;
    if (!b.stoppedSet) b.stoppedSet = {};
    b.brains.forEach((brain, i) => {
      const t = b.state.tanks[i];
      if (!t || !brain || !brain.dead) return;
      if (b.stoppedSet[t.id]) return;
      if (b.humanId && t.id === b.humanId) return;
      if (!brain.error) return;
      b.stoppedSet[t.id] = true;
      b.feed.unshift({
        t: b.state.time,
        html: `<span class="t">${fmtTime(b.state.time)}</span>⚠ <b>${esc(t.name)}</b> 的策略已停用（报错 ${brain.errors} 次 / 超时 ${brain.timeouts} 次）：${esc(brain.error)}`,
      });
    });
  }

  function renderFeed() {
    const b = App.battle;
    const host = $('feedBody');
    const head = b && b.feed.length ? b.feed[0] : null;
    if (head === feedHead && b === feedBattle) return;   // 没有新战报就不动 DOM
    feedHead = head; feedBattle = b;
    host.innerHTML = (b ? b.feed.slice(0, 14) : []).map((f) => `<div>${f.html}</div>`).join('') || '<div class="empty">暂无战报</div>';
  }

  // 排行榜：每个坦克一行，只在分数/生命/名次变化时改对应单元格；名次顺序变了才重排（节点复用，点击不会丢）
  let stRows = null, stBattle = null, stOrder = '';
  function renderStandings() {
    const b = App.battle;
    if (!b) return;
    const host = $('standingsBody');
    const list = engine.getStandings(b.state);
    if (stBattle !== b || !stRows || stRows.size !== list.length) {
      host.innerHTML = '<table><thead><tr><th>#</th><th>坦克</th><th>分</th><th>杀/亡</th><th>生命</th></tr></thead><tbody></tbody></table>';
      const tbody = host.querySelector('tbody');
      stRows = new Map();
      for (const s of list) {
        const tr = document.createElement('tr');
        tr.dataset.id = s.id;
        // 行可以用键盘选中（原来只有鼠标：Tab 到不了、回车没反应）
        tr.tabIndex = 0;
        tr.innerHTML = '<td></td><td><span class="dot"></span><span class="nm"></span><span class="flags"></span></td><td></td><td></td><td></td>';
        const nameCell = tr.children[1];
        stRows.set(s.id, {
          tr, rank: tr.children[0], dot: nameCell.children[0], nm: nameCell.children[1], flags: nameCell.children[2],
          score: tr.children[2], kd: tr.children[3], hp: tr.children[4],
        });
        tbody.appendChild(tr);
      }
      stBattle = b; stOrder = '';
    }
    for (const s of list) {
      const r = stRows.get(s.id);
      if (!r) continue;
      const tank = b.state.byId[s.id];
      const brain = b.brains[s.id - 1];
      setText(r.rank, String(s.rank));
      setText(r.nm, s.name);
      setStyle(r.dot, 'background', paletteColor(s.color));
      setText(r.score, (s.score >= 0 ? '+' : '') + s.score);
      setText(r.kd, s.kills + '/' + s.deaths);
      setHtml(r.hp, tank.alive
        ? `<span class="hpbar" style="width:${s.hp * 3}px;background:${s.hp > 1 ? 'var(--good)' : s.hp > 0 ? 'var(--accent)' : 'var(--bad)'}"></span>`
        : '<span class="dead">☠</span>');
      const warn = (brain && (brain.errors || brain.timeouts)) ? `<span class="warn">⚠${brain.errors + brain.timeouts}</span>` : '';
      const stop = brain && brain.dead ? '<span class="dead">⛔</span>' : '';
      setHtml(r.flags, warn + stop);
      const tip = brain && (brain.error || brain.dead)
        ? `报错 ${brain.errors} 次 · 超时 ${brain.timeouts} 次${brain.error ? '\n' + brain.error : ''}`
        : '';
      if (r.flags.__tip !== tip) {
        r.flags.__tip = tip;
        if (tip) r.flags.title = tip; else r.flags.removeAttribute('title');
      }
      const sel = b.selectedId === s.id;
      if (r.tr.__sel !== sel) { r.tr.__sel = sel; r.tr.classList.toggle('sel', sel); }
    }
    const order = list.map((s) => s.id).join(',');
    if (order !== stOrder) {
      stOrder = order;
      const tbody = host.querySelector('tbody');
      let node = tbody && tbody.firstChild;   // 只在 tbody 里重排数据行，表头（thead）永远在最上面
      for (const s of list) {
        const r = stRows.get(s.id);
        if (!r) continue;
        if (node === r.tr) { node = r.tr.nextSibling; continue; }
        tbody.insertBefore(r.tr, node);
      }
    }
  }

  function updateBattleInfo() {
    const b = App.battle;
    if (!b) return;
    const st = b.state, cfg = st.config;
    const mapName = { small: '小图', medium: '中图', large: '大图' }[cfg.mapSize] || cfg.mapSize;
    const z = st.zone, nextIn = engine.zoneNextIn(st);
    const zoneText = !z ? '' : nextIn == null ? (z.level >= z.maxLevel ? ' · 🌋 熔岩已收完' : '') : ` · 🌋 ${z.level}/${z.maxLevel} 圈，下一圈 ${Math.max(0, nextIn).toFixed(1)}s`;
    const suddenText = st.sudden && st.phase === 'playing'
      ? (st.sudden.left > 0 ? ` · ⚔ 决胜时刻，还剩 ${Math.max(0, Math.ceil(st.sudden.left))}s` : ' · ⚔ 决胜时刻（持续掉血）')
      : '';
    const clock = st.sudden ? (st.sudden.left > 0 ? `还剩 ${Math.max(0, Math.ceil(st.sudden.left))}s` : '决胜时刻') : `剩余 ${Math.max(0, Math.ceil(cfg.roundTime - st.roundTime))}s`;
    const modeName = (b.net ? (b.spectate ? '👀 联机观战' : '🌐 联机对战') : b.humanId ? '🖱 人机对战' : (cfg.mode === 'arena' ? '限时混战' : cfg.mode === 'score' ? '♾ 无限积分' : '淘汰赛')) + (b.swarm ? ' · 🐝 简易 AI' : '');
    const me = b.humanId ? st.byId[b.humanId] : null;
    const meDead = me && !me.alive ? ' · 你已淘汰，观战中' : '';
    const meIdle = me && me.alive && me.idle >= 4 ? ` · ⏱ 停留 ${me.idle.toFixed(1)}s，快移动！` : '';
    let info;
    if (cfg.mode === 'score') {
      const aliveN = st.tanks.filter((t) => t.alive).length;
      const capText = cfg.scoreCap > 0 ? ` · 目标 ${cfg.scoreCap} 分` : ' · 不限分';
      const soloText = st.solo != null && aliveN <= 1 ? ` · 独存 ${Math.max(0, st.solo).toFixed(1)}s 后结束本局` : '';
      info = `${modeName} · ♾ 无限积分 · 第 ${st.round} 局${capText} · ${mapName} · 存活 ${aliveN}/${st.tanks.length}${zoneText}${soloText}${meIdle}${meDead}`;
    } else if (cfg.mode === 'arena') {
      info = `${modeName} · ${mapName} · 种子 ${cfg.seed} · 剩余 ${Math.max(0, Math.ceil(cfg.duration - st.time))}s · ${st.tanks.length} 辆坦克${zoneText}${meIdle}`;
    } else {
      info = `${modeName} · 回合 ${st.round}/${cfg.rounds} · ${mapName} · ${clock} · 存活 ${st.tanks.filter((t) => t.alive).length}/${st.tanks.length}${zoneText}${suddenText}${meIdle}${meDead}`;
    }
    if (info !== lastInfo) { lastInfo = info; $('battleInfo').textContent = info; }   // 文字没变就不写 DOM
  }

  function updateHud() {
    if (!App.battle) return;
    updateBattleInfo();
    renderStandings();
    renderInspector();
  }

  // 检视面板：切换选中坦克时才搭骨架，之后只改变化了的值
  const INSPECT_ROWS = ['坦克', '策略状态', '生命 / 得分', '位置', '冷却 / 子弹', '效果', '原地停留', '熔岩 / 罚站 / 决胜淘汰', '最后动作', '报错 / 超时'];
  let inspBattle = null, inspSel = 0, inspCells = null, inspErr = null, inspLogs = null;
  function renderInspector() {
    const b = App.battle;
    const host = $('inspectorBody');
    if (!b || !b.selectedId) {
      if (inspBattle !== null || inspSel !== 0) {
        inspBattle = null; inspSel = 0; inspCells = null;
        host.innerHTML = '<div class="empty">点击地图上的坦克（或排行榜）查看它的策略运行状态</div>';
      }
      return;
    }
    const t = b.state.byId[b.selectedId];
    const brain = b.brains[b.selectedId - 1];
    if (!t || !brain) {
      if (inspCells) { inspBattle = null; inspSel = 0; inspCells = null; host.innerHTML = ''; }
      return;
    }
    if (inspBattle !== b || inspSel !== b.selectedId || !inspCells) {
      inspBattle = b; inspSel = b.selectedId;
      host.innerHTML = INSPECT_ROWS.map((label) => `<div class="kv"><span>${label}</span><span></span></div>`).join('') +
        '<div class="err"></div><div class="logs"></div>';
      inspCells = [...host.querySelectorAll('.kv > span:last-child')];
      inspErr = host.querySelector('.err');
      inspLogs = host.querySelector('.logs');
    }
    const effects = t.effects && Object.keys(t.effects).length
      ? Object.keys(t.effects).map((k) => `${(engine.ITEM_TYPES[k] || { name: k }).name} ${Number.isFinite(+t.effects[k]) ? (+t.effects[k]).toFixed(1) : '?'}s`).join('、')
      : '无';
    const act = brain.lastAction;
    const actionStr = act ? `move ${(+act.move || 0).toFixed(2)} · turn ${(+act.turn || 0).toFixed(2)} · fire ${act.fire ? '✓' : '×'}` : '—';
    const env = b.env[t.id] || { lava: 0, idle: 0, sudden: 0 };
    const lifeText = t.alive ? `${t.hp}/3` : (b.state.mode === 'arena' ? `阵亡（${Math.max(0, t.respawn).toFixed(1)}s 后复活）` : '已淘汰');
    const idleText = t.alive && t.idle > 1 ? `${t.idle.toFixed(1)}s${t.idle >= engine.PHYS.idleWarn ? ' ⚠' : ''}` : '—';
    setText(inspCells[0], t.name);
    setStyle(inspCells[0], 'color', paletteColor(t.color));
    setText(inspCells[1], b.humanId === t.id ? '🖱 真人操控' : brain.status + (brain.dead ? '：' + (brain.error || '') : ''));
    setText(inspCells[2], `${lifeText} / ${scoreOf(b.state, t)}`);
    setText(inspCells[3], `(${t.x.toFixed(0)}, ${t.y.toFixed(0)}) 朝${((t.angle * 180 / Math.PI + 360) % 360).toFixed(0)}°`);
    let mine = 0;
    for (const x of b.state.bullets) if (x.owner === t.id) mine++;
    setText(inspCells[4], `${t.cooldown.toFixed(2)}s / ${mine}`);
    setText(inspCells[5], effects);
    setText(inspCells[6], idleText);
    setText(inspCells[7], `${env.lava} / ${env.idle} / ${env.sudden}`);
    setText(inspCells[8], actionStr);
    setText(inspCells[9], `${brain.errors} / ${brain.timeouts}`);
    const errText = brain.error && !brain.dead ? brain.error : '';
    setText(inspErr, errText);
    setStyle(inspErr, 'display', errText ? '' : 'none');
    const logText = b.selLogs && b.selLogs.length ? b.selLogs.join('\n') : '';
    setText(inspLogs, logText);
    setStyle(inspLogs, 'display', logText ? '' : 'none');
  }

  function showResult() {
    const b = App.battle;
    if (!b) return;
    const st = b.state.result || { reason: 'time', time: b.state.time || 0, standings: [] };
    const standings = Array.isArray(st.standings) ? st.standings : [];
    const reasonText = { time: '时间到', rounds: '打满全部回合', score: '有坦克达到分数上限', manual: '手动结束' }[st.reason] || st.reason;
    const bonus = (b.state.config && b.state.config.winBonus != null) ? b.state.config.winBonus : engine.WIN_BONUS;
    const roundCol = b.state.mode === 'arena' ? '' : (b.state.mode === 'score' ? '局胜' : '回合胜');
    const timeText = Number.isFinite(+st.time) ? (+st.time).toFixed(0) : '0';
    const champ = standings[0];
    $('resultTitle').innerHTML = champ ? `🏁 冠军：<span style="color:${paletteColor(champ.color)}">${esc(champ.name)}</span>（${esc(fmtScore(champ.score))}）` : '🏁 对局结束';
    const rows = standings.map((s) => {
      const brain = b.brains[s.id - 1];
      const acc = s.shots ? Math.round(s.hits / s.shots * 100) : 0;
      const env = b.env[s.id] || { lava: 0, idle: 0, sudden: 0 };
      return `<tr class="${s.rank === 1 ? 'champ' : ''}"><td>${esc(s.rank)}</td>` +
        `<td><span class="dot" style="background:${paletteColor(s.color)}"></span>${esc(s.name)}</td>` +
        `<td>${esc(s.author || '')}</td><td><b>${esc(fmtScore(s.score))}</b></td>` +
        `<td>${esc(s.kills)}</td>${roundCol ? `<td title="活到本局最后的次数，每次 +${esc(bonus)} 分">${esc(s.wins)}</td>` : ''}<td>${esc(s.deaths)}</td><td>${esc(s.selfKills)}</td><td>${esc(env.lava)}/${esc(env.idle)}${env.sudden ? '/' + esc(env.sudden) : ''}</td><td>${esc(s.damageDealt)}</td>` +
        `<td>${esc(acc)}%</td><td>${esc(s.items)}</td>` +
        `<td>${brain && brain.dead ? '⛔ 策略停用' : ''}</td></tr>`;
    }).join('');
    const mine = b.humanId ? standings.find((s) => s.id === b.humanId) : null;
    const mineText = mine ? `<div class="result-reason"><b>你：第 ${esc(mine.rank)} 名 · ${esc(fmtScore(mine.score))} 分 · 击杀 ${esc(mine.kills)} · 阵亡 ${esc(mine.deaths)} · 道具 ${esc(mine.items)}</b></div>` : '';
    $('resultBody').innerHTML =
      mineText +
      `<div class="result-reason">结束原因：${esc(reasonText)} · 用时 ${esc(timeText)}s · ${esc(standings.length)} 辆坦克 · 地图种子 ${esc(b.state.config.seed)}` +
      `（同一种子 + 同样的策略 = 完全可复现的对局）</div>` +
      `<table><tr><th>#</th><th>坦克</th><th>作者</th><th>得分</th><th>击杀</th>${roundCol ? '<th title="活到最后的本局次数，每次 +' + esc(bonus) + ' 分">' + roundCol + '</th>' : ''}<th>阵亡</th><th>自灭</th><th title="被熔岩烧毁 / 原地不动被淘汰 / 决胜时刻生命耗尽">熔岩/罚站/决胜</th><th>伤害</th><th>命中率</th><th>道具</th><th></th></tr>${rows}</table>`;
    $('resultModal').classList.remove('hidden');
  }

  // ============================================================ 渲染循环
  let lastFrameTs = 0;
  function frame(ts) {
    requestAnimationFrame(frame);
    const dt = lastFrameTs ? Math.min(0.1, (ts - lastFrameTs) / 1000) : 0.016;
    lastFrameTs = ts;
    if ($('battleView').classList.contains('hidden')) return;
    const b = App.battle;
    renderer.update(dt);
    if (b && b.net && window.TankNet) window.TankNet.beforeDraw();   // 联机：先把快照插值到“现在 - 167ms”
    if (b && b.state) {
      renderer.draw(b.state, {
        selectedTankId: b.selectedId,
        debug: b.showDebug ? b.selDebug : null,
        showNames: App.settings.showNames !== false,
      });
    }
  }

  // 补齐联机客户端（js/net.js）复用的内部钩子
  Object.assign(App.internal, {
    processEvents, updateHud, updateBattleInfo, renderStandings, renderFeed, renderInspector,
    showResult, switchView, makeHumanBrain, endBattle,
  });

  App.battleApi = {
    bindBattleControls, bindCanvasClick, bindHumanInput,
    startBattle, endBattle, switchView, frame,
  };
})();
