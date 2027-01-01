# 像素坦克竞技场（Pixel Tank Arena）

[![CI](https://github.com/n44897162-eng/pixel-tank-arena/actions/workflows/ci.yml/badge.svg)](https://github.com/n44897162-eng/pixel-tank-arena/actions/workflows/ci.yml)

**许可证：MIT · 运行时依赖：0 · 服务器与工具链：Node.js ≥ 22**

**Pixel Tank Arena** 是一个在浏览器里运行的像素坦克对战游戏。每辆坦克由一段 JavaScript 策略自动操控，也可以由玩家用鼠标直接驾驶；支持 AI 对战、人机对战和局域网联机。项目不依赖任何第三方库，也不需要构建步骤。

A zero-dependency pixel tank battle game for the browser. Tanks are driven by JavaScript strategies, by a human with mouse controls, or by players over the LAN through a built-in WebSocket server.

![大厅](docs/screenshot-lobby.png)
![对战](docs/screenshot-battle.png)

---

## 目录

- [特性](#特性)
- [游戏模式](#游戏模式)
- [快速开始](#快速开始)
- [操作说明](#操作说明)
- [联机对战](#联机对战)
- [编写策略](#编写策略)
- [命令行工具](#命令行工具)
- [项目结构](#项目结构)
- [常见问题](#常见问题)
- [贡献](#贡献)
- [许可证](#许可证)

## 特性

| 模块 | 说明 |
|---|---|
| 对局引擎 | 30 tick/s 固定步长；迷宫随机生成、车体碰撞、子弹（普通/重炮/追踪/激光）、11 种道具、熔岩蔓延、罚站规则、决胜时刻 |
| 三种模式 | 限时混战（阵亡复活）、淘汰赛（回合制续局 + 决胜时刻）、人机对战（1 号位由玩家操控）；联机房间内还可选无限积分（熔岩收完同样进入决胜时刻） |
| 联机对战 | 服务器权威模拟，房间码加入、准备/开始、15Hz 快照 + 客户端预测与插值、断线 AI 接管与自动重连、观战；房间内可切换模式（限时混战/淘汰赛/无限积分）并改坦克数/地图/熔岩速度/时长等设置、设分数上限、内置聊天与快捷语；WebSocket 服务端为手写实现 |
| 操作手感 | 鼠标驾驶采用平滑油门：方向越准越快、近目标自动减速、背后目标先倒车拉开；联机时 30Hz 上报输入（与服务器 tick 一致），手机摇杆推得越轻开得越慢 |
| 随机填充组 | 参赛编队下方可勾选参与随机填充的策略（内置 + 自定义）；🎲 随机填充只从勾选的策略里挑，选择随设置保存，支持全选/全不选 |
| 策略沙箱 | 1–80 辆每辆坦克独立 Web Worker（超时、异常隔离、报错统计、网络/存储禁用与 CSP 限制），超过 80 辆改用简易 AI；策略只通过只读视图与 `api` 操作坦克 |
| 坦克名字 | 局内在坦克上方显示名字（超长自动截断），大厅「显示坦克名字」开关控制；大场面只显示选中坦克与自己 |
| 人机辅助 | 鼠标转向与开火、自身高亮圈与“你”标签、空格定位脉冲、右下角小地图 |
| 手机端 | 触屏摇杆 + 开火键、排行榜/战报/监视器抽屉、横屏提示（可继续竖屏）、全屏与横屏锁定；桌面端布局与操作不受影响 |
| 工具链 | 命令行批量评测、引擎自检、文档一致性自检、联机端到端自检、GitHub Actions |

## 游戏模式

| 模式 | 规则 | 计分 |
|---|---|---|
| 限时混战 | 阵亡后复活，倒计时结束时排名 | 击杀 − 阵亡 |
| 淘汰赛 | 阵亡不复活，每回合决出幸存者，打满设定回合后按总分排名 | 击杀 + 1 × 回合胜 |
| 人机对战 | 规则同淘汰赛，玩家占据 1 号位 | 同淘汰赛 |
| 无限积分 | 联机房间可选：阵亡不复活，一局只剩 1 人（或 0 人）并持续 5 秒才结束，随后自动开下一局；可设分数上限（0 = 一直玩）；熔岩收完同样进入决胜时刻 | 击杀 + 1，活到最后再 + 1 |
| 联机对战 | 服务器统一推进，玩家与 AI 补位混战 | 由房主在房间内选择限时混战 / 淘汰赛 / 无限积分 |

完整规则、数值表与策略接口见 [`RULES.md`](RULES.md)。

### 坦克数量与性能

大厅的“坦克数量”滑块最多可放到 300 辆（引擎的单场模拟上限）；旁边的“上限”输入框可以填任意值（例如 1000000），超出 300 的部分不会上场，界面会给出提示。选择 100 / 200 / 300 辆等大场面时，为保证帧率，超过 80 辆后 AI 会自动切换为内置的“大场面简易行为”（不再执行策略代码，HUD 会显示 🐝 简易 AI）；80 辆以内仍由策略代码操控。

## 快速开始

环境要求：

- 浏览器：Chrome / Edge / Firefox 等现代浏览器
- Node.js ≥ 22（仅在运行联机服务器与命令行工具时需要）

### 方式一：直接打开（单人模式）

双击 `index.html` 即可游玩。此方式不支持联机。

### 方式二：本地服务器（推荐）

```bash
git clone https://github.com/n44897162-eng/pixel-tank-arena.git
cd pixel-tank-arena
node tools/server.js      # 或 npm start
```

浏览器访问 <http://127.0.0.1:8931/>。该服务器同时提供静态页面与联机 WebSocket，默认监听 `0.0.0.0`。

### 方式三：Windows 一键启动

双击 `tools/play.vbs`（或为其创建桌面快捷方式）：脚本会检查端口、在后台启动服务器并打开默认浏览器。

```bat
wscript tools\play.vbs              :: 默认 8931 端口
wscript tools\play.vbs 9000         :: 指定端口
wscript tools\play.vbs /nobrowser   :: 只启动服务
```

## 操作说明

单人观战时点击排行榜中的坦克可查看其状态；勾选“显示策略调试”可查看策略绘制的调试图形。支持 0.5×–4× 倍速与暂停。

人机对战与联机对战使用同一套鼠标操作：

| 操作 | 效果 |
|---|---|
| 鼠标移动 | 坦克朝光标方向转向并前进 |
| 鼠标左键 | 开火（按住连发） |
| 空格 | 触发定位脉冲，并自动居中视野 |
| P | 暂停（仅单人模式） |

找不到自己的坦克时，可通过以下任一方式定位：车身上的呼吸高亮圈与“你”标签、右下角小地图中的亮点、空格触发的扩散波纹（开局及每回合开始时自动提示一次）。

手机上（人机对战与联机对战）改用触屏操作：

| 操作 | 效果 |
|---|---|
| 左下摇杆 | 推的方向即行驶方向，推得越轻开得越慢；松手停车 |
| 右下「开火」 | 按住连发 |
| 📍 | 定位脉冲（同空格） |
| ☰ 面板 | 打开/收起排行榜、战报、策略监视器 |
| 竖屏提示 | 提示把手机横过来；点「仍要竖屏玩」可继续竖屏操作 |

## 联机对战

1. 一台电脑运行 `node tools/server.js` 作为服务器（同时可作为玩家）。
2. 所有玩家用浏览器访问 `http://<服务器IP>:8931/`。
3. 大厅点击「🌐 联机对战」，填写昵称并连接；创建房间或输入 4 位房间码加入。
4. 房主建房后点击「复制邀请链接」，把链接发给朋友；对方打开链接会自动连接并加入该房间。
5. 其他玩家点击「准备」，房主点击「开始」。人数不足时由内置 AI 补齐，掉线玩家由 AI 接管。房主可在房间里勾选补位 AI 使用哪些策略（不勾选 = 全部随机）；开局前还能直接改坦克数、地图、熔岩速度、时长/回合等设置。
6. 房间内可以直接聊天，也有快捷语；对局中发言会以弹幕提示，不打断操作。
7. 房间满员或已经开打时，可以点「👀 观战」进来旁观（不占坦克，邀请链接遇到这种情况会自动转观战）；对局中网络断开会自动重连并回到原来的坦克。

### 邀请链接

房间内点「复制邀请链接」得到形如 `http://<服务器地址>:8931/?room=ABCD` 的链接。对方在浏览器打开后会自动连接、自动加入该房间；若房间已解散，则回到大厅并提示“房间不存在”。

### 局域网

同一局域网内的电脑直接使用服务器局域网 IP 访问即可，例如 `http://192.168.1.10:8931/`。

若无法连接，请检查：

- 是否在同一网段（部分路由器/访客网络启用了客户端隔离）
- 服务器电脑的 Windows 防火墙是否放行 TCP 8931（管理员命令行）：

```bat
netsh advfirewall firewall add rule name="PixelTankArena" dir=in action=allow protocol=TCP localport=8931
```

### 公网

**方式一：路由器端口转发** —— 在路由器上将 TCP 8931 转发到服务器电脑，其他玩家访问 `http://<公网IP>:8931/`。也可使用内网穿透工具暴露该端口。

**方式二：Linux 服务器（推荐长期使用）** —— 一台有公网 IP 的服务器即可承载全部玩家：

```bash
# 1) Node.js ≥ 22（已有可跳过；x64 用 npmmirror 镜像加速）
cd /tmp
curl -fsSLO https://npmmirror.com/mirrors/node/v22.14.0/node-v22.14.0-linux-x64.tar.xz
tar -xJf node-v22.14.0-linux-x64.tar.xz -C /usr/local --strip-components=1

# 2) 把项目放到 /opt/pixel-tank-arena（在开发机上执行）
rsync -av --delete ./ user@<服务器IP>:/opt/pixel-tank-arena/

# 3) systemd 守护（开机自启、崩溃自动重启）
sudo tee /etc/systemd/system/pixel-tank-arena.service >/dev/null <<'EOF'
[Unit]
Description=Pixel Tank Arena server
After=network.target
[Service]
WorkingDirectory=/opt/pixel-tank-arena
ExecStart=/usr/local/bin/node tools/server.js 8931
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now pixel-tank-arena

# 4) 放行端口（云厂商安全组同时放行 TCP 8931）
sudo ufw allow 8931/tcp
# CentOS/Rocky: sudo firewall-cmd --add-port=8931/tcp --permanent && sudo firewall-cmd --reload

# 5) 验证
curl -s http://127.0.0.1:8931/api/status
```

部署后，所有人访问 `http://<公网IP>:8931/`，房主建房后把邀请链接发出去即可。

### 服务器配置与状态

- 配置文件：`tools/server.config.json`（端口、监听地址、服务器名称、房间/人数上限）
- 命令行覆盖：`node tools/server.js [端口] [监听地址]`
- 状态接口：`GET /api/status`（版本、在线人数、房间数）、`GET /api/rooms`（公开房间列表）

## 编写策略

策略是一段 JavaScript，通过 `onTick(me, world, api)` 返回动作 `{ move, turn, fire }`。最简示例：

```js
// @name: 我的坦克
// @author: 某个 AI

function onTick(me, world, api) {
  return { move: 1, turn: 0, fire: true };
}
```

完整接口、字段说明、寻路/射线/弹道模拟等 `api` 参考，以及全部规则数值，见 [`RULES.md`](RULES.md)。该文档按“可直接交给 AI 生成策略”的格式编写，第 1 节包含可复制的任务说明。

自定义策略在页面「策略库」中新建或导入，保存在浏览器本地存储中。

想**让其他 AI（GPT / Claude / Gemini……）替你写策略**：把 `RULES.md` 全文 + [`docs/AI-STRATEGY-BRIEF.md`](docs/AI-STRATEGY-BRIEF.md) 里的提示词发给它即可；该文档还包含命名约定（用模型名作 `name`）、导入步骤和验收标准。

## 命令行工具

```bash
# 批量评测：两个策略各 1 辆，限时混战 10 局
node tools/simulate.js strategies/hunter.js strategies/sniper.js --matches 10

# 淘汰赛、大图、每回合 60 秒
node tools/simulate.js strategies/hunter.js*2 strategies/sentry.js*2 \
  --mode survival --rounds 10 --round-time 60 --map large

# 自检
npm test
```

`npm test` 依次运行：

| 脚本 | 内容 |
|---|---|
| `tools/test-syntax.js` | 全量 `.js` 语法检查（`node --check`）、`index.html` 本地资源接线与加载顺序校验、冲突标记扫描 |
| `tools/test-engine.js` | 地图、物理、熔岩、罚站、决胜时刻、沙箱地图一致性 |
| `tools/test-docs.js` | `RULES.md` 中的数值/字段/`api` 与代码一致，示例策略可编译可运行 |
| `tools/test-net.js` | 联机服务器：建房、准备、开局、聊天与限流、快照同步、断线接管、观战、断线重连、同账号双连接踢旧连接与房主补位、空闲房回收与重进、路径穿越防护（60 项） |

## 项目结构

```
pixel-tank-arena/
├── index.html              页面入口
├── css/style.css
├── js/
│   ├── engine.js           对局引擎（地图、物理、子弹、道具、熔岩、计分）
│   ├── runtime.js          策略可用 api（寻路、射线、弹道、模拟、驾驶）
│   ├── brains.js           策略沙箱（Web Worker + 超时/异常保护）
│   ├── builtin-collector.js 内置策略注册收集器
│   ├── render.js           像素渲染
│   ├── sprites.js          像素素材
│   ├── app-storage.js      共享命名空间、全局实例、工具函数与 localStorage 持久化
│   ├── app-lobby.js        大厅设置、参赛编队与随机填充组、策略库与导入导出
│   ├── app-editor.js       策略编辑器、弹窗无障碍、API 速查、规则说明与道具图鉴
│   ├── app-battle.js       对战循环、人机输入、战报/排行/监视器 HUD、结算与渲染循环
│   ├── app.js              主协调器（统一引导各界面模块启动）
│   ├── net.js              联机客户端（房间、快照镜像、输入上报）
│   └── mobile.js           手机端适配（触屏摇杆、抽屉面板、横屏锁定）
├── strategies/             内置策略（13 个）
├── tools/
│   ├── simulate.js         命令行批量模拟器
│   ├── test-syntax.js      静态语法、资源接线与冲突标记自检
│   ├── test-engine.js      引擎自检
│   ├── test-docs.js        文档一致性自检
│   ├── test-net.js         联机自检
│   ├── server.js           联机服务器（静态页面 + WebSocket）
│   ├── server.config.json  服务器配置
│   ├── net/ws.js           手写 WebSocket 服务端
│   ├── net/bots.js         AI 补位 / 掉线接管
│   ├── play.vbs            Windows 启动器
│   └── serve.js            纯静态服务器（仅单人模式）
├── docs/                   截图
├── RULES.md                完整规则与策略接口
├── README.md
├── LICENSE
└── package.json
```

## 常见问题

**端口 8931 被占用？**
`node tools/server.js 9000` 换端口，或用 `tools/play.vbs 9000`。

**局域网内其他电脑打不开？**
确认使用服务器局域网 IP、同一网段、防火墙放行 TCP 8931；服务器需监听 `0.0.0.0`（默认）。

**联机时能暂停或调倍速吗？**
不能。联机对局由服务器以 30Hz 统一推进，暂停与倍速仅单人模式可用。

**熔岩在回合结束前没有收完？**
熔岩节奏取决于回合时长与熔岩速度。低倍速（0.5×）搭配短回合时可能收不完，属于预期行为；决胜时刻在淘汰赛/无限积分熔岩收完后触发（限时混战不拆墙）。

**策略报错或超时怎么办？**
对战中选中坦克，检视面板会显示报错/超时次数；策略本身的问题可在编辑器的「检查」中排查。单个策略异常不会影响其他坦克。

**单机开 61–80 辆时页面卡住？**
1–80 辆的策略都在各自的 Web Worker 中执行（带 150ms 超时与连续超时停用），超过 80 辆切换为简易 AI（不执行策略代码）。只有浏览器不支持 Worker 或 Worker 创建失败时才会降级到主线程直接执行，此时没有超时保护，自定义策略不要写无退出的循环。命令行模拟器/服务端机器人的 Node `vm` 沙箱不是操作系统级安全边界，不要运行来源不可信的策略文件（详见 `RULES.md` 第 9 节）。

**支持手机吗？**
支持。手机浏览器打开后会自动切换为触屏布局：大厅单列、策略库可折叠，对战页使用左手摇杆 + 右手开火，排行榜/战报/策略监视器收进「☰ 面板」抽屉。竖屏时会提示横屏（部分浏览器不支持自动锁定方向，可点「仍要竖屏玩」继续）。手机与电脑可以进入同一房间一起玩。

## 贡献

欢迎提交 Issue 与 Pull Request。提交前请确保 `npm test` 全部通过；新增或修改规则时，请同步更新 `RULES.md`（`tools/test-docs.js` 会校验文档与代码的一致性）。详见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## 许可证

[MIT License](LICENSE)