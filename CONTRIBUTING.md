# 贡献指南

感谢参与改进 Pixel Tank Arena。以下约定用于保持代码与文档的一致性。

## 开发环境

- 浏览器：Chrome / Edge / Firefox 最新版
- Node.js ≥ 22（联机服务器、命令行工具与测试）
- 无需安装依赖，也不需要构建步骤

## 提交前检查

```bash
npm test
```

该命令会依次运行引擎自检、文档一致性自检与联机端到端自检，全部通过后再提交。

## 代码约定

- 引擎逻辑放在 `js/engine.js`，策略可用的 `api` 放在 `js/runtime.js`，两者都保持纯函数式、可被 Node 直接 `require`。
- 渲染层（`js/render.js`）不修改对局状态；只读取 `state`。
- 策略不得直接访问 DOM、网络或计时器；只能使用 `me`、`world` 与 `api`。
- 新增规则或数值时，同步更新 `RULES.md`；`tools/test-docs.js` 会校验文档中的数字、字段与 `api` 是否与代码一致。

## 新增内置策略

1. 在 `strategies/` 下新增 `.js` 文件，使用 `TankArena.builtin({ name, author, desc }, function strategy() { ... })` 包装。
2. 在 `index.html` 的脚本列表中引入该文件（位于 `js/app.js` 之前）。
3. 在 `RULES.md` 第 10 节的策略表中补充一行。
4. 运行 `node tools/simulate.js strategies/你的策略.js strategies/hunter.js --matches 10` 做基本平衡性检查。

## 报告问题

请附上：

- 浏览器与操作系统版本
- 复现步骤（联机问题请说明是房主还是加入方、人数）
- 控制台报错信息（F12 → Console）
- 如涉及策略，请附策略代码或导出文件

## 提交 PR

- 一个 PR 只做一件事，说明“改了什么、为什么改”。
- 涉及界面改动的 PR 请附截图。
- 未通过 CI 的 PR 不会被合并。