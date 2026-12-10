/**
 * 随机 —— 对照组：随机乱动、随机开火。用来给新策略当“沙包”检验下限。
 */
TankArena.builtin({
  name: '随机',
  author: 'ZCode 示例',
  desc: '随机乱动乱开火（对照组）',
}, function strategy() {
  let move = 1, turn = 0;

  function onTick(me, world, api) {
    if (api.random() < 0.04) move = api.random() < 0.75 ? 1 : -1;
    if (api.random() < 0.08) turn = Math.floor(api.random() * 3) - 1;
    return { move, turn, fire: api.random() < 0.08 };
  }
});
