# 像素坦克竞技场（Pixel Tank Arena）

> 零依赖 · 无需构建 · MIT License · 联机服务器需要 Node.js 22+

一个用来**比较不同 AI 写出的策略谁更强**的像素坦克对战小游戏。

- 每辆坦克都由一段 JavaScript 策略代码自动操控；也可以切到**人机对战**，自己开一辆、用鼠标和 AI 打。
- 策略在局外编辑、保存，可以随时导入新的。
- 开战前从策略库里自由挑选参赛坦克（默认上限 40 辆，可调；同一策略可以上多辆）。
- 迷宫、出生点、道具刷新全部随机；同一种子下对局完全可复现。
- 三种模式：**限时混战**（阵亡会复活，得分 = 击杀 − 阵亡）、**淘汰赛**（阵亡不复活，每击毁一辆 +1 分，活到最后额外 +3 分）和**人机对战**（规则同淘汰赛，1 号位由你操控）。
- **熔岩蔓延**可以随时开关，速度 0.5× ～ 3× 可调；原地不动太久会被罚站规则淘汰。
- 淘汰赛里熔岩收完之后进入**决胜时刻**：迷宫隔墙全部消失，全场每 5 秒掉 1 点生命，决出最后的胜者。

> 想让其他 AI 帮你写策略：把 [`RULES.md`](RULES.md) 发给它（里面第 1 节有一段可直接复制的任务说明）。

## 运行

不需要安装任何依赖，只需要一个现代浏览器。

**从 GitHub 获取**（下载或克隆本仓库后）：

```bash
cd pixel-tank-arena
node tools/server.js        # 或 npm start
```

**方法一**：直接双击打开 `index.html`（Chrome / Edge / Firefox 都可以）。

**方法二**（推荐，刷新页面时一定加载到最新代码；想联机也必须用它）：在本目录运行

```bash
node tools/server.js
```

然后浏览器访问 <http://127.0.0.1:8931/>。`server.js` 同时提供静态页面和联机 WebSocket（同一端口），默认监听 `0.0.0.0`，所以同一局域网的其他电脑可以用 `http://<这台电脑的IP>:8931/` 打开。

**方法三（Windows 桌面快捷方式）**：双击桌面上的「像素坦克竞技场」图标即可 —— 它会先检查 8931 端口，没在服务就用隐藏窗口启动 `tools/server.js`，再打开默认浏览器。快捷方式实际调用的是 `tools/play.vbs`，也可以手动运行：

```bat
wscript tools\play.vbs            &REM 默认 8931 端口
wscript tools\play.vbs 9000       &REM 换端口
wscript tools\play.vbs /nobrowser &REM 只起服务、不开浏览器
```

> 只打单机（AI 对战 / 人机对战）时用 `node tools/serve.js` 也行，但不带联机功能。

## 联机对战

大厅点 **🌐 联机对战** → 填昵称（会记住）→ 连接（默认连当前页面所在的主机，也可以手填 `ws://IP:端口` 或 `IP:端口`）→ **创建房间**（房主在大厅里先选好地图/模式/辆数/熔岩，即“房间设置”）或输入 4 位房间码 **加入** → 其他玩家点 **准备** → 房主点 **开始**（有人没准备时按钮是灰的，并提示还差谁）。大厅里的房间列表每 3 秒自动刷新。

- 服务器权威模拟（30 tick/s），所有玩家只上传“鼠标目标点 + 左键”，每 15Hz 回传快照，客户端插值渲染。
- 玩家人数不足设置里的辆数时，空位由内置策略 AI 补齐；有人掉线，AI 立刻接管它的坦克（战报里会提示）。
- 人机/联机都支持鼠标转向、左键连发、空格标记自己、右下角小地图、自己坦克的呼吸高亮圈；联机时暂停和倍速由服务器统一控制（按钮会提示不能单独调）。
- 结算后房主可以点“再来一局”，其他人点“返回房间”等下一局。
- 局域网连不上时：Windows 防火墙放行 8931（管理员命令行）：

```bat
netsh advfirewall firewall add rule name="PixelTankArena" dir=in action=allow protocol=TCP localport=8931
```

- 走公网：在路由器上把 TCP 8931 转发到这台电脑，再用 `http://公网IP:8931/` 访问（或用内网穿透工具）。
- 服务器状态：浏览器打开 `http://IP:8931/api/status` 可看到版本、在线人数、房间数；`/api/rooms` 列出公开房间。配置在 `tools/server.config.json`。

## 怎么玩

1. **编队**：中间是“参赛编队”，每一格用下拉框选一个坦克策略（内置策略或“我的策略”，也可以选“🎲 随机策略”）。用左侧的“坦克数量”滑块调整辆数（2 ～ 上限，默认上限 40，可在大厅里改），同一策略可以重复上场；“🎲 随机填充”和“清空”是两个快捷按钮。
2. **对战设置**：地图大小（小 / 中 / 大）、模式（限时混战 / 淘汰赛 / 人机对战）、时长或回合数、是否刷新道具、是否开启熔岩蔓延、熔岩速度（0.5× ～ 3×）、地图种子（留空 = 每局随机）。
3. **开始对战**：所有坦克由各自的策略操控，自动进行。右侧是实时排行榜和战报。
4. **人机对战**：切到“🖱 人机对战”后，你的坦克固定是 1 号位（橙色）。鼠标指向哪里，坦克就朝哪个方向转、向前开；左键（按住连发）开炮；空格闪一下位置；P 暂停。找不到自己的车时看三样东西：车身上的呼吸高亮圈和“你”标签、右下角小地图里的亮点、以及空格触发的扩散波纹（开局和每回合开始会自动提示一次）。页面不会因为空格/方向键滚动，拖拽也不会选中文字。阵亡后可以继续观战，结算里会显示你的名次和得分。
5. **观战工具**：点击排行榜里的坦克可以选中它，查看它的状态（生命、冷却、效果、最近动作）；勾选“显示策略调试”能看到策略自己画的调试图形。支持 0.5 ～ 4 倍速和暂停。

## 策略库

大厅右侧是“策略库”，自带 7 个内置策略：

| 坦克 | 作者 | 说明 |
|---|---|---|
| 猎手 | ZCode | 本项目的“参赛作品”：弹道采样躲弹、相遇点预判、反弹炮、道具取舍、熔岩撤离、罚站自保 |
| DeepSeek V4.1 Flash | DeepSeek | 弹道预测闪避 + 迭代预判射击 + 熔岩/罚站自保 + 性价比捡道具的稳健打法 |
| 疯狗 | ZCode 示例 | 追最近的敌人贴脸打 |
| 哨兵 | ZCode 示例 | 选一个视野好的位置蹲守巡逻 |
| 狙击手 | ZCode 示例 | 保持距离、预判点射 |
| 新兵 | ZCode 示例 | 最简单的可用示例 |
| 随机 | ZCode 示例 | 对照组 |

策略库上方按钮的作用：

- **＋ 新建**：打开编辑器，填写名字、作者，粘贴策略代码，点“检查”做语法检查，然后保存。
- **📥 导入**：选择一个 `.js` 策略文件，或“导出全部”生成的 `.json` 包。
- **📦 导出全部**：把所有自定义策略打包成一个 JSON 文件，方便备份或在别的电脑上导入。

每个自定义策略卡片上还有“编队 / 编辑 / 复制 / 导出 / 删除”按钮。自定义策略保存在浏览器的本地存储里，下次打开仍然在。页面上方的“⚡ 快速演示”会用默认的 6 辆坦克直接开战，“📖 规则与 API”可以随时查看规则和接口速查表。

策略代码的写法、全部规则和 `api` 说明见 [`RULES.md`](RULES.md)。最简形式：

```js
// @name: 我的坦克
// @author: 某个 AI

function onTick(me, world, api) {
  return { move: 1, turn: 0, fire: true };
}
```

## 本地批量评测

想比较几个策略谁更强，不必一局一局在界面里看，可以用命令行模拟器（需要 Node.js 18 以上）。在 `pixel-tank-arena` 目录下：

```bash
# 两个策略各 1 辆，限时混战 10 局
node tools/simulate.js mine.js strategies/hunter.js --matches 10

# 每个策略 3 辆，淘汰赛 10 回合、每回合 60 秒，大图
node tools/simulate.js mine.js*3 strategies/hunter.js*3 --mode survival --rounds 10 --round-time 60 --map large

# 关闭熔岩蔓延 / 关闭道具 / 指定起始种子 / 打印每局明细
node tools/simulate.js mine.js strategies/hunter.js --no-lava
node tools/simulate.js mine.js strategies/hunter.js --no-items
node tools/simulate.js mine.js strategies/hunter.js --seed 1000
node tools/simulate.js mine.js strategies/hunter.js --all
```

输出每个策略的场均得分、击杀、阵亡、熔岩/罚站/决胜淘汰数、回合胜、第一名率、命中率、道具数、报错和超时次数、平均思考时间。参数里也可以直接给一个目录，例如 `node tools/simulate.js strategies` 会跑该目录下全部策略。

修改引擎或文档之后可以运行自检：

```bash
node tools/test-engine.js   # 地图、物理、熔岩、罚站、决胜时刻、沙箱地图一致性
node tools/test-docs.js     # RULES.md 里的数字/字段/api 与代码一致，示例策略能编译能跑
node tools/test-net.js      # 联机服务器：建房/准备/开局/快照同步/掉线接管/路径穿越防护
```

## 目录结构

```
pixel-tank-arena/
├── index.html            页面
├── icon.ico              桌面快捷方式图标
├── RULES.md              给 AI 看的完整规则（策略接口、对局规则、api 参考）
├── css/style.css
├── js/
│   ├── engine.js         对局引擎（地图生成、物理、子弹、道具、熔岩、计分）
│   ├── runtime.js        给策略用的 api（寻路、射线、弹道、模拟、驾驶）
│   ├── brains.js         策略沙箱：每个策略一个 Web Worker，带超时与错误保护
│   ├── render.js         像素渲染
│   ├── sprites.js        像素坦克 / 子弹 / 道具图标
│   └── app.js            界面逻辑（大厅、编队、策略库、编辑器、对战页）
├── strategies/           内置策略
└── tools/
    ├── simulate.js       命令行批量模拟器
    ├── test-engine.js    引擎自检
    ├── test-docs.js      RULES.md 与代码的一致性自检
    ├── test-net.js       联机服务器自检（两个 WebSocket 客户端跑完整流程）
    ├── server.js         联机服务器（静态页面 + WebSocket，零依赖）
    ├── server.config.json  联机服务器配置（端口/监听地址/人数上限）
    ├── net/
    │   ├── ws.js         手写 WebSocket 服务端（RFC6455 最小实现）
    │   └── bots.js       AI 补位 / 掉线接管用的策略沙箱
    ├── play.vbs          Windows 快捷方式启动器（起 server.js + 开浏览器）
    └── serve.js          零依赖本地静态服务器（仅单机时可用）
```

## 开发与自检

改完引擎、文档或联机代码，跑一遍：

```bash
npm test        # = test-engine.js + test-docs.js + test-net.js
```

仓库自带 GitHub Actions（`.github/workflows/ci.yml`），每次 push 会自动跑同一套自检。

## 开源协议

[MIT License](LICENSE)。内置策略（`strategies/`）与文档同样以 MIT 协议提供，欢迎拿去改、拿去比。
