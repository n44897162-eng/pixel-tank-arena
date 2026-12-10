/**
 * Qwen 4 Max —— 生存优先的中距离射手
 * 作者：Alibaba
 *
 * 思路：
 *  1) 不送优先：每 tick 用匀速直线外推所有子弹（含自己反弹回来的），0.75 秒内会擦到我的一律
 *     先侧向闪避（垂直弹道方向、避开墙和熔岩），闪避时炮口碰巧对准敌人也顺手开火。
 *  2) 中距离交战：选“有视线 + 残血 + 近”的敌人，用 vx/vy 提前量瞄准；对准后先 traceBullet
 *     检查反弹弹道会不会扫回自己，安全才开炮。距离控制在 150px 左右，远追近退。
 *  3) 熔岩跑圈：zonePlan 结果缓存 8 tick，urgent 或余量不足立刻 goTo 最终安全区；
 *     巡逻/捡道具全部用 zoneViable / randomCell 过滤，绝不贴边贪。
 *  4) 道具顺路才捡：按价值/距离打分，只捡 300px 内、绕路不多、且拿完来得及撤圈的；
 *     残血时维修权重拉满。绝不为一个道具横穿地图。
 *  5) 防罚站：战斗中 idle>3.5 秒主动挪到邻格（真实位移>24px），idleLeft 告急用 leaveSpot 兜底。
 *  6) 卡墙自恢复：api.stuck 超阈值就倒车半秒并清空缓存目标；决胜时刻拆墙后立刻作废所有旧路径。
 *  7) 模式自适应：限时混战主动追猎换击杀；淘汰赛残血 1v1/1v2 时拉开距离保回合胜(+3)；
 *     出生保护期内绝不提前开火（开火会解除保护）。
 *
 * 预计弱点：60 辆大混战里贴脸乱弹多，闪避偶尔会被两发交叉弹夹住；
 *          决胜时刻全场掉血节奏下，若维修道具刷在对手一侧会比较被动。
 */
TankArena.builtin({
  name: 'Qwen 4 Max',
  author: 'Alibaba',
  desc: '生存优先的中距离射手：躲弹、跑圈、顺路捡道具，弹道自检后才开火',
}, function strategy() {
  // ---- 模块级状态（onStart 每回合重置）----
  let patrolGoal = null, patrolTick = 0;     // 巡逻目标
  let itemGoal = null, itemTick = 0;         // 道具目标（缓存决策，避免每 tick 寻路）
  let huntGoal = null, huntTick = 0;         // 追猎目标（无视线时逼近最近敌人）
  let repGoal = null, repTick = 0;           // 防罚站挪窝目标
  let zp = null, zpTick = -99;               // zonePlan 缓存
  let escapeUntil = 0;                       // 卡墙倒车窗口
  let sawWallsOpen = false;                  // 决胜时刻拆墙标记
  let lastRound = -1;

  function onStart(api) {
    patrolGoal = null; patrolTick = 0;
    itemGoal = null; itemTick = 0;
    huntGoal = null; huntTick = 0;
    repGoal = null; repTick = 0;
    zp = null; zpTick = -99;
    escapeUntil = 0; sawWallsOpen = false;
  }

  function has(me, t) {
    for (const e of me.effects) if (e.type === t) return true;
    return false;
  }

  // ---- 子弹威胁检测：找出 0.75 秒内最先到我身边的那发 ----
  function incoming(me, world, api) {
    let best = null, bestT = Infinity;
    for (const b of world.bullets) {
      if (b.owner === me.id && b.age < 0.3) continue; // 自己的新弹有自伤保护
      const sp2 = b.vx * b.vx + b.vy * b.vy;
      if (sp2 < 1) continue;
      const rx = me.x - b.x, ry = me.y - b.y;
      const t = (rx * b.vx + ry * b.vy) / sp2; // 最近接近时刻
      if (t < 0 || t > 0.75) continue;
      const px = rx - b.vx * t, py = ry - b.vy * t;
      const pd = Math.sqrt(px * px + py * py);
      if (pd < 7 + b.r + 5 && t < bestT) { bestT = t; best = { b, px, py }; }
    }
    return best;
  }

  // ---- 闪避：垂直弹道往远离弹道线的一侧挪，墙/熔岩挡路就换边，再不行沿弹道方向逃 ----
  function dodge(me, world, api, th) {
    const b = th.b;
    const sp = Math.sqrt(b.vx * b.vx + b.vy * b.vy);
    let nx = -b.vy / sp, ny = b.vx / sp;
    const side = (th.px * nx + th.py * ny) >= 0 ? 1 : -1;
    nx *= side; ny *= side;
    const step = 28;
    let cx = me.x + nx * step, cy = me.y + ny * step;
    if (api.wallAt(cx, cy, 8) || api.inLava(cx, cy)) { cx = me.x - nx * step; cy = me.y - ny * step; }
    if (api.wallAt(cx, cy, 8) || api.inLava(cx, cy)) {
      cx = me.x + (b.vx / sp) * step; cy = me.y + (b.vy / sp) * step; // 顺着弹道跑，拉开距离
      if (api.wallAt(cx, cy, 8) || api.inLava(cx, cy)) return null;   // 三面堵死，交给别的逻辑
    }
    const cmd = api.driveTo(cx, cy, { arrive: 2 });
    return { move: cmd.move, turn: cmd.turn };
  }

  // ---- 顺手一炮：炮口已经大致对准某个可见敌人就打（不改变转向）----
  function opportunisticFire(me, world, api) {
    if (me.protected || me.cooldown > 0 || me.bullets >= me.maxBullets) return false;
    for (const e of world.enemies) {
      if (e.hp <= 0 || e.protected) continue;
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (d > 340) continue;
      if (Math.abs(api.angleDiff(me.angle, api.angleTo(me.x, me.y, e.x, e.y))) > 0.055) continue;
      if (!has(me, 'ghost') && !api.lineOfSight(me.x, me.y, e.x, e.y)) continue;
      const hit = api.raycast(me.x, me.y, me.angle, 30);
      if (hit && hit.dist < 18) continue; // 贴墙开火容易吃回弹
      return true;
    }
    return false;
  }

  // ---- 弹道自检：反弹后的折线会不会扫回自己（RULES 常见坑 #8）----
  function shotSafe(me, api) {
    const mx = me.x + Math.cos(me.angle) * 10;
    const my = me.y + Math.sin(me.angle) * 10;
    const tr = api.traceBullet(mx, my, me.angle, { bounces: 3, maxDist: 800 });
    if (!tr || !tr.points) return true;
    const pts = tr.points;
    for (let i = 1; i < pts.length - 1; i++) {
      const r = api.segPointDist(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, me.x, me.y);
      if (r.d < 14) return false;
    }
    return true;
  }

  // ---- 选交战目标：有视线 + 残血优先 + 近优先 ----
  function pickTarget(me, world, api) {
    let best = null, bs = Infinity;
    for (const e of world.enemies) {
      if (e.hp <= 0 || e.protected) continue;
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (d > 420) continue;
      if (!api.lineOfSight(me.x, me.y, e.x, e.y)) continue;
      const s = d + e.hp * 60 - (e.hp === 1 ? 80 : 0);
      if (s < bs) { bs = s; best = e; }
    }
    return best;
  }

  // ---- 道具价值 ----
  function itemValue(t, me) {
    switch (t) {
      case 'repair': return me.hp <= 1 ? 20 : (me.hp < 3 ? 10 : 0);
      case 'shield': return 9;
      case 'rapid': return 8;
      case 'laser': return 8;
      case 'spread': return 7;
      case 'homing': return 7;
      case 'big': return 6;
      case 'ghost': return 5;
      case 'speed': return 5;
      case 'bounce': return 4;
      case 'cloak': return 3;
      default: return 2;
    }
  }

  function pickItem(me, world, api) {
    let best = null, bs = 0;
    for (const it of world.items) {
      const d = api.dist(me.x, me.y, it.x, it.y);
      if (d > 300) continue;
      const v = itemValue(it.type, me);
      if (v <= 0) continue;
      if (!api.zoneViable(it.x, it.y)) continue;
      const s = v * 40 / (d + 40);
      if (s > bs) { bs = s; best = it; }
    }
    if (best) {
      const cd = api.cellDistance(me.x, me.y, best.x, best.y);
      const d = api.dist(me.x, me.y, best.x, best.y);
      if (!isFinite(cd) || cd > d / 32 + 8) return null; // 看着近、绕路远的不要
    }
    return best;
  }

  function onTick(me, world, api) {
    const tick = world.tick;

    // 回合切换 / 决胜拆墙：旧路径与掩体全部作废
    if (world.round !== lastRound) { lastRound = world.round; onStart(api); }
    if (world.wallsOpen && !sawWallsOpen) {
      sawWallsOpen = true;
      patrolGoal = null; itemGoal = null; huntGoal = null; repGoal = null;
    }

    // 0) 卡墙自恢复：倒车半秒，清掉害我顶墙的目标
    if (api.stuck > 0.5 && tick >= escapeUntil) {
      escapeUntil = tick + 15;
      patrolGoal = null; itemGoal = null; huntGoal = null; repGoal = null;
    }
    if (tick < escapeUntil) {
      return { move: -1, turn: 0.7, fire: false };
    }

    // 1) 熔岩撤离（zonePlan 缓存 8 tick，泡在熔岩里时 2 tick 一刷）
    if (world.zone) {
      const gap = me.inLava ? 2 : 8;
      if (tick - zpTick >= gap) { zp = api.zonePlan(); zpTick = tick; }
    } else { zp = null; }
    const mustEvac = zp && (zp.urgent || me.inLava || (isFinite(zp.in) && zp.in < zp.eta + 2));
    if (mustEvac) {
      const g = api.goTo(zp.target.x, zp.target.y, { forward: true, arrive: 8 });
      return { move: g.move, turn: g.turn, fire: opportunisticFire(me, world, api) };
    }

    // 2) 躲子弹：优先级高于一切进攻动作
    const th = incoming(me, world, api);
    if (th) {
      const dd = dodge(me, world, api, th);
      if (dd) return { move: dd.move, turn: dd.turn, fire: opportunisticFire(me, world, api) };
    }

    // 3) 罚站兜底：官方自保动作
    if (me.idleLeft <= 2.5) {
      const esc = api.leaveSpot();
      if (esc) return { move: esc.move, turn: esc.turn, fire: false };
    }

    // 出生保护期：不开火（开火立刻解除保护），先走到安全位置
    const keepProtected = me.protected;

    // 4) 交战
    const target = pickTarget(me, world, api);
    if (target && !keepProtected) {
      const d = api.dist(me.x, me.y, target.x, target.y);
      const homing = has(me, 'homing');
      const bs = homing ? 80 : 120;
      // 提前量瞄准（阻尼 0.85，防止对抖动机过度预判）
      const lt = d / bs;
      let px = target.x + target.vx * lt * 0.85;
      let py = target.y + target.vy * lt * 0.85;
      px = api.clamp(px, 8, world.width - 8);
      py = api.clamp(py, 8, world.height - 8);
      if (!homing && !has(me, 'ghost') && !api.lineOfSight(me.x, me.y, px, py)) { px = target.x; py = target.y; }

      const tol = has(me, 'spread') ? 0.12 : (homing ? 0.2 : 0.045);
      const aim = api.aimAt(px, py, tol);

      // 距离管理：淘汰赛残血收官拉开距离保 +3；隐身/速射压近
      const aliveEnemies = world.enemies.filter(e => e.hp > 0).length;
      const cautious = world.mode === 'survival' && me.hp <= 1 && aliveEnemies <= 2;
      let want = 150;
      if (cautious) want = 220;
      else if (me.hp === 1 && target.hp >= 2) want = 200;
      if (me.cloaked) want = 90;
      if (has(me, 'rapid') || has(me, 'laser')) want = Math.min(want, 120);

      let move = 0;
      if (d > want + 50) move = 1;
      else if (d < want - 50) move = -1;

      // 开火判定：对准 + 冷却好 + 弹道安全（特殊弹种各有豁免）
      let fire = false;
      if (aim.aligned && me.cooldown <= 0 && me.bullets < me.maxBullets) {
        if (homing || has(me, 'ghost') || has(me, 'laser')) {
          fire = true; // 追踪弹会自己拐弯 / 穿墙弹无反弹 / 激光瞬时命中
        } else {
          fire = shotSafe(me, api); // 反弹弹道自检，贴墙回弹会被拦下
        }
      }

      // 防罚站：原地对峙太久，主动挪到邻格（真实位移 > 24px 才算动过）
      if (move === 0 && me.idle > 3.5 && !repGoal) {
        let bestC = null, bestS = -Infinity;
        for (const nb of api.neighbors(me.cell.cx, me.cell.cy)) {
          const c = api.cellCenter(nb.cx, nb.cy);
          if (api.inLava(c.x, c.y) || api.zoneFloodIn(c.x, c.y) < 6) continue;
          const de = api.dist(c.x, c.y, target.x, target.y);
          const s = (de > 100 ? 50 : 0) + (api.lineOfSight(c.x, c.y, target.x, target.y) ? 40 : 0) - Math.abs(de - want);
          if (s > bestS) { bestS = s; bestC = c; }
        }
        repGoal = bestC || api.randomCell(2);
        repTick = tick + 40;
      }
      if (repGoal) {
        if (tick > repTick || api.dist(me.x, me.y, repGoal.x, repGoal.y) < 10) repGoal = null;
        else {
          const g = api.goTo(repGoal.x, repGoal.y, { forward: true, arrive: 8 });
          return { move: g.move, turn: g.turn, fire: fire || opportunisticFire(me, world, api) };
        }
      }

      return { move, turn: aim.turn, fire };
    }

    // 5) 顺路捡道具（决策缓存 12 tick）
    if (itemGoal) {
      const gone = !world.items.some(it => it.type === itemGoal.type && api.dist(it.x, it.y, itemGoal.x, itemGoal.y) < 4);
      if (gone || tick - itemTick > 60 || api.inLava(itemGoal.x, itemGoal.y)) itemGoal = null;
    }
    if (!itemGoal && tick - itemTick >= 12) {
      itemGoal = pickItem(me, world, api);
      itemTick = tick;
    }
    if (itemGoal) {
      const g = api.goTo(itemGoal.x, itemGoal.y, { forward: true, arrive: 6 });
      if (g.arrived) itemGoal = null;
      return { move: g.move, turn: g.turn, fire: keepProtected ? false : opportunisticFire(me, world, api) };
    }

    // 6) 追猎 / 巡逻
    const aliveEnemies = world.enemies.filter(e => e.hp > 0).length;
    const cautious = world.mode === 'survival' && me.hp <= 1 && aliveEnemies <= 2;
    if (!cautious && !keepProtected && world.enemies.length) {
      // 没视线就逼近最近敌人（限时混战击杀就是分；淘汰赛也要主动清场）
      if (!huntGoal || tick - huntTick > 25) {
        let ne = null, nd = Infinity;
        for (const e of world.enemies) {
          if (e.hp <= 0) continue;
          const d = api.dist(me.x, me.y, e.x, e.y);
          if (d < nd) { nd = d; ne = e; }
        }
        if (ne && nd < 340 && api.reachable(me.x, me.y, ne.x, ne.y)) {
          huntGoal = { x: ne.x, y: ne.y }; huntTick = tick;
        } else huntGoal = null;
      }
      if (huntGoal) {
        const g = api.goTo(huntGoal.x, huntGoal.y, { forward: true, arrive: 12 });
        if (g.arrived) huntGoal = null;
        return { move: g.move, turn: g.turn, fire: opportunisticFire(me, world, api) };
      }
    }

    // 巡逻：4 秒换一个安全随机点（randomCell 自带远离熔岩偏好）
    if (!patrolGoal || tick > patrolTick || api.dist(me.x, me.y, patrolGoal.x, patrolGoal.y) < 16) {
      patrolGoal = api.randomCell(4);
      patrolTick = tick + 120;
    }
    const g = api.goTo(patrolGoal.x, patrolGoal.y, { forward: true, arrive: 8 });
    return { move: g.move, turn: g.turn, fire: keepProtected ? false : opportunisticFire(me, world, api) };
  }

  return { onStart, onTick };
});