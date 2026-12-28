/**
 * app.js —— 像素坦克竞技场 主程序：大厅 / 策略库与编辑器 / 对战循环 / HUD / 结算
 */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) {
      try { localStorage.setItem(k, JSON.stringify(v)); return true; }
      catch (e) { LS.warnOnce(); return false; }   // 配额满/隐私模式：调用方要能感知失败
    },
    _warned: false,
    warnOnce() {
      if (LS._warned) return;
      LS._warned = true;
      setTimeout(() => toast('⚠ 浏览器本地存储不可用（配额满或隐私模式）：策略和设置本次不会保存', 'err'), 300);
    },
  };

  // ---------------------------------------------------------- 全局实例
  const engine = createTankEngine();
  const R = createTankRuntime();
  const sprites = createTankSprites();
  const renderer = createTankRenderer({ canvas: $('gameCanvas'), sprites, engine });
  TankBrains.setEngine(engine);
  // compileAsync 由 brains.js 提供，挂在 TankBrains 上（runtime 实例彼此独立，不能靠实例属性传递）
  R.compileAsync = TankBrains.compileAsync;

  const App = {
    builtins: [],       // {id, name, author, desc, code}
    customs: [],        // {id, name, author, desc, code, updatedAt}
    settings: null,
    roster: [],
    battle: null,
    editor: { id: null, token: 0 },   // token：每次保存自增，用来丢弃“编译期间用户已改主意”的过期结果
    importing: false,                 // 导入进行中（防连续选文件导致同一策略被 push 两次）
    hudTimer: 0,
    pointer: { cx: 0, cy: 0, inside: false, down: false, throttle: null },   // 人机对战：鼠标输入（客户区坐标 + 左键状态）
  };
  window.__PTA = App;

  // 联机客户端（js/net.js）复用单机的渲染器、事件处理与 HUD：
  // 把内部函数挂到 App.internal 上，net.js 只做“镜像状态 + 输入上报”，不再复制一套界面逻辑。
  App.internal = {
    renderer, engine, processEvents, updateHud, updateBattleInfo, renderStandings, renderFeed, renderInspector,
    showResult, switchView, paletteColor, scoreOf, fmtScore, makeHumanBrain, endBattle, toast, esc,
    ITEM_TYPES: engine.ITEM_TYPES,
  };   // 调试入口（控制台里可查看当前对局状态）
  App.renderer = renderer;   // 调试入口：控制台里可查 transform / 小地图状态

  const NEW_TEMPLATE = `// 在这里编写你的策略。每个模拟 tick（1/30 秒）调用一次 onTick，
// 返回 { move: -1~1 前进/倒车, turn: -1~1 转向, fire: true 开炮 }
// 完整 API 说明点编辑器下方「API 速查」，或看 RULES.md

function onTick(me, world, api) {
  // 例：朝地图中心开，同时向最近的敌人预判开炮
  let fire = false;
  for (const e of world.enemies) {
    const aim = api.aimAt(e.x + e.vx * 0.3, e.y + e.vy * 0.3, 0.05);
    if (aim.aligned && api.lineOfSight(me.x, me.y, e.x, e.y)) { fire = true; break; }
  }
  const path = api.findPath(me.x, me.y, world.width / 2, world.height / 2);
  if (path && path.length) {
    const cmd = api.driveTo(path[0].x, path[0].y);
    return { move: cmd.move, turn: cmd.turn, fire };
  }
  return { move: 0.5, turn: 0.3, fire };
}`;

  // ---------------------------------------------------------- 启动
  const DEFAULT_SETTINGS = { mapSize: 'medium', mode: 'arena', duration: 180, rounds: 5, roundTime: 60, items: true, lava: true, lavaSpeed: 1, tankCount: 6, tankCap: 40, showNames: true, seed: '', speed: 1, fillPool: null };
  const DEFAULT_ROSTER = ['b:猎手', 'b:疯狗', 'b:狙击手', 'b:哨兵', 'b:新兵', 'random'];

  function loadSavedState() {
    const rawCustoms = LS.get('pta.customs.v1', []);
    if (Array.isArray(rawCustoms)) {
      App.customs = rawCustoms.filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && typeof c.code === 'string').map((c) => ({
        id: c.id,
        name: typeof c.name === 'string' ? c.name : '未命名',
        author: typeof c.author === 'string' ? c.author : '',
        desc: typeof c.desc === 'string' ? c.desc : '',
        code: c.code,
        updatedAt: Number.isFinite(c.updatedAt) ? c.updatedAt : 0,
      }));
    } else {
      App.customs = [];
      LS.set('pta.customs.v1', []);
    }
    const rawSettings = LS.get('pta.settings.v1', {});
    const savedSettings = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings) ? rawSettings : {};
    App.settings = Object.assign({}, DEFAULT_SETTINGS, savedSettings);
    // 旧版本保存的设置可能越界（比如上限改小后坦克数还很大），启动时统一夹到合法范围
    App.settings.tankCap = Math.max(2, Math.min(1000000, Math.round(+App.settings.tankCap || engine.MAX_TANKS)));
    App.settings.tankCount = Math.max(2, Math.min(Math.min(App.settings.tankCap, engine.MAX_TANKS), Math.round(+App.settings.tankCount || 6)));
    App.settings.lavaSpeed = Math.max(0.5, Math.min(3, +App.settings.lavaSpeed || 1));
    if (['arena', 'survival', 'human'].indexOf(App.settings.mode) < 0) App.settings.mode = 'arena';
    App.settings.showNames = App.settings.showNames !== false;
    // 随机填充组：null = 全部策略；数组 = 只从这些 id 里挑（空数组 = 一个都没选）
    if (Array.isArray(App.settings.fillPool)) {
      App.settings.fillPool = App.settings.fillPool.filter((x) => typeof x === 'string');
    } else {
      App.settings.fillPool = null;
    }
    const rawRoster = LS.get('pta.roster.v1', null);
    if (Array.isArray(rawRoster)) {
      App.roster = rawRoster.filter((x) => typeof x === 'string');
    } else {
      App.roster = DEFAULT_ROSTER.slice();
      LS.set('pta.roster.v1', App.roster);
    }
    syncRosterLength();
  }

  function boot() {
    for (const raw of Array.isArray(window.__builtinRaw) ? window.__builtinRaw : []) {
      App.builtins.push({
        id: 'b:' + (raw.meta.name || ('内置' + App.builtins.length)),
        name: raw.meta.name || '未命名',
        author: raw.meta.author || '',
        desc: raw.meta.desc || '',
        code: R.fnBody(raw.fn),
      });
    }
    try {
      loadSavedState();
    } catch (e) {
      // 本地存储被写坏（旧版本数据、手工修改、其他脚本）：重置为默认值，保证页面还能启动
      console.error('[boot] 读取本地存储失败，已重置：', e);
      try { localStorage.removeItem('pta.customs.v1'); localStorage.removeItem('pta.roster.v1'); localStorage.removeItem('pta.settings.v1'); } catch (e2) { /* 忽略 */ }
      App.customs = [];
      App.roster = DEFAULT_ROSTER.slice();
      App.settings = Object.assign({}, DEFAULT_SETTINGS);
      try { syncRosterLength(); } catch (e3) { /* 忽略 */ }
    }
    try {
      bindSettings();
      bindRosterButtons();
      bindLibraryButtons();
      bindEditor();
      bindModals();
      bindBattleControls();
      bindCanvasClick();
      bindHumanInput();

      renderSettings();
      renderRoster();
      renderLibrary();
      buildCheatSheet();
      buildRules();
      buildItemLegend();
    } catch (e) {
      console.error('[boot] 界面初始化异常：', e);
    }

    window.addEventListener('resize', () => renderer.resize());
    requestAnimationFrame(frame);
  }

  function allStrategies() { return App.builtins.concat(App.customs); }
  function findStrategy(id) { return allStrategies().find((s) => s.id === id) || null; }
  function paletteColor(i) {
    const n = Number(i);
    const idx = Number.isFinite(n) ? ((Math.trunc(n) % 20) + 20) % 20 : 0;
    return (sprites.PALETTE[idx] || sprites.PALETTE[0]).main;
  }
  function saveCustoms() {
    const okSave = LS.set('pta.customs.v1', App.customs);
    if (!okSave) toast('⚠ 本地存储写入失败：策略只在当前页面有效，刷新后会丢失', 'err');
    return okSave;
  }
  function saveSettings() { LS.set('pta.settings.v1', App.settings); }
  function saveRoster() { LS.set('pta.roster.v1', App.roster); }

  // ============================================================ 大厅：设置
  function bindSettings() {
    $('segMap').addEventListener('click', (e) => { const v = e.target.dataset.v; if (v) { App.settings.mapSize = v; saveSettings(); renderSettings(); } });
    $('segMode').addEventListener('click', (e) => {
      const v = e.target.dataset.v;
      if (!v) return;
      const s = App.settings;
      const wasHuman = s.mode === 'human';
      s.mode = v;                     // 先落模式：下面的 syncRosterLength 要靠 isHuman() 决定占几个格子
      // 第一次切到人机对战时，把“5 回合 × 60 秒 × 6 辆”的默认值调成更适合手玩的配置
      if (v === 'human' && !wasHuman) {
        if (s.tankCount === 6) s.tankCount = Math.min(10, s.tankCap);
        if (s.rounds === 5) s.rounds = 3;
        if (s.roundTime === 60) s.roundTime = 45;
        if (s.speed !== 1) s.speed = 1;
      }
      s.tankCount = setTankCount(s.tankCount, s.tankCap);
      syncRosterLength(); renderRoster(); saveSettings(); saveRoster(); renderSettings();
    });
    $('inpDuration').addEventListener('change', (e) => { App.settings.duration = Math.max(30, Math.min(1800, +e.target.value || 180)); saveSettings(); });
    $('inpRounds').addEventListener('change', (e) => { App.settings.rounds = Math.max(1, Math.min(20, +e.target.value || 5)); saveSettings(); });
    $('inpRoundTime').addEventListener('change', (e) => { App.settings.roundTime = Math.max(15, Math.min(600, +e.target.value || 60)); saveSettings(); });
    $('chkItems').addEventListener('change', (e) => { App.settings.items = e.target.checked; saveSettings(); });
    $('chkLava').addEventListener('change', (e) => { App.settings.lava = e.target.checked; saveSettings(); });
    $('chkNames').addEventListener('change', (e) => { App.settings.showNames = e.target.checked; saveSettings(); applyShowNamesUI(); });
    $('inpLavaSpeed').addEventListener('input', (e) => {
      App.settings.lavaSpeed = Math.max(0.5, Math.min(3, +e.target.value || 1));
      $('lblLavaSpeed').textContent = App.settings.lavaSpeed.toFixed(2).replace(/\.?0+$/, '') + '×';
      saveSettings();
    });
    $('inpSeed').addEventListener('change', (e) => { App.settings.seed = e.target.value.trim(); saveSettings(); });
    $('inpTankCount').addEventListener('input', (e) => {
      App.settings.tankCount = setTankCount(+e.target.value, App.settings.tankCap);
      $('lblTankCount').textContent = App.settings.tankCount;
      syncRosterLength(); renderRoster(); saveSettings(); saveRoster();
    });
    $('inpTankCap').addEventListener('change', (e) => {
      const raw = String(e.target.value || '').trim();
      const n = Math.round(+raw);
      if (raw === '' || !isFinite(n) || n < 2) { renderSettings(); return; }   // 清空/乱填：恢复原值
      App.settings.tankCap = Math.min(1000000, n);                    // 上限可以填任意值（1～1000000）
      if (App.settings.tankCap > engine.MAX_TANKS) toast(`上限已设为 ${App.settings.tankCap}；单场实际最多模拟 ${engine.MAX_TANKS} 辆`);
      App.settings.tankCount = setTankCount(App.settings.tankCount, App.settings.tankCap);
      syncRosterLength(); renderRoster(); renderSettings(); saveSettings(); saveRoster();
    });
    $('tankPresets').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-n]');
      if (!btn) return;
      const n = +btn.dataset.n;
      App.settings.tankCap = Math.max(App.settings.tankCap, n);       // 档位超过当前上限时自动抬高上限
      App.settings.tankCount = setTankCount(n, App.settings.tankCap);
      syncRosterLength(); renderRoster(); renderSettings(); saveSettings(); saveRoster();
    });
    $('btnStart').addEventListener('click', () => startBattle());
    $('btnDemo').addEventListener('click', () => {
      App.settings.mode = 'arena';
      App.roster = ['b:猎手', 'b:疯狗', 'b:狙击手', 'b:哨兵', 'b:新兵', 'random'];
      App.settings.tankCount = setTankCount(6, App.settings.tankCap);   // 走统一夹取，不越过用户设置的上限
      syncRosterLength();
      saveRoster(); saveSettings();
      renderSettings(); renderRoster();
      startBattle();
    });
  }

  // 坦克数量：2（1v1）到上限（默认 40，可在大厅里改）
  function setTankCount(n, cap) {
    const hi = Math.max(2, Math.min(engine.MAX_TANKS, Math.round(+cap || engine.MAX_TANKS)));
    n = Math.round(+n || 0);
    if (!isFinite(n)) n = 6;
    return Math.max(2, Math.min(hi, n));
  }

  function isHuman() { return App.settings.mode === 'human'; }
  // 编队占几个格子：人机对战里第一个位置固定是真人。
  // 上限按 MAX_TANKS 夹住（真人也算一辆）：超过时 engine.createMatch 会截断坦克，
  // 而 brains 是按完整 cfgs 建的，两边下标一旦错位，策略就会套到别的坦克身上。
  function slotsNeeded() {
    const total = Math.max(2, Math.min(engine.MAX_TANKS, App.settings.tankCount));
    return Math.max(1, total - (isHuman() ? 1 : 0));
  }

  // 大厅复选框与局内按钮共用同一个开关
  function applyShowNamesUI() {
    const on = App.settings.showNames !== false;
    const btn = $('btnNames');
    if (btn) {
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.title = on ? '点击隐藏坦克名字' : '点击显示坦克名字';
    }
    const chk = $('chkNames');
    if (chk) chk.checked = on;
  }

  function renderSettings() {
    const s = App.settings;
    for (const btn of $('segMap').children) btn.classList.toggle('active', btn.dataset.v === s.mapSize);
    for (const btn of $('segMode').children) btn.classList.toggle('active', btn.dataset.v === s.mode);
    $('fieldArena').classList.toggle('hidden', s.mode !== 'arena');
    $('fieldSurvival').classList.toggle('hidden', s.mode === 'arena');
    $('inpDuration').value = s.duration;
    $('inpRounds').value = s.rounds;
    $('inpRoundTime').value = s.roundTime;
    $('chkItems').checked = !!s.items;
    $('chkLava').checked = s.lava !== false;
    $('chkNames').checked = s.showNames !== false;
    applyShowNamesUI();
    $('modeHint').textContent = s.mode === 'arena'
      ? '限时混战：得分 = 击杀 − 阵亡，时间到按得分排名。阵亡 3 秒后随机复活。'
      : s.mode === 'human'
        ? '人机对战：你开一辆坦克（鼠标指哪开哪、左键开炮），和 AI 同场竞技。规则同淘汰赛：阵亡不复活，每击毁一辆 +1 分，活到最后 +1 分。'
        : '淘汰赛：阵亡不复活，每击毁一辆 +1 分。只剩一人或时间到则换一张新迷宫进入下一回合。';
    $('inpSeed').value = s.seed;
    $('inpTankCount').max = Math.min(s.tankCap, engine.MAX_TANKS);
    $('inpTankCount').value = s.tankCount;
    $('inpTankCap').value = s.tankCap;
    $('lblTankCount').textContent = s.tankCount + (isHuman() ? '（含你，AI 占 ' + (s.tankCount - 1) + ' 辆）' : '');
    $('lblTankCap').textContent = s.tankCap;
    if ($('tankCapHint')) $('tankCapHint').textContent = s.tankCap > engine.MAX_TANKS
      ? `引擎单场最多模拟 ${engine.MAX_TANKS} 辆，超出的部分不会上场`
      : '';
    for (const btn of $('tankPresets').children) btn.classList.toggle('active', +btn.dataset.n === s.tankCount);
    const sp = s.lavaSpeed || 1;
    $('inpLavaSpeed').value = sp;
    $('lblLavaSpeed').textContent = String(sp) + '×';
  }

  // ============================================================ 大厅：编队
  function syncRosterLength() {
    const n = slotsNeeded();
    while (App.roster.length < n) App.roster.push('random');
    App.roster.length = n;
    // 清理已删除策略的引用
    for (let i = 0; i < App.roster.length; i++) {
      const id = App.roster[i];
      if (id !== 'random' && !findStrategy(id)) App.roster[i] = 'random';
    }
  }

  // 随机填充组：返回本次可被随机选中的策略列表
  function effectiveFillPool() {
    const all = allStrategies();
    if (!Array.isArray(App.settings.fillPool)) return all;
    const picked = new Set(App.settings.fillPool);
    return all.filter((s) => picked.has(s.id));
  }

  function updateFillPoolCount() {
    const all = allStrategies().length, n = effectiveFillPool().length;
    const el = $('fillPoolCount');
    if (el) el.textContent = `已选 ${n} / ${all} 个策略`;
  }

  function renderFillPool() {
    const host = $('fillPoolList');
    if (!host) return;
    const all = allStrategies();
    const picked = new Set(effectiveFillPool().map((s) => s.id));
    host.innerHTML = '';
    for (const s of all) {
      const row = document.createElement('label');
      row.className = 'fill-pool-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = s.id;
      cb.checked = picked.has(s.id);
      cb.addEventListener('change', () => {
        // 第一次手动勾选时，把“全部”落成一份显式名单
        const cur = new Set(effectiveFillPool().map((x) => x.id));
        if (cb.checked) cur.add(s.id); else cur.delete(s.id);
        App.settings.fillPool = Array.from(cur);
        saveSettings();
        renderFillPool();
      });
      const name = document.createElement('span');
      name.textContent = s.name + (s.author ? `（${s.author}）` : '');
      row.appendChild(cb);
      row.appendChild(name);
      host.appendChild(row);
    }
    updateFillPoolCount();
  }

  function bindRosterButtons() {
    $('btnFillRandom').addEventListener('click', () => {
      const pool = effectiveFillPool();
      if (!pool.length) {
        toast('随机填充组里没有策略：先展开“随机填充组”勾选几个', 'err');
        return;
      }
      for (let i = 0; i < App.roster.length; i++) App.roster[i] = pool[(Math.random() * pool.length) | 0].id;
      saveRoster(); renderRoster();
    });
    $('btnFillPoolAll').addEventListener('click', () => {
      App.settings.fillPool = allStrategies().map((s) => s.id);
      saveSettings(); renderFillPool();
    });
    $('btnFillPoolNone').addEventListener('click', () => {
      App.settings.fillPool = [];
      saveSettings(); renderFillPool();
    });
    $('btnClearRoster').addEventListener('click', () => {
      for (let i = 0; i < App.roster.length; i++) App.roster[i] = 'random';
      saveRoster(); renderRoster();
    });
  }

  function renderRoster() {
    syncRosterLength();
    const all = allStrategies();
    const host = $('rosterList');
    host.innerHTML = '';
    let offset = 0;
    if (isHuman()) {
      // 人机对战：1 号位固定是真人，不能换
      const row = document.createElement('div');
      row.className = 'roster-slot you';
      const idx = document.createElement('div');
      idx.className = 'idx'; idx.textContent = '1';
      const label = document.createElement('div');
      label.className = 'you-label'; label.textContent = '🖱 你（真人操控）';
      const dot = document.createElement('span');
      dot.className = 'dot'; dot.style.background = paletteColor(0); dot.title = '你的颜色';
      row.appendChild(idx); row.appendChild(label); row.appendChild(dot);
      host.appendChild(row);
      offset = 1;
    }
    App.roster.forEach((id, i) => {
      const row = document.createElement('div');
      row.className = 'roster-slot';
      const idx = document.createElement('div');
      idx.className = 'idx'; idx.textContent = i + 1 + offset;
      const sel = document.createElement('select');
      const optRandom = document.createElement('option');
      optRandom.value = 'random'; optRandom.textContent = '🎲 随机策略';
      sel.appendChild(optRandom);
      const g1 = document.createElement('optgroup'); g1.label = '内置策略';
      const g2 = document.createElement('optgroup'); g2.label = '我的策略';
      for (const s of all) {
        const o = document.createElement('option');
        o.value = s.id; o.textContent = s.name + (s.author ? `（${s.author}）` : '');
        (s.id.startsWith('b:') ? g1 : g2).appendChild(o);
      }
      sel.appendChild(g1); sel.appendChild(g2);
      sel.value = id;
      if (sel.value !== id) { sel.value = 'random'; App.roster[i] = 'random'; }
      sel.addEventListener('change', () => { App.roster[i] = sel.value; saveRoster(); });
      const dot = document.createElement('span');
      dot.className = 'dot'; dot.style.background = paletteColor(i); dot.title = '对战中的颜色';
      row.appendChild(idx); row.appendChild(sel); row.appendChild(dot);
      host.appendChild(row);
    });
    renderFillPool();
  }

  // ============================================================ 大厅：策略库
  function bindLibraryButtons() {
    $('btnNew').addEventListener('click', () => openEditor(null));
    $('btnImport').addEventListener('click', () => { if (!App.importing) $('fileImport').click(); });
    $('fileImport').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      // 一次只导入一个文件：连续选两个文件会让两条异步流程交错，同一策略被 push 两次
      if (App.importing) { toast('上一个导入还没完成，请稍候', 'warn'); return; }
      App.importing = true;
      if ($('btnImport')) $('btnImport').disabled = true;
      try {
        const text = await file.text();
        if (file.name.endsWith('.json')) {
          const data = JSON.parse(text);
          const list = Array.isArray(data) ? data : (data.customs || [data]);
          const imports = [];
          for (const item of list) {
            if (!item || typeof item.code !== 'string' || !item.name) continue;
            const chk = await R.compileAsync(item.code);
            if (!chk.ok) throw new Error(`「${item.name}」编译失败：${chk.error}`);
            imports.push({ id: newId(), name: item.name, author: item.author || '', desc: item.desc || '', code: item.code, updatedAt: Date.now() });
          }
          if (!imports.length) throw new Error('JSON 中没有可导入的策略');
          // 原子提交：全部编译通过才入库，避免“前几项进了、后面失败”留下半个导入
          App.customs.push(...imports);
          if (!saveCustoms()) throw new Error('策略已加入本局，但本地存储写入失败（刷新后会丢失）');
          renderLibrary(); renderRoster();
          toast(`成功导入 ${imports.length} 个策略`, 'ok');
        } else {
          const s = await parseStrategyText(text, file.name.replace(/\.\w+$/, ''));
          const chk = await R.compileAsync(s.code);
          if (!chk.ok) throw new Error('编译失败：' + chk.error);
          App.customs.push(Object.assign({ id: newId(), updatedAt: Date.now() }, s));
          if (!saveCustoms()) throw new Error('策略已加入本局，但本地存储写入失败（刷新后会丢失）');
          renderLibrary(); renderRoster();
          toast(`已导入策略「${s.name}」`, 'ok');
        }
      } catch (err) {
        renderLibrary(); renderRoster();   // 失败时按 App.customs 的真实状态重绘（原子导入下它没有半成品）
        toast('导入失败：' + err.message, 'err');
      } finally {
        App.importing = false;
        if ($('btnImport')) $('btnImport').disabled = false;
      }
    });
    $('btnExportAll').addEventListener('click', () => {
      if (!App.customs.length) { toast('还没有自定义策略', 'err'); return; }
      download(`tank-strategies-${Date.now()}.json`, JSON.stringify({ version: 1, customs: App.customs }, null, 2), 'application/json');
    });
  }

  function newId() { return 'c' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }

  function parseStrategyText(text, fallbackName) {
    if (/TankArena\s*\.\s*(builtin|register)\s*\(/.test(text)) {
      // 注册式文件需要“执行”才能取出策略函数体——绝不能在主线程跑（第三方文件可能死循环或乱动页面）。
      // 用策略检查 Worker（独立线程 + 硬超时）执行，拿回干净的花括号内代码。
      if (!TankBrains.createCheck) throw new Error('当前浏览器不支持在后台检查策略，无法导入该文件');
      const chk = TankBrains.createCheck();
      // 用完即弃：不 terminate 的话每个导入文件都会留下一个空转的 Worker
      return chk.runBuiltin(text).then((r) => {
        if (!r.ok) throw new Error('文件执行失败：' + r.error);
        const m = r.meta || {};
        return { name: m.name || fallbackName, author: m.author || '', desc: m.desc || '', code: r.code };
      }).finally(() => chk.dispose());
    }
    const name = (text.match(/\/\/\s*@name\s*:?\s*(.+)/) || [])[1];
    const author = (text.match(/\/\/\s*@author\s*:?\s*(.+)/) || [])[1];
    return Promise.resolve({ name: name ? name.trim() : fallbackName, author: author ? author.trim() : '', desc: '', code: text });
  }

  function download(filename, content, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: type || 'text/plain' }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // 轻提示：不打断操作，片刻后自动消失（kind 为 'ok' / 'err' 时换个边框色）
  function toast(msg, kind) {
    let host = document.getElementById('toastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toastHost';
      document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.classList.add('out'), 2400);
    setTimeout(() => el.remove(), 2900);
  }

  function exportStrategyJs(s) {
    const meta = { name: s.name, author: s.author, desc: s.desc };
    const src = '/**\n * ' + s.name + (s.author ? ' —— 作者 ' + s.author : '') + '\n' + (s.desc ? ' * ' + s.desc + '\n' : '') +
      ' * 导出于 ' + new Date().toLocaleString() + '\n */\n' +
      'TankArena.builtin(' + JSON.stringify(meta) + ', function strategy() {\n' + s.code + '\n});\n';
    download(s.name + '.strategy.js', src, 'text/javascript');
  }

  function renderLibrary() {
    const host = $('libraryBody');
    host.innerHTML = '';
    const group = (label, list, isBuiltin) => {
      const h = document.createElement('div');
      h.className = 'lib-group'; h.textContent = label;
      host.appendChild(h);
      for (const s of list) {
        const card = document.createElement('div');
        card.className = 'lib-card';
        const colorIdx = isBuiltin ? App.builtins.indexOf(s) : 0;
        card.innerHTML =
          '<div class="lib-head">' +
          `<span class="dot" style="background:${isBuiltin ? paletteColor(colorIdx) : '#a7f070'}"></span>` +
          `<span class="lib-name">${esc(s.name)}</span>` +
          `<span class="lib-author">${esc(s.author || '匿名')}</span>` +
          '</div>' +
          `<div class="lib-desc">${esc(s.desc || '（无描述）')}</div>`;
        const actions = document.createElement('div');
        actions.className = 'lib-actions';
        const mkBtn = (text, cls, fn) => {
          const b = document.createElement('button');
          b.className = 'btn small ' + cls; b.textContent = text;
          b.addEventListener('click', fn);
          actions.appendChild(b);
        };
        mkBtn('⚔ 编队', 'primary', () => {
          const slot = App.roster.indexOf('random');
          if (slot >= 0) App.roster[slot] = s.id;
          else if (App.roster.length < slotsNeeded()) {
            const next = setTankCount(App.settings.tankCount + 1, App.settings.tankCap);
            if (next > App.settings.tankCount) { App.settings.tankCount = next; App.roster.push(s.id); }
            else App.roster[0] = s.id;
          } else App.roster[0] = s.id;
          saveRoster(); saveSettings(); renderRoster(); renderSettings();
        });
        if (isBuiltin) {
          mkBtn('⧉ 复制', '', () => openEditor(null, { name: s.name + ' 副本', author: s.author, desc: s.desc, code: s.code }));
        } else {
          mkBtn('✎ 编辑', '', () => openEditor(s.id));
          mkBtn('⧉ 复制', '', () => openEditor(null, { name: s.name + ' 副本', author: s.author, desc: s.desc, code: s.code }));
          mkBtn('🗑 删除', 'danger', () => {
            if (!confirm(`删除策略「${s.name}」？`)) return;
            App.customs = App.customs.filter((c) => c.id !== s.id);
            saveCustoms(); renderLibrary(); renderRoster();
          });
        }
        mkBtn('⬇ 导出', 'ghost', () => exportStrategyJs(s));
        card.appendChild(actions);
        host.appendChild(card);
      }
    };
    group('—— 内置策略（示例，可复制后修改）——', App.builtins, true);
    group('—— 我的策略 ——', App.customs, false);
    if (!App.customs.length) {
      const p = document.createElement('div');
      p.className = 'lib-group';
      p.textContent = '（还没有自定义策略，点「新建」或复制一个内置策略改改看）';
      host.appendChild(p);
    }
  }

  // ============================================================ 编辑器
  function bindEditor() {
    $('btnEditorClose').addEventListener('click', closeEditor);
    $('btnCheck').addEventListener('click', async () => {
      const res = await checkEditorCode();
      showEditorMsg(res.ok ? '✓ 语法检查通过' : '✕ ' + res.error, res.ok);
    });
    $('btnEditorSave').addEventListener('click', saveEditor);
    $('editCode').addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const ta = e.target, s = ta.selectionStart, epos = ta.selectionEnd;
        ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(epos);
        ta.selectionStart = ta.selectionEnd = s + 2;
      }
    });
  }

  function openEditor(id, preset) {
    App.editor.id = id;
    const s = id ? App.customs.find((c) => c.id === id) : null;
    const src = s || preset || {};
    $('editorTitle').textContent = s ? '编辑策略' : '新建策略';
    $('editName').value = src.name || '';
    $('editAuthor').value = src.author || '';
    $('editDesc').value = src.desc || '';
    $('editCode').value = src.code != null ? src.code : NEW_TEMPLATE;
    showEditorMsg('');
    $('editorModal').classList.remove('hidden');
  }

  function closeEditor() { $('editorModal').classList.add('hidden'); }

  function checkEditorCode() {
    const code = $('editCode').value;
    if (!code.trim()) return Promise.resolve({ ok: false, error: '代码不能为空' });
    return R.compileAsync(code);   // 检查在 Worker 里跑：顶层死循环只会超时，不会冻住页面
  }

  async function saveEditor() {
    const name = $('editName').value.trim();
    if (!name) { showEditorMsg('✕ 请填写策略名称'); return; }
    // 快照表单与“这是哪一条策略”：编译要等 Worker，期间用户可能关窗、切到别的策略、或再点一次保存
    const editId = App.editor.id;
    const data = {
      name, author: $('editAuthor').value.trim(), desc: $('editDesc').value.trim(),
      code: $('editCode').value, updatedAt: Date.now(),
    };
    const token = App.editor.token = (App.editor.token || 0) + 1;
    $('btnEditorSave').disabled = true;
    let chk;
    try {
      chk = await checkEditorCode();
    } finally {
      $('btnEditorSave').disabled = false;
    }
    // 期间又发起了新的保存/换了编辑对象/关掉了窗口：这次的结果作废，避免把 A 的内容写到 B 上
    if (token !== App.editor.token || editId !== App.editor.id || $('editorModal').classList.contains('hidden')) return;
    if (!chk || !chk.ok) { showEditorMsg('✕ 编译失败：' + ((chk && chk.error) || '未知错误')); return; }
    if (editId) {
      const s = App.customs.find((c) => c.id === editId);
      if (s) Object.assign(s, data);
      else App.customs.push(Object.assign({ id: editId }, data));
    } else {
      App.customs.push(Object.assign({ id: newId() }, data));
    }
    if (!saveCustoms()) toast('⚠ 策略已创建，但本地存储写入失败（刷新后会丢失）', 'err');
    renderLibrary(); renderRoster();
    closeEditor();
  }

  function showEditorMsg(text, ok) {
    const el = $('editorMsg');
    el.classList.toggle('hidden', !text);
    el.classList.toggle('ok', !!ok);
    el.textContent = text;
  }

  // ============================================================ 规则弹窗 / 速查
  // 弹窗无障碍：打开时记下焦点、设为 dialog 并把焦点移进去；Esc 或关闭后把焦点还回去。
  // 以前 Esc 关不掉、关闭后焦点掉到 body，键盘用户在弹窗和大厅之间来回 Tab。
  const MODALS = ['editorModal', 'rulesModal', 'resultModal'];
  const modalStack = [];
  function setModalA11y(id) {
    const m = $(id);
    if (!m) return;
    if (!m.__closer) {
      // 关闭按钮各自有监听器；这里只负责 Esc 关闭时的兜底：没有专门关闭按钮的弹窗直接隐藏
      m.__closer = () => { m.classList.add('hidden'); };
    }
  }
  function releaseModal(m) {
    const i = modalStack.indexOf(m);
    if (i >= 0) modalStack.splice(i, 1);
    m.removeAttribute('aria-modal');
    const back = m.__returnFocus;
    m.__returnFocus = null;
    // 只把焦点还给仍然可见的元素（打开弹窗的按钮可能已被重绘移除）
    if (back && back.isConnected && typeof back.focus === 'function') { try { back.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
  }
  function watchModal(id) {
    const m = $(id);
    if (!m) return;
    setModalA11y(id);
    m.setAttribute('role', 'dialog');
    const title = m.querySelector('h2');
    if (title) m.setAttribute('aria-labelledby', title.id || (title.id = id + 'Title'));
    m.setAttribute('aria-modal', 'true');
    m.tabIndex = -1;
    if (modalStack[modalStack.length - 1] !== m) {
      m.__returnFocus = document.activeElement;
      modalStack.push(m);
      // 等一帧再聚焦：元素刚显示出来时部分浏览器还不可聚焦
      requestAnimationFrame(() => {
        if (m.classList.contains('hidden')) return;
        const el = m.querySelector('input, textarea, button');
        try { if (el) el.focus({ preventScroll: true }); else m.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      });
    }
  }
  function watchModals() {
    for (const id of MODALS) {
      const m = $(id);
      if (!m) continue;
      setModalA11y(id);
      // 用属性观察代替在每处打开/关闭的地方加样板：弹窗显隐都是切 .hidden。
      // 注意去掉 role="dialog" 要在离开 aria-modal 时一起做，避免焦点已回大厅、屏幕阅读器还认为在弹窗里。
      new MutationObserver(() => { if (!m.classList.contains('hidden')) watchModal(id); else if (modalStack.indexOf(m) >= 0) releaseModal(m); })
        .observe(m, { attributes: true, attributeFilter: ['class'] });
      if (!m.classList.contains('hidden')) watchModal(id);
    }
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !modalStack.length) return;
      const m = modalStack[modalStack.length - 1];
      e.preventDefault();
      const btn = m.querySelector('#btnEditorClose, #btnRulesClose, #btnResultLobby, .modal-close');
      if (btn) btn.click(); else m.classList.add('hidden');
    });
  }

  function bindModals() {
    $('btnNet').addEventListener('click', () => window.TankNet.openModal());
    $('btnRules').addEventListener('click', () => $('rulesModal').classList.remove('hidden'));
    $('btnRulesClose').addEventListener('click', () => $('rulesModal').classList.add('hidden'));
    for (const id of ['editorModal', 'rulesModal', 'netModal']) {
      $(id).addEventListener('click', (e) => { if (e.target === $(id)) $(id).classList.add('hidden'); });
    }
    watchModals();
  }

  function buildCheatSheet() {
    const P = engine.PHYS;
    $('cheatsheetBody').innerHTML =
      '<pre>onTick(me, world, api) → 每个模拟 tick(1/30s) 调用一次\n返回 { move: -1~1(负=倒车), turn: -1~1(转向), fire: true/false }\n可选 onStart(api)：每回合开始时调用一次</pre>' +
      '<h4>me（自己，只读）</h4>' +
      '<table><tr><th>字段</th><th>说明</th></tr>' +
      '<tr><td>id name x y angle</td><td>编号 / 名字 / 坐标(像素) / 朝向(弧度，0=向右)</td></tr>' +
      `<tr><td>hp maxHp</td><td>生命（默认 ${P.maxHp}）</td></tr>` +
      `<tr><td>cooldown bullets maxBullets</td><td>炮管冷却(s) / 在场子弹数 / 上限(${P.maxBullets}，速射时 6)</td></tr>` +
      '<tr><td>speed turnSpeed</td><td>当前移动/转向速度（含加速buff）</td></tr>' +
      '<tr><td>effects</td><td>身上 buff 列表 [{type, remaining}]</td></tr>' +
      '<tr><td>shield cloaked protected blocked</td><td>护盾 / 隐身 / 出生保护 / 本tick撞墙</td></tr>' +
      '<tr><td>move turn</td><td>上一个 tick 实际执行的移动/转向输入</td></tr>' +
      `<tr><td>idle idleLeft</td><td>罚站：原地不动了多久(s) / 距第一次掉血还有几秒（满 ${P.idleBurn} 秒开始累计、第 ${P.idleBurn + P.idlePeriod} 秒见血；离开 ${P.idleRadius} 像素才算动过）</td></tr>` +
      '<tr><td>anchorX anchorY</td><td>判定“原地”的锚点坐标，离它够远罚站计时才会清零</td></tr>' +
      '<tr><td>inLava</td><td>自己是否站在熔岩里（关闭熔岩蔓延时恒为 false）</td></tr>' +
      '<tr><td>cell kills deaths score</td><td>所在格 / 击杀 / 阵亡 / 得分</td></tr></table>' +
      '<h4>world</h4>' +
      '<table><tr><th>字段</th><th>说明</th></tr>' +
      '<tr><td>tick time dt timeLeft</td><td>帧号 / 对局时间 / 步长 / 本局或本回合剩余时间</td></tr>' +
      '<tr><td>mode phase round rounds</td><td>arena 限时混战 / survival 淘汰赛 / score 无限积分；阶段 playing·roundEnd·over；当前回合 / 总回合</td></tr>' +
      '<tr><td>respawn</td><td>阵亡后是否复活（限时混战 true，淘汰赛 false）</td></tr>' +
      '<tr><td>cols rows cellSize width height</td><td>迷宫格数 / 格边长(32) / 世界大小</td></tr>' +
      '<tr><td>map</td><td>静态地图 {cols,rows,cellSize,width,height,walls[]}</td></tr>' +
      '<tr><td>wallsOpen</td><td>迷宫内部隔墙是否已全部消失（决胜时刻；此时 walls 只剩 4 面边界墙）</td></tr>' +
      '<tr><td>sudden</td><td>决胜时刻信息（未进入时 null）：left 剩余秒数 · total 总秒数 · drainEvery 每几秒掉 1 血 · nextDrain 距下次掉血秒数</td></tr>' +
      '<tr><td>zone</td><td>熔岩圈（关闭时 null）：level 当前圈数 · maxLevel · interval · nextIn 距下一圈秒数 · burn 泡在熔岩里每几秒扣 1 血 · x0 y0 x1 y1 安全区矩形（格子坐标）</td></tr>' +
      '<tr><td>enemies[]</td><td>未隐身的敌人：id name x y angle hp vx vy shield protected idle color effects[]</td></tr>' +
      '<tr><td>bullets[]</td><td>所有子弹：id owner x y angle speed vx vy r kind ghost bounces age life</td></tr>' +
      '<tr><td>items[]</td><td>场上道具：type x y cx cy ttl</td></tr>' +
      '<tr><td>beams[]</td><td>正在发光的激光束（points 折线）</td></tr>' +
      '<tr><td>standings[]</td><td>战况摘要（按 id 排列，不是名次）id name author kills deaths score hp alive</td></tr></table>' +
      '<h4>api（工具函数）</h4>' +
      '<table><tr><th>方法</th><th>说明</th></tr>' +
      '<tr><td>dist angleTo angleDiff</td><td>距离 / 方位角 / 角度差</td></tr>' +
      '<tr><td>clamp normalizeAngle random</td><td>数值工具（random 为策略专属随机源）</td></tr>' +
      '<tr><td>lineOfSight(x1,y1,x2,y2)</td><td>两点间有没有墙</td></tr>' +
      '<tr><td>raycast(x,y,angle,dist)</td><td>射线打墙 → {x,y,dist,nx,ny}</td></tr>' +
      '<tr><td>traceBullet(x,y,angle,{bounces,maxDist})</td><td>追踪整条弹道(含反弹) → {points,length,contacts}</td></tr>' +
      '<tr><td>segPointDist(x1,y1,x2,y2,px,py)</td><td>点到线段距离</td></tr>' +
      '<tr><td>wallAt(x,y,r)</td><td>圆是否撞墙</td></tr>' +
      '<tr><td>cellAt cellCenter canMove neighbors</td><td>格子坐标 / 格中心 / 格间通行 / 邻格</td></tr>' +
      '<tr><td>findPath(x1,y1,x2,y2)</td><td>寻路+拉直 → 途经点数组（自带缓存）。能绕开熔岩就绝不穿熔岩；目标在熔岩里时终点换成最近的安全格</td></tr>' +
      '<tr><td>goTo(x,y,{forward,arrive})</td><td>沿迷宫路径朝目标走一步 → {move,turn,arrived,path,wp}（最省事的走位方法；arrived 为 true 时换个目标）</td></tr>' +
      '<tr><td>driveTo(x,y,{throughLava,forward,arrive})</td><td>直线驾驶到点 → {move,turn,arrived}（自动前进/倒车；执行撤离路线时加 throughLava:true）</td></tr>' +
      '<tr><td>cellDistance reachable</td><td>迷宫格数距离 / 是否连通（熔岩格和快被淹的格子算得很远，适合比较路线安全性）</td></tr>' +
      '<tr><td>aimAt(x,y,tol)</td><td>瞄准 → {turn,aligned,angleDiff}</td></tr>' +
      '<tr><td>simulate(action,sec)</td><td>前向模拟自己 → {x,y,angle,path,blocked}</td></tr>' +
      '<tr><td>stuck</td><td>属性：卡住（撞墙不动）了多少秒</td></tr>' +
      '<tr><td>leaveSpot()</td><td>罚站自保：快掉血时给出“转过去并直线开出去”的 {move,turn}，走不开返回 null</td></tr>' +
      '<tr><td>inLava(x,y) zoneFloodIn(x,y)</td><td>该点是否在熔岩里 / 该点还有几秒被淹（淹不到为 Infinity）</td></tr>' +
      '<tr><td>zonePlan()</td><td>熔岩撤离建议 {urgent,in,eta,target,path}；urgent 为 true 时应立刻沿 path 走。关闭熔岩时为 null</td></tr>' +
      '<tr><td>zoneViable(x,y) safePoint(x,y)</td><td>现在绕去该点之后还来不来得及撤回安全区 / 按路程最近的安全格中心</td></tr>' +
      '<tr><td>randomCell(minDist)</td><td>随机挑一个安全、可达的格子中心（离自己至少 minDist 格）</td></tr>' +
      '<tr><td>debug.line/circle/rect/path/text</td><td>调试图层（监视器开启时显示）</td></tr>' +
      '<tr><td>log(...)</td><td>打印到策略监视器（每 tick 限 6 条）</td></tr></table>' +
      '<h4>关键物理常数（完整见 api.physics）</h4>' +
      `<table><tr><td>坦克半径</td><td>${P.tankRadius}</td><td>子弹速度</td><td>${P.bulletSpeed} px/s</td></tr>` +
      `<tr><td>移动速度</td><td>${P.tankSpeed} px/s</td><td>射击间隔</td><td>${P.fireCooldown}s</td></tr>` +
      `<tr><td>转向速度</td><td>${P.turnSpeed} rad/s</td><td>子弹反弹</td><td>${P.bulletBounces} 次</td></tr>` +
      `<tr><td>生命</td><td>${P.maxHp}</td><td>在场子弹上限</td><td>${P.maxBullets}</td></tr>` +
      `<tr><td>罚站判定半径</td><td>${P.idleRadius} px</td><td>罚站掉血</td><td>满 ${P.idleBurn + P.idlePeriod}s 首次扣 1，之后每 ${P.idlePeriod}s 扣 1</td></tr></table>`;
  }

  function buildRules() {
    const items = Object.entries(engine.ITEM_TYPES).map(([k, v]) =>
      `<tr><td><b>${v.name}</b></td><td>${v.desc}</td><td>${v.duration ? v.duration + 's' : '立即'}</td></tr>`).join('');
    const P = engine.PHYS;
    $('rulesBody').innerHTML =
      '<h4>是什么</h4>' +
      '<p>迷宫坦克对战：所有坦克都由「策略」（一段 JavaScript）自动操控，没有真人操作，用来比拼不同 AI / 不同算法写出的策略谁更强。' +
      '地图每局随机生成（递归回溯迷宫 + 环路 + 开阔房间，正中是一块互相连通的中央竞技场），出生点随机分散，子弹可以反弹，场上会随机刷出道具。' +
      '策略在局外编辑、保存、反复使用——你可以让其他 AI 帮你写策略（把 RULES.md 发给它），然后在这里排兵布阵。</p>' +
      '<h4>三种模式</h4>' +
      '<p><b>限时混战</b>：固定时间内混战，阵亡 3 秒后随机复活（远离其他坦克），得分 = 击杀 − 阵亡，时间到按得分排名。<br>' +
      '<b>淘汰赛</b>：阵亡不复活，每击毁一辆坦克 +1 分；一个回合活到最后的坦克额外 +1 分。只剩一人或时间到，本回合结束，换一张全新迷宫进入下一回合，打满设定的回合数后按总分排名。<br>' +
      '<b>无限积分</b>（联机房间）：阵亡不复活，击杀 +1 分、活到最后再 +1 分；本局只剩 1 人并保持 5 秒后结算，2.5 秒后自动开下一局。<br>' +
      '<b>决胜时刻</b>：淘汰赛与无限积分中，熔岩收完最后一圈后立刻进入决胜时刻——迷宫内部的隔墙全部消失（只留地图边界），所有人暴露在开阔地里自由乱斗；此后每 5 秒全场所有坦克生命 −1，直到决出唯一的幸存者。淘汰赛最多再打 45 秒；无限积分没有 45 秒上限，直到只剩 1 人。如果同一次掉血会让所有剩余坦克一起耗尽生命，则战功最高的那位保留 1 点生命，成为最后的胜者。策略可以用 <code>world.sudden</code> 感知决胜时刻、用 <code>world.wallsOpen</code> 判断隔墙是否已消失。</p>' +
      '<h4>熔岩蔓延（可开关）</h4>' +
      '<p>开启后，从对局（回合）进行到 30% 时刻起，地图外圈的格子会一圈一圈变成熔岩，逼所有人向中央决战。' +
      `泡在熔岩里每 1.5 秒扣 1 点生命，被熔岩烧毁不算自灭、也没有人拿到击杀。限时混战里熔岩最多收掉地图的一部分（留出足够大的战场），淘汰赛/无限积分里会一直收到中央竞技场（高 3 行，宽度随地图为小 11 / 中 13 / 大 15 格）。` +
      '下一圈要被淹的格子会提前闪烁，策略可以用 <code>api.zonePlan()</code> 得到撤离路线（每收一圈之前，下一圈的安全区内部保证互相连通）。</p>' +
      '<h4>不要原地不动</h4>' +
      `<p>在一小片范围内（半径 ${P.idleRadius} 像素）停留超过 ${P.idleWarn} 秒会收到警告（坦克下方出现倒计时环），满 ${P.idleBurn} 秒开始累计罚站时间，第 ${P.idleBurn + P.idlePeriod} 秒第一次扣 1 点生命，之后每 ${P.idlePeriod} 秒扣 1 点，直到离开。` +
      '原地打转、来回抖动都算没动。熔岩把安全区压得很小时这条规则自动暂停。策略可以用 <code>me.idle</code> 查看自己停了多久，用 <code>api.leaveSpot()</code> 拿到脱身动作。</p>' +
      '<h4>战斗规则</h4>' +
      '<p>· 每辆坦克 3 点生命，被子弹（含反弹弹、别人的和自己的）打中扣 1 点，激光同理。<br>' +
      '· 子弹撞墙反弹（普通弹 6 次；重炮 4 次、追踪弹 5 次、弹跳道具 8 次），弹道用 <code>api.traceBullet</code> 可以完整预测。<br>' +
      '· 出生有 1.5 秒保护（虚线圈），开炮立即解除。<br>' +
      '· 隐身状态的坦克不会出现在敌人的 enemies 里，但它的子弹看得见。<br>' +
      '· 策略每次 onTick 超过 150ms 记一次超时，连续 3 次视为死循环，该坦克的策略会被停用（原地不动，直到被罚站规则淘汰）。<br>' +
      '· 回合结束瞬间胜负立即结算发奖；但已在空中的子弹不会消失，会在等待画面里继续飞行并<b>照常计分</b>（“最后一击也算数”，设计机制，详见 RULES.md）。</p>' +
      '<h4>道具（随机刷新，走过去自动拾取）</h4>' +
      `<table><tr><th>道具</th><th>效果</th><th>持续</th></tr>${items}</table>` +
      '<h4>策略接口</h4>' +
      '<p>策略必须定义 <code>function onTick(me, world, api) { return {move, turn, fire}; }</code>，可选 <code>onStart(api)</code>（对局开始和每个新回合开始时调用）与 <code>meta</code>。完整字段见下方速查。</p>' +
      '<h4>本地批量评测（可选）</h4>' +
      '<pre>node tools/simulate.js strategies/hunter.js "my-bot.js*3" --matches 10 --time 180\n' +
      'node tools/simulate.js a.js b.js c.js --mode survival --rounds 10 --round-time 60 --no-lava\n' +
      'node tools/test-engine.js        # 引擎自检</pre>' +
      '<p>完整规则文档见项目根目录 <code>RULES.md</code>（可直接发给其他 AI）。</p>';
  }

  // 侧栏空间有限：每个道具一行短说明，完整效果仍以规则弹窗里的 desc 为准
  function buildItemLegend() {
    const box = $('itemLegend');
    if (!box) return;
    const brief = {
      rapid: '射速提升，弹上限 6', spread: '每次射击 3 发扇形',
      big: '大弹穿透，反弹 4 次', laser: '瞬间命中的反弹光束',
      homing: '自动拐向视野内敌人', shield: '抵挡一次伤害',
      speed: '移速与转向大幅提升', bounce: '反弹 8 次，存活 12s',
      ghost: '穿墙直飞 1.5s', cloak: '敌方策略看不见你',
      repair: '恢复 2 点生命',
    };
    box.innerHTML = Object.entries(engine.ITEM_TYPES).map(([type, v]) => {
      const dur = v.duration ? v.duration + 's' : '立即';
      const sprite = sprites.items[type];
      const icon = sprite && sprite.toDataURL ? sprite.toDataURL() : '';
      return `<div class="item-row" title="${esc(v.name)}：${esc(v.desc)}（${dur}）">` +
        `<img class="item-ico" src="${icon}" alt="" width="12" height="12">` +
        `<span class="item-head"><span class="item-name">${esc(v.name)}</span><span class="item-dur">${dur}</span></span>` +
        `<span class="item-desc">${esc(brief[type] || v.desc)}</span></div>`;
    }).join('');
  }

  // ============================================================ 对战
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
      applyShowNamesUI();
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

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

  function fmtTime(t) {
    // 快照缺失时 st.time 可能是 undefined：直接 toFixed 会显示 "0NaN"，列宽也会错位
    const v = Number.isFinite(t) ? Math.max(0, t) : 0;
    if (v >= 600) { const m = Math.floor(v / 60); return m + ':' + (v - m * 60).toFixed(1).padStart(4, '0'); }
    const s = v.toFixed(1);
    return (s.length < 5 ? '0'.repeat(5 - s.length) : '') + s + 's';
  }

  // 只在内容真的变了的时候才写 DOM（对战页每秒要刷新好几次 HUD，整块重建 innerHTML 既费 CPU 又会打断点击/hover）
  function setText(el, v) { if (el.__v !== v) { el.__v = v; el.textContent = v; } }
  function setHtml(el, v) { if (el.__v !== v) { el.__v = v; el.innerHTML = v; } }
  function setStyle(el, prop, v) { const k = '__s_' + prop; if (el[k] !== v) { el[k] = v; el.style[prop] = v; } }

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

  let lastInfo = '';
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

  // 得分：限时混战 = 击杀 − 阵亡；淘汰赛 = 击杀 + 1 × 回合胜；无限积分 = 击杀 + 1 × 局胜（与引擎 scoreOf 一致）
  function scoreOf(st, t) {
    if (st.mode === 'arena') return t.kills - t.deaths;
    const bonus = (st.config && st.config.winBonus != null) ? st.config.winBonus : engine.WIN_BONUS;
    return t.kills + bonus * (t.wins || 0);
  }
  function fmtScore(v) {
    // 联机结算来自服务器，老版本/字段缺失时可能是 undefined，不能显示成 "+undefined"
    const n = Number.isFinite(+v) ? +v : 0;
    return (n >= 0 ? '+' : '') + n;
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

  boot();
})();
