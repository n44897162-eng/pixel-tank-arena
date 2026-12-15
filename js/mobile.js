/* 手机端浏览器适配：触屏摇杆 + 开火键 + 抽屉面板 + 横屏提示。
   桌面端不受影响（只有 is-mobile 时才启用）。 */
(function () {
  'use strict';
  var App = window.__PTA;
  if (!App) return;
  var $ = function (id) { return document.getElementById(id); };
  var forced = new URLSearchParams(location.search).has('mobile');
  var coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  var uaMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony/i.test(navigator.userAgent);
  var isMobile = forced || uaMobile || (coarse && window.innerWidth <= 900);
  if (!isMobile) return;

  document.body.classList.add('is-mobile');

  /* ---------- 大厅：策略库可折叠 ---------- */
  var libPanel = $('libraryPanel');
  if (libPanel) {
    var libHead = libPanel.querySelector('h2');
    if (libHead && !$('btnCollapseLib')) {
      var btn = document.createElement('button');
      btn.id = 'btnCollapseLib';
      btn.className = 'btn tiny ghost collapse-btn';
      btn.textContent = '收起';
      btn.addEventListener('click', function () {
        var collapsed = libPanel.classList.toggle('collapsed');
        btn.textContent = collapsed ? '展开' : '收起';
      });
      libHead.appendChild(btn);
    }
  }

  /* ---------- 对战页：全屏 + 强制横屏 ---------- */
  // 方向偏好只在对局内有效：每次从大厅进入游戏都会重新尝试强制横屏。
  var orientPref = 'auto';

  function applyLock() {
    var so = screen.orientation || screen.mozOrientation || screen.msOrientation;
    if (so && so.lock) {
      try { so.lock('landscape').catch(function () {}); } catch (e) {}
    }
    var legacy = screen.lockOrientation || screen.mozLockOrientation || screen.msLockOrientation;
    if (legacy) {
      try { legacy.call(screen, 'landscape'); } catch (e) {}
    }
  }
  // 当前环境是否真的提供了方向锁定接口（微信/部分国产浏览器没有，等也白等）
  function hasLockApi() {
    var so = screen.orientation || screen.mozOrientation || screen.msOrientation;
    return !!((so && so.lock) || screen.lockOrientation || screen.mozLockOrientation || screen.msLockOrientation);
  }
  // 有的浏览器要先进入全屏，方向锁才生效：全屏事件里再补一次
  ['fullscreenchange', 'webkitfullscreenchange'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      if (document.fullscreenElement || document.webkitFullscreenElement) applyLock();
    });
  });
  function lockLandscape() {
    var el = document.documentElement;
    // 微信内置浏览器（X5）可能拦截全屏，先用微信 JS 桥请求横屏
    try {
      if (window.WeixinJSBridge && window.WeixinJSBridge.invoke) {
        window.WeixinJSBridge.invoke('setScreenOrientation', { value: 'landscape' });
      }
    } catch (e) {}
    var req = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen;
    var p = req ? req.call(el) : Promise.reject();
    return Promise.resolve(p).then(function () {
      applyLock();
      // 有的浏览器全屏后要等一拍才允许锁方向；失败也不弹错
      setTimeout(applyLock, 250);
      setTimeout(applyLock, 900);
    }).catch(function () {
      applyLock(); // 少数浏览器不要求全屏也能锁
    });
  }
  function unlockOrientation() {
    var so = screen.orientation;
    if (so && so.unlock) { try { so.unlock(); } catch (e) {} }
    var legacy = screen.unlockOrientation || screen.mozUnlockOrientation || screen.msUnlockOrientation;
    if (legacy) { try { legacy.call(screen); } catch (e) {} }
  }
  function exitImmersive() {
    unlockOrientation();
    var exit = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
    if ((document.fullscreenElement || document.webkitFullscreenElement) && exit) {
      try {
        var p = exit.call(document);
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    }
  }
  var orientBtn = $('btnOrient');
  function updateOrientBtn() {
    if (!orientBtn) return;
    orientBtn.textContent = orientPref === 'portrait' ? '↔ 横屏' : '↕ 竖屏';
    orientBtn.title = orientPref === 'portrait' ? '切回横屏（需要手机支持自动旋转）' : '切到竖屏（不再强制横屏）';
  }
  function applyOrientation() {
    if (orientPref === 'portrait') {
      stayPortrait = true;
      rotFallback = false;
      document.body.classList.remove('show-rotate', 'force-rot');
      unlockOrientation();
    } else {
      stayPortrait = false;
      // 已经竖着拿手机时，立刻用画面旋转进入横屏，不再等系统
      rotFallback = window.innerHeight > window.innerWidth;
      lockLandscape();
    }
    updateOrientBtn();
    syncLayout();
  }
  if (orientBtn) {
    orientBtn.addEventListener('click', function () {
      orientPref = orientPref === 'portrait' ? 'landscape' : 'portrait';
      applyOrientation();
    });
  }
  var pendingLock = false;
  function forceForNewBattle() {
    orientPref = 'auto';
    stayPortrait = false;
    userChosePortrait = false;   // 新对局 = 重新给一次横屏建议
    rotFallback = false;
    pendingLock = false;
    lockLandscape();
    updateOrientBtn();
  }
  var btnStart = $('btnStart');
  if (btnStart) btnStart.addEventListener('click', forceForNewBattle, true);

  // 进入对局的其他入口（联机开始/再来一局、结算再来一局）：
  // 点击时还在大厅/房间里，不立刻全屏；等真正进入对战视图后再尝试横屏。
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest
      ? e.target.closest('#netStart, #btnResultAgain, #btnNetAgain, #btnAgain')
      : null;
    if (!el) return;
    orientPref = 'auto';
    stayPortrait = false;
    pendingLock = true;
    // 单机“再来一局”在同一手势内就会切到对战视图，直接尝试；联机的等服务器开局消息
    setTimeout(function () {
      if (pendingLock && battleView && !battleView.classList.contains('hidden')) {
        pendingLock = false;
        lockLandscape();
      }
    }, 0);
  }, true);

  /* ---------- 对战页：抽屉面板 ---------- */
  var side = document.querySelector('#battleView .side');
  var sideTabs = $('sideTabs');
  function openSide(tab) {
    if (!side) return;
    side.classList.add('open');
    side.dataset.tab = tab;
    document.body.classList.add('side-open');   // 供 CSS 把摇杆抬到抽屉之上
    if (sideTabs) {
      Array.prototype.forEach.call(sideTabs.querySelectorAll('button[data-tab]'), function (b) {
        b.classList.toggle('active', b.dataset.tab === tab);
      });
    }
  }
  function closeSide() {
    if (side) side.classList.remove('open');
    document.body.classList.remove('side-open');
  }
  if (sideTabs) {
    sideTabs.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (!b) return;
      // ✕ 关闭按钮同时带 data-tab="close"（CSS 选择器不匹配任何面板），必须先于 tab 分支判断
      if (b.classList.contains('side-close')) { closeSide(); return; }
      if (b.dataset.tab) openSide(b.dataset.tab);
    });
  }
  var btnSideToggle = $('btnSideToggle');
  if (btnSideToggle) {
    btnSideToggle.addEventListener('click', function () {
      if (side && side.classList.contains('open')) closeSide(); else openSide('standings');
    });
  }

  /* ---------- 对战状态观察 ---------- */
  var battleView = $('battleView');
  var touch = $('touchControls');
  var stayPortrait = false;
  var hintShown = false;
  var lastBattle = null;
  var touchWasHidden = null;
  var wasInBattle = false;
  var battleStartAt = 0;
  var rotFallback = false;   // 系统不允许方向锁定时，用 CSS 把画面转 90°
  var forceRotShown = false;
  var prevForceRot = false;
  function inBattle() { return battleView && !battleView.classList.contains('hidden'); }
  function humanBattle() {
    var b = App.battle;
    return !!(b && b.humanId && !b.state.result);
  }
  function syncLayout() {
    var on = inBattle();
    document.body.classList.toggle('in-battle', on);
    // 只在对局期间保持横屏/全屏，回到大厅就恢复
    if (!on && wasInBattle) exitImmersive();
    if (on && !wasInBattle) { battleStartAt = Date.now(); rotFallback = false; forceRotShown = false; }
    if (!on) rotFallback = false;
    wasInBattle = on;
    // 联机开局：等真正进入对战视图后再尝试横屏（大厅/房间不强制）
    if (on && pendingLock && humanBattle()) {
      pendingLock = false;
      lockLandscape();
    }
    var portrait = window.innerHeight > window.innerWidth;
    // 系统方向锁不可用的环境（realme 自带浏览器/微信等）不等待，进对战就直接转画面；
    // 有接口的环境最多等 500ms，等系统真的转过去（转过去了 portrait 变 false，会自动取消画面旋转）。
    // 注意 rotFallback 只能在这里“置 true”；打开旋转提示（showRotate）时必须同步把它置 false，
    // 否则提示与强制旋转会互相抵消又互相触发，竖屏手机上画面来回抖。
    var waitMs = hasLockApi() ? 500 : 0;
    if (on && humanBattle() && orientPref !== 'portrait' && portrait && Date.now() - battleStartAt >= waitMs) {
      rotFallback = true;
    }
    var forceRot = on && humanBattle() && orientPref !== 'portrait' && portrait && rotFallback;
    if (forceRot !== prevForceRot) {
      document.body.classList.toggle('force-rot', forceRot);
      prevForceRot = forceRot;
      // 旋转后画布尺寸变了，重算一次
      setTimeout(function () {
        if (App.internal && App.internal.renderer) App.internal.renderer.resize();
      }, 30);
    }
    if (forceRot && !forceRotShown) {
      forceRotShown = true;
      if (App.internal && App.internal.toast) {
        App.internal.toast('📱 已强制横屏：请横着拿手机（点「↕ 竖屏」可切回）', 'ok');
      }
    }
    var showRotate = on && portrait && humanBattle() && !stayPortrait && orientPref !== 'portrait' && !forceRot;
    // 一旦开始显示“把手机横过来”，本次对局就不再自动强制旋转，避免两者抢同一个状态来回闪
    if (showRotate) rotFallback = false;
    document.body.classList.toggle('show-rotate', showRotate);
    // 顶栏小标签：告诉用户（和排查时的我们）当前是哪条路径
    var badge = $('orientBadge');
    if (badge) {
      var btxt = '';
      if (on && humanBattle()) {
        if (orientPref === 'portrait') btxt = '竖屏';
        else if (forceRot) btxt = '画面旋转';
        else if (portrait) btxt = hasLockApi() ? '等待系统横屏' : '画面旋转';
        else btxt = '系统横屏';
      }
      if (badge.textContent !== btxt) badge.textContent = btxt;
    }
    if (touch) {
      var hide = !(on && humanBattle());
      touch.classList.toggle('hidden', hide);
      // 对局结束或切走时，清掉摇杆与开火，避免残留的 down 状态
      if (hide && touchWasHidden !== true) { setFire(false); stickEnd(); }
      touchWasHidden = hide;
    }
    if (App.battle !== lastBattle) { lastBattle = App.battle || null; hintShown = false; }
    if (on && humanBattle() && !hintShown) {
      hintShown = true;
      if (App.internal && App.internal.toast) {
        App.internal.toast('👈 左手摇杆移动 · 右手开火 · 📍 找我 · ☰ 看面板', 'ok');
      }
    }
  }
  var stayBtn = $('btnStayPortrait');
  var userChosePortrait = false;   // 用户点过“仍要竖屏”：旋转系统后不再自动恢复横屏提示
  if (stayBtn) stayBtn.addEventListener('click', function () {
    orientPref = 'portrait';
    stayPortrait = true;
    userChosePortrait = true;
    document.body.classList.remove('show-rotate');
    updateOrientBtn();
  });
  window.addEventListener('orientationchange', function () {
    // 用户显式选过竖屏就尊重选择；否则系统转回竖屏时重新提示
    if (orientPref === 'auto' && !userChosePortrait) stayPortrait = false;
  });
  if (window.MutationObserver && battleView) {
    new MutationObserver(syncLayout).observe(battleView, { attributes: true, attributeFilter: ['class'] });
  }
  window.addEventListener('resize', syncLayout);
  window.addEventListener('orientationchange', syncLayout);
  setInterval(syncLayout, 700);

  /* ---------- 摇杆 ---------- */
  var stick = $('touchStick');
  var knob = $('stickKnob');
  var stickActive = false, stickId = null;
  var vec = { x: 0, y: 0, mag: 0 };
  var fire = false;
  var firePointers = {};   // 开火键上的 pointerId 集合：多指任一按住都持续开火
  var R = 50;

  function setKnob(dx, dy) {
    if (!knob) return;
    knob.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)';
  }
  function stickMove(e) {
    if (!stickActive || e.pointerId !== stickId) return;
    var r = stick.getBoundingClientRect();
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    var dx = e.clientX - cx, dy = e.clientY - cy;
    var mag = Math.hypot(dx, dy);
    if (mag > R) { dx = dx / mag * R; dy = dy / mag * R; mag = R; }
    // force-rot 时容器转了 90°，把屏幕方向换算成容器内的方向
    var ux = dx, uy = dy;
    if (document.body.classList.contains('force-rot')) { ux = dy; uy = -dx; }
    setKnob(ux, uy);
    vec.x = ux / R; vec.y = uy / R; vec.mag = mag / R;
    applyAim();
  }
  function stickEnd(e) {
    if (e && e.pointerId !== undefined && e.pointerId !== stickId) return;
    stickActive = false; stickId = null;
    vec.x = 0; vec.y = 0; vec.mag = 0;
    setKnob(0, 0);
    applyAim();
  }
  if (stick) {
    stick.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      // 已经有一根手指在控摇杆时，第二根手指不抢控制权（stickId 只认第一根）
      if (stickActive && stickId !== null && e.pointerId !== stickId) return;
      stickActive = true; stickId = e.pointerId;
      if (stick.setPointerCapture) { try { stick.setPointerCapture(e.pointerId); } catch (err) {} }
      stickMove(e);
    });
    stick.addEventListener('pointermove', stickMove);
    stick.addEventListener('pointerup', stickEnd);
    stick.addEventListener('pointercancel', stickEnd);
    stick.addEventListener('lostpointercapture', stickEnd);
  }

  /* ---------- 开火键 ---------- */
  var fireBtn = $('touchFire');
  function setFire(v) {
    fire = v;
    if (fireBtn) fireBtn.classList.toggle('down', v);
    applyAim();
  }
  if (fireBtn) {
    fireBtn.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      firePointers[e.pointerId] = true;    // 多指：任何一根手指按住都算开火，全部抬起才停
      setFire(true);
    });
    fireBtn.addEventListener('pointerup', function (e) {
      e.preventDefault();
      delete firePointers[e.pointerId];
      setFire(Object.keys(firePointers).length > 0);
    });
    fireBtn.addEventListener('pointercancel', function (e) {
      delete firePointers[e.pointerId];
      setFire(Object.keys(firePointers).length > 0);
    });
    fireBtn.addEventListener('pointerleave', function (e) {
      delete firePointers[e.pointerId];
      setFire(Object.keys(firePointers).length > 0);
    });
  }

  /* ---------- 📍 标记 ---------- */
  var pingBtn = $('touchPing');
  if (pingBtn) pingBtn.addEventListener('click', function () {
    if (App.internal && App.internal.renderer) App.internal.renderer.pingSelf();
  });

  /* ---------- 把摇杆方向换算成瞄准点 ---------- */
  function selfTank() {
    var b = App.battle;
    if (!b || !b.humanId) return null;
    var st = b.state;
    return (st.byId && st.byId[b.humanId]) || st.tanks[0];
  }
  function applyAim() {
    var b = App.battle;
    if (!b || !b.humanId) return;
    var t = selfTank();
    if (!t) return;
    var moving = vec.mag > 0.08;
    var ang = moving ? Math.atan2(vec.y, vec.x) : t.angle;
    var dist = moving ? 260 : 8; // 不动时把目标点放在车头前方，保持朝向
    var wx = t.x + Math.cos(ang) * dist;
    var wy = t.y + Math.sin(ang) * dist;
    var throttle = moving ? Math.min(1, Math.max(0.08, vec.mag)) : 0;
    if (b.net && window.TankNet) {
      window.TankNet.setWorldAim(wx, wy, fire, throttle);
      return;
    }
    // 单机：把世界坐标反算成 client 坐标，沿用鼠标那套 humanAction
    var tr = App.internal && App.internal.renderer && App.internal.renderer.transform;
    var rect = $('gameCanvas').getBoundingClientRect();
    if (!tr || !tr.scale) return;
    App.pointer.cx = rect.left + tr.ox + (wx + tr.margin) * tr.scale;
    App.pointer.cy = rect.top + tr.oy + (wy + tr.margin) * tr.scale;
    App.pointer.inside = true;
    App.pointer.down = fire;
    App.pointer.throttle = throttle;
  }

  updateOrientBtn();
})();