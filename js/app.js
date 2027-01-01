/**
 * app.js —— 像素坦克竞技场 主协调器（引导各功能模块启动）
 *
 * 依赖顺序（见 index.html）：
 *   1. js/app-storage.js  共享命名空间、全局实例、工具与持久化
 *   2. js/app-lobby.js    大厅设置、编队与随机填充组、策略库与导入导出
 *   3. js/app-editor.js   策略编辑器、弹窗无障碍、规则说明与道具图鉴
 *   4. js/app-battle.js   对战循环、人机输入、HUD、结算与渲染循环
 *   5. js/app.js          本文件：统一初始化与启动渲染帧循环
 */
'use strict';

(function () {
  const App = (window.__TankApp = window.__PTA = window.__PTA || {});
  const { storage, lobby, editorApi, battleApi, renderer } = App;

  function boot() {
    storage.loadBuiltins();
    try {
      storage.loadSavedState();
    } catch (e) {
      // 本地存储被写坏（旧版本数据、手工修改、其他脚本）：重置为默认值，保证页面还能启动
      console.error('[boot] 读取本地存储失败，已重置：', e);
      try {
        localStorage.removeItem('pta.customs.v1');
        localStorage.removeItem('pta.roster.v1');
        localStorage.removeItem('pta.settings.v1');
      } catch (e2) { /* 忽略 */ }
      App.customs = [];
      App.roster = storage.DEFAULT_ROSTER.slice();
      App.settings = Object.assign({}, storage.DEFAULT_SETTINGS);
      try { storage.syncRosterLength(); } catch (e3) { /* 忽略 */ }
    }

    try {
      lobby.bindSettings();
      lobby.bindRosterButtons();
      lobby.bindLibraryButtons();
      editorApi.bindEditor();
      editorApi.bindModals();
      battleApi.bindBattleControls();
      battleApi.bindCanvasClick();
      battleApi.bindHumanInput();

      lobby.renderSettings();
      lobby.renderRoster();
      lobby.renderLibrary();
      editorApi.buildCheatSheet();
      editorApi.buildRules();
      editorApi.buildItemLegend();
    } catch (e) {
      console.error('[boot] 界面初始化异常：', e);
    }

    window.addEventListener('resize', () => renderer.resize());
    requestAnimationFrame(battleApi.frame);
  }

  boot();
})();
