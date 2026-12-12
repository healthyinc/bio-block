import {
  blobSource,
  encrypt,
  decrypt,
  decryptRange,
  writableSink,
} from './build/nextjs-frontend/lib/authenticated-streaming/index.js';
import { synthetic } from './build/benchmarks/authenticated-streaming/synthetic.js';

const MiB = 2 ** 20;
const root = await navigator.storage.getDirectory();
const input = await root.getFileHandle('input', { create: true });
const archive = await root.getFileHandle('archive', { create: true });
const output = await root.getFileHandle('output', { create: true });
const sink = async (handle) => writableSink(await handle.createWritable());

window.comparison = {
  async prepare(size, variant) {
    if (variant === 'legacy') {
      for (const src of ['./node_modules/crypto-js/crypto-js.js', './build/legacy-browser.js']) {
        await new Promise((resolve, reject) => {
          const script = Object.assign(document.createElement('script'), {
            src,
            onload: resolve,
            onerror: reject,
          });
          document.head.append(script);
        });
      }
    }
    const fixture = synthetic(size);
    const writer = await input.createWritable();
    for (let offset = 0; offset < size; offset += 4 * MiB) {
      await writer.write(await fixture.read(offset, Math.min(size - offset, 4 * MiB)));
    }
    await writer.close();
  },
  async encrypt(variant, chunk) {
    const start = performance.now();
    const file = await input.getFile();
    if (variant === 'legacy') {
      this.legacy = new window.LegacyStreamingEncryption();
      const bytes = await this.legacy.encryptFileStream(file);
      const writer = await archive.createWritable();
      await writer.write(bytes);
      await writer.close();
      return {
        ms: performance.now() - start,
        archiveBytes: bytes.length,
        chunk: this.legacy.getOptimalChunkSize(file.size),
        peakFrameBytes: null,
      };
    }
    const { key, id, archiveBytes, peakFrameBytes } = await encrypt(
      blobSource(file),
      await sink(archive),
      chunk
    );
    this.key = key;
    this.id = id;
    return { ms: performance.now() - start, archiveBytes, chunk, peakFrameBytes };
  },
  async decrypt(variant) {
    const start = performance.now();
    const file = await archive.getFile();
    if (variant === 'legacy') {
      const bytes = await this.legacy.decryptFileStream(new Uint8Array(await file.arrayBuffer()));
      const writer = await output.createWritable();
      await writer.write(bytes);
      await writer.close();
      return { ms: performance.now() - start, peakFrameBytes: null };
    }
    const { peakFrameBytes } = await decrypt(blobSource(file), await sink(output), this.key, {
      expectedId: this.id,
    });
    return { ms: performance.now() - start, peakFrameBytes };
  },
  async verify(size) {
    const [before, after] = await Promise.all([input.getFile(), output.getFile()]);
    if (before.size !== size || after.size !== size) throw new Error('Unexpected output size');
    for (let start = 0; start < size; start += MiB) {
      const end = Math.min(start + MiB, size);
      const [a, b] = await Promise.all([
        before.slice(start, end).bytes(),
        after.slice(start, end).bytes(),
      ]);
      const left = new Uint32Array(a.buffer, 0, Math.floor(a.length / 4));
      const right = new Uint32Array(b.buffer, 0, left.length);
      for (let index = 0; index < left.length; index++) {
        if (left[index] !== right[index]) throw new Error('Round trip mismatch');
      }
      for (let index = left.length * 4; index < a.length; index++) {
        if (a[index] !== b[index]) throw new Error('Round trip mismatch');
      }
    }
  },
  async range(chunk) {
    const file = await archive.getFile();
    const fixture = await input.getFile();
    const results = [];
    for (let index = 0; index < 20; index++) {
      const offset = index % 2 ? chunk - 2048 : 0;
      const expected = await fixture.slice(offset, offset + 4096).bytes();
      let position = 0;
      const start = performance.now();
      const stats = await decryptRange(
        blobSource(file),
        {
          async write(bytes) {
            if (bytes.some((byte, i) => byte !== expected[position + i]))
              throw new Error('Range mismatch');
            position += bytes.length;
          },
          async commit() {
            if (position !== expected.length) throw new Error('Range length mismatch');
          },
          async abort() {},
        },
        this.key,
        offset,
        4096,
        { expectedId: this.id }
      );
      results.push({
        offset,
        ms: performance.now() - start,
        reads: stats.reads,
        bytes: stats.retrievedBytes,
      });
    }
    return results;
  },
};
