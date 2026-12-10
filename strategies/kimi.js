/**
 * 策略名：kimi k3.1pro
 * 作者：Moonshot AI（月之暗面）
 * 思路：优先预判躲弹和撤离熔岩，中距离预判射击，顺路捡高价值道具，其余时间主动巡逻接敌。
 * 预计弱点：狭窄走廊里面对多方向交叉火力时，可选闪避路线较少。
 */
TankArena.builtin({
  name: 'kimi k3.1pro',
  author: 'Moonshot AI（月之暗面）',
  desc: '预判躲弹、中距离风筝、提前跑圈，顺路捡道具并主动接敌',
}, function strategy() {
  let goal = null;
  let nextGoalTick = 0;
  let evade = null;
  let unstickUntil = 0;
  let unstickTurn = 1;
  let lastTargetId = -1;

  function onStart(api) {
    goal = null;
    nextGoalTick = 0;
    evade = null;
    unstickUntil = 0;
    unstickTurn = api.random() < 0.5 ? -1 : 1;
    lastTargetId = -1;
  }

  function hasEffect(tank, type) {
    for (const effect of tank.effects) {
      if (effect.type === type && effect.remaining > 0) return true;
    }
    return false;
  }

  // 找最先到来的直线威胁。只在发现候选威胁时检查视线，避免无谓计算。
  function findThreat(me, world, api) {
    let best = null;
    let bestScore = Infinity;
    for (const b of world.bullets) {
      if (b.owner === me.id && b.age < 0.28) continue;
      const speed2 = b.vx * b.vx + b.vy * b.vy;
      if (speed2 < 1) continue;

      const rx = me.x - b.x;
      const ry = me.y - b.y;
      const t = -(rx * b.vx + ry * b.vy) / speed2;
      if (t < 0 || t > 1.45) continue;

      const px = b.x + b.vx * t;
      const py = b.y + b.vy * t;
      const miss = api.dist(me.x, me.y, px, py);
      const hitRadius = b.kind === 'big' ? 15 : 12;
      if (miss > hitRadius) continue;
      if (!b.ghost && !api.lineOfSight(b.x, b.y, me.x, me.y)) continue;

      // 越早到、落点越贴近自己的子弹优先级越高。
      const score = t + miss * 0.025;
      if (score < bestScore) {
        bestScore = score;
        best = { bullet: b, time: t };
      }
    }
    return best;
  }

  function evadeCommand(me, world, api, threat) {
    const b = threat.bullet;
    if (!evade || evade.id !== b.id || world.tick > evade.until) {
      const speed = Math.sqrt(b.vx * b.vx + b.vy * b.vy) || 1;
      const ux = b.vx / speed;
      const uy = b.vy / speed;
      const side = ((me.x - b.x) * -uy + (me.y - b.y) * ux) >= 0 ? 1 : -1;
      const futureT = Math.min(1.8, threat.time + 0.35);
      const futureX = b.x + b.vx * futureT;
      const futureY = b.y + b.vy * futureT;
      const candidates = [
        { x: me.x - uy * 46 * side, y: me.y + ux * 46 * side, bonus: 12 },
        { x: me.x + uy * 46 * side, y: me.y - ux * 46 * side, bonus: 12 },
        { x: me.x + ux * 48, y: me.y + uy * 48, bonus: 0 },
        { x: me.x - ux * 48, y: me.y - uy * 48, bonus: 0 },
      ];

      let best = null;
      let bestScore = -Infinity;
      for (const c of candidates) {
        if (api.wallAt(c.x, c.y, 8)) continue;
        if (api.inLava(c.x, c.y) || api.zoneFloodIn(c.x, c.y) < 0.8) continue;
        if (!api.lineOfSight(me.x, me.y, c.x, c.y)) continue;
        const score = api.dist(c.x, c.y, futureX, futureY) + c.bonus;
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }

      if (best) {
        evade = { id: b.id, x: best.x, y: best.y, until: world.tick + 10 };
      } else {
        // 两侧都是墙时，沿走廊远离子弹，比原地转向更可靠。
        const dot = Math.cos(me.angle) * (b.x - me.x) + Math.sin(me.angle) * (b.y - me.y);
        return { move: dot > 0 ? -1 : 1, turn: 0, fire: false };
      }
    }

    const drive = api.driveTo(evade.x, evade.y, { arrive: 4 });
    return { move: drive.move, turn: drive.turn, fire: false };
  }

  // 弹道若在出膛保护距离之后折返到车旁，就宁可不开这一炮。
  function safeShot(me, api, ghost) {
    const trace = api.traceBullet(me.x, me.y, me.angle, {
      bounces: ghost ? 0 : 2,
      maxDist: 420,
      throughWalls: ghost,
    });
    if (!trace || !trace.points || trace.points.length < 2) return true;

    let travelled = 0;
    for (let i = 1; i < trace.points.length; i++) {
      const a = trace.points[i - 1];
      const b = trace.points[i];
      const len = api.dist(a.x, a.y, b.x, b.y);
      if (len < 0.001) continue;
      const near = api.segPointDist(a.x, a.y, b.x, b.y, me.x, me.y);
      if (near.d < 8 && travelled + len * near.t > 34) return false;
      travelled += len;
    }
    return true;
  }

  function itemValue(me, item) {
    switch (item.type) {
      case 'repair': return me.hp < me.maxHp ? 100 : -80;
      case 'shield': return me.shield ? 5 : 65;
      case 'laser': return 55;
      case 'rapid': return 50;
      case 'spread': return 45;
      case 'homing': return 45;
      case 'big': return 38;
      case 'speed': return 32;
      case 'ghost': return 30;
      case 'bounce': return 20;
      case 'cloak': return 28;
      default: return 10;
    }
  }

  function pickGoal(me, world, api) {
    let bestItem = null;
    let bestScore = Infinity;
    for (const item of world.items) {
      const d = api.dist(me.x, me.y, item.x, item.y);
      const value = itemValue(me, item);
      if (value < 0 || d > 190) continue;
      if (!api.zoneViable(item.x, item.y)) continue;
      const score = d - value * 1.25;
      if (score < bestScore) {
        bestScore = score;
        bestItem = item;
      }
    }
    if (bestItem) {
      return { x: bestItem.x, y: bestItem.y, kind: 'item' };
    }

    // 没有合适道具时主动找最近的敌人；淘汰赛里即使较远也要接敌。
    let prey = null;
    let preyDist = Infinity;
    for (const e of world.enemies) {
      if (e.protected) continue;
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (d < preyDist) {
        preyDist = d;
        prey = e;
      }
    }
    if (prey && (world.mode === 'survival' || preyDist < 330) && api.zoneViable(prey.x, prey.y)) {
      return { x: prey.x, y: prey.y, kind: 'enemy' };
    }

    const cell = api.randomCell(3);
    return cell ? { x: cell.x, y: cell.y, kind: 'patrol' } : null;
  }

  function visibleTarget(me, world, api) {
    let best = null;
    let bestScore = Infinity;
    let bestDist = 0;
    for (const e of world.enemies) {
      if (e.protected) continue;
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (d > 380 || !api.lineOfSight(me.x, me.y, e.x, e.y)) continue;

      // 残血、无护盾和当前目标优先，减少转火造成的输出浪费。
      let score = d + e.hp * 24;
      if (e.hp === 1) score -= 58;
      if (!e.shield) score -= 14;
      if (e.id === lastTargetId) score -= 22;
      if (score < bestScore) {
        bestScore = score;
        best = e;
        bestDist = d;
      }
    }
    return best ? { enemy: best, distance: bestDist } : null;
  }

  function onTick(me, world, api) {
    // 1) 生存优先：撤离路线已经按熔岩和转弯损耗计算，直接走第一段平滑路径。
    const plan = api.zonePlan();
    if (plan && plan.urgent) {
      goal = null;
      evade = null;
      const wp = (plan.path && plan.path.length ? plan.path[0] : plan.target);
      const drive = api.driveTo(wp.x, wp.y, { throughLava: true, arrive: 6 });
      return { move: drive.move, turn: drive.turn, fire: false };
    }

    // 2) 顶墙时先退出来，避免反复寻路仍卡在原地。
    if (world.tick < unstickUntil) {
      return { move: -1, turn: unstickTurn * 0.65, fire: false };
    }
    if (api.stuck > 0.65) {
      unstickUntil = world.tick + 14;
      unstickTurn = -unstickTurn;
      goal = null;
      return { move: -1, turn: unstickTurn * 0.65, fire: false };
    }

    // 3) 子弹威胁比追人和开火更优先。
    const threat = findThreat(me, world, api);
    if (threat) return evadeCommand(me, world, api, threat);
    evade = null;

    // 4) 中距离对枪也不能站桩，罚站快到期时先离开锚点。
    const leave = api.leaveSpot();
    if (leave) {
      goal = null;
      return { move: leave.move, turn: leave.turn, fire: false };
    }

    // 5) 有视线就进入交战：按弹速预判走位，保持约 2.5～5.5 格距离。
    const targetInfo = visibleTarget(me, world, api);
    if (targetInfo) {
      const enemy = targetInfo.enemy;
      const d = targetInfo.distance;
      lastTargetId = enemy.id;
      let aimX = enemy.x;
      let aimY = enemy.y;
      const instant = hasEffect(me, 'laser') || hasEffect(me, 'homing');
      if (!instant) {
        const flight = Math.min(1.5, d / 120);
        aimX += enemy.vx * flight * 0.9;
        aimY += enemy.vy * flight * 0.9;
        if (!api.lineOfSight(me.x, me.y, aimX, aimY)) {
          aimX = enemy.x;
          aimY = enemy.y;
        }
      }

      const tolerance = api.clamp(10 / Math.max(20, d), 0.025, 0.12);
      const aim = api.aimAt(aimX, aimY, tolerance);
      let fire = false;
      if (aim.aligned && me.cooldown <= 0 && api.lineOfSight(me.x, me.y, aimX, aimY)) {
        const laser = hasEffect(me, 'laser');
        const ghost = hasEffect(me, 'ghost');
        if ((laser || me.bullets < me.maxBullets) && (laser || safeShot(me, api, ghost))) {
          fire = true;
        }
      }

      let move = 0;
      if (d > 176) move = 0.9;
      else if (d < 78) move = -0.9;
      else if (me.idle > 2.8) move = (Math.floor(world.tick / 45) % 2 === 0) ? 0.65 : -0.65;
      return { move, turn: aim.turn, fire };
    }

    // 6) 没有可射击目标：顺路拿高价值道具，否则主动找敌人或巡逻。
    if (!goal || world.tick >= nextGoalTick || api.dist(me.x, me.y, goal.x, goal.y) < 12) {
      goal = pickGoal(me, world, api);
      nextGoalTick = world.tick + (goal && goal.kind === 'enemy' ? 36 : 90);
    }
    if (goal) {
      const drive = api.goTo(goal.x, goal.y, { forward: true, arrive: 8 });
      if (drive.arrived) {
        goal = null;
        nextGoalTick = 0;
      }
      return { move: drive.move, turn: drive.turn, fire: false };
    }

    return { move: 0.5, turn: 0.25, fire: false };
  }

  return { onStart, onTick };
});
