/**
 * 策略名：豆包2.1pro
 * 作者：ByteDance
 * 一句话思路：生存优先——几何预判来弹先闪避、熔岩提前撤离，中距离弧线绕圈对射，
 *             开火前用 traceBullet 验证“打得到且反弹不回来打自己”；道具顺路捡、残血优先找维修。
 * 预计弱点：一格宽的走廊里没有横向闪避空间，只能硬吃或倒车；决胜时刻狭小区域多人交叉火力容易被流弹蹭死。
 */
TankArena.builtin({
  name: '豆包2.1pro',
  author: 'ByteDance',
  desc: '先躲后打、中距离弧线绕圈、弹道验证后开火的稳健型',
}, function strategy() {
  // ---------------- 跨 tick 状态（onStart 里重置） ----------------
  let targetId = -1;          // 当前交战目标 id
  let reselectTick = 0;       // 下次重选目标的 tick
  let strafeDir = 1;          // 弧线绕圈方向：1 顺时针 / -1 逆时针
  let navGoal = null;         // 寻路点（无视线追击 / 闲逛）
  let navExpire = 0;          // 寻路点失效 tick
  let reverseUntil = -1;      // 卡壳倒车截止 tick
  let shotCacheTick = -999;   // 开火弹道检查缓存
  let shotCacheOk = false;
  let bounceTraceTick = -999; // 反弹威胁 trace 的节流 tick

  function onStart(api) {
    targetId = -1;
    reselectTick = 0;
    strafeDir = 1;
    navGoal = null;
    navExpire = 0;
    reverseUntil = -1;
    shotCacheTick = -999;
    shotCacheOk = false;
    bounceTraceTick = -999;
  }

  // ---------------- 小工具 ----------------

  // 我身上是否正有某道具效果
  function hasEffect(me, type) {
    for (const fx of me.effects) {
      if (fx.type === type) return true;
    }
    return false;
  }

  // 线段 AB 到点 P 的最近距离与比例 t（自己实现，不依赖文档里返回结构有歧义的 api.segPointDist）
  function segPoint(ax, ay, bx, by, px, py) {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + dx * t, cy = ay + dy * t;
    return { d: Math.hypot(px - cx, py - cy), t };
  }

  // 把子弹当匀速直线，预判未来 horizon 秒内会不会逼近到 dangerR 以内
  // 返回 { t, d }（最近接近时刻与距离），无威胁返回 null
  function segmentThreat(me, x, y, vx, vy, horizon, dangerR) {
    const rx = me.x - x, ry = me.y - y;
    const v2 = vx * vx + vy * vy;
    if (v2 < 1e-6) return null;
    const dot = rx * vx + ry * vy;
    let t = dot / v2;
    const dNow = Math.hypot(rx, ry);
    if (t < 0) {
      // 子弹在远离：只有当前已经贴脸才算威胁
      return dNow < dangerR ? { t: 0, d: dNow } : null;
    }
    if (t > horizon) return null;
    let d2 = rx * rx + ry * ry - dot * dot / v2;
    if (d2 < 0) d2 = 0;
    const d = Math.sqrt(d2);
    return d < dangerR ? { t, d } : null;
  }

  // ---------------- 威胁评估 ----------------

  // 扫描全部子弹，返回最紧迫的威胁；会反弹的子弹用 traceBullet 做一次完整折线预判（节流）
  function findThreat(me, world, api) {
    const dangerR = 7 + 1.5 + 3.5; // 我的半径 + 子弹半径 + 闪避余量
    let best = null;               // 直线可信的威胁
    let bounceCand = null;         // 逼近途中会撞墙、需要 trace 的候选

    for (const b of world.bullets) {
      // 自己的子弹：0.25 秒自伤保护期内忽略，之后反弹回来照样要躲
      if (b.owner === me.id && b.age < 0.25) continue;

      const hit = segmentThreat(me, b.x, b.y, b.vx, b.vy, 0.85, dangerR);
      if (!hit) continue;

      // 预判接近时刻子弹是否已经撞墙：用便宜的 wallAt 看它未来位置是否在墙里
      const look = Math.min(hit.t, 0.6);
      const fx = b.x + b.vx * look, fy = b.y + b.vy * look;
      if (api.wallAt(fx, fy, b.r + 1)) {
        if (!bounceCand || hit.t < bounceCand.hit.t) bounceCand = { b, hit };
        continue;
      }
      if (!best || hit.t < best.hit.t) best = { b, hit };
    }

    // 对会反弹的紧迫子弹做完整弹道模拟，每 3 tick 最多 1 次
    let traceThreat = null;
    if (bounceCand && world.tick - bounceTraceTick >= 3) {
      bounceTraceTick = world.tick;
      const b = bounceCand.b;
      const tr = api.traceBullet(b.x, b.y, b.angle, { bounces: 4 });
      if (tr && tr.points.length > 1) {
        let acc = 0;
        for (let i = 0; i + 1 < tr.points.length; i++) {
          const a = tr.points[i], c = tr.points[i + 1];
          const segLen = Math.hypot(c.x - a.x, c.y - a.y);
          if (segLen < 1e-6) continue;
          const sp = segPoint(a.x, a.y, c.x, c.y, me.x, me.y);
          const tHit = acc / b.speed + sp.t * segLen / b.speed;
          if (tHit <= 0.85 && sp.d < dangerR) {
            traceThreat = { b, hit: { t: tHit, d: sp.d } };
            break;
          }
          acc += segLen;
        }
      }
    }
    // trace 确认的威胁优先；否则保守起见仍按直线威胁躲
    return traceThreat || best;
  }

  // 闪避动作：沿子弹方向的垂直方向找一个不撞墙、不踩熔岩的点开过去
  function dodge(me, threat, api) {
    const b = threat.b;
    const ux = b.vx / b.speed, uy = b.vy / b.speed;
    const cands = [
      { x: me.x - uy * 26, y: me.y + ux * 26 }, // 左侧垂直点
      { x: me.x + uy * 26, y: me.y - ux * 26 }, // 右侧垂直点
    ];

    let pick = null, pickScore = -Infinity;
    for (const p of cands) {
      if (api.wallAt(p.x, p.y, 7)) continue;
      if (api.inLava(p.x, p.y)) continue;
      // 转向代价越小越好，争取在子弹到达前转过去
      const ang = Math.atan2(p.y - me.y, p.x - me.x);
      const turnCost = Math.abs(api.angleDiff(me.angle, ang));
      const score = 2 - turnCost;
      if (score > pickScore) { pickScore = score; pick = p; }
    }

    // 垂直方向都被堵：从 8 个方向里找任意能走的
    if (!pick) {
      for (let k = 0; k < 8; k++) {
        const a = k * Math.PI / 4;
        const p = { x: me.x + Math.cos(a) * 24, y: me.y + Math.sin(a) * 24 };
        if (!api.wallAt(p.x, p.y, 7) && !api.inLava(p.x, p.y)) { pick = p; break; }
      }
    }
    // 实在没空间：倒车，至少拉开一点距离
    if (!pick) return { move: -1, turn: 1, fire: false };

    const cmd = api.driveTo(pick.x, pick.y);
    return { move: cmd.move, turn: cmd.turn, fire: false };
  }

  // ---------------- 开火弹道验证 ----------------

  // 验证当前朝向下：子弹能否在 3 秒内折线打到目标，且反弹后不会回来打到自己
  function shotClear(me, target, world, api) {
    if (world.tick - shotCacheTick < 2) return shotCacheOk; // 2 tick 内角度变化小，缓存复用
    shotCacheTick = world.tick;

    const mx = me.x + Math.cos(me.angle) * 10;
    const my = me.y + Math.sin(me.angle) * 10;
    const ghost = hasEffect(me, 'ghost');
    const tr = api.traceBullet(mx, my, me.angle,
      ghost ? { throughWalls: true, maxDist: 180 } : { bounces: 5 });

    let hitTarget = false, selfHit = false;
    if (tr && tr.points.length > 1) {
      let acc = 0;
      for (let i = 0; i + 1 < tr.points.length; i++) {
        const a = tr.points[i], c = tr.points[i + 1];
        const segLen = Math.hypot(c.x - a.x, c.y - a.y);
        if (segLen < 1e-6) continue;
        const t0 = acc / 120;

        // 是否经过目标附近
        const sT = segPoint(a.x, a.y, c.x, c.y, target.x, target.y);
        const tHit = t0 + sT.t * segLen / 120;
        if (sT.d < 8 && tHit < 3) hitTarget = true;

        // 自伤保护期（0.25 秒）之后的弹道不得扫回自己
        const t1 = t0 + segLen / 120;
        if (t1 > 0.25) {
          const sM = segPoint(a.x, a.y, c.x, c.y, me.x, me.y);
          if (sM.d < 8) selfHit = true;
        }
        acc += segLen;
      }
    }
    shotCacheOk = hitTarget && !selfHit;
    return shotCacheOk;
  }

  // ---------------- 目标选择 ----------------

  // 综合视线、距离、血量、护盾打分，选最值得打的目标
  function pickTarget(me, world, api) {
    let best = null, bestScore = -Infinity;
    for (const e of world.enemies) {
      if (e.protected) continue; // 出生保护打不掉血，不浪费子弹
      const d = api.dist(me.x, me.y, e.x, e.y);
      const los = api.lineOfSight(me.x, me.y, e.x, e.y);
      let s = 0;
      if (los) s += 50;                       // 有视线才能立刻开火
      s -= d * 0.12;                          // 越近越好
      s += (3 - e.hp) * 8;                    // 残血优先，容易收掉
      if (d > 420) s -= 25;                   // 太远追击性价比低
      if (e.shield) s -= 6;                   // 护盾会白吃一发
      if (me.hp === 1 && d < 90) s -= 15;     // 自己残血避免贴脸硬拼
      if (s > bestScore) { bestScore = s; best = e; }
    }
    return best;
  }

  function getTarget(world) {
    if (targetId < 0) return null;
    for (const e of world.enemies) {
      if (e.id === targetId) return e;
    }
    return null;
  }

  // ---------------- 道具 ----------------

  // 找指定类型、距离内且去了还来得及撤回安全区的道具
  function findItem(me, world, api, type, maxD) {
    let best = null, bd = maxD;
    for (const it of world.items) {
      if (it.type !== type) continue;
      if (!api.zoneViable(it.x, it.y)) continue;
      const d = api.dist(me.x, me.y, it.x, it.y);
      if (d < bd) { bd = d; best = it; }
    }
    return best;
  }

  // 找任意顺路道具（不限类型）
  function findNearItem(me, world, api, maxD) {
    let best = null, bd = maxD;
    for (const it of world.items) {
      if (!api.zoneViable(it.x, it.y)) continue;
      const d = api.dist(me.x, me.y, it.x, it.y);
      if (d < bd) { bd = d; best = it; }
    }
    return best;
  }

  // ---------------- 主循环 ----------------

  function onTick(me, world, api) {
    // 1) 熔岩紧急撤离：已经在熔岩里或再不走就来不及，沿计划路线全速撤
    const plan = api.zonePlan();
    if (plan && plan.urgent) {
      const g = api.goTo(plan.target.x, plan.target.y, { forward: true, arrive: 8 });
      return { move: g.move, turn: g.turn, fire: false };
    }

    // 2) 卡壳处理：想走却走不动就倒车、翻转绕圈方向、清掉旧路径
    if (api.stuck > 0.7 || world.tick < reverseUntil) {
      if (api.stuck > 0.7 && world.tick >= reverseUntil) {
        reverseUntil = world.tick + 18;
        strafeDir = -strafeDir;
        navGoal = null;
      }
      return { move: -1, turn: 0.7, fire: false };
    }

    // 3) 来弹预判与闪避（战斗中的最高优先级，先活下来）
    const threat = findThreat(me, world, api);
    if (threat) return dodge(me, threat, api);

    // 4) 罚站保险：持续移动一般不会触发，兜底用
    const esc = api.leaveSpot();
    if (esc) return { move: esc.move, turn: esc.turn, fire: false };

    // 5) 目标维护：每 15 tick 重选，或当前目标消失/隐身
    if (world.tick >= reselectTick || !getTarget(world)) {
      const t = pickTarget(me, world, api);
      targetId = t ? t.id : -1;
      reselectTick = world.tick + 15;
      navGoal = null;
    }
    const target = getTarget(world);

    // 6) 残血急救：附近有维修且来得及撤回，先去捡
    if (me.hp <= 1) {
      const repair = findItem(me, world, api, 'repair', 220);
      if (repair) {
        const g = api.goTo(repair.x, repair.y, { forward: true, arrive: 10 });
        return { move: g.move, turn: g.turn, fire: false };
      }
    }

    if (target) {
      const d = api.dist(me.x, me.y, target.x, target.y);
      const los = api.lineOfSight(me.x, me.y, target.x, target.y);
      const aim = api.aimAt(target.x, target.y);

      if (los) {
        // 7a) 有视线：按距离决定走位，中距离画弧线，避免站桩当靶子
        let move = 0, turn = aim.turn;
        if (d > 250) {
          move = 1;                              // 太远：压上，炮口保持瞄准
        } else if (d < 85) {
          move = -0.9;                           // 太近：倒车拉开
        } else if (Math.abs(aim.angleDiff) < 0.1) {
          turn = strafeDir * 0.5;                // 已对准：主动偏转画弧
          move = 0.9;
        } else {
          turn = aim.turn;                       // 拉回瞄准的同时小幅推进
          move = 0.55;
        }
        if (api.random() < 0.006) strafeDir = -strafeDir; // 偶发换向，防被预判、防一直蹭墙

        // 出生保护期先不开火（开火会立刻解除保护），用来走位；其余情况对齐+弹道验证后开火
        let fire = false;
        if (!me.protected && aim.aligned && me.cooldown <= 0 && me.bullets < me.maxBullets) {
          fire = shotClear(me, target, world, api);
        }
        return { move, turn, fire };
      }

      // 7b) 无视线：寻路压近，接近到 36 像素内重新评估
      if (!navGoal || world.tick > navExpire) {
        navGoal = { x: target.x, y: target.y };
        navExpire = world.tick + 30;
      }
      const g = api.goTo(navGoal.x, navGoal.y, { forward: true, arrive: 36 });
      if (g.arrived) reselectTick = 0;
      return { move: g.move, turn: g.turn, fire: false };
    }

    // 8) 无目标：顺路捡道具，否则随机点闲逛，保证一直处于移动状态
    const near = findNearItem(me, world, api, 110);
    if (near) {
      const g = api.goTo(near.x, near.y, { forward: true, arrive: 10 });
      return { move: g.move, turn: g.turn, fire: false };
    }
    if (!navGoal || world.tick >= navExpire ||
        api.dist(me.x, me.y, navGoal.x, navGoal.y) < 12) {
      navGoal = api.randomCell(3);
      navExpire = world.tick + 90;
    }
    const g = api.goTo(navGoal.x, navGoal.y, { forward: true, arrive: 10 });
    return { move: g.move, turn: g.turn, fire: false };
  }

  return { onStart, onTick };
});
