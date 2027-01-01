/**
 * app-editor.js —— 策略编辑器、弹窗无障碍、API 速查、规则说明与道具图鉴
 */
'use strict';

(function () {
  const App = (window.__TankApp = window.__PTA = window.__PTA || {});
  const { $, esc, toast, newId } = App.util;
  const { engine, R, sprites } = App.core;
  const { saveCustoms } = App.storage;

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
    App.lobby.renderLibrary(); App.lobby.renderRoster();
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

  App.editorApi = {
    bindEditor, openEditor, closeEditor,
    bindModals, buildCheatSheet, buildRules, buildItemLegend,
  };
})();
