/**
 * 策略名：MiniMax M4
 * 作者：MiniMax M4
 * 一句话思路：先算清“哪颗子弹会打到我”再决定动作 —— 躲弹 > 开火 > 追人；
 *   有视线时面向目标前后挪动 + 预判瞄准 + 弹道自检（顺带白捡反弹射击）；
 *   没视线时沿迷宫去捡顺路的道具或逼近最近的敌人；熔岩按 zonePlan 提前撤，罚站前主动挪窝。
 * 预计弱点：需要大幅转向才能躲开子弹时会中断输出；被多辆坦克同时集火时只能靠走位和墙，没有硬解；
 *   对隐身敌人没有专门反制；贴墙近战时容易吃反弹弹。
 */
TankArena.builtin({
  name: 'MiniMax M4',
  author: 'MiniMax M4',
  desc: '躲弹优先、中距离预判射击、顺路捡道具、提前撤熔岩的稳健游击'
}, function strategy() {
  let S = null;

  function reset() {
    S = {
      round: -1, lastTick: -99,
      goal: null, goalUntil: 0,
      retreat: null, retreatUntil: 0,
      dodge: null, dodgeUntil: 0,
      nudge: null, nudgeUntil: 0,
      shotOk: false, shotTick: -9, shotTid: -1, shotAx: 0, shotAy: 0,
      reverseUntil: 0, reverseTurn: 1
    };
  }

  function onStart(api) { reset(); }

  // ------------------------------------------------------------ 小工具
  function hasFx(me, type) {
    const fx = me.effects;
    for (let i = 0; i < fx.length; i++) if (fx[i].type === type) return true;
    return false;
  }

  // 点 (px,py) 到线段 AB 的最短距离
  function segDist(ax, ay, bx, by, px, py) {
    const vx = bx - ax, vy = by - ay;
    const l2 = vx * vx + vy * vy;
    let t = l2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const qx = ax + vx * t, qy = ay + vy * t;
    const dx = px - qx, dy = py - qy;
    return Math.sqrt(dx * dx + dy * dy);
  }

  // 直线距离最近的 k 辆敌人（只对这几个做视线判断，省掉对全场的射线）
  function nearestEnemies(me, world, api, k) {
    const out = [];
    const list = world.enemies;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (out.length === k && d >= out[k - 1].d) continue;
      out.push({ e: e, d: d });
      for (let j = out.length - 1; j > 0 && out[j].d < out[j - 1].d; j--) {
        const tmp = out[j]; out[j] = out[j - 1]; out[j - 1] = tmp;
      }
      if (out.length > k) out.length = k;
    }
    return out;
  }

  // ------------------------------------------------------------ 子弹威胁
  // 返回 { segs: [{ax,ay,bx,by,r}], eta }：segs 是会威胁到我的弹道折线，eta 是最早命中我的秒数
  function scanThreats(me, world, api) {
    const segs = [];
    let eta = Infinity;
    const bullets = world.bullets;
    if (!bullets || !bullets.length) return { segs: segs, eta: eta };

    const cands = [];
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      const dx = me.x - b.x, dy = me.y - b.y;
      if (dx * dx + dy * dy > 230 * 230) continue;
      const c = Math.cos(b.angle), s = Math.sin(b.angle);
      const along = dx * c + dy * s;              // 沿子弹前进方向，我离它还有多远
      if (along < -14) continue;                  // 已经在往远离我的方向飞
      const perp = Math.abs(dx * s - dy * c);
      if (perp > 44) continue;                    // 偏得太离谱，短时间内打不到我
      cands.push({ b: b, along: along, perp: perp });
    }
    cands.sort(function (p, q) { return p.along - q.along; });

    let traced = 0;
    for (let i = 0; i < cands.length; i++) {
      const b = cands[i].b;
      const hitR = 7 + b.r + 2.5;
      let pts = null;
      if (traced < 2 && (cands[i].perp < 30 || b.kind === 'missile')) {
        traced++;                                  // 每 tick 最多两次完整弹道
        const tr = api.traceBullet(b.x, b.y, b.angle, { bounces: 2, maxDist: 240, throughWalls: !!b.ghost });
        pts = tr && tr.points;
      }
      if (!pts) {                                  // 排不上精确弹道的：按匀速直线近似
        if (cands[i].perp >= hitR) continue;
        const L = Math.min(240, cands[i].along + 30);
        pts = [{ x: b.x, y: b.y }, { x: b.x + Math.cos(b.angle) * L, y: b.y + Math.sin(b.angle) * L }];
      }
      let cum = 0;
      for (let k = 0; k + 1 < pts.length; k++) {
        const a = pts[k], c = pts[k + 1];
        const len = api.dist(a.x, a.y, c.x, c.y);
        if (len > 0.01) {
          const vx = c.x - a.x, vy = c.y - a.y;
          let t = ((me.x - a.x) * vx + (me.y - a.y) * vy) / (len * len);
          if (t < 0) t = 0; else if (t > 1) t = 1;
          const qx = a.x + vx * t, qy = a.y + vy * t;
          const d = api.dist(qx, qy, me.x, me.y);
          if (d < hitR) {
            const e = (cum + t * len) / (b.speed || 120);
            if (e < eta) eta = e;
          }
          segs.push({ ax: a.x, ay: a.y, bx: c.x, by: c.y, r: hitR });
        }
        cum += len;
      }
    }
    return { segs: segs, eta: eta };
  }

  function clearance(segs, x, y) {
    let m = Infinity;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const d = segDist(s.ax, s.ay, s.bx, s.by, x, y);
      if (d < m) m = d;
    }
    return m;
  }

  // 在 8 个方向 × 前进/倒车 里挑一个“最快离开弹道”的走法
  function pickEscape(me, world, api, segs) {
    const ts = me.turnSpeed || 3.2, sp = me.speed || 48;
    let best = null, bestScore = Infinity;
    for (let k = 0; k < 8; k++) {
      const a = me.angle + k * Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      for (let rev = 0; rev < 2; rev++) {
        const head = rev ? a + Math.PI : a;
        const turnT = Math.abs(api.angleDiff(me.angle, head)) / ts;
        const v = rev ? sp * 0.6 : sp;
        for (let step = 20; step >= 8; step -= 6) {
          const px = me.x + ca * step, py = me.y + sa * step;
          if (api.wallAt(px, py)) continue;
          if (world.zone && api.inLava(px, py)) continue;
          const c = Math.min(clearance(segs, px, py), clearance(segs, me.x + ca * step * 0.5, me.y + sa * step * 0.5));
          let score = turnT + step / v;
          if (c < 11) score += 60;                 // 走完还在弹道上：等于没躲
          score -= Math.min(c, 26) * 0.03;          // 离弹道越远越好
          if (score < bestScore) { bestScore = score; best = { a: a, rev: !!rev }; }
          break;                                   // 这个方向只取能走的最远一步
        }
      }
    }
    return best;
  }

  // ------------------------------------------------------------ 开火自检
  // 这发炮弹能不能打到目标点；反弹回来会不会打到自己
  function shotOk(me, api, tx, ty) {
    const laser = hasFx(me, 'laser'), ghost = hasFx(me, 'ghost'), big = hasFx(me, 'big');
    const tr = api.traceBullet(me.x, me.y, me.angle, {
      bounces: laser ? 4 : 2,
      maxDist: laser ? 1600 : 420,
      throughWalls: ghost
    });
    if (!tr || !tr.points || tr.points.length < 2) return false;
    const hitR = laser ? 7 : (big ? 9.5 : 7.8);
    const grace = laser ? 14 : 30;                  // 出膛保护：普通弹 0.25 秒 ≈ 30 像素
    let cum = 0;
    for (let k = 0; k + 1 < tr.points.length; k++) {
      const a = tr.points[k], b = tr.points[k + 1];
      const len = api.dist(a.x, a.y, b.x, b.y);
      if (len > 0.01) {
        if (cum > grace && segDist(a.x, a.y, b.x, b.y, me.x, me.y) < 9.5) return false;   // 会打到自己
        if (segDist(a.x, a.y, b.x, b.y, tx, ty) < hitR) return true;                      // 打得到
      }
      cum += len;
    }
    return false;
  }

  // ------------------------------------------------------------ 目标点
  function itemValue(type, me) {
    switch (type) {
      case 'repair': return me.hp < me.maxHp ? (me.maxHp - me.hp) * 1.6 + 0.6 : 0.2;
      case 'shield': return me.shield ? 0.3 : 1.8;
      case 'rapid': return 1.6;
      case 'spread': return 1.4;
      case 'laser': return 1.4;
      case 'big': return 1.3;
      case 'homing': return 1.2;
      case 'speed': return 1.1;
      case 'bounce': return 1.0;
      case 'ghost': return 0.9;
      case 'cloak': return 0.7;
      default: return 0.5;
    }
  }

  function chooseGoal(me, world, api) {
    // 道具：按 价值 / 路程 挑，只拿顺路的、赶得上的、去了还撤得回来的
    let best = null, bestV = 0;
    for (let i = 0; i < world.items.length; i++) {
      const it = world.items[i];
      const v = itemValue(it.type, me);
      if (v <= 0.3) continue;
      if (!api.zoneViable(it.x, it.y)) continue;
      const cd = api.cellDistance(me.x, me.y, it.x, it.y);
      if (!isFinite(cd) || cd > 14) continue;
      const eta = cd * world.cellSize / (me.speed || 48);
      if (it.ttl < eta * 0.7 + 0.5) continue;
      const sc = v / (1 + cd * 0.5);
      if (sc > bestV) { bestV = sc; best = { x: it.x, y: it.y }; }
    }
    if (best) return best;

    // 没有值得拿的道具：逼近最近的敌人（残血又没复活的时候不去送）
    const near = nearestEnemies(me, world, api, 3);
    let bd = Infinity, be = null;
    for (let i = 0; i < near.length; i++) {
      const e = near[i].e;
      if (e.protected) continue;
      const cd = api.cellDistance(me.x, me.y, e.x, e.y);
      if (cd < bd) { bd = cd; be = e; }
    }
    const careful = !world.respawn && me.hp <= 1;
    if (be && !careful && bd < 60) return { x: be.x, y: be.y };
    return api.randomCell(4);
  }

  // ------------------------------------------------------------ 主循环
  function onTick(me, world, api) {
    // 换回合 / 复活后重置自己的缓存
    if (!S || world.round !== S.round || world.tick - S.lastTick > 3) { reset(); S.round = world.round; }
    S.lastTick = world.tick;

    const ts = me.turnSpeed || 3.2;
    const dt = world.dt || 1 / 30;

    // 0) 卡住了：倒车换个方向脱困
    if (api.stuck > 0.45 && world.tick >= S.reverseUntil) {
      S.reverseUntil = world.tick + 14;
      S.reverseTurn = api.random() < 0.5 ? -1 : 1;
    }
    if (world.tick < S.reverseUntil) return { move: -1, turn: S.reverseTurn * 0.6, fire: false };

    // 1) 熔岩：再不走就来不及撤到最终安全区 —— 沿撤离路线跑
    const plan = api.zonePlan();
    if (plan && plan.urgent) {
      const wp = plan.path && plan.path[0] ? plan.path[0] : plan.target;
      const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }

    // 2) 罚站：原地快待满 5 秒，先挪个窝（顺带换位）
    if (me.idle > 3.5 && world.tick >= S.nudgeUntil) {
      const esc = api.leaveSpot();
      if (esc) return { move: esc.move, turn: esc.turn, fire: false };
      S.nudge = api.randomCell(2);
      S.nudgeUntil = world.tick + 25;
    }
    if (S.nudge && world.tick < S.nudgeUntil) {
      const g = api.goTo(S.nudge.x, S.nudge.y, { forward: true, arrive: 6 });
      if (!g.arrived) return { move: g.move, turn: g.turn, fire: false };
      S.nudge = null;
    }

    // 3) 选目标：最近的 5 个里挑（有视线 + 残血优先）
    const near = nearestEnemies(me, world, api, 5);
    let tgt = null, tgtD = 0, tgtLos = false, seen = 0, bestSc = -Infinity;
    for (let i = 0; i < near.length; i++) {
      const e = near[i].e, d = near[i].d;
      if (e.protected) continue;                    // 出生保护打不掉，别浪费子弹
      const los = d < 380 && api.lineOfSight(me.x, me.y, e.x, e.y);
      if (los) seen++;
      let sc = -d * 0.012 + (3 - e.hp) * 0.7;
      if (los) sc += 3;
      if (e.shield) sc -= 1;
      if (sc > bestSc) { bestSc = sc; tgt = e; tgtD = d; tgtLos = los; }
    }

    // 4) 瞄准：按子弹飞行时间给敌人走位做预判；只有弹道自检通过才开火
    let aim = null, ax = 0, ay = 0, fire = false;
    if (tgt && tgtLos) {
      const fly = tgtD / 120;
      ax = tgt.x + (tgt.vx || 0) * fly * 0.9;
      ay = tgt.y + (tgt.vy || 0) * fly * 0.9;
      if (!api.lineOfSight(me.x, me.y, ax, ay)) { ax = tgt.x; ay = tgt.y; }
      aim = api.aimAt(ax, ay, 0.05);
      if (aim.aligned && me.cooldown <= 0 && me.bullets < me.maxBullets) {
        const stale = world.tick - S.shotTick >= 2 || S.shotTid !== tgt.id ||
          Math.abs(ax - S.shotAx) + Math.abs(ay - S.shotAy) > 14;
        if (stale) {
          S.shotOk = shotOk(me, api, ax, ay);
          S.shotTick = world.tick; S.shotTid = tgt.id; S.shotAx = ax; S.shotAy = ay;
        }
        fire = S.shotOk;
      }
    }

    // 5) 子弹威胁：躲弹优先级最高（已经对准的话，边躲边打）
    //    淘汰赛/无限积分不复活，躲得早一点；限时混战多打几炮更划算
    const th = scanThreats(me, world, api);
    if (th.eta < (world.respawn ? 0.7 : 0.95)) {
      let esc = null;
      if (S.dodge && world.tick < S.dodgeUntil &&
          clearance(th.segs, me.x + Math.cos(S.dodge.a) * 14, me.y + Math.sin(S.dodge.a) * 14) > 11) {
        esc = S.dodge;                              // 上一拍选的方向还安全就别换，避免抖动
      } else {
        esc = pickEscape(me, world, api, th.segs);
        if (esc) { S.dodge = esc; S.dodgeUntil = world.tick + 8; }
      }
      if (esc) {
        const head = esc.rev ? esc.a + Math.PI : esc.a;
        const diff = api.angleDiff(me.angle, head);
        const ready = Math.abs(diff) < 0.35;
        return { move: ready ? (esc.rev ? -1 : 1) : 0, turn: api.clamp(diff / (ts * dt), -1, 1), fire: fire };
      }
    } else {
      S.dodge = null;
    }

    // 6) 残血又被好几辆盯着：先脱离视线，别硬换
    if (me.hp <= 1 && (seen >= 3 || (!world.respawn && seen >= 2))) {
      if (!S.retreat || world.tick >= S.retreatUntil) { S.retreat = api.randomCell(5); S.retreatUntil = world.tick + 45; }
      const g = api.goTo(S.retreat.x, S.retreat.y, { forward: true, arrive: 8 });
      if (!g.arrived) return { move: g.move, turn: g.turn, fire: fire };
    }

    // 7) 看得见：面向目标，前后挪动保持中距离（顺带躲子弹、破罚站）
    if (aim) {
      let move = 0;
      if (tgtD > 165) move = 1; else if (tgtD < 85) move = -1; else move = tgtD > 125 ? 0.6 : -0.6;
      if (Math.abs(aim.angleDiff) > 0.5) move = 0;  // 先转到位再动，不然画弧蹭墙
      return { move: move, turn: aim.turn, fire: fire };
    }

    // 8) 看不见人：捡道具 / 逼近敌人 / 在安全区里游走
    if (!S.goal || world.tick >= S.goalUntil) {
      S.goal = chooseGoal(me, world, api);
      S.goalUntil = world.tick + 15;
    }
    if (S.goal) {
      const g = api.goTo(S.goal.x, S.goal.y, { forward: true, arrive: 8 });
      if (!g.arrived) return { move: g.move, turn: g.turn, fire: false };
      S.goal = null; S.goalUntil = 0;
    }

    // 9) 兜底：罚站自保
    const esc = api.leaveSpot();
    if (esc) return { move: esc.move, turn: esc.turn, fire: false };
    return { move: 0, turn: 0, fire: false };
  }

  return { onStart: onStart, onTick: onTick };
});
