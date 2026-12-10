/**
 * 新兵 —— 最简单的示例策略（约 40 行）
 * 行为：朝最近的道具走，没有道具就随机闲逛；敌人出现在视野内且大致对准时开火；不会躲子弹。
 */
TankArena.builtin({
  name: '新兵',
  author: 'ZCode 示例',
  desc: '直奔道具、看到人就开火，不会躲子弹',
}, function strategy() {
  let wanderTarget = null;   // 当前闲逛目标点
  let nextPickTick = 0;      // 下次重新选目标的时间
  let stretch = null;        // 罚站规则：正在走去的活动目标

  function onStart(api) {
    wanderTarget = null;
    nextPickTick = 0;
    stretch = null;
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
    // 0. 熔岩圈：已经泡在熔岩里，或者再不走就来不及撤到安全区 —— 先沿撤离路线走
    const plan = api.zonePlan();
    if (plan && plan.urgent) {
      const wp = plan.path[0] || plan.target;
      const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }

    // 罚站规则：原地停留太久会掉血，快到时限就先去附近走一趟
    const stroll = stretchStep(me, api);
    if (stroll) return stroll;

    // 1. 选目标：最近的道具；没有道具就每 3 秒随机换一个格子闲逛
    let target = null, best = Infinity;
    for (const it of world.items) {
      if (!api.zoneViable(it.x, it.y)) continue;   // 去了就来不及撤回安全区的道具不要
      const d = api.dist(me.x, me.y, it.x, it.y);
      if (d < best) { best = d; target = it; }
    }
    if (!target) {
      if (!wanderTarget || world.tick >= nextPickTick || api.dist(me.x, me.y, wanderTarget.x, wanderTarget.y) < 10) {
        wanderTarget = api.randomCell(2);        // 随机挑一个安全的格子
        nextPickTick = world.tick + 90;
      }
      target = wanderTarget;
    }

    // 2. 走过去：寻路后朝第一个途经点开
    let move = 0, turn = 0;
    const path = api.findPath(me.x, me.y, target.x, target.y);
    if (path && path.length) {
      const cmd = api.driveTo(path[0].x, path[0].y);
      move = cmd.move; turn = cmd.turn;
    }

    // 3. 开火：敌人在 8 格内、没有墙挡着、朝向误差小于 0.15 弧度
    let fire = false;
    for (const e of world.enemies) {
      if (api.dist(me.x, me.y, e.x, e.y) > 8 * world.cellSize) continue;
      if (!api.lineOfSight(me.x, me.y, e.x, e.y)) continue;
      if (api.aimAt(e.x, e.y, 0.15).aligned) { fire = true; break; }
    }
    return { move, turn, fire };
  }
});
