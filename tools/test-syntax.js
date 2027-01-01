#!/usr/bin/env node
/**
 * test-syntax.js —— 静态语法、资源接线与冲突标记自检（零依赖）
 *
 * 检查内容：
 *   1. 递归扫描 js/、strategies/、tools/ 下所有 .js 文件并执行 `node --check` 语法校验
 *   2. 解析 index.html 中所有本地 <script src> 与 <link href>，确认文件存在于磁盘、无重复引入、无越界路径
 *   3. 确认应用模块加载顺序正确（app-storage → app-lobby → app-editor → app-battle → app → net/mobile）
 *   4. 确认 strategies/*.js 全部已接入 index.html
 *   5. 扫描仓库文本文件，确保无残留的 Git 合并冲突标记（<<<<<<< / ======= / >>>>>>>）
 *
 * 用法：node tools/test-syntax.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

function check(ok, msg) {
  if (ok) {
    passed++;
  } else {
    failed++;
    console.log('  ✗ ' + msg);
  }
}

function walkFiles(dir, extSet, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, extSet, out);
    } else if (!extSet || extSet.has(path.extname(ent.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

function isLocalRef(ref) {
  if (!ref) return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  if (/^(https?:|data:|blob:|mailto:|javascript:|\/\/)/i.test(trimmed)) return false;
  return true;
}

// ---------------------------------------------------------------- 1. JS 语法检查
console.log('[1] JS 语法检查（node --check）');
const jsDirs = ['js', 'strategies', 'tools'];
const jsFiles = [];
for (const d of jsDirs) walkFiles(path.join(ROOT, d), new Set(['.js']), jsFiles);
check(jsFiles.length > 0, '未找到任何 .js 文件');

let syntaxOk = 0;
for (const file of jsFiles) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status === 0) {
    syntaxOk++;
    passed++;
  } else {
    failed++;
    const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(0, 4).join(' | ');
    console.log(`  ✗ 语法错误 ${rel(file)}：${detail || 'exit ' + res.status}`);
  }
}
console.log(`  已检查 ${jsFiles.length} 个 .js 文件，通过 ${syntaxOk} 个`);

// ---------------------------------------------------------------- 2. index.html 资源接线检查
console.log('[2] index.html 本地资源接线检查');
const indexPath = path.join(ROOT, 'index.html');
const html = fs.readFileSync(indexPath, 'utf8');
// 去掉 HTML 注释，避免注释里的示例标签干扰检查
const htmlNoComments = html.replace(/<!--[\s\S]*?-->/g, '');

const scriptSrcs = [];
for (const m of htmlNoComments.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
  scriptSrcs.push(m[1]);
}
const linkHrefs = [];
for (const m of htmlNoComments.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
  linkHrefs.push(m[1]);
}

check(scriptSrcs.length > 0, 'index.html 中未找到任何 <script src>');
check(linkHrefs.length > 0, 'index.html 中未找到任何 <link href>');

const seenScripts = new Set();
const localAssets = [];
for (const src of scriptSrcs) {
  if (!isLocalRef(src)) continue;
  const clean = src.split(/[?#]/)[0];
  check(!seenScripts.has(clean), `index.html 重复引入脚本：${clean}`);
  seenScripts.add(clean);
  localAssets.push({ kind: 'script', ref: clean });
}
for (const href of linkHrefs) {
  if (!isLocalRef(href)) continue;
  const clean = href.split(/[?#]/)[0];
  localAssets.push({ kind: 'link', ref: clean });
}

for (const asset of localAssets) {
  const full = path.resolve(ROOT, asset.ref);
  const insideRoot = full === ROOT || full.startsWith(ROOT + path.sep);
  check(insideRoot, `index.html 中的 ${asset.kind} 路径越出仓库根目录：${asset.ref}`);
  check(insideRoot && fs.existsSync(full) && fs.statSync(full).isFile(),
    `index.html 引用的 ${asset.kind} 文件不存在：${asset.ref}`);
}

// 模块加载顺序校验
const expectedOrder = [
  'js/engine.js',
  'js/runtime.js',
  'js/sprites.js',
  'js/render.js',
  'js/brains.js',
  'js/builtin-collector.js',
  'js/app-storage.js',
  'js/app-lobby.js',
  'js/app-editor.js',
  'js/app-battle.js',
  'js/app.js',
  'js/net.js',
  'js/mobile.js',
];
let prevIdx = -1;
for (const item of expectedOrder) {
  const idx = scriptSrcs.indexOf(item);
  check(idx >= 0, `index.html 缺少核心脚本：${item}`);
  if (idx >= 0) {
    check(idx > prevIdx, `index.html 脚本顺序错误：${item} 应位于前序依赖之后`);
    prevIdx = idx;
  }
}

// 确认 strategies/ 下所有内置策略均已接入 index.html（且位于 app-storage.js 之前）
const appStorageIdx = scriptSrcs.indexOf('js/app-storage.js');
const strategyFiles = walkFiles(path.join(ROOT, 'strategies'), new Set(['.js']));
for (const sf of strategyFiles) {
  const r = rel(sf);
  const idx = scriptSrcs.indexOf(r);
  check(idx >= 0, `内置策略未在 index.html 中引入：${r}`);
  if (idx >= 0 && appStorageIdx >= 0) {
    check(idx < appStorageIdx, `内置策略 ${r} 应在 js/app-storage.js 之前加载`);
  }
}
console.log(`  已校验 ${localAssets.length} 个本地资源引用（${scriptSrcs.length} 个脚本，${linkHrefs.length} 个链接）`);

// ---------------------------------------------------------------- 3. 合并冲突标记检查
console.log('[3] 合并冲突标记检查');
const textExts = new Set(['.js', '.html', '.css', '.json', '.md', '.yml', '.yaml', '.txt']);
const scanFiles = [];
for (const rootEntry of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (rootEntry.name === '.git' || rootEntry.name === 'node_modules') continue;
  const full = path.join(ROOT, rootEntry.name);
  if (rootEntry.isDirectory()) {
    walkFiles(full, textExts, scanFiles);
  } else if (textExts.has(path.extname(rootEntry.name).toLowerCase())) {
    scanFiles.push(full);
  }
}

let conflictFiles = 0;
for (const file of scanFiles) {
  const content = fs.readFileSync(file, 'utf8');
  const isMd = path.extname(file).toLowerCase() === '.md';
  const lines = content.split(/\r?\n/);
  let hitLine = 0;
  let hasStart = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^<{7}(\s|$)/.test(line) || /^>{7}(\s|$)/.test(line)) {
      hitLine = i + 1;
      hasStart = true;
      break;
    }
    if (!isMd && /^={7}$/.test(line)) {
      hitLine = i + 1;
      break;
    }
  }
  if (hitLine > 0 || hasStart) {
    conflictFiles++;
    check(false, `检测到疑似合并冲突标记：${rel(file)}:${hitLine}`);
  } else {
    passed++;
  }
}
console.log(`  已扫描 ${scanFiles.length} 个文本文件，冲突文件 ${conflictFiles} 个`);

// ---------------------------------------------------------------- 结果
console.log(failed === 0
  ? `\n语法与资源接线自检：${passed} 项通过，0 项失败 ✓`
  : `\n语法与资源接线自检：${passed} 项通过，${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
