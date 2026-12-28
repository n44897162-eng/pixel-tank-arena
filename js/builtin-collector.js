// 内置策略收集器：strategies/*.js 在加载时调用 TankArena.builtin 注册自己
window.__builtinRaw = [];
window.TankArena = {
  builtin: function (meta, fn) { window.__builtinRaw.push({ meta: meta || {}, fn: fn }); },
  register: function (meta, fn) { window.__builtinRaw.push({ meta: meta || {}, fn: fn }); },
};
