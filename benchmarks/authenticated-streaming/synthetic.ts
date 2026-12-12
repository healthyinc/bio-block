import type { Source } from '../../nextjs-frontend/lib/authenticated-streaming/index.js';

export function synthetic(size: number, seed = 2027, pattern: 'random' | 'repeat' | 'boundary' = 'random'): Source {
  return {
    size,
    async read(offset, length) {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        const position = offset + i;
        if (pattern === 'repeat') bytes[i] = position % 13;
        else if (pattern === 'boundary') bytes[i] = position % 65536 < 4 ? 255 : position;
        else {
          let value = (position ^ Math.floor(position / 2 ** 32) ^ seed) >>> 0;
          value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
          value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
          bytes[i] = value ^ (value >>> 16);
        }
      }
      return bytes;
    },
  };
}
