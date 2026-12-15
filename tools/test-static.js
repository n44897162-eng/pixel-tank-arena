#!/usr/bin/env node
/* 静态自检：CI 目前只跑引擎/文档/联机三套 Node 测试，浏览器侧文件
 * （app.js / render.js / mobile.js）语法错了也不会被发现。这里补上不需要
 * 浏览器、也不需要任何依赖的检查：
 *
 *   1. 所有 JS 文件通过 node --check（含 strategies/ 与 tools/）
 *   2. index.html 的 id 唯一
 *   3. index.html 的本地 src/href 都存在
 *   4. app.js / mobile.js / net.js 里静态引用的 DOM id 都存在于 index.html
 *
 * 动态创建的 id 放在 DYNAMIC_IDS 里；新增此类节点时同步登记，避免误报。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INDEX = path.join(ROOT, 'index.html');
const DYNAMIC_IDS = new Set(['toastHost', 'btnCollapseLib']);
let checks = 0;
let failures = 0;

function ok(name, cond, extra) {
  checks++;
  if (cond) return;
  failures++;
  console.log('  ✗ ' + name + (extra ? '（' + extra + '）' : ''));
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
}

console.log('[1] JS 语法（js/ · strategies/ · tools/）');
const jsFiles = [];
for (const dir of ['js', 'strategies', 'tools']) walk(path.join(ROOT, dir), jsFiles);
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    ok(path.relative(ROOT, file), true);
  } catch (error) {
    ok(path.relative(ROOT, file), false, String(error.stderr || error.message).split('\n')[0]);
  }
}
console.log('  ' + jsFiles.length + ' 个文件');

console.log('[2] index.html 的 id 唯一');
const html = fs.readFileSync(INDEX, 'utf8');
const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const seen = new Set();
const duplicates = new Set();
for (const id of ids) {
  if (seen.has(id)) duplicates.add(id);
  seen.add(id);
}
ok('id 数量 ' + ids.length, true);
ok('无重复 id', duplicates.size === 0, [...duplicates].join(', '));

console.log('[3] index.html 本地资源引用存在');
const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
  .map((m) => m[1])
  .filter((ref) => !/^(?:https?:|data:|#|mailto:)/.test(ref));
for (const ref of refs) {
  const clean = ref.split(/[?#]/)[0];
  ok(ref, fs.existsSync(path.resolve(ROOT, clean)));
}
console.log('  ' + refs.length + ' 个本地引用');

console.log('[4] 脚本引用的 DOM id 存在');
const idSet = new Set(ids);
for (const rel of ['js/app.js', 'js/mobile.js', 'js/net.js']) {
  const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const refsInFile = new Set();
  for (const m of source.matchAll(/\$\('([^']+)'\)/g)) refsInFile.add(m[1]);
  for (const m of source.matchAll(/getElementById\('([^']+)'\)/g)) refsInFile.add(m[1]);
  for (const id of refsInFile) {
    if (DYNAMIC_IDS.has(id)) continue;
    ok(rel + ' → #' + id, idSet.has(id));
  }
  console.log('  ' + rel + ' 静态引用 ' + refsInFile.size + ' 个 id');
}

if (failures) {
  console.log('\n静态自检：' + (checks - failures) + ' / ' + checks + ' 项通过，' + failures + ' 项失败');
  process.exit(1);
}
console.log('\n静态自检：' + checks + ' 项全部通过 ✓');