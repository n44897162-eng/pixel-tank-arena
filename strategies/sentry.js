/**
 * 哨兵 —— 防守型示例策略（约 110 行）
 * 行为：开局挑一个视野开阔、有退路的点位蹲守，按几个警戒方向轮流转身；
 *       敌人露头就预判射击，贴脸就后退；子弹飞来时侧身躲开。
 */
TankArena.builtin({
  name: '哨兵',
  author: 'ZCode 示例',
  desc: '蹲守视野开阔的点位，轮流警戒，露头就打',
}, function strategy() {
  let camp = null;          // 蹲守点
  let patrol = null;        // 走动目标（蹲守点旁边的一格）
  let watchDirs = [];       // 警戒方向（弧度）
  let watchIndex = 0;       // 当前警戒方向
  let nextSweep = 0;        // 下次换方向的时间
  let dodgeUntil = 0, dodgeX = 0, dodgeY = 0;
  let stretch = null;        // 罚站规则：正在走去的活动目标
  let unstickUntil = 0;

  // 蹲守点是否还能用：被熔岩淹了，或者下一圈 1.6 秒内就要淹到，就得换点
  function campOk(api, world) {
    if (!camp || api.inLava(camp.x, camp.y)) return false;
    const z = world.zone;
    if (z && z.nextIn != null && z.nextIn < 1.6) {
      const c = api.cellAt(camp.x, camp.y);
      if (c.cx < z.x0 + 1 || c.cx > z.x1 - 1 || c.cy < z.y0 + 1 || c.cy > z.y1 - 1) return false;
    }
    return true;
  }

  function ensureCamp(api, world) {
    if (camp) return;
    // 遍历所有格子打分：四个方向的直线视野越长越好，但至少要有 2 个出口（有退路）
    const m = api.map, C = m.cellSize;
    const z = world.zone;      // 开了熔岩蔓延时：越靠中心越安全（外圈会先被熔岩吞掉）
    let best = null, bestScore = -Infinity;
    for (let cy = 0; cy < m.rows; cy++) {
      for (let cx = 0; cx < m.cols; cx++) {
        if (api.neighbors(cx, cy).length < 2) continue;
        const c = api.cellCenter(cx, cy);
        if (z && api.inLava(c.x, c.y)) continue;
        const views = [];
        for (let d = 0; d < 4; d++) {
          const ang = d * Math.PI / 2;
          const hit = api.raycast(c.x, c.y, ang, 1000);
          views.push({ ang, len: hit ? hit.dist : 0 });
        }
        views.sort((a, b) => b.len - a.len);
        let score = views[0].len + views[1].len * 0.8 + views[2].len * 0.3;
        if (z) score -= (Math.abs(cx - (m.cols - 1) / 2) + Math.abs(cy - (m.rows - 1) / 2)) * C * 0.6;
        if (score > bestScore) {
          bestScore = score;
          best = { x: c.x, y: c.y, dirs: views.filter((v) => v.len >= C * 2.5).map((v) => v.ang) };
        }
      }
    }
    camp = best;
    watchDirs = best ? best.dirs : [0];
    watchIndex = 0;
    nextSweep = 0;
  }

  function onStart(api) {
    camp = null;      // 换了新地图（淘汰赛）就重新选点
    patrol = null;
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

  // 罚站规则：需要挪动时沿炮口方向走（前进/倒车哪个方向走得远走哪边），不改变瞄准
  function shift(me, api) {
    const f = api.simulate({ move: 1, turn: 0 }, 0.6), b = api.simulate({ move: -1, turn: 0 }, 0.6);
    return api.dist(me.x, me.y, b.x, b.y) * 1.1 > api.dist(me.x, me.y, f.x, f.y) ? -0.8 : 0.8;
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

  function onTick(me, world, api) {
    const now = world.tick, C = world.cellSize, P = api.physics;
    if (!campOk(api, world)) { camp = null; patrol = null; }
    ensureCamp(api, world);

    // 熔岩圈：泡在熔岩里或来不及撤了 —— 蹲守点再好也先沿撤离路线走
    const plan = api.zonePlan();
    if (plan && plan.urgent) {
      const wp = plan.path[0] || plan.target;
      const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
      return { move: cmd.move, turn: cmd.turn, fire: false };
    }

    // 罚站规则：原地停留太久会掉血，快到时限就先去附近走一趟
    const stroll = stretchStep(me, api);
    if (stroll) return stroll;
    if (now < unstickUntil) return { move: -1, turn: 1, fire: false };
    if (api.stuck > 0.5) { unstickUntil = now + 12; return { move: -1, turn: 1, fire: false }; }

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

    // 2. 在蹲守点和它旁边一格之间来回走动（罚站规则：原地不动太久会掉血，所以不能一直蹲着）
    let move = 0, turn = 0, fire = false;
    let goal = camp;
    if (patrol) {
      goal = patrol;
      if (api.dist(me.x, me.y, patrol.x, patrol.y) < 6) patrol = null;
    } else if (me.idle > 3.5) {
      const c = api.cellAt(camp.x, camp.y);
      const opts = [];
      for (const n of api.neighbors(c.cx, c.cy)) {
        const p = api.cellCenter(n.cx, n.cy);
        if (!api.inLava(p.x, p.y) && api.zoneViable(p.x, p.y)) opts.push(p);
      }
      if (opts.length) patrol = opts[(api.random() * opts.length) | 0];
      goal = patrol || camp;
    }
    const atCamp = goal === camp && api.dist(me.x, me.y, camp.x, camp.y) < 6;
    if (!atCamp) {
      const path = api.findPath(me.x, me.y, goal.x, goal.y);
      if (path && path.length) {
        const cmd = api.driveTo(path[0].x, path[0].y);
        move = cmd.move; turn = cmd.turn;
      }
    }

    // 3. 找视野内最近的敌人
    let enemy = null, eDist = Infinity;
    for (const e of world.enemies) {
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (d < eDist && d < 10 * C && api.lineOfSight(me.x, me.y, e.x, e.y)) { enemy = e; eDist = d; }
    }
    if (enemy) {
      const t = eDist / P.bulletSpeed;
      const aim = api.aimAt(enemy.x + enemy.vx * t, enemy.y + enemy.vy * t, 0.05);
      turn = aim.turn;
      move = eDist < 2.5 * C ? -0.7 : (me.idle > 3.5 ? shift(me, api) : 0);    // 贴脸就后退；站太久挪一小步，免得被罚站烧到
      fire = aim.aligned && me.cooldown <= 0 && me.bullets < me.maxBullets;
    } else if (atCamp && watchDirs.length) {
      // 4. 没敌人：每 2.5 秒换一个警戒方向
      if (now >= nextSweep) { watchIndex = (watchIndex + 1) % watchDirs.length; nextSweep = now + 75; }
      turn = api.clamp(api.angleDiff(me.angle, watchDirs[watchIndex]) / (me.turnSpeed * world.dt), -1, 1);
    }
    return { move, turn, fire };
  }
});
