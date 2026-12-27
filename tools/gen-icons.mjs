#!/usr/bin/env node
// Draws the home-screen / app icons for Robo-Sniper into icons/ as PNG files:
// the game's blue gradient square with an amber target and a red centre.
// Pure Node (no npm dependencies); re-run after changing the palette or shape.
//
//   node tools/gen-icons.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { root } from './extract-game.mjs';

// ---- Minimal PNG writer: 8-bit RGBA, one IDAT, no interlace ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, pixelAt) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;                                   // filter: none
    for (let x = 0; x < size; x++) raw.set(pixelAt(x, y), y * stride + 1 + x * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;                                             // bit depth
  ihdr[9] = 6;                                             // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- The icon itself ----
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const lerp = (a, b, t) => a + (b - a) * t;
const TOP_LEFT = hex('#2563eb');       // same gradient as .brand-icon in the game
const BOTTOM_RIGHT = hex('#0ea5e9');
const AMBER = hex('#f59e0b');
const RED = hex('#ef4444');
const INK = hex('#0b1120');

// x, y in 0..1 from the top-left corner. iOS rounds the corners itself, so the
// background fills the whole square.
function sample(x, y) {
  const t = (x + y) / 2;
  let color = [
    lerp(TOP_LEFT[0], BOTTOM_RIGHT[0], t),
    lerp(TOP_LEFT[1], BOTTOM_RIGHT[1], t),
    lerp(TOP_LEFT[2], BOTTOM_RIGHT[2], t),
  ];
  const dx = x - 0.5;
  const dy = y - 0.5;
  const r = Math.sqrt(dx * dx + dy * dy);
  const a = Math.atan2(dy, dx);
  // four dark ticks outside the target, like a scope reticle
  const onAxis = Math.abs(Math.sin(a * 2)) < 0.12;
  if (r >= 0.455 && r <= 0.47 && onAxis) color = INK;
  else if (r >= 0.35 && r <= 0.435) color = AMBER;
  else if (r >= 0.215 && r <= 0.30) color = AMBER;
  else if (r <= 0.105) color = RED;
  return color;
}

// Supersample each pixel for smooth edges.
function render(size, ss = 4) {
  return encodePng(size, (px, py) => {
    let r = 0;
    let g = 0;
    let b = 0;
    for (let sy = 0; sy < ss; sy++) {
      for (let sx = 0; sx < ss; sx++) {
        const [cr, cg, cb] = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
        r += cr;
        g += cg;
        b += cb;
      }
    }
    const n = ss * ss;
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n), 255];
  });
}

const outDir = join(root, 'icons');
mkdirSync(outDir, { recursive: true });
const targets = [
  ['apple-touch-icon.png', 180],   // iOS home screen
  ['icon-192.png', 192],           // manifest
  ['icon-512.png', 512],           // manifest
];
for (const [name, size] of targets) {
  writeFileSync(join(outDir, name), render(size));
  console.log(`icons/${name} (${size}x${size})`);
}
