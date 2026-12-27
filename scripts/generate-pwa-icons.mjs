import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'public', 'icons');
const BACKGROUND = [8, 11, 16];
const PANEL = [17, 24, 32];
const ACCENT = [105, 230, 180];

const crcTable = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTable[index] = value >>> 0;
}
function crc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])));
  return Buffer.concat([length, tag, data, crc]);
}
function encodePng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
// 图标使用与 favicon.svg 相同的 64×64 设计坐标，x/y 以中心为 0 的 -32..32 空间计算。
function roundRectSdf(x, y, halfWidth, halfHeight, radius) {
  const qx = Math.abs(x) - halfWidth + radius;
  const qy = Math.abs(y) - halfHeight + radius;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}
function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared)) : 0;
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}
function glyphSegments(scale) {
  const point = (x, y) => [(x - 32) * scale, (y - 32) * scale];
  return [
    [...point(17, 20), ...point(28, 31)],
    [...point(28, 31), ...point(17, 42)],
    [...point(32, 43), ...point(47, 43)],
  ];
}
function createIcon(size, options) {
  const { fullBleed, cornerRadius, panelHalf, panelRadius, border, glyphScale, stroke } = options;
  const segments = glyphSegments(glyphScale);
  const strokeRadius = stroke * glyphScale;
  const samples = 4;
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = ((px + (sx + 0.5) / samples) / size) * 64 - 32;
          const y = ((py + (sy + 0.5) / samples) / size) * 64 - 32;
          if (!fullBleed && roundRectSdf(x, y, 32, 32, cornerRadius) > 0) continue;
          let color = BACKGROUND;
          const panelSdf = roundRectSdf(x, y, panelHalf, panelHalf, panelRadius);
          if (panelSdf <= 0) color = panelSdf > -border ? ACCENT : PANEL;
          let distance = Infinity;
          for (const [ax, ay, bx, by] of segments) distance = Math.min(distance, segmentDistance(x, y, ax, ay, bx, by));
          if (distance <= strokeRadius) color = ACCENT;
          r += color[0]; g += color[1]; b += color[2]; covered++;
        }
      }
      const offset = (py * size + px) * 4;
      if (covered) {
        rgba[offset] = Math.round(r / covered);
        rgba[offset + 1] = Math.round(g / covered);
        rgba[offset + 2] = Math.round(b / covered);
        rgba[offset + 3] = Math.round(255 * covered / (samples * samples));
      }
    }
  }
  return encodePng(size, size, rgba);
}

mkdirSync(root, { recursive: true });
// 普通图标保留圆角透明外边；maskable / apple 必须不透明满幅，由平台裁切形状。
const regular = { fullBleed: false, cornerRadius: 14, panelHalf: 27, panelRadius: 10, border: 2, glyphScale: 1, stroke: 2.5 };
// maskable 安全区为直径 80% 的圆：方框半宽 18（对角 25.46）落在半径 25.6 内。
const maskable = { fullBleed: true, cornerRadius: 0, panelHalf: 18, panelRadius: 8, border: 2, glyphScale: 0.78, stroke: 2.5 };
const apple = { fullBleed: true, cornerRadius: 0, panelHalf: 25, panelRadius: 10, border: 2, glyphScale: 1, stroke: 2.5 };
const outputs = [
  ['icon-192.png', createIcon(192, regular)],
  ['icon-512.png', createIcon(512, regular)],
  ['icon-maskable-512.png', createIcon(512, maskable)],
  ['apple-touch-icon.png', createIcon(180, apple)],
];
for (const [name, data] of outputs) {
  writeFileSync(join(root, name), data);
  console.log(`frontend/public/icons/${name}: ${data.length} bytes`);
}
