# 让其他 AI 写策略：发给它什么、收回什么、怎么验

目标：让别的模型（GPT、Claude、Gemini、国产模型……）各写一个策略，并且用模型自己的名字命名，放进策略库互相对战。

---

## 一、发三样东西

| 顺序 | 内容 | 说明 |
| --- | --- | --- |
| 1 | **`RULES.md` 全文**（上传文件，或整段粘贴） | 唯一权威规则：字段、api、数值、沙箱限制、示例都在里面。缺了它模型会瞎编 api |
| 2 | **下面的提示词**（原样复制） | 明确命名、输出格式、性能预算、自检要求 |
| 3 | （可选）`strategies/rookie.js` 或 `strategies/deepseek.js` | 给它当代码风格参考；不给也能写，但给了更稳 |

> 对方不能收文件时：至少粘贴 RULES.md 的第 2、3、5、6、7、11 节（上手示例、动作、观测数据、api、文件格式、常见坑）。只发第 1 节不够——那只是任务说明，没有 api 细节。

---

## 二、可直接复制的提示词

```text
你在为一个叫“像素坦克竞技场”的自动对战游戏写一个 AI 策略（坦克由代码驾驶，玩家只看结果）。

【任务】
写一个能在混乱混战里稳定拿高分的策略。输出一个完整的 JavaScript 文件，格式必须是：

TankArena.builtin({
  name: '模型名字',        // 例如 'GPT-5.2'、'Claude Opus 4.5'、'Gemini 3 Pro'
  author: '厂商名',        // 例如 'OpenAI'
  desc: '一句话描述打法风格'
}, function strategy() {
  // 可以定义若干辅助函数
  function onStart(api) { /* 开局/每回合开始时初始化，可省略 */ }
  function onTick(me, world, api) {
    // 只能读 me / world，只能通过 api 操作
    return { move: 0, turn: 0, fire: false };   // move -1..1，turn -1..1，fire 布尔
  }
  return { onStart, onTick };
});

【硬性约束】
1. 只能使用 RULES.md 第 6 节列出的 api，以及纯 JavaScript（ES2020）。禁止 require/import/fetch/Worker/localStorage/Date 之外的宿主能力；不许访问 DOM。
2. 每 tick（1/30 秒）最多执行 150 毫秒；请把每 tick 的工作量控制在“几十次简单计算 + 最多 1～2 次 api.findPath / api.simulate / api.traceBullet”这个量级。禁止全图扫描、禁止对每个敌人做多次寻路。
3. 代码必须是单文件、无外部依赖、无顶层副作用（除了 TankArena.builtin 调用）。
4. 出生后必须动起来：原地不动满 5 秒警告、满 10 秒第一次掉 1 点生命，之后每 2 秒 1 点（离开锚点 24 像素才算“动过”）。
5. 策略要同时适应：限时混战（击杀 − 阵亡，阵亡 3 秒复活）、淘汰赛（不复活，活到最后 +1）、无限积分（击杀 +1、活到最后 +1）、熔岩开/关、几十辆同场（最多 80 辆仍执行策略代码，超过 80 切简易 AI，引擎上限 300 辆）。不要写只对某一种模式有效的策略。
6. 不要作弊：只能通过 api 行动，不能改 me/world 对象，不能调用未文档化的接口。

【打法建议（可自由发挥，但要能说明理由）】
- 先学会“不送”：躲子弹 > 追人；利用 api.traceBullet / api.simulate 预判威胁。
- 中距离交战：用 api.aimAt 对准、api.traceBullet 检查弹道是否被墙挡、是否反弹后打到自己。
- 会跑圈：熔岩开启时用 api.zonePlan / api.zoneFloodIn 提前进安全区，别贴着边缘打。
- 会捡道具：顺路才捡，不为一个道具横穿地图。
- 被卡住（api.stuck）要倒车/换路，不要顶着墙开火。

【交付】
- 只输出这一个 JS 文件的内容（不要解释、不要 markdown 代码块以外的文字）。
- 在文件顶部用注释写：策略名、作者、一句话思路、你预计它怕什么。
```

---

## 三、命名约定

- `name` 用**模型对外名称**（`GPT-5.2`、`Claude Opus 4.5`、`DeepSeek V4.1 Flash`……），`author` 用厂商名。
- 存成文件时用 ASCII 短名：`strategies/gpt.js`、`strategies/claude.js`、`strategies/gemini.js`。
- 同名策略允许并存（页面会显示 `名字·2`），但建议一个模型只留一个版本。

---

## 四、收回代码后怎么验（30 秒）

### 方式 A：直接导入（不用改仓库，推荐先这样试）

1. 打开游戏页面 →「策略库」→「导入策略」。
2. 把 AI 返回的完整 `TankArena.builtin(...)` 代码粘进去，保存。
3. 策略列表出现该模型名字 → 拖进编队 → 开始对战。

### 方式 B：放进仓库（变成所有人可见的内置策略）

```bash
# 1. 存文件
strategies/gpt.js

# 2. 语法检查
node --check strategies/gpt.js

# 3. 单挑/混战评测（看场均得分、命中率、报错、超时）
node tools/simulate.js strategies/gpt.js strategies/hunter.js --matches 3 --mode survival --rounds 3 --round-time 45 --seed 7

# 4. 让网页能加载：index.html 里其他 strategies/*.js 后面加一行
#    <script src="strategies/gpt.js"></script>

# 5. 部署（如果线上也要有）
scp strategies/gpt.js index.html root@<服务器>:/opt/pixel-tank-arena/...
```

### 验收标准

- `node --check` 通过；
- `simulate.js` 跑完 **0 报错、0 超时**；
- 与 `hunter.js` 对战不是 0:3 全负（能赢一局就算及格，能打到 2:1 算好）；
- 页面上实际跑一局，画面里坦克会动、会开火、不会原地罚站。

---

## 五、常见坑（转给写策略的 AI 也有用）

1. `api.aimAt(x, y)` 返回的是 `{ turn, angleDiff }`，**不含 angle**；要角度自己 `Math.atan2(y - me.y, x - me.x)`。
2. 自己的 `me.effects` 是 `[{ type, remaining }]`，敌人的 `enemies[i].effects` 是字符串数组 —— 判断敌人有没有护盾/隐身要按字符串处理。
3. `api.simulate(action, seconds)` 只考虑墙，不考虑其他坦克和子弹；别拿它当“绝对安全”的证明。
4. 子弹会反弹 6 次（弹跳道具 8 次），近距离对着墙开火可能弹回来打自己（0.25 秒自伤保护之后）。
5. `api.goTo` 返回的 `move/turn` 直接返回即可；但被卡住时要自己处理（`api.stuck`）。
6. 不要每 tick 都 `findPath`：车辆密集时（最多 80 辆仍执行策略代码）会把 150ms 预算吃满，改成每 5～10 tick 算一次目标，中间用 `goTo` 的局部转向。
