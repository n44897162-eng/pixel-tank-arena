/**
 * sprites.js —— 像素美术：程序化生成坦克、子弹、道具等像素精灵（返回离屏 canvas）
 * 所有精灵以“1 个世界像素 = 1 个画布像素”绘制，渲染时再整体放大。
 */
function createTankSprites() {
  'use strict';

  // 20 套坦克配色（主体、高光、暗部、炮塔）
  const PALETTE = [
    { name: '绯红',   main: '#ff5a6e', hi: '#ffb3bd', dark: '#9c1f33' },
    { name: '钴蓝',   main: '#3fa7ff', hi: '#a8d8ff', dark: '#1b4f9c' },
    { name: '草绿',   main: '#6fd44a', hi: '#c5f5a8', dark: '#2f7a1e' },
    { name: '柠檬',   main: '#ffd23f', hi: '#fff0a8', dark: '#a67a12' },
    { name: '紫罗兰', main: '#b388ff', hi: '#e2d0ff', dark: '#5b32a8' },
    { name: '青碧',   main: '#3ee6d8', hi: '#b8fff8', dark: '#127f77' },
    { name: '橙子',   main: '#ff9a3c', hi: '#ffd1a3', dark: '#a34f0e' },
    { name: '粉樱',   main: '#ff7ad9', hi: '#ffc4ef', dark: '#a3307f' },
    { name: '薄荷',   main: '#8ff0c8', hi: '#e0fff2', dark: '#2f8f6a' },
    { name: '靛蓝',   main: '#6c7bff', hi: '#c0c7ff', dark: '#2c3699' },
    { name: '珊瑚',   main: '#ff7f6b', hi: '#ffc7bd', dark: '#9e3426' },
    { name: '金黄',   main: '#f2b134', hi: '#ffe2a3', dark: '#8c5f0c' },
    { name: '天青',   main: '#7fd6ff', hi: '#dbf3ff', dark: '#2a7aa3' },
    { name: '紫红',   main: '#e05cff', hi: '#f3b8ff', dark: '#7a1f99' },
    { name: '橄榄',   main: '#b5cc4a', hi: '#e6f2a8', dark: '#5f7018' },
    { name: '湖水',   main: '#2fb8a6', hi: '#a3f0e4', dark: '#12665a' },
    { name: '玫红',   main: '#ff4fa3', hi: '#ffb1d6', dark: '#9a1c55' },
    { name: '棕褐',   main: '#c98a5a', hi: '#f0cfb0', dark: '#6e4323' },
    { name: '银白',   main: '#e8ecf5', hi: '#ffffff', dark: '#7d869c' },
    { name: '石墨',   main: '#8a94ad', hi: '#c9d0e0', dark: '#3f475c' },
  ];

  // 坦克俯视模板（朝右），16×16：
  //   T/t 履带，B/b/d 车体（高光/主体/暗部），U/u 炮塔，G/g 炮管
  const TANK_A = [
    '................',
    '.TTTTTTTTTTTTTT.',
    '.TtTtTtTtTtTtTt.',
    '.tBBBBBBBBBBBBt.',
    '.tBbbbbbbbbbbbt.',
    '.tBbbbbbbbbbbbt.',
    '.tBbbbUUUUbbbbt.',
    '.tBbbuUUUUGGGGGG',
    '.tBbbuUUUUuggggg',
    '.tBbbbUUUUbbbbt.',
    '.tBbbbbbbbbbbbt.',
    '.tBbbbbbbbbbbbt.',
    '.tddddddddddddt.',
    '.tTtTtTtTtTtTtT.',
    '.TTTTTTTTTTTTTT.',
    '................',
  ];
  // 第二帧：履带纹路错开一格，行驶时交替播放
  const TANK_B = TANK_A.map((row, i) => {
    if (i === 2) return '.tTtTtTtTtTtTtT.';
    if (i === 13) return '.TtTtTtTtTtTtTt.';
    return row;
  });

  const BULLET = ['.yy.', 'yWWy', 'yWWy', '.yy.'];
  const BIG = [
    '.rrrrr.',
    'rrRRRrr',
    'rRWWWRr',
    'rRWWWRr',
    'rRWWWRr',
    'rrRRRrr',
    '.rrrrr.',
  ];
  const MISSILE = [
    '...pp..',
    '..pPPp.',
    'fppWWPP',
    '..pPPp.',
    '...pp..',
  ];
  const GHOST = ['.ww.', 'w..w', 'w..w', '.ww.'];
  const FLASH = [
    [
      '....W....',
      '....W....',
      '....W....',
      '.........',
      '.WW...WW.',
      '.........',
      '....W....',
      '....W....',
      '....W....',
    ],
    [
      'W.......W',
      '.W..W..W.',
      '..WWWW...',
      '...WWW...',
      '.WWWWWWW.',
      '...WWW...',
      '..WWWW...',
      '.W..W..W.',
      'W.......W',
    ],
    [
      '.........',
      '.........',
      '...W.W...',
      '..WWWWW..',
      '.WWWWWWW.',
      '..WWWWW..',
      '...W.W...',
      '.........',
      '.........',
    ],
  ];

  // 道具图标 8×8（X = 白色，o = 道具色）
  const ICONS = {
    rapid: ['....XX..', '...XX...', '..XX....', '.XXXXX..', '...XX...', '..XX....', '.XX.....', 'XX......'],
    spread: ['X..XX..X', '.X.XX.X.', '..XXXX..', '...XX...', '...XX...', '...XX...', '........', '........'],
    big: ['..XXXX..', '.XoXXXX.', 'XoXXXXXX', 'XXXXXXXX', 'XXXXXXXX', 'XXXXXXXX', '.XXXXXX.', '..XXXX..'],
    laser: ['X......X', '.X.XX.X.', '..XXXX..', '...XX...', '...XX...', '..XXXX..', '.X.XX.X.', 'X......X'],
    homing: ['........', '.....XX.', '....XXXX', '.XXXXXXX', '.XXXXXXX', '....XXXX', '.....XX.', '........'],
    shield: ['XXXXXXXX', 'X......X', 'X..XX..X', 'X.XXXX.X', 'X.XXXX.X', '.X.XX.X.', '.XXXXXX.', '..XXXX..'],
    speed: ['X....X..', 'XX..XX..', '.XX..XX.', '..XX..XX', '..XX..XX', '.XX..XX.', 'XX..XX..', 'X....X..'],
    bounce: ['........', '...X....', '..X.X...', '.X...X..', '.X...X..', '..X.X...', '...X....', 'XXXXXXXX'],
    ghost: ['XX.XX.XX', 'XX.XX.XX', '........', 'XX.oo.XX', 'XX.oo.XX', '........', 'XX.XX.XX', 'XX.XX.XX'],
    cloak: ['..XXXX..', '.XXXXXX.', 'XXoXXoXX', 'XXoXXoXX', 'XXXXXXXX', 'XXXXXXXX', 'XXXXXXXX', 'X.XX.XX.'],
    repair: ['..XXXX..', '..XXXX..', 'XXXXXXXX', 'XXXXXXXX', 'XXXXXXXX', 'XXXXXXXX', '..XXXX..', '..XXXX..'],
  };
  const BUBBLE = [
    '..########..',
    '.#++++++++#.',
    '#++++++++++#',
    '#++++++++++#',
    '#++++++++++#',
    '#++++++++++#',
    '#++++++++++#',
    '#++++++++++#',
    '#++++++++++#',
    '#++++++++++#',
    '.#++++++++#.',
    '..########..',
  ];

  function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mix(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    const c = A.map((v, i) => Math.round(v + (B[i] - v) * t));
    return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';
  }
  function darken(hex, t) { return mix(hex, '#000000', t); }

  function build(rows, colorMap, scale) {
    scale = scale || 1;
    const h = rows.length, w = rows[0].length;
    const c = document.createElement('canvas');
    c.width = w * scale; c.height = h * scale;
    const g = c.getContext('2d');
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const col = colorMap[rows[y][x]];
        if (!col) continue;
        g.fillStyle = col;
        g.fillRect(x * scale, y * scale, scale, scale);
      }
    }
    return c;
  }

  const tankCache = new Map();
  function tank(colorIndex, frame) {
    const key = colorIndex * 2 + (frame ? 1 : 0);
    let c = tankCache.get(key);
    if (c) return c;
    const p = PALETTE[((colorIndex % PALETTE.length) + PALETTE.length) % PALETTE.length];
    const map = {
      T: '#5b6280', t: '#23263a',
      B: p.hi, b: p.main, d: p.dark,
      U: mix(p.main, '#ffffff', 0.35), u: mix(p.main, '#ffffff', 0.7),
      G: '#a9b1cc', g: '#3c4258',
    };
    c = build(frame ? TANK_B : TANK_A, map, 1);
    tankCache.set(key, c);
    return c;
  }

  const bulletSprites = {
    bullet: build(BULLET, { y: '#ffd86b', W: '#ffffff' }),
    big: build(BIG, { r: '#5a1224', R: '#ff5a6e', W: '#ffd6dc' }),
    missile: build(MISSILE, { p: '#6d4bb8', P: '#b388ff', W: '#ffffff', f: '#3d2a6b' }),
    ghost: build(GHOST, { w: 'rgba(255,255,255,0.85)' }),
  };

  const flashSprites = FLASH.map((rows) => build(rows, { W: '#fff3b0' }));

  const itemSprites = {};
  for (const type of Object.keys(ICONS)) {
    const def = ITEM_COLOR(type);
    const rows = BUBBLE.map((row) => row.split(''));
    const icon = ICONS[type];
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const ch = icon[y][x];
      if (ch !== '.') rows[2 + y][2 + x] = ch === 'X' ? 'X' : 'o';
    }
    itemSprites[type] = build(rows.map((r) => r.join('')), { '#': def, '+': darken(def, 0.72), X: '#ffffff', o: def });
  }
  function ITEM_COLOR(type) {
    const colors = {
      rapid: '#ffcd75', spread: '#ef7d57', big: '#ff5a6e', laser: '#73eff7', homing: '#b388ff', shield: '#41a6f6',
      speed: '#a7f070', bounce: '#2fd1b5', ghost: '#d8e6e0', cloak: '#8a97d6', repair: '#5ee07a',
    };
    return colors[type] || '#ffffff';
  }

  return { PALETTE, tank, bullets: bulletSprites, flash: flashSprites, items: itemSprites, build, mix, darken };
}

if (typeof module === 'object' && module.exports) module.exports = createTankSprites;
if (typeof globalThis !== 'undefined') globalThis.createTankSprites = createTankSprites;
