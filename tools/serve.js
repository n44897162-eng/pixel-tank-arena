/**
 * serve.js —— 零依赖本地静态服务器（带 no-store 缓存头，改完代码刷新即生效）
 * 用法：node tools/serve.js [端口]      然后浏览器打开 http://127.0.0.1:端口/
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.argv[2]) || 8931;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
// 与 tools/server.js 保持一致：仓库元数据、服务器配置、依赖目录不对外
const SENSITIVE = /(^|\/)(\.git|\.github|\.vscode|\.idea|node_modules)(\/|$)|(^|\/)(\.gitignore|\.gitattributes|package\.json|package-lock\.json|server\.config\.json)$|\.local\.json$/i;
function isSensitivePath(rel) {
  let p = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  p = p.split('/').map((seg) => seg.replace(/[. ]+$/, '')).join('/');
  return SENSITIVE.test(p);
}

const server = http.createServer((req, res) => {
  let rel;
  try {
    rel = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request');
    return;
  }
  if (rel.includes('\0')) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('400 Bad Request'); return; }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(ROOT, rel));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  const relNorm = path.relative(ROOT, file).replace(/\\/g, '/');
  if (isSensitivePath(relNorm)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found: ' + rel); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.on('clientError', (err, socket) => {
  try {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  } catch (e) { /* 忽略 */ }
});
server.on('error', (e) => {
  console.error('静态服务器启动失败：' + (e && e.code === 'EADDRINUSE' ? `端口 ${PORT} 已被占用` : (e && e.message ? e.message : e)));
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`像素坦克竞技场已启动： http://127.0.0.1:${PORT}/   （Ctrl+C 停止）`);
});
