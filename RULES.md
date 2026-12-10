# 像素坦克竞技场 · 策略开发规则（RULES）

> 版本：v1.1（引擎 `version: '1.1.0'`）
> 本文档是**唯一权威规则**：只读这一份文件，就能写出一个能参战、不违规、跑得动的策略。
> 凡是本文没有写到的行为，都不保证存在；文档里写的每一个数字都从代码里核对过，并由 `tools/test-docs.js` 自动校验（数字、字段名、api 名称必须与代码一致，示例代码必须能编译并跑起来）。

---

## 目录

1. [给 AI 的任务说明（可直接复制）](#1-给-ai-的任务说明可直接复制)
2. [五分钟上手：一个能跑的策略](#2-五分钟上手一个能跑的策略)
3. [执行模型与动作指令](#3-执行模型与动作指令)
4. [对局规则](#4-对局规则)
5. [观测数据：me / world / enemies / bullets / items / standings](#5-观测数据)
6. [api 参考](#6-api-参考)
7. [策略文件格式与导入](#7-策略文件格式与导入)
8. [本地测试与批量评测](#8-本地测试与批量评测)
9. [沙箱限制与判罚](#9-沙箱限制与判罚)
10. [内置策略](#10-内置策略)
11. [常见坑](#11-常见坑)

---

## 1. 给 AI 的任务说明（可直接复制）

下面整段可以原样发给任何 AI，让它写出一辆坦克的策略：

```text
你在为一个叫“像素坦克竞技场”的自动对战游戏写 AI 策略。
- 每辆坦克由一个 JavaScript 策略函数驱动，你在局外写代码，游戏负责驾驶、开火、碰撞、计分。
- 输出格式：一段“函数体”代码，必须定义 function onTick(me, world, api) { ... return { move, turn, fire }; }
  可以额外定义 function onStart(api) { ... } 用来在开局/每回合开始时初始化。
  （也可以直接写 TankArena.builtin({ name, author, desc }, function () { ... }) 的完整文件形式。）
- 单次 onTick 最多 150 毫秒、最多 150 次报错，超时就永久停用这辆坦克。
- 不许联网、不许读写文件、不许用 require/import/Worker/indexedDB；只能用纯 JS 和下面文档里的 api。
- 地图是随机迷宫；熔岩可能从地图边缘一圈圈向里蔓延（开局前可以开关），站在熔岩里每 1.5 秒掉 1 点生命；
  原地不动满 8 秒开始每 2 秒掉 1 点生命（离开出生点 24 像素才算“动过”）。
  淘汰赛里熔岩收完还会进入“决胜时刻”：所有内墙消失、全场每 5 秒掉 1 点生命，直到只剩一人。
- 你的目标：拿到尽可能高的场均得分。限时混战 = 击杀 − 阵亡；淘汰赛 = 击杀 + 3 × 回合胜。
- 完整规则、全部 api、字段含义见下面的《像素坦克竞技场 · 策略开发规则》。
```

策略的评定方式：把同一个策略放进 2～40 辆坦克的混战里跑若干局，比较场均得分（`tools/simulate.js` 就是做这个的）。

---

## 2. 五分钟上手：一个能跑的策略

复制下面这段，存成 `patrol.js`，在游戏里点“策略库 → 导入”即可参战：

```js
// @name: 巡逻兵
// @author: 你
// @desc: 先离开出生点，看见敌人就瞄准开火，没看见就沿迷宫巡逻

let goal = null;
let wanderT = 0;

function onStart(api) {
  goal = null;
  wanderT = 0;
}

function onTick(me, world, api) {
  // 0) 先自保：罚站计时快到了就赶紧挪个窝
  const esc = api.leaveSpot();
  if (esc) return { move: esc.move, turn: esc.turn, fire: false };

  // 1) 有敌人且看得见：停下来瞄准开火
  let best = null, bestD = Infinity;
  for (const e of world.enemies) {
    if (e.protected) continue;
    const d = api.dist(me.x, me.y, e.x, e.y);
    if (d < bestD && api.lineOfSight(me.x, me.y, e.x, e.y)) { best = e; bestD = d; }
  }
  if (best) {
    const aim = api.aimAt(best.x, best.y);
    return { move: bestD > 200 ? 1 : (bestD < 70 ? -1 : 0), turn: aim.turn, fire: aim.aligned };
  }

  // 2) 没看见：每 3 秒换一个巡逻点，用 goTo 沿迷宫走（goTo 会自动绕开熔岩）
  const t = world.tick / 30;
  if (!goal || t > wanderT || api.dist(me.x, me.y, goal.x, goal.y) < 20) {
    goal = api.randomCell(5);
    wanderT = t + 3;
  }
  const g = api.goTo(goal.x, goal.y, { forward: true, arrive: 10 });
  return { move: g.move, turn: g.turn, fire: false };
}
```

几个必须知道的点：

- `me.x / me.y` 是**世界像素坐标**（地图左上角是 0,0，一格 32 像素），不是格子号。
- `move` 正数 = 前进，负数 = 倒车；`turn` 正数 = 顺时针（角度增大），单位是弧度每秒的比例（-1～1）。
- `fire` 只有在“当前朝向大致对准”时才有意义：子弹沿朝向直线飞出，不会自动瞄准。
- 策略函数**每 1/30 秒被调用一次**，所以要保存状态就用函数外的变量（同一辆坦克的模块级变量会一直保留，包括换回合）。

---

## 3. 执行模型与动作指令

### 3.1 调用节奏

| 项目 | 数值 |
| --- | --- |
| 模拟频率 | 30 tick/秒（`dt = 1/30` 秒） |
| onTick 调用次数 | 每个**存活**的坦克每 tick 一次（阵亡期间不调用，复活后继续） |
| onStart 调用时机 | 策略初始化后一次；之后**每回合开始**再调用一次（同一份代码、全局变量保留） |
| 单次 onTick 时间预算 | 浏览器里 150 毫秒；超时立刻永久停用该坦克（显示“策略已终止”） |
| 报错上限 | 150 次；达到后停用该坦克（之前报错不影响后续 tick） |
| 动作生效 | 本 tick 返回、下一 tick 生效；返回 null/undefined 视为“什么都不做” |

要点：

- 一辆坦克被停用后不再被调用，也不再移动、开火，但仍然是**活靶子**（会占人数、会挡子弹）。
- 同一局里每辆坦克都是独立的策略实例，互不共享变量。
- 同一个策略文件可以多辆坦克同时使用（编队里选多次），它们各自独立运行。
- 不要在 onTick 里做重活（几百次 `findPath` 就接近超时了）；能缓存就缓存，用 `world.tick` 判断多久算一次。

### 3.2 返回值

```js
return { move: 1, turn: 0, fire: true };
```

| 字段 | 类型 | 范围 | 含义 |
| --- | --- | --- | --- |
| `move` | number | -1 ～ 1 | 油门。-1 = 全速倒车，0 = 不动，1 = 全速前进 |
| `turn` | number | -1 ～ 1 | 履带转向。-1 = 全速逆时针，0 = 不转，1 = 全速顺时针（角度增大） |
| `fire` | boolean | — | 本 tick 尝试开一炮（受冷却和在场子弹数限制） |

- 三个字段都可以省略，缺省为 `0 / 0 / false`。
- 超出范围的数值会被截断到 -1～1。
- 前进速度 48 像素/秒（= 1.5 格/秒）；倒车只有前进的 60%（28.8 像素/秒）且转向变慢。
- 转向速度 3.2 弧度/秒（约 183°/秒）：`turn: 1` 一 tick 转约 6.1°。
- 开炮是把子弹沿当前朝向打出去，枪口在车体前方 10 像素处。
- 坦克之间有车体碰撞：中心距离小于 14 像素（两个半径）时会互相推开，既不会叠在一起，也不会把对方挤进墙里。

### 3.3 一个 tick 里的结算顺序

1. 冷却、出生保护、道具持续时间的倒计时；
2. 道具生成 / 过期；
3. 按动作转向、移动（撞墙会被挡住，车体重叠会被互相推开）；
4. 开火（新子弹从下一阶段开始飞）；
5. 子弹飞行、反弹、命中判定；激光束显示；
6. 拾取道具；
7. 熔岩伤害（在熔岩里每 1.5 秒扣 1 点生命）；
8. 罚站计时与掉血；熔岩圈收缩；复活计时；回合结束判定。

所以：**本 tick 打出的子弹，本 tick 不会命中**；看到子弹贴脸再躲，下一 tick 通常还来得及（子弹 120 像素/秒，一 tick 走 4 像素）。

---

## 4. 对局规则

### 4.1 地图

- 三种尺寸（格子数）：小 19×11、中 25×15、大 31×19；一格 32×32 像素，墙体厚 4 像素。
- 地图是程序生成的**随机迷宫**：先生成完美迷宫，再打通一部分死胡同、挖出若干房间，最后做“安全区连通”处理（保证每一圈熔岩收缩后，剩下的安全区内部仍然连通）。
- 地图四周边界是封闭的墙；内部是随机隔墙。
- 每回合换一张新地图（同一种子 + 同样策略 = 完全可复现）。
- 坦克出生点尽量互相远离（按迷宫里的实际路程选点），出生朝向随机。
- 世界坐标：`x` 向右、`y` 向下，角度 `0` 指向右（+x），`π/2` 指向下（+y），逆时针为负。

### 4.2 坦克

| 属性 | 数值 |
| --- | --- |
| 生命 | 3 点（上限 3） |
| 半径 | 7 像素（车体 16×16 像素贴图） |
| 前进速度 | 48 像素/秒 |
| 倒车速度 | 28.8 像素/秒（前进的 60%） |
| 转向速度 | 3.2 弧度/秒 |
| 出生保护 | 1.5 秒（期间不会被打中；一旦开火立刻解除） |
| 阵亡后复活 | 限时混战：3 秒后在远离敌人的位置复活；淘汰赛：不复活 |
| 阵亡时 | 掉落位置爆炸；击杀者 +1 击杀；被击杀者 +1 阵亡 |

- 生命归零即阵亡。被自己的子弹打死算“自灭”：自己 +1 阵亡，没有人得到击杀。
- 出生保护只挡子弹/激光（`hurt`），**挡不住**熔岩、罚站、决胜时刻的掉血。

### 4.3 主炮与子弹

| 属性 | 数值 |
| --- | --- |
| 射击冷却 | 0.35 秒（速射道具：0.12 秒） |
| 同时在场的子弹 | 每辆坦克最多 3 发（速射：6 发） |
| 子弹速度 | 120 像素/秒 |
| 子弹半径 | 1.5 像素 |
| 子弹存活 | 9 秒（弹跳道具：12 秒；穿墙弹：1.5 秒） |
| 撞墙反弹 | 默认 6 次，第 7 次撞墙消失（弹跳道具：8 次；重炮：4 次） |
| 自伤保护 | 出膛后 0.25 秒内不会打到自己（之后会） |
| 命中伤害 | 1 点生命（护盾可以抵挡一次） |

- 子弹沿朝向直线飞行，撞墙按镜面反射反弹；反弹不消耗速度。
- 子弹只有“打到坦克”才消失（重炮可以穿透，同一辆坦克只打一次）。
- 自己的子弹打到别人 = 自己 +1 击杀；打到别人但被护盾挡下也算“命中”（计入命中率）。
- 激光（道具）：开火瞬间生成一条瞬时命中、可反弹 4 次的激光束，冷却 1 秒，不产生飞行子弹。
- 追踪弹（道具）：子弹每 tick 最多转 2.6 弧度/秒，朝 6 格内、有视线的最近敌人转向，速度 80 像素/秒，存活 7 秒。
- 穿墙弹（道具）：无视墙体直线飞行，1.5 秒后消失（出界也消失）。

### 4.4 道具

- 道具生成：每 3 秒尝试生成一个；场上同时存在的上限 = `min(6, max(2, round(存活坦克数 / 3)))`。
- 道具存活 25 秒后消失；被熔岩吞没的道具立刻消失；不会生成在熔岩里，也不会生成在离任何坦克 3.5 格以内的地方。
- 拾取范围：坦克中心到道具中心 ≤ 13 像素（车体半径 7 + 6）。
- 同类道具再次拾取会刷新持续时间（不叠加层数）；维修立即生效。

| 类型 | 名称 | 效果 | 持续 |
| --- | --- | --- | --- |
| `rapid` | 速射 | 射击冷却 0.12 秒，在场子弹上限 6 发 | 10 秒 |
| `spread` | 散射 | 每次射击打出 3 发扇形子弹（±0.28 弧度） | 10 秒 |
| `big` | 重炮 | 子弹半径 3.5、可穿透坦克、可反弹 4 次 | 10 秒 |
| `laser` | 激光 | 射击变为瞬间命中的反弹激光束（冷却 1 秒） | 6 秒 |
| `homing` | 追踪弹 | 子弹自动转向视野内的敌人 | 10 秒 |
| `shield` | 护盾 | 抵挡一次伤害（不挡熔岩/罚站/决胜掉血） | 20 秒（或挡一次后消失） |
| `speed` | 加速 | 移动速度 ×1.55，转向速度 ×1.35 | 10 秒 |
| `bounce` | 弹跳 | 子弹可反弹 8 次，存活 12 秒 | 12 秒 |
| `ghost` | 穿墙弹 | 子弹无视墙体直线飞行 1.5 秒 | 8 秒 |
| `cloak` | 隐身 | 敌方策略看不见你（子弹仍会被看见） | 8 秒 |
| `repair` | 维修 | 立即恢复 2 点生命（不超过上限 3） | 立即 |

### 4.5 两种模式与计分

| | 限时混战（`arena`） | 淘汰赛（`survival`） |
| --- | --- | --- |
| 复活 | 阵亡 3 秒后复活 | 不复活，本回合出局 |
| 回合结构 | 一场就是一整局（默认 180 秒） | 多回合（默认 5 回合 × 60 秒），每回合换新地图、全员满血复活 |
| 一回合结束 | 时间到 | 只剩 1 人（或时间到） |
| 计分 | 击杀 +1，阵亡 −1（每次复活都重新算分） | 击杀 +1；**回合唯一的幸存者额外 +3**（时间到还剩多人则没人 +3） |
| 胜负 | 按得分排名 | 按得分排名（得分相同看回合胜） |

- 排名规则：得分高者在前；同分依次比较 —— 回合胜（仅淘汰赛）→ 击杀 → 造成伤害 → 阵亡更少 → 编号更小。
- 淘汰赛里“时间到还剩多人”不算平局：没有额外 +3，按击杀分排名。
- 回合胜 = 回合结束时场上唯一的幸存者（对手全灭，或时间到时只剩 1 人）；时间到时还有多人存活，则谁都不算回合胜。
- 界面上还有第三种模式“**人机对战**”：规则与淘汰赛完全相同（阵亡不复活、回合胜 +3、决胜时刻照常），区别只是 1 号位由真人用鼠标操控，其余位置是 AI 策略。策略代码不需要为人机对战做任何适配（引擎收到的仍然是普通动作）。

### 4.6 熔岩蔓延（开局前可开关）

- 开关：大厅“熔岩蔓延”复选框；关闭时本局完全没有熔岩（`world.zone === null`）。
- 开启后，从地图边缘开始，一圈一圈向里收缩；被吞没的格子变成熔岩。
- 收缩节奏（`rt` = 本局计时基准：限时混战用总局时长 `duration`，淘汰赛用每回合时长 `roundTime`）：
  - 第 1 圈在 `rt × 30%` 时刻涌入，之后按固定间隔一圈圈收；
  - 圈数 `N = min(图能收的最大圈数, max(1, floor(rt × 0.5 / 3.5) + 1))`（按 1× 速度算），且 1× 时每圈间隔 ≥ 3.5 秒；
  - 最后一圈在 `rt × 80%` 时刻收完；
  - 大厅的“熔岩速度”滑块（0.5× ～ 3×，默认 1×）只缩放上面两段时间：第 1 圈改在 `rt × 30% / 速度`，间隔改约为 `rt × 50% / (N−1) / 速度`，速度越快收得越快；
  - 限时混战额外限制：安全区面积不足地图 42% 就不再往里收（避免复活后无处可去）；
  - 淘汰赛一直收到最里面（安全区为中心 13×3 格的“中央竞技场”，中间一整行无墙，上下两行与它连通）。
- 站在熔岩里：每 1.5 秒失去 1 点生命（护盾和出生保护无效）。离开熔岩后余温按 0.5/秒冷却（在边缘反复进出照样会被烧）。
- 提前预判：`api.inLava(x,y)` 判断某点现在是不是熔岩；`api.zoneFloodIn(x,y)` 返回该点还有多少秒被淹到（`Infinity` = 永远淹不到）；`api.zonePlan()` 给出“撤到最终安全区”的完整计划。

### 4.7 禁止罚站（原地不动）

- 判定：以坦克当前位置为锚点，**离开锚点 24 像素**才算“动过”（原地打转、来回抖动都不算）。
- 原地不动满 5 秒：界面给出警告（黄色圈），`me.idle > 0` 时 `me.idleLeft` 开始倒数。
- 原地不动满 8 秒：开始掉血，之后每 2 秒失去 1 点生命（护盾/出生保护无效）。
- 罚站掉血造成的阵亡算“自灭”，没有人得到击杀。
- **暂停条件**：熔岩开启且已经收过至少一圈、安全区面积不足地图 40% 时，罚站规则整体暂停（大家在狭小空间里本来就没法跑）。
- api 提供现成的自保动作：`api.leaveSpot()` 返回“离开锚点”的动作，没有危险时返回 `null`。

### 4.8 决胜时刻（只有淘汰赛 + 熔岩开启）

熔岩收到最后一圈的**同一瞬间**：

1. 迷宫内部的隔墙**全部消失**（地图四周边界墙保留），战场变成中央安全区里的自由大乱斗；
2. 回合不再受回合时限约束，改为最多再进行 **45 秒**；
3. 所有存活坦克每 **5 秒**失去 **1 点生命**（护盾和出生保护无效，逐辆结算，场上只剩一人时立刻停手）；
4. 特殊保护：如果这一次掉血会把**所有人同时**淘汰（大家都只剩 1 点生命），就按战功留下一个人 —— 依次比较击杀多、造成伤害多、阵亡少、编号小，其余人照常倒下。这样胜负由战功决定，而不是由编号决定，也不会出现“谁也死不了”的死循环；
5. 场上只剩 1 人，或 45 秒用尽 → 回合结束，唯一幸存者获得回合胜（+3 分）。

观测：`world.wallsOpen === true` 表示内墙已经消失；`world.sudden` 为 `{ left, total, drainEvery, nextDrain }`（`left` 秒后进入下一次掉血或结束）。决胜掉血造成的阵亡算“自灭”，没有人得到击杀。

---

## 5. 观测数据

`onTick(me, world, api)` 的三个参数：

- `me`：你自己这辆坦克（见 5.1）；
- `world`：战场（见 5.2）；
- `api`：工具函数（见第 6 节）。

### 5.1 `me` —— 你自己

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number | 本局内的坦克编号（从 1 开始） |
| `name` | string | 坦克名（编队里重名会自动加 “·2” 后缀） |
| `x`, `y` | number | 世界像素坐标（中心点） |
| `angle` | number | 朝向弧度（0 = 右，π/2 = 下） |
| `hp` | number | 当前生命（0～3） |
| `maxHp` | number | 生命上限（3） |
| `cooldown` | number | 距离下次能开炮还有多少秒（0 = 现在就能开） |
| `bullets` | number | 自己正在飞的子弹数 |
| `maxBullets` | number | 自己能在场的子弹上限（3，速射时 6） |
| `cell` | `{cx, cy}` | 当前所在格子 |
| `effects` | `[{ type, remaining }]` | 正在生效的道具（`type` 见 4.4 表，`remaining` 剩余秒数） |
| `shield` | boolean | 是否有护盾 |
| `cloaked` | boolean | 是否隐身 |
| `protected` | boolean | 是否处于出生保护 |
| `speed` | number | 当前前进速度（像素/秒，含加速道具加成） |
| `turnSpeed` | number | 当前转向速度（弧度/秒，含加成） |
| `move`, `turn` | number | 上一 tick 实际使用的动作 |
| `blocked` | boolean | 上一 tick 是否被墙挡住 |
| `inLava` | boolean | 现在是否站在熔岩里 |
| `idle` | number | 已经原地不动了多少秒（离开锚点就清零） |
| `idleLeft` | number | 距离开始罚站掉血还有多少秒（≤ 2 时建议用 `api.leaveSpot()`） |
| `anchorX`, `anchorY` | number | 罚站判定的锚点坐标 |
| `kills`, `deaths` | number | 本局击杀 / 阵亡次数 |
| `score` | number | 当前得分（按模式计算，见 4.5） |

### 5.2 `world` —— 战场

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `tick` | number | 从 0 开始的对局 tick 计数（每 30 tick = 1 秒） |
| `time` | number | 对局已进行的秒数（跨回合累加，不重置） |
| `dt` | number | 固定 1/30 |
| `timeLeft` | number | 本回合剩余秒数（决胜时刻 = 决胜剩余秒数） |
| `mode` | string | `'arena'` 或 `'survival'` |
| `phase` | string | `'playing'`（交战中）/ `'roundEnd'`（回合结束的 2.5 秒停顿）/ `'over'` |
| `respawn` | boolean | 阵亡后是否复活（限时混战 true） |
| `round`, `rounds` | number | 当前回合 / 总回合数（限时混战 `rounds` 恒为 1） |
| `cols`, `rows` | number | 地图格子数 |
| `cellSize` | number | 32 |
| `width`, `height` | number | 地图像素尺寸（cols×32, rows×32） |
| `wallsOpen` | boolean | 决胜时刻是否已经拆掉内墙 |
| `sudden` | `null` 或对象 | 决胜时刻信息：`{ left, total, drainEvery, nextDrain }` |
| `zone` | `null` 或对象 | 熔岩圈信息（关闭熔岩时为 null），见 5.2.1 |
| `map` | 对象 | `{ cols, rows, cellSize, wallThickness, width, height, walls, open }`；`walls` 是墙的矩形数组 `{x, y, w, h}`（前 4 个是地图边界墙），`open` = 内墙是否已消失 |
| `enemies` | 数组 | 其他坦克（见 5.3） |
| `bullets` | 数组 | 场上所有子弹（包括自己的，见 5.4） |
| `items` | 数组 | 场上所有道具（见 5.5） |
| `beams` | 数组 | 正在显示的激光束：`{ owner, color, points, ttl, maxTtl }`（纯视觉，0.3 秒后消失） |
| `standings` | 数组 | 实时排行榜（见 5.6） |

#### 5.2.1 `world.zone`

```js
{ level: 1, maxLevel: 3, interval: 30, burn: 1.5, cool: 0.5, nextIn: 12.4, x0: 1, y0: 1, x1: 23, y1: 13 }
```

| 字段 | 说明 |
| --- | --- |
| `level` | 已经收了几圈（0 = 还没开始收） |
| `maxLevel` | 本局一共收几圈 |
| `interval` | 每圈间隔秒数 |
| `burn` | 熔岩伤害间隔（1.5 秒扣 1 点） |
| `cool` | 余温冷却速度（0.5/秒） |
| `nextIn` | 距离下一圈涌入还有多少秒（已经收完为 `null`） |
| `x0, y0, x1, y1` | 当前**安全区**的格子范围（含端点） |

安全区 = `x0 ≤ cx ≤ x1` 且 `y0 ≤ cy ≤ y1` 的格子。熔岩里没有任何道具。

### 5.3 `world.enemies[]` —— 敌方坦克

```js
{ id, name, x, y, angle, hp, maxHp, vx, vy, shield, protected, effects: [{ type, remaining }], color, idle }
```

- **没有战争迷雾**：所有未隐身的敌人都会出现在列表里（无论多远、隔多少墙），`hp` 也是真实的。
- 隐身敌人（`cloak` 道具）不会出现在 `enemies` 里，但它的子弹照样在 `world.bullets` 里。
- `vx, vy` 是上一 tick 的位移速度（像素/秒），可以用来预判走位。
- `protected: true` 的敌人打不掉血（出生保护），别浪费子弹。
- 通过 `api.lineOfSight(me.x, me.y, e.x, e.y)` 判断中间有没有墙。

### 5.4 `world.bullets[]` —— 子弹

```js
{ id, owner, x, y, angle, speed, vx, vy, r, kind, ghost, bounces, age, life }
```

| 字段 | 说明 |
| --- | --- |
| `owner` | 发射者的坦克 id |
| `kind` | `'bullet'` / `'big'`（重炮）/ `'missile'`（追踪弹）；激光不产生飞行子弹，只在 `world.beams` 里出现 |
| `ghost` | 是否穿墙弹（穿墙弹的轨迹是直线，墙挡不住也反弹不了） |
| `bounces` | 已经反弹了几次 |
| `age`, `life` | 已存活秒数 / 总寿命秒数 |
| `vx, vy` | 速度向量（像素/秒） |

- 判断“这颗子弹会不会打到我”：用 `api.cellDistance` 意义不大，推荐 `api.traceBullet(b.x, b.y, b.angle, {...})` 或把子弹当匀速直线，算它到我的最近距离（`api.segPointDist` 也能用）。
- 反弹过的子弹方向已经变了，用 `angle` 就是当前方向。

### 5.5 `world.items[]` —— 道具

```js
{ type, x, y, cx, cy, ttl }
```

- `type` 见 4.4 表；`x, y` 是中心像素坐标；`cx, cy` 是格子号；`ttl` 是剩余秒数。
- 道具不会在熔岩里（熔岩吞没时直接消失）。

### 5.6 `world.standings[]` —— 排行榜

```js
{ id, name, author, color, kills, deaths, selfKills, score, wins, hp, alive, damageDealt, items, shots, hits, disabled, disabledReason, rank }
```

- `rank` 从 1 开始；`score` 按模式计算（4.5）；`wins` 是回合胜次数。
- `disabled` 为 true 表示该策略已被停用（超时/报错过多）。

---

## 6. api 参考

所有 api 都是**确定性**的：同一个种子、同样的动作，结果完全可复现。不要依赖 `Math.random()` 以外的随机源（想随机就用 `api.random()`，它跟着对局种子走）。

### 6.1 基础

| 函数 | 说明 |
| --- | --- |
| `api.map` | 等于 `world.map`（同一份对象） |
| `api.physics` | 物理常量表（如 `tankRadius`, `tankSpeed`, `cellSize`…） |
| `api.stuck` | 我“想走却走不动”的累计秒数（被墙顶住时增长，能正常移动时清零，用来判断自己是不是卡住了） |
| `api.log(...)` | 打印到浏览器控制台（每 tick 最多 6 条，仅调试用） |
| `api.random()` | 0～1 的伪随机数（跟随对局种子，可复现） |
| `api.clamp(v, a, b)` | 把 v 限制在 a～b |
| `api.normalizeAngle(a)` | 把角度规范到 -π～π |
| `api.angleDiff(from, to)` | `to - from` 的最短角度差（-π～π） |
| `api.dist(x1, y1, x2, y2)` | 两点直线距离 |
| `api.angleTo(x1, y1, x2, y2)` | 从 (x1,y1) 指向 (x2,y2) 的弧度 |
| `api.segPointDist(ax, ay, bx, by, px, py)` | 线段 AB 到点 P 的最近距离，返回 `{ d, t }`（t = 最近点在线段上的比例 0～1） |
| `api.debug.line / circle / rect / point / path / text / clear` | 在画面上画调试图形（只在打开“显示调试”时可见，最多 400 个图形） |

### 6.2 格子与地图

| 函数 | 说明 |
| --- | --- |
| `api.cellAt(x, y)` | 像素坐标 → 格子 `{ cx, cy }` |
| `api.cellCenter(cx, cy)` | 格子 → 中心像素坐标 `{ x, y }` |
| `api.inBounds(cx, cy)` | 格子在不在图内 |
| `api.canMove(cx, cy, dir)` | 从该格朝 dir（0 上、1 右、2 下、3 左）走一步是否没有墙 |
| `api.neighbors(cx, cy)` | 能走到的相邻格 `[{ cx, cy, dir }]` |
| `api.lineOfSight(x1, y1, x2, y2)` | 两点之间有没有墙挡着（只看墙，不看坦克） |
| `api.raycast(x, y, angle, maxDist)` | 从点出发打一条射线，返回 `{ x, y, dist, nx, ny }`（撞墙点）或 `null`；`maxDist` 默认 2000 |
| `api.wallAt(x, y, r)` | 半径为 r 的圆（默认 = 坦克半径 7）放在 (x,y) 是否撞墙 |
| `api.traceBullet(x, y, angle, { bounces, maxDist, throughWalls })` | 模拟一颗子弹的完整弹道（默认 bounces = 2、maxDist = 2000、throughWalls = false），返回 `{ points, length, contacts, ended }`：`points` 是折线顶点（含起点），`contacts` 是每次撞墙的信息，`ended` 是结束原因（`'wall'`/`'maxDist'`） |
| `api.simulate(action, seconds)` | 假设接下来 seconds 秒（默认 0.5，最多 4）一直执行 action，推算我的位置：`{ x, y, angle, path, blocked }`（只考虑墙，不考虑别的坦克和子弹） |

### 6.3 寻路（按格子走）

寻路已经把熔岩考虑进去了：**能绕开就绝不穿熔岩**；目标点在熔岩里时，会自动把终点换成最近的安全格。

| 函数 | 说明 |
| --- | --- |
| `api.findPath(x1, y1, x2, y2, opts)` | 返回途经点数组 `[{ x, y, cx, cy }]`（**不含起点**），已经拉直（尽可能少的拐弯）；`opts.smooth = false` 返回未拉直的格子中心；| 起点和终点同格且能直线走通 → `[{x,y,cx,cy}]`；走不通 → `[]`；完全不可达 → `null` |
| `api.cellDistance(x1, y1, x2, y2)` | 按格子计的路程（熔岩格算 1000、下一圈会被淹的格子算 2、普通格算 1；不可达返回 `Infinity`） |
| `api.reachable(x1, y1, x2, y2)` | 是否可达（`isFinite(cellDistance)`） |

### 6.4 驾驶与模拟

| 函数 | 说明 |
| --- | --- |
| `api.driveTo(x, y, opts)` | 朝一个**直线可达**的点开过去：`{ move, turn, arrived, distance, angleDiff }`。`opts.arrive` 默认 3 像素，`opts.throughLava` 默认 false（目标在熔岩里时自动换成最近的安全格），`opts.forward` 强制只前进不倒车。**它不寻路**：中间有墙就会一直顶着墙，远距离移动请用 `goTo` |
| `api.goTo(x, y, opts)` | 沿迷宫开到目标点：`{ move, turn, arrived, path, wp }`。内部先 `findPath` 再逐段 `driveTo`，会自动绕开熔岩、转弯时减速；`opts.arrive` 默认 6 像素；离目标足够近、或找不到路时 `arrived: true` |
| `api.aimAt(x, y, tolerance)` | 把炮口对准目标：`{ turn, aligned, angleDiff }`；`tolerance` 默认 0.04 弧度；`aligned` 为 true 时就可以开火 |
| `api.leaveSpot()` | 罚站自保：返回 `{ move, turn, angle }`（先原地转、再直行离开锚点），没有危险时返回 `null` |
| `api.simulate(action, seconds)` | 见 6.2 表 |

`goTo` 的推荐写法：

```js
const g = api.goTo(target.x, target.y, { forward: true, arrive: 8 });
if (g.arrived) { /* 到了，换目标 */ }
return { move: g.move, turn: g.turn, fire: false };
```

### 6.5 熔岩与罚站

| 函数 | 说明 |
| --- | --- |
| `api.inLava(x, y)` | 这个点现在是不是熔岩 |
| `api.zoneFloodIn(x, y)` | 这个点还有多少秒被熔岩淹到（`Infinity` = 永远淹不到；没有熔岩圈时也是 `Infinity`） |
| `api.safePoint(x, y)` | 当前安全区里“按路程离 (x,y) 最近”的格子中心 `{ x, y }`；没有熔岩时原样返回 |
| `api.zonePlan()` | 撤离计划（见下），不需要撤离时返回 `null` |
| `api.zoneViable(x, y)` | 去 (x,y) 拿道具/打架之后，还来不来得及撤回最终安全区 |
| `api.randomCell(minDist)` | 随机挑一个安全可达的格子中心 `{ x, y }`（`minDist` 默认 3 格，尽量离熔岩远） |

`api.zonePlan()` 的返回值（不需要撤离时为 `null`）：

```js
{
  level, maxLevel,        // 当前圈数 / 总圈数
  nextIn,                 // 下一圈还有多少秒
  rings,                  // 还需要再收几圈才收完
  in,                     // 我所在位置还有多少秒被淹到（Infinity = 永远安全）
  eta,                    // 按我现在的速度撤到最终安全区大约要多少秒（已含转弯损耗和 25% 余量）
  target: { x, y, cx, cy },  // 最终安全区里离我最近的格子中心
  path,                   // 到 target 的途经点（至少 1 个）
  urgent                  // 现在就该跑（我带滞回的判断：已在熔岩里、或 eta 快追上 in）
}
```

推荐写法：

```js
const plan = api.zonePlan();
if (plan && plan.urgent) {
  const g = api.goTo(plan.target.x, plan.target.y, { forward: true, arrive: 8 });
  return { move: g.move, turn: g.turn, fire: false };
}
```

---

## 7. 策略文件格式与导入

### 7.1 在界面里编辑（推荐）

“策略库 → ＋ 新建”，在编辑器里写代码，点“语法检查”→ 保存。代码框里写的是**函数体**：

```js
function onTick(me, world, api) { ... }
function onStart(api) { ... }   // 可选
```

### 7.2 文件格式（用于导入 / 导出 / 交换）

两种都支持：

1. **完整文件**（推荐分享时用）：

```js
TankArena.builtin({
  name: '猎手',
  author: 'ZCode',
  desc: '一句话介绍',
}, function strategy() {
  function onTick(me, world, api) { ... }
  function onStart(api) { ... }
});
```

2. **纯函数体文件**（最省事）：

```js
// @name: 巡逻兵
// @author: 你
// @desc: 一句话介绍
function onTick(me, world, api) { ... }
```

- `@name` / `@author` / `@desc` 可以省略（冒号可有可无），缺省用文件名。
- 导入时游戏会真正执行这段代码来判断它能不能用；语法错误会提示“语法/加载错误”。
- 导出：单策略导出成完整文件；“导出全部”导出成 JSON（`{ version: 1, customs: [...] }`）。

---

## 8. 本地测试与批量评测

需要 Node 18+（开发时用的是 Node 24）。

```bash
# 单策略跑一局，打印统计表
node tools/simulate.js strategies/hunter.js

# 多个策略混战：每个文件一辆坦克，文件名后加 *N 表示上 N 辆
node tools/simulate.js strategies/hunter.js strategies/rusher.js*2 strategies/rookie.js*3

# 指定局数、模式、地图、种子
node tools/simulate.js strategies/hunter.js strategies/sniper.js \
  --matches 6 --mode survival --rounds 3 --round-time 40 --map medium --seed 7

# 关掉熔岩 / 关掉道具 / 放宽单次思考时间 / 输出 JSON
node tools/simulate.js strategies/hunter.js --no-lava --no-items --timeout 300 --json

# 整目录所有策略一起上（最多 40 辆）
node tools/simulate.js --all
```

输出字段：场次、场均得分、击杀、阵亡、第一名率、命中率、道具数、错误、超时、平均思考毫秒。
模拟器和浏览器用同一套引擎、同一个单次超时（150 毫秒），所以本地跑得通的策略在游戏里也跑得通。

引擎自检（改代码后跑一下）：

```bash
node tools/test-engine.js     # 地图连通性、确定性、熔岩、罚站、决胜时刻、沙箱地图一致性等
node tools/test-docs.js       # 校验本文档的数字/字段/api 与代码一致，并编译运行本文的示例策略
```

---

## 9. 沙箱限制与判罚

策略运行在隔离的沙箱里（浏览器是每辆坦克一个 Web Worker，本地模拟器是 `vm` 上下文）：

- **不能**联网：`fetch` / `XMLHttpRequest` / `WebSocket` / `importScripts` 都不可用（调用会报错，报错计入错误次数）。
- **不能**读写文件、不能开新的 Worker / 子线程、不能用 `indexedDB` / `caches`。
- **不能**访问页面 DOM（看不到 canvas，也改不了页面）。
- 只有 `console.log / info / warn / error` 会被转发出来（每 tick 最多 6 条）。
- 单次 onTick 超过 150 毫秒 → 立刻停用（“策略已终止”），不再调用。
- 累计报错 150 次 → 停用（之前每 tick 只报错不会打断对局）。
- 死循环、阻塞式等待（`while(true)`、巨大的循环）会被超时机制杀掉；不要用。

被判停用的坦克仍然在场上（不会消失），但不再行动，排行榜上会显示 ⚠ / ⛔ 标记。

---

## 10. 内置策略

| 名称 | 作者 | 思路 |
| --- | --- | --- |
| 猎手 | ZCode | 我的主力策略：弹道威胁评估 + 候选动作模拟躲避、相遇点预判射击、反弹炮、抢道具、熔岩撤离 |
| DeepSeek V4.1 Flash | DeepSeek | 弹道采样闪避（原意图安全就不折腾）、迭代预判射击 + 自伤检查、按性价比捡道具、熔岩/罚站自保 |
| 新兵 | ZCode | 教程级：抢道具、看见就开火，不躲子弹 |
| 疯狗 | ZCode | 贴脸冲锋，边冲边打 |
| 狙击手 | ZCode | 中远距离预判点射、残血找维修 |
| 哨兵 | ZCode | 找视野好的路口蹲守，露头就打 |
| 随机 | ZCode | 随机乱动乱开火（对照组） |

---

## 11. 常见坑

1. **`fire: true` 不等于打得中**：子弹沿车头方向飞，先用 `api.aimAt` 对准（`aligned`）再开火。
2. **`api.driveTo` 不寻路**：隔着墙会一直顶墙。远距离移动用 `api.goTo` 或 `api.findPath` 自己走。
3. **`findPath` 的三种返回**：数组（有路）/ `[]`（同格但被墙挡）/ `null`（不可达）。别只判断 truthy。
4. **熔岩会骗人**：`cellDistance` 把熔岩格算成 1000，所以“看起来很近”的路可能绕很远；要用 `zoneFloodIn` 判断“来不来得及”。
5. **罚站**：站着不动打狙击也会被烧。哪怕只是在锚点附近来回小幅移动也算“没动”——必须离开锚点 24 像素。快被罚站时先 `api.leaveSpot()`。
6. **决胜时刻的隔墙会突然消失**：`world.wallsOpen` 变 true 之后，之前记下的路径/掩体全部作废，记得重新找位置。
7. **回合切换**：`world.round` 变了要重置自己缓存的目标和路径（`onStart` 会被调用，但全局变量不会自动清零）。
8. **子弹会打到自己**：出膛 0.25 秒后就会自伤，贴墙开火和近距离开火要小心（猎手的 `selfHitRisk` 就是干这个的）。
9. **`protected` 的敌人无敌**：出生保护 1.5 秒，别对着刚复活的敌人倾泻弹药。
10. **别把状态写进模块级变量却不重置**：同一辆坦克跨回合复用同一个沙箱，`onStart` 里该清的都要清。