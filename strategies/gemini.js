/**
 * 策略名：Gemini 4 Hydrogen
 * 作者：Google
 * 一句话思路：以“精准闪避 + 不背身交战 + 淘汰赛防集火”为核心：仅对 0.72 秒内构成真实碰撞威胁（含一次反弹）的子弹做不撞墙不入熔岩闪避；视野交战时保持对敌锁定并在冷却间隙蛇形机动；淘汰赛多人混战时规避扎堆交叉火力、顺路控盾修血，开火前校验反弹防自伤。
 * 预计弱点：在 60 辆超密集混战的狭窄通道内，多方交叉弹幕同时封死退路时仍可能吃弹；不主动打二次以上复杂盲射隔墙反弹狙。
 */
TankArena.builtin({
  name: 'Gemini 4 Hydrogen',
  author: 'Google',
  desc: '精准弹道闪避、冷却期蛇形走位、淘汰赛防集火与防自伤提前量狙杀',
}, function strategy() {
  const TANK_R = 7;
  const MUZZLE_OFFSET = 10;
  const BULLET_SPEED = 120;
  const MISSILE_SPEED = 80;

  let lastRound = -1;
  let lastTick = -1;
  let lastWallsOpen = false;

  let navGoal = null;
  let navExpireTick = 0;
  let wanderGoal = null;
  let wanderExpireTick = 0;

  let unstuckUntilTick = 0;
  let unstuckCmd = null;
  let weaveSign = 1;
  let nextWeaveFlipTick = 0;

  function resetState() {
    navGoal = null;
    navExpireTick = 0;
    wanderGoal = null;
    wanderExpireTick = 0;
    unstuckUntilTick = 0;
    unstuckCmd = null;
    weaveSign = 1;
    nextWeaveFlipTick = 0;
  }

  function onStart(api) {
    lastRound = -1;
    lastTick = -1;
    lastWallsOpen = false;
    resetState();
    weaveSign = api.random() < 0.5 ? 1 : -1;
  }

  function hasEffect(entity, type) {
    if (!entity || !entity.effects) return false;
    for (let i = 0; i < entity.effects.length; i++) {
      if (entity.effects[i].type === type && entity.effects[i].remaining > 0) return true;
    }
    return false;
  }

  function buildBulletSegments(b, me, api) {
    const remLife = Math.max(0.05, b.life - b.age);
    const horizon = Math.min(remLife, 0.78);
    const spd = b.speed || (b.kind === 'missile' ? MISSILE_SPEED : BULLET_SPEED);
    const maxD = spd * horizon;
    const pad = (b.r || 1.5) + (b.kind === 'missile' ? 5.5 : 3.2);

    if (b.ghost) {
      return [{
        ax: b.x,
        ay: b.y,
        bx: b.x + Math.cos(b.angle) * maxD,
        by: b.y + Math.sin(b.angle) * maxD,
        spd: spd,
        pad: pad,
      }];
    }

    const dNow = api.dist(me.x, me.y, b.x, b.y);
    if (dNow <= 200) {
      const tr = api.traceBullet(b.x, b.y, b.angle, {
        bounces: 1,
        maxDist: maxD,
        throughWalls: false,
      });
      if (tr && tr.points && tr.points.length >= 2) {
        const segs = [];
        for (let i = 0; i < tr.points.length - 1; i++) {
          segs.push({
            ax: tr.points[i].x,
            ay: tr.points[i].y,
            bx: tr.points[i + 1].x,
            by: tr.points[i + 1].y,
            spd: spd,
            pad: pad,
          });
        }
        return segs;
      }
    }

    return [{
      ax: b.x,
      ay: b.y,
      bx: b.x + Math.cos(b.angle) * maxD,
      by: b.y + Math.sin(b.angle) * maxD,
      spd: spd,
      pad: pad,
    }];
  }

  function collectThreats(me, world, api) {
    const candidates = [];
    for (let i = 0; i < world.bullets.length; i++) {
      const b = world.bullets[i];
      if (b.owner === me.id && b.age < 0.22) continue;
      const d = api.dist(me.x, me.y, b.x, b.y);
      if (d > 240) continue;
      const dx = me.x - b.x;
      const dy = me.y - b.y;
      const proj = dx * Math.cos(b.angle) + dy * Math.sin(b.angle);
      if (proj < -22 && d > 38) continue;
      candidates.push({ b: b, d: d });
    }
    if (candidates.length === 0) return [];
    candidates.sort(function (a, c) { return a.d - c.d; });

    const threats = [];
    const limit = Math.min(candidates.length, 6);
    for (let i = 0; i < limit; i++) {
      const b = candidates[i].b;
      const segs = buildBulletSegments(b, me, api);
      let danger = false;
      for (let s = 0; s < segs.length; s++) {
        const seg = segs[s];
        const sp = api.segPointDist(seg.ax, seg.ay, seg.bx, seg.by, me.x, me.y);
        if (sp.d < TANK_R + seg.pad + 6.5) {
          danger = true;
          break;
        }
      }
      if (danger || candidates[i].d < 34) {
        threats.push({ b: b, d: candidates[i].d, segs: segs });
      }
    }
    return threats;
  }

  function evalClearance(px, py, threats, api) {
    let minClear = Infinity;
    for (let i = 0; i < threats.length; i++) {
      const th = threats[i];
      for (let s = 0; s < th.segs.length; s++) {
        const seg = th.segs[s];
        const sp = api.segPointDist(seg.ax, seg.ay, seg.bx, seg.by, px, py);
        const clear = sp.d - (TANK_R + seg.pad);
        if (clear < minClear) minClear = clear;
      }
    }
    return minClear;
  }

  function chooseDodge(me, threats, zonePlan, aimTarget, api) {
    const actions = [
      { move: 1, turn: 0 },
      { move: -1, turn: 0 },
      { move: 1, turn: 1 },
      { move: 1, turn: -1 },
      { move: -1, turn: 1 },
      { move: -1, turn: -1 },
      { move: 0, turn: 0 },
    ];

    let bestAct = actions[0];
    let bestScore = -Infinity;
    const anchorD = api.dist(me.x, me.y, me.anchorX, me.anchorY);
    const dtSim = 0.28;

    for (let i = 0; i < actions.length; i++) {
      const act = actions[i];
      const sim = api.simulate(act, dtSim);
      const midX = (me.x + sim.x) * 0.5;
      const midY = (me.y + sim.y) * 0.5;

      const clearEnd = evalClearance(sim.x, sim.y, threats, api);
      const clearMid = evalClearance(midX, midY, threats, api);
      const minClear = Math.min(clearEnd, clearMid * 0.95);

      let score = Math.min(minClear, 28) * 10;
      if (minClear < 0) score -= 420 + (-minClear) * 42;
      if (sim.blocked) score -= 90;

      const closestB = threats[0].b;
      const futBx = closestB.x + Math.cos(closestB.angle) * (closestB.speed || BULLET_SPEED) * dtSim;
      const futBy = closestB.y + Math.sin(closestB.angle) * (closestB.speed || BULLET_SPEED) * dtSim;
      const dFut = api.dist(sim.x, sim.y, futBx, futBy);
      score += Math.min(dFut, 80) * 0.22;

      if (api.inLava(sim.x, sim.y)) {
        if (!me.inLava) score -= 360;
        else if (zonePlan && zonePlan.target) {
          const dNow = api.dist(me.x, me.y, zonePlan.target.x, zonePlan.target.y);
          const dSim = api.dist(sim.x, sim.y, zonePlan.target.x, zonePlan.target.y);
          score += (dNow - dSim) * 8;
        }
      } else {
        const floodIn = api.zoneFloodIn(sim.x, sim.y);
        if (floodIn < 2.0) score -= (2.0 - floodIn) * 60;
      }

      if (me.idle > 3.0) {
        const newAnchorD = api.dist(sim.x, sim.y, me.anchorX, me.anchorY);
        score += (newAnchorD - anchorD) * 1.5;
      }

      if (aimTarget) {
        const diff = Math.abs(api.angleDiff(sim.angle, api.angleTo(sim.x, sim.y, aimTarget.x, aimTarget.y)));
        score -= diff * 2.5;
      }

      if (act.move > 0) score += 2.0;

      if (score > bestScore) {
        bestScore = score;
        bestAct = act;
      }
    }
    return bestAct;
  }

  function isSelfHitRisk(me, fireAngle, hasGhost, hasLaser, hasBounce, hasBig, api) {
    if (hasGhost) return false;
    const muzzleX = me.x + Math.cos(fireAngle) * MUZZLE_OFFSET;
    const muzzleY = me.y + Math.sin(fireAngle) * MUZZLE_OFFSET;
    if (api.wallAt(muzzleX, muzzleY, 1.5)) return true;

    const bounces = hasLaser ? 4 : 3;
    const tr = api.traceBullet(muzzleX, muzzleY, fireAngle, {
      bounces: bounces,
      maxDist: 320,
      throughWalls: false,
    });
    if (!tr || !tr.points || tr.points.length < 2) return false;

    const hitRadius = TANK_R + (hasBig ? 3.5 : 1.5) + 3.5;
    let traveled = MUZZLE_OFFSET;
    for (let i = 0; i < tr.points.length - 1; i++) {
      const p1 = tr.points[i];
      const p2 = tr.points[i + 1];
      const segLen = api.dist(p1.x, p1.y, p2.x, p2.y);
      if (i >= 1 || traveled > 34) {
        const sp = api.segPointDist(p1.x, p1.y, p2.x, p2.y, me.x, me.y);
        const distAtClosest = traveled + sp.t * segLen;
        if ((hasLaser || distAtClosest > 32) && sp.d < hitRadius) {
          return true;
        }
      }
      traveled += segLen;
    }
    return false;
  }

  function canFireSafe(me, aimAngle, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api) {
    if (me.cooldown > 0) return false;
    if (!hasLaser && me.bullets >= me.maxBullets) return false;
    if (isSelfHitRisk(me, aimAngle, hasGhost, hasLaser, hasBounce, hasBig, api)) return false;
    if (hasSpread && !hasLaser && !hasGhost) {
      if (isSelfHitRisk(me, aimAngle - 0.28, false, false, hasBounce, hasBig, api)) return false;
      if (isSelfHitRisk(me, aimAngle + 0.28, false, false, hasBounce, hasBig, api)) return false;
    }
    return true;
  }

  function countNearbyEnemies(target, world, radius, api) {
    let count = 0;
    for (let i = 0; i < world.enemies.length; i++) {
      const other = world.enemies[i];
      if (other.id === target.id) continue;
      if (api.dist(target.x, target.y, other.x, other.y) <= radius) count++;
    }
    return count;
  }

  function pickCombatTarget(me, world, hasGhost, hasLaser, api) {
    let best = null;
    let bestScore = -Infinity;
    const isSurvival = world.mode === 'survival';

    for (let i = 0; i < world.enemies.length; i++) {
      const e = world.enemies[i];
      if (e.protected) continue;
      const d = api.dist(me.x, me.y, e.x, e.y);
      const los = api.lineOfSight(me.x, me.y, e.x, e.y);
      const ghostReachable = hasGhost && d <= 165;
      if (!los && !ghostReachable) continue;

      let score = 400 - d * 1.1;
      if (e.hp === 1) score += 170;
      else if (e.hp === 2) score += 60;
      if (e.shield) score -= 55;
      if (e.idle > 2.5) score += 35;

      if (isSurvival) {
        const crowd = countNearbyEnemies(e, world, 150, api);
        if (crowd >= 2 && e.hp > 1) score -= crowd * 30;
      }

      const ang = api.angleTo(me.x, me.y, e.x, e.y);
      const angDiff = Math.abs(api.angleDiff(me.angle, ang));
      score -= angDiff * 70;

      if (hasLaser && los) score += 80;
      if (ghostReachable && !los) score += 45;

      if (score > bestScore) {
        bestScore = score;
        best = { e: e, d: d, los: los, ghostShot: ghostReachable && !los };
      }
    }
    return best;
  }

  function computeAimPoint(me, enemy, d, hasLaser, hasGhost, hasHoming, api) {
    if (hasLaser) return { x: enemy.x, y: enemy.y };
    const spd = hasHoming ? MISSILE_SPEED : BULLET_SPEED;
    const tFlight = Math.min(1.4, Math.max(0, (d - MUZZLE_OFFSET) / spd));
    const leadFactor = hasHoming ? 0.45 : 0.85;
    const px = api.clamp(enemy.x + (enemy.vx || 0) * tFlight * leadFactor, 16, api.map.width - 16);
    const py = api.clamp(enemy.y + (enemy.vy || 0) * tFlight * leadFactor, 16, api.map.height - 16);

    if (hasGhost) return { x: px, y: py };
    if (api.lineOfSight(me.x, me.y, px, py) && !api.wallAt(px, py, 2)) {
      return { x: px, y: py };
    }
    const midX = (enemy.x + px) * 0.5;
    const midY = (enemy.y + py) * 0.5;
    if (api.lineOfSight(me.x, me.y, midX, midY)) {
      return { x: midX, y: midY };
    }
    return { x: enemy.x, y: enemy.y };
  }

  function pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api) {
    if (me.cooldown > 0) return false;
    if (!hasLaser && me.bullets >= me.maxBullets) return false;

    const muzzleX = me.x + Math.cos(me.angle) * MUZZLE_OFFSET;
    const muzzleY = me.y + Math.sin(me.angle) * MUZZLE_OFFSET;
    if (api.wallAt(muzzleX, muzzleY, 1.5)) return false;

    const maxDist = hasGhost ? 165 : (hasLaser ? 520 : 340);
    const tr = api.traceBullet(muzzleX, muzzleY, me.angle, {
      bounces: hasGhost ? 0 : (hasLaser ? 4 : 1),
      maxDist: maxDist,
      throughWalls: hasGhost,
    });
    if (!tr || !tr.points || tr.points.length < 2) return false;

    for (let i = 0; i < tr.points.length - 1; i++) {
      const p1 = tr.points[i];
      const p2 = tr.points[i + 1];
      for (let k = 0; k < world.enemies.length; k++) {
        const e = world.enemies[k];
        if (e.protected) continue;
        const sp = api.segPointDist(p1.x, p1.y, p2.x, p2.y, e.x, e.y);
        if (sp.d < TANK_R + (hasBig ? 3.5 : 1.5) + 1.5) {
          return canFireSafe(me, me.angle, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
        }
      }
    }
    return false;
  }

  function itemWeight(type, me, world) {
    const isSurvival = world.mode === 'survival';
    switch (type) {
      case 'repair':
        if (me.hp <= 1) return isSurvival ? 320 : 260;
        if (me.hp === 2) return isSurvival ? 185 : 145;
        return 0;
      case 'shield':
        return me.shield ? 15 : (isSurvival ? 235 : 185);
      case 'laser':
        return 175;
      case 'rapid':
        return 165;
      case 'homing':
        return 155;
      case 'speed':
        return 140;
      case 'spread':
        return 120;
      case 'big':
        return 115;
      case 'cloak':
        return isSurvival ? 125 : 95;
      case 'ghost':
        return 100;
      case 'bounce':
        return 75;
      default:
        return 60;
    }
  }

  function pickBestItem(me, world, api) {
    let best = null;
    let bestScore = 0;
    for (let i = 0; i < world.items.length; i++) {
      const it = world.items[i];
      const w = itemWeight(it.type, me, world);
      if (w <= 0) continue;
      if (it.ttl < 3.5) continue;
      if (!api.zoneViable(it.x, it.y)) continue;
      const floodIn = api.zoneFloodIn(it.x, it.y);
      const d = api.dist(me.x, me.y, it.x, it.y);
      if (floodIn < d / (me.speed || 48) + 2.5) continue;

      const maxRadius = w >= 200 ? 360 : 250;
      if (d > maxRadius) continue;

      const score = w - d * 0.68;
      if (score > bestScore) {
        bestScore = score;
        best = it;
      }
    }
    return best;
  }

  function pickHuntTarget(me, world, api) {
    let best = null;
    let bestScore = -Infinity;
    const isSurvival = world.mode === 'survival';
    const lowHp = me.hp === 1 && !me.shield;

    for (let i = 0; i < world.enemies.length; i++) {
      const e = world.enemies[i];
      const d = api.dist(me.x, me.y, e.x, e.y);
      const floodIn = api.zoneFloodIn(e.x, e.y);
      if (floodIn < 3.0) continue;

      let score = -d;
      if (e.hp === 1) score += 115;
      if (!e.protected) score += 40;
      if (e.idle > 3) score += 35;

      if (isSurvival && world.enemies.length >= 3) {
        const crowd = countNearbyEnemies(e, world, 150, api);
        score -= crowd * 75;
        if (lowHp && d < 140) score -= 120;
      }

      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  }

  function chooseUnstuck(me, api) {
    const cands = [
      { move: -1, turn: 1 },
      { move: -1, turn: -1 },
      { move: -1, turn: 0 },
      { move: 1, turn: 1 },
      { move: 1, turn: -1 },
    ];
    let best = cands[0];
    let bestScore = -Infinity;
    for (let i = 0; i < cands.length; i++) {
      const sim = api.simulate(cands[i], 0.35);
      const moved = api.dist(me.x, me.y, sim.x, sim.y);
      let s = moved * 3;
      if (sim.blocked) s -= 40;
      if (api.inLava(sim.x, sim.y)) s -= 120;
      if (s > bestScore) {
        bestScore = s;
        best = cands[i];
      }
    }
    return best;
  }

  function onTick(me, world, api) {
    if (world.round !== lastRound || world.tick < lastTick || world.wallsOpen !== lastWallsOpen) {
      resetState();
      lastRound = world.round;
      lastWallsOpen = world.wallsOpen;
    }
    lastTick = world.tick;

    const hasLaser = hasEffect(me, 'laser');
    const hasGhost = hasEffect(me, 'ghost');
    const hasHoming = hasEffect(me, 'homing');
    const hasBounce = hasEffect(me, 'bounce');
    const hasBig = hasEffect(me, 'big');
    const hasSpread = hasEffect(me, 'spread');
    const hasRapid = hasEffect(me, 'rapid');

    const zonePlan = api.zonePlan();
    const combat = pickCombatTarget(me, world, hasGhost, hasLaser, api);

    // 1) 子弹威胁闪避（非无敌期间优先保命）
    if (!me.protected) {
      const threats = collectThreats(me, world, api);
      if (threats.length > 0) {
        const dodge = chooseDodge(me, threats, zonePlan, combat ? combat.e : null, api);
        const fireNow = pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
        return { move: dodge.move, turn: dodge.turn, fire: fireNow };
      }
    }

    // 2) 熔岩撤离
    if (me.inLava || (zonePlan && zonePlan.urgent)) {
      let cmd;
      if (me.inLava && zonePlan && zonePlan.path && zonePlan.path.length > 0) {
        const wp = zonePlan.path[0];
        cmd = api.driveTo(wp.x, wp.y, { throughLava: true, forward: true });
      } else if (zonePlan && zonePlan.target) {
        cmd = api.goTo(zonePlan.target.x, zonePlan.target.y, { forward: true, arrive: 8 });
      } else {
        const safe = api.safePoint(me.x, me.y);
        cmd = api.goTo(safe.x, safe.y, { forward: true, arrive: 8 });
      }
      const fireNow = pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
      return { move: cmd.move, turn: cmd.turn, fire: fireNow };
    }

    // 3) 罚站保护
    const esc = api.leaveSpot();
    if (esc) {
      const fireNow = pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
      return { move: esc.move, turn: esc.turn, fire: fireNow };
    }

    // 4) 卡墙脱困
    if (api.stuck > 0.45 && world.tick >= unstuckUntilTick) {
      unstuckCmd = chooseUnstuck(me, api);
      unstuckUntilTick = world.tick + 12;
      navGoal = null;
    }
    if (world.tick < unstuckUntilTick && unstuckCmd) {
      const fireNow = pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
      return { move: unstuckCmd.move, turn: unstuckCmd.turn, fire: fireNow };
    }

    // 5) 道具拾取判断：交战近身时不背身去抢普通道具，只保命或无视野目标时主动拿
    const bestItem = pickBestItem(me, world, api);
    const itemDist = bestItem ? api.dist(me.x, me.y, bestItem.x, bestItem.y) : Infinity;
    const emergencyHeal = bestItem && bestItem.type === 'repair' && me.hp <= 1 && itemDist < 150;
    const survivalShield = bestItem && bestItem.type === 'shield' && !me.shield && world.mode === 'survival' && (!combat || combat.d > 175) && itemDist < 160;
    const shouldPrioritizeItem = bestItem && (
      emergencyHeal ||
      survivalShield ||
      !combat ||
      (combat.d > 185 && itemDist < 110)
    );

    if (shouldPrioritizeItem) {
      const g = api.goTo(bestItem.x, bestItem.y, { forward: true, arrive: 6 });
      const fireNow = pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
      return { move: g.move, turn: g.turn, fire: fireNow };
    }

    // 6) 视野内交战：瞄准开火 + 冷却期蛇形走位
    if (combat) {
      const e = combat.e;
      const aimPt = computeAimPoint(me, e, combat.d, hasLaser, hasGhost, hasHoming, api);
      const aim = api.aimAt(aimPt.x, aimPt.y, hasLaser ? 0.035 : 0.055);
      const aimAngle = api.angleTo(me.x, me.y, aimPt.x, aimPt.y);

      const readyToSnap = hasRapid ? (me.cooldown <= 0.10) : (me.cooldown <= 0.16);
      let move = 0;
      let turn = aim.turn;
      let fire = false;

      if (aim.aligned && canFireSafe(me, me.angle, combat.ghostShot || hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api)) {
        fire = true;
      } else if (Math.abs(aim.angleDiff) < 0.08 && canFireSafe(me, me.angle, combat.ghostShot || hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api)) {
        if (combat.d < 120) fire = true;
      }

      const conservative = world.mode === 'survival' && !me.shield && (me.hp === 1 || world.enemies.length >= 3);
      if (readyToSnap || fire || combat.ghostShot) {
        const desiredMin = hasLaser ? 165 : (conservative ? 132 : 105);
        const desiredMax = hasLaser ? 240 : (conservative ? 195 : 175);
        if (combat.d > desiredMax) {
          const simFwd = api.simulate({ move: 1, turn: turn }, 0.22);
          move = api.inLava(simFwd.x, simFwd.y) ? 0 : 1;
        } else if (combat.d < desiredMin) {
          const simBack = api.simulate({ move: -1, turn: turn }, 0.22);
          move = (!simBack.blocked && !api.inLava(simBack.x, simBack.y)) ? -1 : 0;
        } else if (me.idle > 3.5) {
          const simFwd = api.simulate({ move: 1, turn: turn }, 0.22);
          move = (!simFwd.blocked && !api.inLava(simFwd.x, simFwd.y)) ? 1 : -0.8;
        }
      } else {
        if (world.tick >= nextWeaveFlipTick) {
          weaveSign = -weaveSign;
          nextWeaveFlipTick = world.tick + 18;
        }
        const flankAngle = api.normalizeAngle(aimAngle + weaveSign * 0.62);
        const flankDiff = api.angleDiff(me.angle, flankAngle);
        turn = api.clamp(flankDiff * 3.0, -1, 1);
        const simFlank = api.simulate({ move: 1, turn: turn }, 0.25);
        if (!simFlank.blocked && !api.inLava(simFlank.x, simFlank.y) && api.zoneFloodIn(simFlank.x, simFlank.y) > 2.0) {
          move = 1;
        } else {
          weaveSign = -weaveSign;
          turn = aim.turn;
          move = combat.d > 150 ? 0.6 : -0.6;
        }
      }

      return { move: move, turn: turn, fire: fire };
    }

    // 7) 无直视目标：追击孤立目标 / 拿道具 / 安全巡逻
    let targetPt = null;
    const hunt = pickHuntTarget(me, world, api);
    if (hunt) {
      targetPt = { x: hunt.x, y: hunt.y };
    } else if (bestItem) {
      targetPt = { x: bestItem.x, y: bestItem.y };
    } else {
      if (!wanderGoal || world.tick >= wanderExpireTick || api.dist(me.x, me.y, wanderGoal.x, wanderGoal.y) < 18 || api.inLava(wanderGoal.x, wanderGoal.y)) {
        wanderGoal = api.randomCell(4);
        wanderExpireTick = world.tick + 75;
      }
      targetPt = wanderGoal;
    }

    if (!navGoal || world.tick >= navExpireTick || api.dist(navGoal.x, navGoal.y, targetPt.x, targetPt.y) > 48) {
      navGoal = api.safePoint(targetPt.x, targetPt.y);
      navExpireTick = world.tick + 10;
    }

    const go = api.goTo(navGoal.x, navGoal.y, { forward: true, arrive: 8 });
    if (go.arrived) {
      navGoal = null;
    }

    const fireNow = pickOpportunisticShot(me, world, hasGhost, hasLaser, hasBounce, hasBig, hasSpread, api);
    return { move: go.move, turn: go.turn, fire: fireNow };
  }

  return { onStart, onTick };
});
