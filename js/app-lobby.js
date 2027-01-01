/**
 * app-lobby.js —— 大厅界面：对战设置 / 参赛编队与随机填充组 / 策略库与导入导出
 */
'use strict';

(function () {
  const App = (window.__TankApp = window.__PTA = window.__PTA || {});
  const { $, esc, toast, download, newId } = App.util;
  const { engine, R } = App.core;
  const {
    allStrategies, paletteColor, setTankCount, isHuman, slotsNeeded, syncRosterLength,
    saveCustoms, saveSettings, saveRoster,
  } = App.storage;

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
    $('btnStart').addEventListener('click', () => App.battleApi.startBattle());
    $('btnDemo').addEventListener('click', () => {
      App.settings.mode = 'arena';
      App.roster = ['b:猎手', 'b:疯狗', 'b:狙击手', 'b:哨兵', 'b:新兵', 'random'];
      App.settings.tankCount = setTankCount(6, App.settings.tankCap);   // 走统一夹取，不越过用户设置的上限
      syncRosterLength();
      saveRoster(); saveSettings();
      renderSettings(); renderRoster();
      App.battleApi.startBattle();
    });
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
    $('btnNew').addEventListener('click', () => App.editorApi.openEditor(null));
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
          mkBtn('⧉ 复制', '', () => App.editorApi.openEditor(null, { name: s.name + ' 副本', author: s.author, desc: s.desc, code: s.code }));
        } else {
          mkBtn('✎ 编辑', '', () => App.editorApi.openEditor(s.id));
          mkBtn('⧉ 复制', '', () => App.editorApi.openEditor(null, { name: s.name + ' 副本', author: s.author, desc: s.desc, code: s.code }));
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

  App.lobby = {
    bindSettings, bindRosterButtons, bindLibraryButtons,
    applyShowNamesUI, renderSettings, renderRoster, renderLibrary, renderFillPool,
  };
})();
