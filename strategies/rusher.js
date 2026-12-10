/**
 * 疯狗 —— 进攻型示例策略（约 90 行）
 * 行为：寻路冲向最近的敌人（优先残血），边冲边开火；子弹迎面飞来时侧身躲开；卡住就倒车。
 */
TankArena.builtin({
  name: '疯狗',
  author: 'ZCode 示例',
  desc: '寻路冲向最近的敌人，边冲边开火，会侧身躲子弹',
}, function strategy() {
  let targetId = null;      // 当前追击的敌人
  let dodgeUntil = 0;       // 躲避动作持续到哪个 tick
  let dodgeX = 0, dodgeY = 0;
  let unstickUntil = 0;     // 卡住时倒车持续到哪个 tick
  let stretch = null;       // 罚站规则：正在走去的活动目标

  // 选目标：路程最近者优先，残血和当前目标有加成（避免频繁换目标）
  function pickTarget(me, world, api) {
    let best = null, bestCost = Infinity;
    for (const e of world.enemies) {
      const d = api.cellDistance(me.x, me.y, e.x, e.y);
      if (!isFinite(d)) continue;
      const cost = d - (e.hp <= 1 ? 3 : 0) - (e.id === targetId ? 2 : 0);
      if (cost < bestCost) { bestCost = cost; best = e; }
    }
    if (best) targetId = best.id;
    return best;
  }

  // 检查有没有子弹正朝我飞来：在接近我，且弹道离我不到 14 像素
  function findIncoming(me, world, api) {
    for (const b of world.bullets) {
      if (b.owner === me.id && b.age < 0.3) continue;
      const rx = me.x - b.x, ry = me.y - b.y;
      if (Math.hypot(rx, ry) > 6 * world.cellSize) continue;
      const speed = b.speed || Math.hypot(b.vx, b.vy) || 1;
      const closing = (rx * b.vx + ry * b.vy) / speed;      // 沿子弹方向的距离（>0 表示正在接近）
      if (closing < 0.5) continue;
      const lateral = (rx * b.vy - ry * b.vx) / speed;       // 我离弹道的侧向距离（带正负）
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

  function onTick(me, world, api) {
    const now = world.tick, C = world.cellSize, P = api.physics;

    // 0. 卡住：倒车并转向 0.5 秒
    if (now < unstickUntil) return { move: -1, turn: -0.8, fire: false };
    if (api.stuck > 0.4) { unstickUntil = now + 15; return { move: -1, turn: -0.8, fire: false }; }

    // 0b. 熔岩圈：泡在熔岩里或来不及撤了 —— 先沿撤离路线走，追击放一放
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

    // 1. 躲子弹：往弹道侧面（远离弹道的一侧）平移 0.4 秒
    if (now < dodgeUntil) {
      const cmd = api.driveTo(dodgeX, dodgeY);
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }
    const inc = findIncoming(me, world, api);
    if (inc) {
      const b = inc.b, speed = b.speed || Math.hypot(b.vx, b.vy) || 1;
      const nx = -b.vy / speed, ny = b.vx / speed;           // 弹道的垂线方向
      const side = inc.lateral > 0 ? 1 : -1;
      dodgeX = me.x + nx * side * 26; dodgeY = me.y + ny * side * 26;
      dodgeUntil = now + 12;
      const cmd = api.driveTo(dodgeX, dodgeY);
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }

    // 2. 追击
    const target = pickTarget(me, world, api);
    if (!target) return { move: 0.6, turn: 0.5, fire: false };

    const dist = api.dist(me.x, me.y, target.x, target.y);
    const los = api.lineOfSight(me.x, me.y, target.x, target.y);
    if (los && dist < 9 * C) {
      // 看得见：按“子弹飞行时间内敌人的位移”预判，再开火
      const t = dist / P.bulletSpeed;
      const aim = api.aimAt(target.x + target.vx * t, target.y + target.vy * t, 0.06);
      return {
        // 远则逼近，贴脸则拉开；还没大致瞄准时先原地转向，免得沿着旧朝向一头扎进熔岩
        move: Math.abs(aim.angleDiff) > 0.7 ? 0 : dist > 3 * C ? 0.5 : -0.6,
        turn: aim.turn,
        fire: aim.aligned && me.cooldown <= 0 && me.bullets < me.maxBullets,
      };
    }
    const path = api.findPath(me.x, me.y, target.x, target.y);
    if (path && path.length) {
      const wp = path.length > 1 && api.dist(me.x, me.y, path[0].x, path[0].y) < 7 ? path[1] : path[0];
      const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }
    return { move: 0.6, turn: 0.5, fire: false };
  }
});
