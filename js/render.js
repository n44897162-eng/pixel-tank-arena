/**
 * render.js —— 像素风渲染器：把引擎状态画到 <canvas> 上
 *
 *   const renderer = createTankRenderer({ canvas, sprites, engine });
 *   renderer.resize();                    // 容器尺寸变化时调用
 *   renderer.handleEvents(state.events);  // 每个模拟 tick 之后：生成粒子/震屏
 *   renderer.update(dt, state);           // 每个渲染帧：推进粒子
 *   renderer.draw(state, { selectedTankId, debug });   // 每个渲染帧
 *
 * 做法：先把世界画到一张“世界分辨率”的离屏画布上（1 世界像素 = 1 画布像素），
 * 再按整数/小数倍数最近邻放大到显示画布，保证像素颗粒感。
 */
function createTankRenderer(opts) {
  'use strict';
  const canvas = opts.canvas, S = opts.sprites;
  const IP = opts.engine ? opts.engine.PHYS : { idleWarn: 5, idleBurn: 8 };   // 罚站规则常数
  const ctx = canvas.getContext('2d');
  const M = 6;                                   // 世界四周留白（世界像素）
  const buffer = document.createElement('canvas');
  const g = buffer.getContext('2d');
  let mapLayer = null, mapRef = null, mapSig = '';
  let particles = [];
  let shake = 0;
  let selfId = null;                             // 人机对战里“你”的坦克 id：画高亮圈 + 小地图
  let pingLeft = 0;                              // “标记我的位置”动画剩余秒数
  let mmLayer = null, mmRef = null, mmSig = '', mmW = 0, mmH = 0;
  let cssW = 0, cssH = 0, dpr = 1, scale = 1, ox = 0, oy = 0;

  // 系统的“减少动态效果”偏好：只影响屏幕抖动这类纯装饰动画
  let _reduceMotion = null;
  function reduceMotion() {
    if (_reduceMotion === null) {
      _reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }
    return _reduceMotion;
  }

  function resize() {
    // 用 clientWidth/clientHeight：它们在 CSS 旋转（手机强制横屏）时仍是布局尺寸，
    // 而 getBoundingClientRect() 会返回旋转后的外接矩形（宽高互换）。
    const rect = canvas.getBoundingClientRect();
    const cw = canvas.clientWidth || rect.width, ch = canvas.clientHeight || rect.height;
    // 容器隐藏（切回大厅/抽屉收起）时尺寸是 0：此时不能把画布写成 1x1，
    // 否则下一次进入对局前会有一帧用 1px 画布渲染（手机上表现为闪一下再恢复）。
    if (cw < 2 || ch < 2) return;
    cssW = Math.round(cw);
    cssH = Math.round(ch);
    dpr = Math.min((cssW <= 900 || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) ? 3 : 2, window.devicePixelRatio || 1);
    const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    layout();
  }

  function layout() {
    if (!buffer.width) return;
    const availW = Math.max(1, cssW - 12), availH = Math.max(1, cssH - 12);
    scale = Math.min(availW / buffer.width, availH / buffer.height);
    if (scale >= 1) {
      const f = Math.floor(scale);
      if (scale - f < 0.12) scale = Math.max(1, f);
      else if (f + 1 - scale < 0.12) scale = f + 1;
    }
    ox = Math.round((cssW - buffer.width * scale) / 2);
    oy = Math.round((cssH - buffer.height * scale) / 2);
  }

  // 静态层：地板 + 墙体（每张地图只画一次）
  function ensureMap(map) {
    // 决胜时刻会在原地拆掉隔墙（map 对象不变、walls 变少），所以除了对象引用还要比对墙体签名
    const sig = map.walls.length + '|' + (map.open ? 1 : 0);
    if (mapRef === map && mapSig === sig) return;
    mapRef = map;
    mapSig = sig;
    buffer.width = map.width + M * 2;
    buffer.height = map.height + M * 2;
    mapLayer = document.createElement('canvas');
    mapLayer.width = buffer.width; mapLayer.height = buffer.height;
    const l = mapLayer.getContext('2d');
    const C = map.cellSize;
    l.fillStyle = '#151827';
    l.fillRect(0, 0, buffer.width, buffer.height);
    for (let cy = 0; cy < map.rows; cy++) {
      for (let cx = 0; cx < map.cols; cx++) {
        l.fillStyle = (cx + cy) % 2 ? '#232845' : '#20253d';
        l.fillRect(M + cx * C, M + cy * C, C, C);
        l.fillStyle = 'rgba(255,255,255,0.045)';
        l.fillRect(M + cx * C + 2, M + cy * C + 2, 1, 1);
        l.fillRect(M + cx * C + C - 3, M + cy * C + C - 3, 1, 1);
      }
    }
    // 墙体：底色 → 上/左高光 → 下/右阴影
    l.fillStyle = '#5f6e93';
    for (const w of map.walls) l.fillRect(M + w.x, M + w.y, w.w, w.h);
    for (const w of map.walls) {
      l.fillStyle = '#9aa8c8';
      l.fillRect(M + w.x, M + w.y, w.w, 1);
      l.fillRect(M + w.x, M + w.y, 1, w.h);
      l.fillStyle = '#333c5c';
      l.fillRect(M + w.x, M + w.y + w.h - 1, w.w, 1);
      l.fillRect(M + w.x + w.w - 1, M + w.y, 1, w.h);
    }
    layout();
  }

  // ------------------------------------------------------------ 粒子
  // 300 辆坦克同时爆炸时一帧能产生几千个粒子：到上限就直接丢弃新粒子（O(1)），
  // 而不是先 push 再 splice 老粒子——后者每帧都要搬动整个数组，反而更慢。
  const MAX_PARTICLES = 900;
  function pushParticle(p) {
    if (particles.length >= MAX_PARTICLES) return;
    particles.push(p);
  }
  function px(x, y, vx, vy, life, color, size) {
    pushParticle({ k: 'px', x, y, vx, vy, life, max: life, c: color, s: size || 2 });
  }
  function ring(x, y, r0, r1, life, color, width) {
    pushParticle({ k: 'ring', x, y, r0, r1, life, max: life, c: color, w: width || 1 });
  }
  function disc(x, y, r, life, color) {
    pushParticle({ k: 'disc', x, y, r, life, max: life, c: color });
  }
  function flash(x, y, angle) {
    pushParticle({ k: 'flash', x, y, a: angle, life: 0.1, max: 0.1 });
  }

  function handleEvents(events) {
    for (const ev of events) {
      switch (ev.type) {
        case 'shot': {
          const d = ev.kind === 'laser' ? 10 : 11;
          flash(ev.x + Math.cos(ev.angle) * d, ev.y + Math.sin(ev.angle) * d, ev.angle);
          break;
        }
        case 'explode': {
          const colors = ['#ffffff', '#ffe08a', '#ff9a3c', '#ff5a6e', '#8a94ad'];
          for (let i = 0; i < 30; i++) {
            const a = Math.random() * Math.PI * 2, sp = 25 + Math.random() * 95;
            px(ev.x, ev.y, Math.cos(a) * sp, Math.sin(a) * sp, 0.35 + Math.random() * 0.55, colors[(Math.random() * colors.length) | 0], Math.random() < 0.3 ? 3 : 2);
          }
          disc(ev.x, ev.y, 9, 0.18, '#fff4c2');
          ring(ev.x, ev.y, 3, 20, 0.38, '#ffffff', 2);
          ring(ev.x, ev.y, 2, 12, 0.3, S.PALETTE[ev.color] ? S.PALETTE[ev.color].main : '#ffcd75', 1);
          shake = Math.max(shake, 2.5);
          break;
        }
        case 'bounce':
          for (let i = 0; i < 3; i++) px(ev.x, ev.y, (Math.random() - 0.5) * 50, (Math.random() - 0.5) * 50, 0.18, '#ffe08a', 1);
          break;
        case 'poof':
          for (let i = 0; i < 4; i++) px(ev.x, ev.y, (Math.random() - 0.5) * 40, (Math.random() - 0.5) * 40, 0.22, '#aab3cc', 1);
          break;
        case 'hit': {
          const col = tankColor(ev.color);
          for (let i = 0; i < 7; i++) px(ev.x, ev.y, (Math.random() - 0.5) * 80, (Math.random() - 0.5) * 80, 0.3, i % 2 ? col : '#ffffff', 2);
          ring(ev.x, ev.y, 7, 11, 0.2, '#ffffff', 1);
          shake = Math.max(shake, 0.8);
          break;
        }
        case 'shield':
          ring(ev.x, ev.y, 9, 16, 0.35, '#41a6f6', 2);
          for (let i = 0; i < 10; i++) { const a = i / 10 * Math.PI * 2; px(ev.x + Math.cos(a) * 9, ev.y + Math.sin(a) * 9, Math.cos(a) * 45, Math.sin(a) * 45, 0.35, '#8fd0ff', 2); }
          break;
        case 'pickup': {
          const col = itemColor(ev.item);
          ring(ev.x, ev.y, 8, 18, 0.4, col, 2);
          for (let i = 0; i < 10; i++) px(ev.x, ev.y, (Math.random() - 0.5) * 70, -20 - Math.random() * 50, 0.5, col, 2);
          break;
        }
        case 'itemSpawn':
          for (let i = 0; i < 6; i++) px(ev.x, ev.y, (Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30, 0.35, '#ffffff', 1);
          break;
        case 'spawn':
          ring(ev.x, ev.y, 2, 14, 0.4, '#ffffff', 1);
          break;
        case 'zone':   // 熔岩圈向里收了一圈
          pushParticle({ k: 'flood', level: ev.level, life: 0.6, max: 0.6 });
          shake = Math.max(shake, 2.5);
          break;
        case 'idleWarn':   // 原地不动太久的警告
          ring(ev.x, ev.y, 6, 15, 0.5, '#ffd23f', 1.5);
          break;
        case 'wallsOpen':   // 决胜时刻：隔墙全部消失，扬起一圈墙灰
          dustWall();
          shake = Math.max(shake, 5);
          break;
        default:
          break;
      }
    }
  }
  let dustWalls = null;   // 等待扬灰的隔墙（由主界面在引擎拆墙之前交过来）
  function crumble(walls) { dustWalls = Array.isArray(walls) ? walls.slice() : null; }
  function dustWall() {
    const walls = dustWalls; dustWalls = null;
    if (!walls) return;
    const colors = ['#9aa8c8', '#5f6e93', '#c7d2ee'];
    walls.forEach((w, i) => {
      if (i < 4) return;   // 前四面是地图边界墙，不会被拆
      const n = Math.max(1, Math.round((w.w + w.h) / 14));
      for (let i = 0; i < n; i++) {
        px(w.x + Math.random() * w.w, w.y + Math.random() * w.h, (Math.random() - 0.5) * 50, (Math.random() - 0.5) * 50, 0.4 + Math.random() * 0.5, colors[(Math.random() * colors.length) | 0], 2);
      }
    });
  }

  function tankColor(idx) { return S.PALETTE[idx] ? S.PALETTE[idx].main : '#ffffff'; }
  function itemColor(type) {
    const colors = {
      rapid: '#ffcd75', spread: '#ef7d57', big: '#ff5a6e', laser: '#73eff7', homing: '#b388ff', shield: '#41a6f6',
      speed: '#a7f070', bounce: '#2fd1b5', ghost: '#d8e6e0', cloak: '#8a97d6', repair: '#5ee07a',
    };
    return colors[type] || '#ffffff';
  }

  function update(dt) {
    if (shake > 0) shake = Math.max(0, shake - dt * 12);
    if (pingLeft > 0) pingLeft = Math.max(0, pingLeft - dt);
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) { particles.splice(i, 1); continue; }
      if (p.k === 'px') {
        p.x += p.vx * dt; p.y += p.vy * dt;
        const drag = Math.pow(0.08, dt);
        p.vx *= drag; p.vy *= drag;
      }
    }
  }

  // ------------------------------------------------------------ 熔岩圈
  // 某个格子相对当前安全区的位置：>0 已经泡在熔岩里，0 是安全区最外圈（下一圈就会淹到，如果还有下一圈的话），<0 在安全区里面
  function zoneRing(state, cx, cy) {
    const z = state.zone, map = state.map;
    return Math.max(z.level - cx, cx - (map.cols - 1 - z.level), z.level - cy, cy - (map.rows - 1 - z.level));
  }

  // 熔岩层：内容只随「圈数 / 冒泡帧 / 预警闪烁 / 墙体」变化，所以画到一张离屏画布上缓存，
  // 每个渲染帧只做一次 drawImage，而不是每帧重画上千个格子。
  let lavaLayer = null, lavaKey = '', lavaMap = null;
  function paintLava(c, state, frame, blink, hasMore) {
    const z = state.zone, map = state.map, C = map.cellSize;
    for (let cy = 0; cy < map.rows; cy++) {
      for (let cx = 0; cx < map.cols; cx++) {
        const ring = zoneRing(state, cx, cy);
        if (ring < 0) continue;
        const x = cx * C, y = cy * C;
        if (ring === 0) {   // 下一圈就要淹到的格子：一闪一闪地预警
          if (hasMore && blink) { c.fillStyle = 'rgba(255,90,60,0.16)'; c.fillRect(x, y, C, C); }
          continue;
        }
        // 熔岩：深浅两色打底 + 随机冒出的亮泡
        c.fillStyle = (cx + cy) % 2 ? '#b3261e' : '#9a1f1c';
        c.fillRect(x, y, C, C);
        const h = (cx * 73856093 ^ cy * 19349663 ^ frame * 83492791) >>> 0;
        if (h % 11 < 4) {
          c.fillStyle = h % 3 ? '#e8542a' : '#ff8a3c';
          c.fillRect(x + 3 + (h % 7) * 4, y + 3 + ((h >> 3) % 7) * 4, 3, 3);
        }
      }
    }
    // 熔岩里的墙换成焦黑的样子（墙还在，只是被烧黑了，这样逃命的坦克撞墙时不会显得莫名其妙）
    c.fillStyle = '#3b1f2b';
    for (const w of map.walls) {
      if (zoneRing(state, Math.floor((w.x + w.w / 2) / C), Math.floor((w.y + w.h / 2) / C)) <= 0) continue;
      c.fillRect(w.x, w.y, w.w, w.h);
    }
    // 熔岩与安全区的交界线
    c.fillStyle = 'rgba(255,170,60,0.75)';
    const L = z.level * C, w = map.width - 2 * L, h = map.height - 2 * L;
    c.fillRect(L, L, w, 1); c.fillRect(L, L + h - 1, w, 1); c.fillRect(L, L, 1, h); c.fillRect(L + w - 1, L, 1, h);
  }

  function ensureLava(state, t) {
    const z = state.zone;
    if (!z || z.level <= 0) { lavaKey = ''; return false; }
    const map = state.map;
    const hasMore = z.level < z.maxLevel;
    const blink = Math.floor(t * 5) % 2 === 0;
    const frame = Math.floor(t * 2.5);
    const key = [z.level, frame, hasMore ? (blink ? 1 : 0) : 2, map.walls.length, map.open ? 1 : 0].join('|');
    if (key === lavaKey && lavaMap === mapRef && lavaLayer &&
        lavaLayer.width === buffer.width && lavaLayer.height === buffer.height) return true;
    lavaKey = key; lavaMap = mapRef;
    if (!lavaLayer) lavaLayer = document.createElement('canvas');
    if (lavaLayer.width !== buffer.width || lavaLayer.height !== buffer.height) { lavaLayer.width = buffer.width; lavaLayer.height = buffer.height; }
    const c = lavaLayer.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, lavaLayer.width, lavaLayer.height);
    c.save();
    c.translate(M, M);
    paintLava(c, state, frame, blink, hasMore);
    c.restore();
    return true;
  }

  function drawFlood(p) {   // 熔岩涌入瞬间的白光（扫过刚被淹掉的那一圈）
    const map = mapRef;
    if (!map) return;
    const L = p.level * map.cellSize, w = map.width - 2 * L, h = map.height - 2 * L;
    if (w <= 0 || h <= 0) return;
    const a = (p.life / p.max) * 0.6;
    g.fillStyle = 'rgba(255,236,170,' + a.toFixed(3) + ')';
    g.fillRect(L - map.cellSize, L - map.cellSize, w + 2 * map.cellSize, map.cellSize);
    g.fillRect(L - map.cellSize, L + h, w + 2 * map.cellSize, map.cellSize);
    g.fillRect(L - map.cellSize, L, map.cellSize, h);
    g.fillRect(L + w, L, map.cellSize, h);
  }

  // ------------------------------------------------------------ 绘制
  function draw(state, extras) {
    extras = extras || {};
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#0e1020';
    ctx.fillRect(0, 0, cssW, cssH);
    if (!state || !state.map) return;
    ensureMap(state.map);
    const map = state.map;
    const t = performance.now() / 1000;

    g.setTransform(1, 0, 0, 1, 0, 0);
    g.imageSmoothingEnabled = false;
    g.globalAlpha = 1;
    g.drawImage(mapLayer, 0, 0);
    if (ensureLava(state, t)) g.drawImage(lavaLayer, 0, 0);
    g.save();
    g.translate(M, M);

    // 道具（在坦克下面）
    for (const it of state.items) {
      const spr = S.items[it.type];
      if (!spr) continue;
      const bob = Math.sin(t * 4 + it.id) * 1.2;
      const blink = it.ttl < 4 && Math.floor(t * 8) % 2 === 0;
      g.globalAlpha = blink ? 0.35 : 1;
      g.fillStyle = 'rgba(0,0,0,0.35)';
      g.fillRect(Math.round(it.x - 4), Math.round(it.y + 4), 8, 2);
      g.drawImage(spr, Math.round(it.x - 6), Math.round(it.y - 6 + bob));
    }
    g.globalAlpha = 1;

    // 激光束
    for (const bm of state.beams) {
      const a = Math.max(0, bm.ttl / bm.maxTtl);
      g.lineJoin = 'miter'; g.lineCap = 'butt';
      g.strokeStyle = 'rgba(115,239,247,' + (0.45 * a).toFixed(3) + ')';
      g.lineWidth = 4;
      strokePath(bm.points);
      g.strokeStyle = 'rgba(255,255,255,' + a.toFixed(3) + ')';
      g.lineWidth = 1.5;
      strokePath(bm.points);
    }

    // 坦克
    const labels = [];   // 名字标签放到屏幕层画（按设备像素渲染，手机上也清楚）
    for (const tk of state.tanks) {
      if (!tk.alive) continue;
      const x = Math.round(tk.x), y = Math.round(tk.y);
      const cloaked = !!tk.effects.cloak;
      g.globalAlpha = cloaked ? 0.42 : 1;
      g.fillStyle = 'rgba(0,0,0,0.35)';
      g.fillRect(x - 5, y - 4, 12, 12);
      g.save();
      g.translate(x, y);
      g.rotate(tk.angle);
      const frame = Math.abs(tk.move) > 0.05 && tk.vx * tk.vx + tk.vy * tk.vy > 20 ? (Math.floor(t * 14) % 2) : 0;
      g.drawImage(S.tank(tk.color, frame), -8, -8);
      if (tk.flash > 0) {
        g.globalAlpha = Math.min(1, tk.flash * 5) * (cloaked ? 0.4 : 1);
        g.fillStyle = '#ffffff';
        g.beginPath(); g.arc(0, 0, 7, 0, Math.PI * 2); g.fill();
      }
      g.restore();
      g.globalAlpha = 1;

      if (tk.effects.shield) {
        g.strokeStyle = 'rgba(65,166,246,' + (0.75 + 0.25 * Math.sin(t * 10)).toFixed(3) + ')';
        g.lineWidth = 1.5;
        g.beginPath(); g.arc(x, y, 10, 0, Math.PI * 2); g.stroke();
      }
      if (tk.protect > 0 && !extras.hideProtection) {
        g.strokeStyle = 'rgba(255,255,255,' + (0.35 + 0.35 * Math.sin(t * 18)).toFixed(3) + ')';
        g.setLineDash([2, 2]); g.lineWidth = 1;
        g.beginPath(); g.arc(x, y, 10.5, t * 3, t * 3 + Math.PI * 2); g.stroke();
        g.setLineDash([]);
      }
      if (tk.hp < 3) {
        const r = tk.hp / 3;
        g.fillStyle = '#1a0f16'; g.fillRect(x - 5, y - 13, 10, 2);
        g.fillStyle = r > 0.6 ? '#a7f070' : r > 0.3 ? '#ffd23f' : '#ff5a6e';
        g.fillRect(x - 5, y - 13, Math.max(1, Math.round(10 * r)), 2);
      }
      // 熔岩热量：泡在熔岩里越久越红，走开会慢慢冷却
      if (tk.burn > 0.05) {
        g.strokeStyle = 'rgba(255,110,60,' + Math.min(0.9, tk.burn / 1.5 * 0.9).toFixed(3) + ')';
        g.lineWidth = 2;
        g.beginPath(); g.arc(x, y, 11, 0, Math.PI * 2); g.stroke();
      }
      // 罚站警告：原地不动满 idleWarn 秒后脚下出现一圈倒计时环，环走完开始掉血（之后一直闪）
      if (tk.idle >= IP.idleWarn) {
        if (tk.idle < IP.idleBurn) {
          const k = (tk.idle - IP.idleWarn) / (IP.idleBurn - IP.idleWarn);
          g.strokeStyle = k > 0.6 ? '#ff5a6e' : '#ffd23f'; g.lineWidth = 1.5;
          g.beginPath(); g.arc(x, y, 12, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k); g.stroke();
        } else if (Math.floor(t * 6) % 2 === 0) {
          g.strokeStyle = '#ff5a6e'; g.lineWidth = 1.5;
          g.beginPath(); g.arc(x, y, 12, 0, Math.PI * 2); g.stroke();
        }
      }
      if (extras.selectedTankId === tk.id) {
        g.strokeStyle = '#ffcd75'; g.lineWidth = 1; g.setLineDash([3, 2]);
        g.beginPath(); g.arc(x, y, 13, 0, Math.PI * 2); g.stroke();
        g.setLineDash([]);
        labels.push({ x, y: y - 16, text: tk.name, color: '#ffcd75' });
      }
      // 真人玩家的坦克：常亮呼吸圈 + 头顶箭头，几十辆坦克里一眼能找到
      if (selfId != null && tk.id === selfId) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 5);
        g.strokeStyle = 'rgba(142,240,255,' + (0.55 + 0.45 * pulse).toFixed(3) + ')';
        g.lineWidth = 2;
        g.beginPath(); g.arc(x, y, 13 + pulse * 2, 0, Math.PI * 2); g.stroke();
        g.strokeStyle = 'rgba(255,255,255,' + (0.25 + 0.3 * pulse).toFixed(3) + ')';
        g.lineWidth = 1;
        g.beginPath(); g.arc(x, y, 16.5 + pulse * 2, 0, Math.PI * 2); g.stroke();
        const bob = Math.sin(t * 6) * 1.5;
        g.fillStyle = '#8ef0ff';
        g.beginPath();
        g.moveTo(x, y - 19 + bob);
        g.lineTo(x - 5, y - 26 + bob);
        g.lineTo(x + 5, y - 26 + bob);
        g.closePath(); g.fill();
        labels.push({ x, y: y - 27 + bob, text: '你', color: '#8ef0ff' });
      }
      // 名字标签：进入对局前的开关控制；大场面（>60 辆）只显示选中/自己的，避免糊成一片
      if (extras.showNames && tk.id !== selfId && extras.selectedTankId !== tk.id && state.tanks.length <= 60) {
        const nm = tk.name.length > 12 ? tk.name.slice(0, 11) + '…' : tk.name;
        labels.push({ x, y: y - 16, text: nm, color: tankColor(tk.color) });
      }
    }

    // “标记我的位置”脉冲：三圈向外扩散（空格触发，开局/每回合自动来一次）
    if (pingLeft > 0 && selfId != null) {
      let me = null;
      for (const tk of state.tanks) if (tk.id === selfId && tk.alive) { me = tk; break; }
      if (me) {
        const k = 1 - pingLeft / 1.2;
        for (let i = 0; i < 3; i++) {
          const kk = k * 1.35 - i * 0.16;
          if (kk <= 0 || kk >= 1) continue;
          g.strokeStyle = 'rgba(142,240,255,' + (0.85 * (1 - kk)).toFixed(3) + ')';
          g.lineWidth = 2;
          g.beginPath(); g.arc(me.x, me.y, 9 + kk * 85, 0, Math.PI * 2); g.stroke();
        }
      }
    }

    // 子弹
    for (const b of state.bullets) {
      const kind = b.kind === 'missile' ? 'missile' : b.big ? 'big' : b.ghost ? 'ghost' : 'bullet';
      const spr = S.bullets[kind];
      const x = Math.round(b.x), y = Math.round(b.y);
      if (kind === 'missile') {
        g.save(); g.translate(x, y); g.rotate(b.angle); g.drawImage(spr, -3, -3); g.restore();
      } else {
        const vx = Number.isFinite(b.vx) ? b.vx : 0;
        const vy = Number.isFinite(b.vy) ? b.vy : 0;
        g.globalAlpha = 0.35;
        g.drawImage(spr, Math.round(x - vx / 60 - spr.width / 2), Math.round(y - vy / 60 - spr.height / 2));
        g.globalAlpha = 1;
        g.drawImage(spr, x - spr.width / 2, y - spr.height / 2);
      }
    }

    // 粒子
    for (const p of particles) {
      const a = Math.max(0, Math.min(1, p.life / p.max));
      if (p.k === 'px') {
        g.globalAlpha = a;
        g.fillStyle = p.c;
        g.fillRect(Math.round(p.x - p.s / 2), Math.round(p.y - p.s / 2), p.s, p.s);
      } else if (p.k === 'ring') {
        g.globalAlpha = a;
        g.strokeStyle = p.c; g.lineWidth = p.w;
        g.beginPath(); g.arc(Math.round(p.x), Math.round(p.y), p.r0 + (p.r1 - p.r0) * (1 - a), 0, Math.PI * 2); g.stroke();
      } else if (p.k === 'disc') {
        g.globalAlpha = a;
        g.fillStyle = p.c;
        g.beginPath(); g.arc(Math.round(p.x), Math.round(p.y), p.r * (1 - a * 0.5), 0, Math.PI * 2); g.fill();
      } else if (p.k === 'flash') {
        const f = p.life > 0.066 ? 0 : p.life > 0.033 ? 1 : 2;
        const spr = S.flash[f];
        g.globalAlpha = 1;
        g.save(); g.translate(Math.round(p.x), Math.round(p.y)); g.rotate(p.a); g.drawImage(spr, -spr.width / 2, -spr.height / 2); g.restore();
      } else if (p.k === 'flood') {
        g.globalAlpha = 1;
        drawFlood(p);
      }
    }
    g.globalAlpha = 1;

    // 调试图形（选中坦克的策略画出来的）
    if (extras.debug && extras.debug.length) drawDebug(extras.debug);

    g.restore();

    // 放大到显示画布。屏幕抖动对前庭敏感用户不友好：系统开了“减少动态效果”时直接关掉
    const sh = reduceMotion() ? 0 : shake;
    const sx = sh > 0 ? (Math.random() - 0.5) * sh * 2 : 0;
    const sy = sh > 0 ? (Math.random() - 0.5) * sh * 2 : 0;
    ctx.drawImage(buffer, ox + sx, oy + sy, buffer.width * scale, buffer.height * scale);

    if (selfId != null) drawMinimap(state);

    // 名字标签画在显示层：字号按 CSS 像素计算，dpr 变换保证手机高 DPI 下依然清楚
    for (const lb of labels) drawScreenLabel(lb);
  }

  // 小地图：只在人机对战（设置了 selfId）时显示，固定在画布右下角
  function ensureMinimap(map) {
    const w = Math.max(90, Math.min(170, Math.round(cssW * 0.16)));
    const h = Math.max(50, Math.round(w * (map.height + M * 2) / (map.width + M * 2)));
    if (mmLayer && mmRef === map && mmSig === mapSig && mmW === w && mmH === h) return;
    mmRef = map; mmSig = mapSig; mmW = w; mmH = h;
    const s = 2;                                 // 2× 超采样，放大后线条更清楚
    mmLayer = document.createElement('canvas');
    mmLayer.width = w * s; mmLayer.height = h * s;
    const c = mmLayer.getContext('2d');
    c.fillStyle = 'rgba(12,16,26,0.82)';
    c.fillRect(0, 0, mmLayer.width, mmLayer.height);
    const k = mmLayer.width / (map.width + M * 2);
    c.fillStyle = 'rgba(95,110,147,0.95)';
    for (const wl of map.walls) {
      c.fillRect(M * k + wl.x * k, M * k + wl.y * k, Math.max(1, wl.w * k), Math.max(1, wl.h * k));
    }
  }

  function drawMinimap(state) {
    const map = state.map;
    ensureMinimap(map);
    const x0 = cssW - mmW - 10, y0 = cssH - mmH - 10;
    ctx.drawImage(mmLayer, x0, y0, mmW, mmH);
    ctx.strokeStyle = 'rgba(120,140,180,0.55)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, mmW - 1, mmH - 1);

    const k = mmW / (map.width + M * 2);
    // 熔岩边界
    const z = state.zone;
    if (z && z.level > 0) {
      const inset = z.level * map.cellSize;
      ctx.strokeStyle = 'rgba(255,122,60,0.85)';
      ctx.strokeRect(
        x0 + (M + inset) * k, y0 + (M + inset) * k,
        Math.max(1, (map.width - inset * 2) * k), Math.max(1, (map.height - inset * 2) * k)
      );
    }
    // 坦克：敌人小方块（用各自配色），自己是一个会呼吸的亮点
    for (const tk of state.tanks) {
      if (!tk.alive) continue;
      const px = x0 + (M + tk.x) * k, py = y0 + (M + tk.y) * k;
      if (tk.id === selfId) {
        const r = 2.6 + 0.8 * Math.sin(performance.now() / 1000 * 6);
        ctx.fillStyle = 'rgba(142,240,255,0.45)';
        ctx.beginPath(); ctx.arc(px, py, r + 2.5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#eaffff';
        ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill();
      } else {
        const p = S.PALETTE && S.PALETTE.length ? S.PALETTE[((tk.color % S.PALETTE.length) + S.PALETTE.length) % S.PALETTE.length] : null;
        ctx.fillStyle = p ? p.main : '#ccd4e6';
        ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
      }
    }
    if (y0 > 14) {
      ctx.font = '9px "Microsoft YaHei", monospace';
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = 'rgba(180,200,230,0.85)';
      ctx.fillText('小地图', x0 + 2, y0 - 4);
    }
  }

  function setSelf(id) { selfId = id || null; }
  function pingSelf() { if (selfId != null) pingLeft = 1.2; }

  function strokePath(pts) {
    if (!pts || pts.length < 2) return;
    g.beginPath();
    g.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    g.stroke();
  }

  let _labelFont = '';   // 字号在整帧里几乎不变：300 辆时逐个拼接 font 字符串是明显的浪费
  function drawScreenLabel(lb) {
    // 字号随地图缩放走，但比世界层更克制（手机上 6–7px 屏幕像素，dpr 3 下依然清楚），避免遮住坦克
    const fs = Math.max(6, Math.min(10, Math.round(7 * scale)));
    const sx = ox + (M + lb.x) * scale;
    const sy = oy + (M + lb.y) * scale;
    const font = 'bold ' + fs + 'px "Microsoft YaHei", "PingFang SC", sans-serif';
    if (font !== _labelFont) {
      _labelFont = font;
      ctx.font = font;
      ctx.lineWidth = Math.max(2, Math.round(fs * 0.34));
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    // 透明底：只描一圈深色边，保证在浅色/深色地图上都看得清
    ctx.strokeStyle = 'rgba(4,6,12,0.72)';
    ctx.strokeText(lb.text, sx, sy);
    ctx.fillStyle = lb.color;
    ctx.fillText(lb.text, sx, sy);
  }

  function drawDebug(shapes) {
    g.lineWidth = 1;
    for (const s of shapes) {
      g.strokeStyle = s.c || '#fff'; g.fillStyle = s.c || '#fff';
      switch (s.t) {
        case 'line': g.beginPath(); g.moveTo(s.x1, s.y1); g.lineTo(s.x2, s.y2); g.stroke(); break;
        case 'circle': g.beginPath(); g.arc(s.x, s.y, s.r, 0, Math.PI * 2); g.stroke(); break;
        case 'rect': g.strokeRect(s.x, s.y, s.w, s.h); break;
        case 'point': g.fillRect(Math.round(s.x) - 1, Math.round(s.y) - 1, 3, 3); break;
        case 'path': strokePath(s.pts); break;
        case 'text': g.font = '7px monospace'; g.textAlign = 'left'; g.textBaseline = 'top'; g.fillText(s.s, s.x, s.y); break;
        default: break;
      }
    }
  }

  // 大厅地图预览：把一张地图画成缩略图
  function drawPreview(target, map) {
    const c = target.getContext('2d');
    const scale = Math.min(target.width / (map.width + 8), target.height / (map.height + 8));
    c.imageSmoothingEnabled = false;
    c.fillStyle = '#151827'; c.fillRect(0, 0, target.width, target.height);
    c.save();
    c.translate((target.width - map.width * scale) / 2, (target.height - map.height * scale) / 2);
    c.scale(scale, scale);
    c.fillStyle = '#20253d'; c.fillRect(0, 0, map.width, map.height);
    c.fillStyle = '#5f6e93';
    for (const w of map.walls) c.fillRect(w.x, w.y, w.w, w.h);
    c.fillStyle = '#9aa8c8';
    for (const w of map.walls) { c.fillRect(w.x, w.y, w.w, 1); c.fillRect(w.x, w.y, 1, w.h); }
    c.restore();
  }

  return { resize, handleEvents, crumble, update, draw, drawPreview, setSelf, pingSelf, get scale() { return scale; }, get transform() { return { scale, ox, oy, margin: M, dpr }; } };
}

if (typeof globalThis !== 'undefined') globalThis.createTankRenderer = createTankRenderer;
