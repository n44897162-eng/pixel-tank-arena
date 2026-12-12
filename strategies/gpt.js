/*
 * 策略名：GPT-6.2 Sol | 作者：OpenAI
 * 思路：提前进圈，近弹先躲；选有把握的目标做提前量射击，顺路补血补盾。
 * 弱点：窄廊里没有横移空间，近距离多角度反弹、追踪弹和瞬发激光难以预判。
 */
TankArena.builtin({
  name: 'GPT-6.2 Sol',
  author: 'OpenAI',
  desc: '提前进圈，近弹先躲，盯住弱目标打提前量。',
}, function strategy() {
  const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  const itemValue = { repair: 64, shield: 35, laser: 29, rapid: 28, speed: 24,
    cloak: 22, big: 20, ghost: 16, homing: 15, spread: 9, bounce: 7 };
  const sq = (x, y) => x * x + y * y;
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const action = (move, turn, fire = false) => ({ move, turn, fire });
  let lastTick, target, route, wp, nextRoute, nextZone, zoneRoute, zw, zoneLevel;
  let retreat, previousCell, recover, avoidSign, dodgeUntil, opened;

  function onStart() {
    lastTick = -1; target = null; route = null; wp = 0; nextRoute = 0;
    nextZone = 0; zoneRoute = null; zw = 0; zoneLevel = -1;
    retreat = false; previousCell = null; recover = null; avoidSign = 1;
    dodgeUntil = 0; opened = false;
  }
  onStart();

  function waypoint(path, index, me) {
    while (path && index < path.length && sq(path[index].x - me.x, path[index].y - me.y) < 25) index++;
    return index;
  }

  function localExit(me, world, api, toward) {
    const { cx, cy } = me.cell;
    let best = null, value = -Infinity;
    for (let i = 0; i < 4; i++) {
      if (!api.canMove(cx, cy, i)) continue;
      const x = (cx + dirs[i][0] + 0.5) * world.cellSize;
      const y = (cy + dirs[i][1] + 0.5) * world.cellSize;
      if (api.inLava(x, y) && !me.inLava) continue;
      const flood = api.zoneFloodIn(x, y);
      const v = (flood < 2 ? -85 : 0) + (api.inLava(x, y) ? -140 : 0)
        - (previousCell && previousCell.x === x && previousCell.y === y ? 37 : 0)
        - Math.abs(api.angleDiff(me.angle, Math.atan2(y - me.y, x - me.x))) * 8
        - (toward ? Math.hypot(x - toward.x, y - toward.y) * 0.32 : 0) + api.random() * 11;
      if (v > value) { value = v; best = { x, y }; }
    }
    return best || api.cellCenter(cx, cy);
  }

  function chooseGoal(me, world, api, nearest) {
    let best = null, value = 0;
    for (const it of world.items) {
      if (it.type === 'repair' && me.hp === me.maxHp || it.type === 'shield' && me.shield) continue;
      const d = Math.hypot(it.x - me.x, it.y - me.y);
      if (d > (it.type === 'repair' && me.hp === 1 ? 150 : 104) || it.ttl < d / me.speed + 1
          || api.zoneFloodIn(it.x, it.y) < d / me.speed + 3) continue;
      const v = (itemValue[it.type] || 0) + (it.type === 'repair' && me.hp === 1 ? 28 : 0) - d * 0.36;
      if (v > value) { value = v; best = it; }
    }
    if (best) return { x: best.x, y: best.y, kind: 'item', type: best.type };
    if (nearest && me.idle < 4.6 && api.zoneFloodIn(nearest.x, nearest.y) > 7) {
      const p = api.cellAt(nearest.x, nearest.y);
      if (p.cx !== me.cell.cx || p.cy !== me.cell.cy) {
        const c = api.cellCenter(p.cx, p.cy);
        return { x: c.x, y: c.y, kind: 'hunt' };
      }
    }
    const mid = world.zone ? { x: world.width / 2, y: world.height / 2 } : null;
    return { ...localExit(me, world, api, mid), kind: 'patrol' };
  }

  function threatList(me, world, api) {
    if (me.protected) return [];
    const threats = [];
    for (const b of world.bullets) {
      const x = b.x - me.x, y = b.y - me.y, d2 = sq(x, y);
      if (d2 > 82 * 82 || b.age >= b.life) continue;
      const v2 = sq(b.vx, b.vy);
      if (!v2) continue;
      const t = -(x * b.vx + y * b.vy) / v2;
      if (t < -0.035 || t > 0.73 || (b.owner === me.id && b.age + t < 0.24)) continue;
      const r = b.r + 7;
      const miss = sq(x + b.vx * t, y + b.vy * t);
      if (miss > sq(r + (b.kind === 'missile' ? 15 : 6), 0)) continue;
      const priority = t + miss * 0.0015;
      let i = threats.length;
      if (i === 3 && priority >= threats[2].priority) continue;
      if (!b.ghost && !api.lineOfSight(b.x, b.y, me.x, me.y)) continue;
      while (i > 0 && threats[i - 1].priority > priority) i--;
      threats.splice(i, 0, { b, r, priority });
      if (threats.length > 3) threats.pop();
    }
    return threats;
  }

  function evade(me, api, threats, preferred, tick) {
    if (!threats.length) return preferred;
    const choices = [preferred, action(1, 0), action(-1, 0), action(1, avoidSign),
      action(1, -avoidSign), action(-1, avoidSign), action(-1, -avoidSign)];
    let best = preferred, value = -Infinity;
    for (let i = 0; i < choices.length; i++) {
      const a = choices[i];
      let x = me.x, y = me.y, heading = me.angle, risk = 0, blocked = false;
      let swims = false;
      const speed = me.speed * a.move * (a.move < 0 ? 0.6 : 1);
      for (let s = 1; s <= 6; s++) {
        heading += me.turnSpeed * a.turn * (a.move < 0 ? 0.75 : 1) * 0.1;
        const nx = x + Math.cos(heading) * speed * 0.1, ny = y + Math.sin(heading) * speed * 0.1;
        if (a.move && !api.wallAt(nx, ny, 7)) { x = nx; y = ny; }
        else if (a.move) blocked = true;
        if (s === 3 || s === 6) swims = swims || api.inLava(x, y);
        for (const { b, r } of threats) {
          const t = s * 0.1;
          if (b.age + t > b.life || b.owner === me.id && b.age + t < 0.25) continue;
          const bx = b.x + b.vx * (t - 0.05), by = b.y + b.vy * (t - 0.05);
          const d = Math.hypot(bx - (me.x + (x - me.x) * (1 - 0.05 / t)), by - (me.y + (y - me.y) * (1 - 0.05 / t)));
          risk += Math.max(0, r + 8 - d) * (d < r + 2 ? 2.1 : 1) / (0.4 + t);
        }
      }
      const score = -risk - (swims && !me.inLava ? 28 : 0) - (blocked ? 5 : 0)
        - (i === 0 ? 0 : 4) + (tick < dodgeUntil && a.turn * avoidSign > 0 ? 3 : 0);
      if (score > value) { value = score; best = a; }
    }
    if (best !== preferred && best.turn) { avoidSign = Math.sign(best.turn); dodgeUntil = tick + 6; }
    return best;
  }

  function shortlist(me, world, api, weapon) {
    let nearest = null, nd = Infinity;
    const list = [];
    for (const e of world.enemies) {
      if (e.protected) continue;
      const d = Math.hypot(e.x - me.x, e.y - me.y);
      if (d < nd) { nd = d; nearest = e; }
      if (d > (weapon.laser ? 290 : 196)) continue;
      const angle = Math.abs(api.angleDiff(me.angle, Math.atan2(e.y - me.y, e.x - me.x)));
      const rank = d + 19 * (e.hp - 1) + (e.shield ? 23 : 0) + 17 * angle;
      let i = list.length;
      if (i === 4 && rank >= list[3].rank) continue;
      while (i > 0 && list[i - 1].rank > rank) i--;
      list.splice(i, 0, { e, d, rank });
      if (list.length > 4) list.pop();
    }
    for (const p of list) {
      if (weapon.ghost && p.d < 164 || api.lineOfSight(me.x, me.y, p.e.x, p.e.y)) return { nearest, foe: p };
    }
    return { nearest, foe: null };
  }

  function aimAt(me, api, foe, weapon) {
    const { e, d } = foe;
    let x = e.x, y = e.y;
    if (!weapon.laser) {
      const speed = weapon.homing ? 80 : 120;
      const vx = e.vx || 0, vy = e.vy || 0;
      let t = Math.max(0, (d - 10) / speed);
      for (let i = 0; i < 3; i++) t = Math.max(0, (Math.hypot(e.x + vx * t - me.x, e.y + vy * t - me.y) - 10) / speed);
      t = Math.min(t * (weapon.homing ? 0.62 : 0.93), 1.25);
      // 直线外推越过墙角时缩短提前量，避免向墙后的虚拟目标开炮。
      for (let i = 0; i < 3 && t >= 0.06; i++, t *= 0.5) {
        const px = e.x + vx * t, py = e.y + vy * t;
        if (!api.wallAt(px, py, 7) && api.lineOfSight(e.x, e.y, px, py)
            && (weapon.ghost || api.lineOfSight(me.x, me.y, px, py))) { x = px; y = py; break; }
      }
    }
    return { x, y, aim: api.aimAt(x, y, Math.min(0.14, 5.3 / Math.max(12, Math.hypot(x - me.x, y - me.y)))) };
  }

  function clearShot(me, api, aim, weapon) {
    const ux = Math.cos(me.angle), uy = Math.sin(me.angle);
    const x = me.x + ux * 10, y = me.y + uy * 10;
    if (!weapon.ghost && api.wallAt(x, y, weapon.big ? 3.5 : 1.5)) return false;
    const distance = Math.hypot(aim.x - x, aim.y - y);
    if (weapon.ghost && distance > 165) return false;
    const ray = api.traceBullet(x, y, me.angle, { bounces: 2, maxDist: Math.max(86, distance + 56), throughWalls: weapon.ghost });
    if (ray.points.length < 2) return false;
    const p = ray.points[1];
    const hit = api.segPointDist(x, y, p.x, p.y, aim.x, aim.y);
    if (hit.d > (weapon.big ? 8.4 : 6.3)) return false;
    // 普通弹先撞上目标才消失；对重炮和激光也检查后续折返段。
    if (!weapon.ghost) {
      let traveled = Math.hypot(p.x - x, p.y - y);
      for (let i = 2; i < ray.points.length; i++) {
        const a = ray.points[i - 1], b = ray.points[i];
        const s = api.segPointDist(a.x, a.y, b.x, b.y, me.x, me.y);
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (s.d < 10 && traveled + len * s.t >= (weapon.laser ? 0 : weapon.homing ? 20 : 30)) return false;
        traveled += len;
      }
    }
    return true;
  }

  function onTick(me, world, api) {
    const tick = world.tick;
    if (tick <= lastTick || tick - lastTick > 60 && lastTick >= 0 || world.wallsOpen !== opened) onStart();
    lastTick = tick; opened = world.wallsOpen;
    let heavy = false;
    const flood = api.zoneFloodIn(me.x, me.y);
    if (world.zone && (world.zone.level !== zoneLevel || tick >= nextZone)) {
      const plan = api.zonePlan();
      heavy = true; nextZone = tick + (me.inLava ? 9 : 21); zoneLevel = world.zone.level;
      retreat = !!(plan && (plan.urgent || plan.in <= plan.eta + 3.0 || retreat));
      zoneRoute = retreat ? plan.path : null; zw = 0;
      if (retreat) { target = null; route = null; }
    }
    const weapon = {};
    for (const e of me.effects) weapon[e.type] = true;
    const { nearest, foe } = shortlist(me, world, api, weapon);
    const aim = foe ? aimAt(me, api, foe, weapon) : null;
    let cmd;
    const center = { x: world.width / 2, y: world.height / 2 };
    const relocate = !world.sudden && me.idle >= 4.8;
    if (retreat && zoneRoute && (zw = waypoint(zoneRoute, zw, me)) < zoneRoute.length) {
      const w = zoneRoute[zw];
      cmd = api.driveTo(w.x, w.y, { arrive: 4, throughLava: true, forward: true });
    } else if (me.inLava) {
      nextZone = heavy ? nextZone : tick;
      const p = localExit(me, world, api, center);
      cmd = api.driveTo(p.x, p.y, { throughLava: true, arrive: 4 });
    } else if (relocate && me.idleLeft < 2 && (cmd = api.leaveSpot())) {
      target = null; route = null;
    } else if (aim && !relocate && flood > 2 && !recover) {
      // 面向目标的同时谨慎推进；近距离倒车拉开，避免相撞与原地挨打。
      let move = Math.abs(aim.aim.angleDiff) < 0.55 ? (foe.d > 85 ? 0.82 : foe.d < 30 ? -0.65 : 0) : 0;
      if (me.blocked) move = 0;
      cmd = action(move, aim.aim.turn);
    } else {
      if (api.stuck > 0.42 && !recover) {
        const p = localExit(me, world, api, null);
        recover = { x: p.x, y: p.y, until: tick + 42 };
        target = null; route = null;
      }
      if (recover && (tick >= recover.until || sq(recover.x - me.x, recover.y - me.y) < 36)) recover = null;
      if (recover) {
        cmd = api.driveTo(recover.x, recover.y, { arrive: 5 });
      } else {
        if (target && (sq(target.x - me.x, target.y - me.y) < 45 || api.zoneFloodIn(target.x, target.y) < 2.5
            || target.kind === 'item' && !world.items.some(it => it.x === target.x && it.y === target.y && it.type === target.type))) {
          if (target.kind === 'patrol') previousCell = target.from;
          target = null; route = null;
        }
        if (relocate && target && target.kind === 'hunt') { target = null; route = null; }
        if (!target || tick >= nextRoute && target.kind !== 'patrol') {
          const goal = chooseGoal(me, world, api, relocate ? null : nearest);
          if (!target || goal.x !== target.x || goal.y !== target.y) {
            const from = api.cellCenter(me.cell.cx, me.cell.cy);
            target = { ...goal, from }; route = null; wp = 0;
          }
        }
        if (target.kind !== 'patrol' && (!route || tick >= nextRoute) && !heavy) {
          route = api.findPath(me.x, me.y, target.x, target.y, { smooth: false });
          wp = 0; heavy = true; nextRoute = tick + 27;
          if (!route || !route.length) {
            target = { ...localExit(me, world, api, center), kind: 'patrol', from: api.cellCenter(me.cell.cx, me.cell.cy) };
          }
        }
        wp = waypoint(route, wp, me);
        const p = route && route[wp] || (target.kind === 'patrol' ? target : api.cellCenter(me.cell.cx, me.cell.cy));
        cmd = api.driveTo(p.x, p.y, { arrive: 4 });
      }
    }
    const dodged = evade(me, api, threatList(me, world, api), cmd, tick);
    let fire = false;
    if (!heavy && aim && dodged === cmd && aim.aim.aligned && Math.abs(cmd.turn) < 0.84
        && me.cooldown <= world.dt && (weapon.laser || me.bullets < me.maxBullets)
        && (!me.protected || weapon.laser || foe.d < 59)) {
      const afterTurn = api.angleDiff(0, cmd.turn * me.turnSpeed * world.dt);
      if (Math.abs(aim.aim.angleDiff - afterTurn) < Math.min(0.15, 6.2 / Math.max(12, foe.d))) {
        fire = clearShot(me, api, aim, weapon);
      }
    }
    return action(dodged.move, dodged.turn, fire);
  }
  return { onStart, onTick };
});
