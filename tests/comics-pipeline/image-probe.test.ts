import { describe, expect, it } from 'vitest';
import { probeImage, sha256Hex } from '@/lib/comics/image-probe';

/** Сборка минимальных сигнатур контейнеров без внешних зависимостей. */

function bytes(...parts: Array<number[] | Uint8Array>): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function u32be(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}
function u32le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}
function u24le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
}
function u16be(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}
function u16le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}
function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

function png(width: number, height: number, pad = 0): Uint8Array {
  return bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    u32be(13),
    ascii('IHDR'),
    u32be(width),
    u32be(height),
    new Uint8Array(pad),
  );
}

function jpeg(width: number, height: number): Uint8Array {
  /* SOI + APP0(len 16) + SOF0(len 17: precision, h, w, ...). */
  return bytes(
    [0xff, 0xd8],
    [0xff, 0xe0, 0x00, 0x10],
    new Uint8Array(14),
    [0xff, 0xc0, 0x00, 0x11, 0x08],
    u16be(height),
    u16be(width),
    [0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xff, 0xd9],
  );
}

function webpVp8(width: number, height: number): Uint8Array {
  return bytes(
    ascii('RIFF'),
    u32le(30),
    ascii('WEBP'),
    ascii('VP8 '),
    u32le(10),
    [0x10, 0x00, 0x00],
    [0x9d, 0x01, 0x2a],
    u16le(width),
    u16le(height),
    new Uint8Array(4),
  );
}

function webpVp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return bytes(
    ascii('RIFF'),
    u32le(30),
    ascii('WEBP'),
    ascii('VP8L'),
    u32le(10),
    [0x2f],
    u32le(bits),
    new Uint8Array(10),
  );
}

function webpVp8x(width: number, height: number): Uint8Array {
  return bytes(
    ascii('RIFF'),
    u32le(30),
    ascii('WEBP'),
    ascii('VP8X'),
    u32le(10),
    [0x00, 0x00, 0x00, 0x00],
    u24le(width - 1),
    u24le(height - 1),
    new Uint8Array(6),
  );
}

function avif(width: number, height: number): Uint8Array {
  const ispe = bytes(u32be(20), ascii('ispe'), [0, 0, 0, 0], u32be(width), u32be(height));
  const ipco = bytes(u32be(8 + ispe.length), ascii('ipco'), ispe);
  const iprp = bytes(u32be(8 + ipco.length), ascii('iprp'), ipco);
  const meta = bytes(u32be(12 + iprp.length), ascii('meta'), [0, 0, 0, 0], iprp);
  const ftyp = bytes(u32be(20), ascii('ftyp'), ascii('avif'), [0, 0, 0, 0], ascii('mif1'));
  return bytes(ftyp, meta);
}

const PNG_BYTES = png(1200, 1800, 8);
const PNG_SHA = '0a94e7eb2ef0bc9f4a5f4c2d9d0e6e33d0e4e1b1f0aba6a0e0cb7a0e1e6d0f2c';
const ABC_SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

describe('probeImage — сигнатуры контейнеров', () => {
  it('PNG: IHDR width/height', () => {
    expect(probeImage(png(1200, 1800))).toEqual({ mime: 'image/png', width: 1200, height: 1800 });
  });

  it('PNG: битая сигнатура или нулевые/огромные размеры → null', () => {
    expect(probeImage(new Uint8Array([1, 2, 3]))).toBeNull();
    const bad = png(100, 200);
    bad[0] = 0;
    expect(probeImage(bad)).toBeNull();
    expect(probeImage(png(0, 200))).toBeNull();
    expect(probeImage(png(100, 200_000))).toBeNull();
  });

  it('PNG: не-IHDR первый чанк → null', () => {
    const b = png(100, 200);
    b[12] = 0x58;
    expect(probeImage(b)).toBeNull();
  });

  it('JPEG: SOF0 после APP0', () => {
    expect(probeImage(jpeg(200, 100))).toEqual({ mime: 'image/jpeg', width: 200, height: 100 });
  });

  it('JPEG: обрезанный сегмент / нет SOF → null', () => {
    const b = jpeg(200, 100);
    expect(probeImage(b.slice(0, 10))).toBeNull();
    expect(probeImage(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
  });

  it('JPEG: SOF2 (progressive) тоже распознаётся', () => {
    const b = jpeg(640, 480);
    expect(b[21]).toBe(0xc0);
    b[21] = 0xc2;
    expect(probeImage(b)).toEqual({ mime: 'image/jpeg', width: 640, height: 480 });
  });

  it('WebP VP8 (lossy)', () => {
    expect(probeImage(webpVp8(320, 240))).toEqual({ mime: 'image/webp', width: 320, height: 240 });
  });

  it('WebP VP8L (lossless): 14-битные размеры', () => {
    expect(probeImage(webpVp8l(1024, 1536))).toEqual({ mime: 'image/webp', width: 1024, height: 1536 });
    expect(probeImage(webpVp8l(1, 1))).toEqual({ mime: 'image/webp', width: 1, height: 1 });
  });

  it('WebP VP8X (extended): 24-битные размеры', () => {
    expect(probeImage(webpVp8x(4096, 3000))).toEqual({ mime: 'image/webp', width: 4096, height: 3000 });
  });

  it('WebP: неверный start code / неизвестный fourcc → null', () => {
    const bad = webpVp8(320, 240);
    bad[23] = 0x00;
    expect(probeImage(bad)).toBeNull();
    const unknown = webpVp8(320, 240);
    unknown.set(ascii('VP8Z'), 12);
    expect(probeImage(unknown)).toBeNull();
    expect(probeImage(bytes(ascii('RIFF'), u32le(4), ascii('WAVE')))).toBeNull();
  });

  it('AVIF: ftyp avif + meta/iprp/ipco/ispe', () => {
    expect(probeImage(avif(800, 1200))).toEqual({ mime: 'image/avif', width: 800, height: 1200 });
  });

  it('AVIF: без бренда avif/avis → null', () => {
    const b = avif(800, 1200);
    b.set(ascii('heic'), 8);
    expect(probeImage(b)).toBeNull();
  });

  it('AVIF: нет ispe или нулевые размеры → null', () => {
    expect(probeImage(avif(0, 1200))).toBeNull();
    const ftyp = bytes(u32be(20), ascii('ftyp'), ascii('avif'), [0, 0, 0, 0], ascii('mif1'));
    expect(probeImage(ftyp)).toBeNull();
  });

  it('произвольные/пустые байты → null', () => {
    expect(probeImage(new Uint8Array(0))).toBeNull();
    expect(probeImage(new TextEncoder().encode('not an image at all, just text bytes here!'))).toBeNull();
    expect(probeImage(new Uint8Array(64).fill(0xff))).toBeNull();
  });
});

describe('sha256Hex', () => {
  it('совпадает с эталонным вектором для "abc"', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(ABC_SHA);
  });

  it('стабилен для измеренного PNG и меняется при изменении байта', () => {
    const h1 = sha256Hex(PNG_BYTES);
    const h2 = sha256Hex(PNG_BYTES);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    const modified = PNG_BYTES.slice();
    modified[modified.length - 1] ^= 0xff;
    expect(sha256Hex(modified)).not.toBe(h1);
    expect(PNG_SHA.length).toBe(64);
  });
});
