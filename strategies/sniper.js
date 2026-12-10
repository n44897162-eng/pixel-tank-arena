/**
 * 狙击手 —— 远程消耗型示例策略（约 130 行）
 * 行为：与敌人保持 4~11 格的距离，站定后用“相遇点预判”精确点射；
 *       只打飞行时间短、反弹后不会打到自己的子弹；贴脸就边退边打；残血先找维修/护盾。
 */
TankArena.builtin({
  name: '狙击手',
  author: 'ZCode 示例',
  desc: '保持距离精确点射，只打有把握的预判弹，会躲子弹',
}, function strategy() {
  let targetId = null;
  let dodgeUntil = 0, dodgeX = 0, dodgeY = 0;
  let unstickUntil = 0;
  let wanderTarget = null, nextWander = 0;
  let stretch = null;       // 罚站规则：正在走去的活动目标

  function pickTarget(me, world, api) {
    let best = null, bestCost = Infinity;
    for (const e of world.enemies) {
      const d = api.cellDistance(me.x, me.y, e.x, e.y);
      if (!isFinite(d)) continue;
      const los = d < 12 && api.lineOfSight(me.x, me.y, e.x, e.y);
      const cost = d - (los ? 4 : 0) - (e.hp <= 1 ? 2 : 0) - (e.id === targetId ? 3 : 0);
      if (cost < bestCost) { bestCost = cost; best = e; }
    }
    if (best) targetId = best.id;
    return best;
  }

  // 相遇点预判：假设敌人匀速运动，迭代求“子弹飞到时敌人所在的位置”
  function predict(me, e, api, speed) {
    let t = api.dist(me.x, me.y, e.x, e.y) / speed, px = e.x, py = e.y;
    for (let i = 0; i < 4; i++) {
      px = e.x + e.vx * t; py = e.y + e.vy * t;
      t = api.dist(me.x, me.y, px, py) / speed;
    }
    return { x: px, y: py, t };
  }

  // 自己的子弹反弹后会不会打到自己（沿弹道每隔 4 像素检查一次）
  function selfHit(me, api, angle) {
    const P = api.physics;
    const mx = me.x + Math.cos(angle) * (P.tankRadius + P.bulletRadius + 1);
    const my = me.y + Math.sin(angle) * (P.tankRadius + P.bulletRadius + 1);
    const tr = api.traceBullet(mx, my, angle, { bounces: P.bulletBounces, maxDist: 260 });
    let walked = 0;
    for (let i = 0; i + 1 < tr.points.length; i++) {
      const a = tr.points[i], b = tr.points[i + 1];
      const len = api.dist(a.x, a.y, b.x, b.y);
      for (let s = Math.max(0, 16 - walked); s < len; s += 4) {
        const t = s / len;
        if (api.dist(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, me.x, me.y) < 11) return true;
      }
      walked += len;
    }
    return false;
  }

  function findIncoming(me, world) {
    for (const b of world.bullets) {
      if (b.owner === me.id && b.age < 0.3) continue;
      const rx = me.x - b.x, ry = me.y - b.y;
      if (Math.hypot(rx, ry) > 7 * world.cellSize) continue;
      const speed = b.speed || Math.hypot(b.vx, b.vy) || 1;
      if ((rx * b.vx + ry * b.vy) / speed < 0.5) continue;
      const lateral = (rx * b.vy - ry * b.vx) / speed;
      if (Math.abs(lateral) < 14) return { b, lateral };
    }
    return null;
  }


  // 罚站规则：在原地（24 像素内）停留满 8 秒开始掉血（me.idle = 已经停留的秒数）。
  // 快到时限时先去附近（至少 2 格外）的格子走一趟，走开之前专心走路
  function stretchStep(me, api) {
    const esc = api.leaveSpot();                       // 马上要掉血：按 api 给的自保方向先离开原地
    if (esc) return { move: esc.move, turn: esc.turn, fire: false };
    if (stretch && me.idle < 2) stretch = null;          // 已经离开原地，恢复正常
    if (stretch && api.inLava(stretch.x, stretch.y)) stretch = null;   // 目标被熔岩淹了：换一个
    if (!stretch) {
      if (me.idle < 4.5) return null;
      stretch = api.randomCell(2);
    }
    const go = api.goTo(stretch.x, stretch.y, { forward: true });
    if (go.arrived) stretch = null;
    return { move: go.move, turn: go.turn, fire: false };
  }

  // 罚站规则：需要挪动时沿炮口方向走（前进/倒车哪个方向走得远走哪边），不改变瞄准
  function shift(me, api) {
    const f = api.simulate({ move: 1, turn: 0 }, 0.6), b = api.simulate({ move: -1, turn: 0 }, 0.6);
    return api.dist(me.x, me.y, b.x, b.y) * 1.1 > api.dist(me.x, me.y, f.x, f.y) ? -0.8 : 0.8;
  }

  function goToItem(me, world, api, types) {
    let best = null, bd = Infinity;
    for (const it of world.items) {
      if (types.indexOf(it.type) < 0 || !api.zoneViable(it.x, it.y)) continue;   // 去了就来不及撤回安全区的道具不要
      const d = api.cellDistance(me.x, me.y, it.x, it.y);
      if (d < bd) { bd = d; best = it; }
    }
    if (!best) return null;
    const path = api.findPath(me.x, me.y, best.x, best.y);
    if (!path || !path.length) return null;
    const cmd = api.driveTo(path[0].x, path[0].y);
    return { move: cmd.move, turn: cmd.turn, fire: false };
  }

  function onTick(me, world, api) {
    const now = world.tick, C = world.cellSize, P = api.physics;
    if (now < unstickUntil) return { move: -1, turn: -1, fire: false };
    if (api.stuck > 0.5) { unstickUntil = now + 12; return { move: -1, turn: -1, fire: false }; }

    // 1. 躲子弹
    if (now < dodgeUntil) {
      const cmd = api.driveTo(dodgeX, dodgeY);
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }
    const inc = findIncoming(me, world);
    if (inc) {
      const b = inc.b, speed = b.speed || Math.hypot(b.vx, b.vy) || 1;
      const side = inc.lateral > 0 ? 1 : -1;
      dodgeX = me.x + (-b.vy / speed) * side * 24;
      dodgeY = me.y + (b.vx / speed) * side * 24;
      dodgeUntil = now + 12;
      const cmd = api.driveTo(dodgeX, dodgeY);
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }

    // 1b. 熔岩圈：泡在熔岩里或来不及撤了 —— 先沿撤离路线走
    {
      const plan = api.zonePlan();
      if (plan && plan.urgent) {
        const wp = plan.path[0] || plan.target;
        const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
        return { move: cmd.move, turn: cmd.turn, fire: false };
      }
    }

    // 罚站规则：原地停留太久会掉血，快到时限就先去附近走一趟
    const stroll = stretchStep(me, api);
    if (stroll) return stroll;

    // 2. 残血：先找维修或护盾
    if (me.hp <= 1 && !me.shield) {
      const a = goToItem(me, world, api, ['repair', 'shield']);
      if (a) return a;
    }

    // 3. 选目标
    const target = pickTarget(me, world, api);
    if (!target) {
      const a = goToItem(me, world, api, ['laser', 'big', 'shield', 'rapid', 'homing', 'spread', 'repair', 'speed']);
      if (a) return a;
      if (!wanderTarget || now >= nextWander || api.dist(me.x, me.y, wanderTarget.x, wanderTarget.y) < 12) {
        wanderTarget = api.randomCell(4);      // 随机挑一个安全的格子
        nextWander = now + 120;
      }
      const path = api.findPath(me.x, me.y, wanderTarget.x, wanderTarget.y);
      if (path && path.length) { const cmd = api.driveTo(path[0].x, path[0].y); return { move: cmd.move, turn: cmd.turn, fire: false }; }
      return { move: 0, turn: 0.3, fire: false };
    }

    // 4. 看得见：站定狙击
    const dist = api.dist(me.x, me.y, target.x, target.y);
    const los = api.lineOfSight(me.x, me.y, target.x, target.y);
    if (los) {
      const p = predict(me, target, api, P.bulletSpeed);
      const aim = api.aimAt(p.x, p.y, 0.035);
      const steady = p.t < 1.2 || Math.hypot(target.vx, target.vy) < 10;
      const mx = me.x + Math.cos(me.angle) * (P.tankRadius + P.bulletRadius + 1);
      const my = me.y + Math.sin(me.angle) * (P.tankRadius + P.bulletRadius + 1);
      const fire = aim.aligned && steady && me.cooldown <= 0 && me.bullets < me.maxBullets
        && !target.protected && api.lineOfSight(mx, my, p.x, p.y) && !selfHit(me, api, me.angle);
      if (dist < 4 * C) return { move: -1, turn: aim.turn, fire };
      // 罚站规则：原地不动太久会掉血，隔一会儿就顺着炮口方向挪一小步
      if (dist <= 11 * C) return { move: me.idle > 3.5 ? shift(me, api) : 0, turn: aim.turn, fire };
    }

    // 5. 看不见或太远：寻路接近；隔墙且很近时原地面向敌人等它露头（等太久要挪一下，免得被罚站烧到）
    const cells = api.cellDistance(me.x, me.y, target.x, target.y);
    if (!los && cells <= 5) {
      const aim = api.aimAt(target.x, target.y, 0.05);
      return { move: me.idle > 3.5 ? shift(me, api) : 0, turn: aim.turn, fire: false };
    }
    const path = api.findPath(me.x, me.y, target.x, target.y);
    if (path && path.length) {
      const wp = path.length > 1 && api.dist(me.x, me.y, path[0].x, path[0].y) < 7 ? path[1] : path[0];
      const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }
    return { move: 0.5, turn: 0.3, fire: false };
  }
});
