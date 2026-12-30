import { createHash } from 'node:crypto';

/**
 * Измерение изображения по фактическим байтам для доверенного верификатора
 * (spec 6.2.2 / 7.4): MIME определяется только по сигнатуре (magic bytes),
 * width/height — из заголовка контейнера. Никаких внешних зависимостей.
 */

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/avif';
export type ImageProbe = { mime: ImageMime; width: number; height: number };

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function u24le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
}
function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u32le(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function ascii(b: Uint8Array, o: number, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(b[o + i]);
  return s;
}
function validDims(w: number, h: number): boolean {
  return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 100_000 && h <= 100_000;
}

function probePng(b: Uint8Array): ImageProbe | null {
  if (b.length < 24) return null;
  for (let i = 0; i < 8; i++) if (b[i] !== PNG_SIG[i]) return null;
  /* First chunk must be IHDR: length(4) type 'IHDR' width(4) height(4). */
  if (ascii(b, 12, 4) !== 'IHDR') return null;
  const width = u32be(b, 16);
  const height = u32be(b, 20);
  return validDims(width, height) ? { mime: 'image/png', width, height } : null;
}

function probeJpeg(b: Uint8Array): ImageProbe | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return null;
    while (i < b.length && b[i] === 0xff) i++;
    if (i >= b.length) return null;
    const marker = b[i];
    i += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (i + 2 > b.length) return null;
    const segLen = u16be(b, i);
    if (segLen < 2 || i + segLen > b.length) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 7) return null;
      const height = u16be(b, i + 3);
      const width = u16be(b, i + 5);
      return validDims(width, height) ? { mime: 'image/jpeg', width, height } : null;
    }
    i += segLen;
  }
  return null;
}

function probeWebp(b: Uint8Array): ImageProbe | null {
  if (b.length < 30) return null;
  if (ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
  const fourcc = ascii(b, 12, 4);
  if (fourcc === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    const width = u16le(b, 26) & 0x3fff;
    const height = u16le(b, 28) & 0x3fff;
    return validDims(width, height) ? { mime: 'image/webp', width, height } : null;
  }
  if (fourcc === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = u32le(b, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return validDims(width, height) ? { mime: 'image/webp', width, height } : null;
  }
  if (fourcc === 'VP8X') {
    const width = 1 + u24le(b, 24);
    const height = 1 + u24le(b, 27);
    return validDims(width, height) ? { mime: 'image/webp', width, height } : null;
  }
  return null;
}

type Box = { type: string; start: number; contentStart: number; end: number };

function readBoxes(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  let i = start;
  while (i + 8 <= end) {
    let size = u32be(b, i);
    const type = ascii(b, i + 4, 4);
    let header = 8;
    if (size === 1) {
      if (i + 16 > end) break;
      const hi = u32be(b, i + 8);
      const lo = u32be(b, i + 12);
      size = hi * 0x100000000 + lo;
      header = 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (size < header || i + size > end) break;
    out.push({ type, start: i, contentStart: i + header, end: i + size });
    i += size;
  }
  return out;
}

function findIspe(b: Uint8Array, box: Box, depth: number): { width: number; height: number } | null {
  if (depth > 4) return null;
  for (const child of readBoxes(b, box.contentStart, box.end)) {
    if (child.type === 'ispe') {
      if (child.end - child.start < 20) return null;
      /* size(4) 'ispe'(4) version/flags(4) width(4) height(4) */
      return { width: u32be(b, child.start + 12), height: u32be(b, child.start + 16) };
    }
    if (child.type === 'meta') {
      /* meta is a FullBox: 4 bytes version/flags before children. */
      const inner = { type: 'meta', start: child.start, contentStart: child.contentStart + 4, end: child.end };
      const found = findIspe(b, inner, depth + 1);
      if (found) return found;
    } else if (child.type === 'iprp' || child.type === 'ipco') {
      const found = findIspe(b, child, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function probeAvif(b: Uint8Array): ImageProbe | null {
  if (b.length < 24 || ascii(b, 4, 4) !== 'ftyp') return null;
  const ftypSize = Math.min(u32be(b, 0), b.length);
  if (ftypSize < 16) return null;
  let isAvif = false;
  const brand = (o: number): boolean => {
    const s = ascii(b, o, 4);
    return s === 'avif' || s === 'avis';
  };
  if (brand(8)) isAvif = true;
  for (let o = 16; o + 4 <= ftypSize; o += 4) if (brand(o)) isAvif = true;
  if (!isAvif) return null;
  for (const box of readBoxes(b, 0, b.length)) {
    if (box.type !== 'meta') continue;
    const inner = { type: 'meta', start: box.start, contentStart: box.contentStart + 4, end: box.end };
    const dims = findIspe(b, inner, 0);
    if (dims && validDims(dims.width, dims.height)) {
      return { mime: 'image/avif', width: dims.width, height: dims.height };
    }
  }
  return null;
}

/** Определяет MIME по сигнатуре и фактические width/height; null — формат не распознан. */
export function probeImage(bytes: Uint8Array): ImageProbe | null {
  return probePng(bytes) ?? probeJpeg(bytes) ?? probeWebp(bytes) ?? probeAvif(bytes);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
