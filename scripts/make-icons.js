// Draws the extension's icon (three connected dots = a network of peers) and saves it as PNG files.
// Run: npm run icons
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const OUT = path.resolve('extension/icons');
const FROM = [79, 70, 229]; // indigo
const TO = [20, 184, 166]; // teal
const NODES = [[0.3, 0.33], [0.71, 0.3], [0.52, 0.72]];

function draw(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const samples = 4; // 4x4 samples per pixel give smooth edges
  const nodeRadius = Math.max(0.09, 1.7 / size);
  const lineWidth = Math.max(0.05, 1.2 / size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          if (!insideRoundedSquare(u, v, 0.22)) continue;
          const t = (u + v) / 2;
          const color = onNetwork(u, v, nodeRadius, lineWidth) ? [255, 255, 255] : FROM.map((c, i) => c + (TO[i] - c) * t);
          r += color[0];
          g += color[1];
          b += color[2];
          covered++;
        }
      }
      const offset = (y * size + x) * 4;
      if (covered) {
        pixels[offset] = Math.round(r / covered);
        pixels[offset + 1] = Math.round(g / covered);
        pixels[offset + 2] = Math.round(b / covered);
      }
      pixels[offset + 3] = Math.round((covered / (samples * samples)) * 255);
    }
  }
  return encodePng(size, pixels);
}

function insideRoundedSquare(u, v, radius) {
  const dx = Math.max(radius - u, 0, u - (1 - radius));
  const dy = Math.max(radius - v, 0, v - (1 - radius));
  return dx * dx + dy * dy <= radius * radius;
}

function onNetwork(u, v, nodeRadius, lineWidth) {
  for (const [x, y] of NODES) if (Math.hypot(u - x, v - y) <= nodeRadius) return true;
  for (let i = 0; i < NODES.length; i++) {
    const [a, b] = [NODES[i], NODES[(i + 1) % NODES.length]];
    if (distanceToSegment(u, v, a, b) <= lineWidth / 2) return true;
  }
  return false;
}

function distanceToSegment(px, py, [ax, ay], [bx, by]) {
  const t = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
  return Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay)));
}

function encodePng(size, rgba) {
  const rowLength = size * 4 + 1;
  const raw = Buffer.alloc(rowLength * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * rowLength + 1, y * size * 4, (y + 1) * size * 4); // filter byte 0 = none
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // 8 bits per channel
  header[9] = 6; // red, green, blue, alpha
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(OUT, `icon${size}.png`), draw(size));
}
console.log(`Icons written to ${OUT}`);
