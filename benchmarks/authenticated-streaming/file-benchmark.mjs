import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, open, rm, statfs } from 'node:fs/promises';
import { tmpdir, cpus, freemem, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { encrypt, decrypt, decryptRange } from './build/nextjs-frontend/lib/authenticated-streaming/index.js';
import { synthetic } from './build/benchmarks/authenticated-streaming/synthetic.js';

const [sizeMiB = '10', chunkKiB = '1024', results = 'results.jsonl'] = process.argv.slice(2);
const variant = process.env.BIO_VARIANT ?? 'B2';
if (!['B1', 'B2'].includes(variant)) throw new Error('Expected B1 or B2');
const size = Number(sizeMiB) * 2 ** 20;
const chunk = Number(chunkKiB) * 1024;
if (!Number.isSafeInteger(size) || size < 0 || size > 8 * 1024 ** 3 ||
    !Number.isSafeInteger(chunk) || chunk < 65536 || chunk > 8 * 1024 ** 2) {
  throw new Error('Invalid size or chunk size');
}

function revision() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

const seed = 2027;
const record = {
  id: randomUUID(), timestamp: new Date().toISOString(), commit: revision(),
  os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, ram: totalmem(), freeRam: freemem(),
  runtime: process.version, browser: null, variant, size, chunk, seed, concurrency: 1,
  adapter: 'synthetic source; filesystem archive and plaintext destination', intervalMs: 25,
  idle: process.memoryUsage(), temporaryFilesystemType: null, phases: {},
};
const disk = await statfs(tmpdir());
const availableBytes = disk.bavail * disk.bsize;
record.temporaryFilesystemType = disk.type;
const dir = await mkdtemp(join(tmpdir(), 'bio-stream-'));
const ctrl = new AbortController();
const deadline = setTimeout(() => ctrl.abort('benchmark deadline'), 180_000);
let reader;
try {
  if (variant === 'B1' && (size > 100 * 2 ** 20 || freemem() < 1024 ** 3)) {
    throw new Error('B1 requires at least 1 GiB free RAM and input at most 100 MiB');
  }
  if (availableBytes < 2 * size + 64 * 2 ** 20) throw new Error('Insufficient temporary space');
  const input = synthetic(size, seed);
  const reference = createHash('sha256');
  for (let offset = 0; offset < size; offset += chunk) {
    ctrl.signal.throwIfAborted();
    reference.update(await input.read(offset, Math.min(chunk, size - offset)));
  }

  const archivePath = join(dir, 'archive');
  const encrypted = await phase('encrypt', async measure => {
    return encrypt(input, await destination(archivePath, measure, 'encrypt'), chunk, { signal: ctrl.signal });
  });
  reader = await open(archivePath, 'r');
  const archive = {
    size: (await reader.stat()).size,
    async read(offset, length) {
      const bytes = new Uint8Array(length);
      let position = 0;
      while (position < length) {
        ctrl.signal.throwIfAborted();
        const { bytesRead } = await reader.read(bytes, position, length - position, offset + position);
        if (!bytesRead) break;
        position += bytesRead;
      }
      return bytes.subarray(0, position);
    },
  };
  record.ciphertextBytes = archive.size;
  const outputPath = join(dir, 'output');
  await phase('decrypt', async measure =>
    decrypt(archive, await destination(outputPath, measure, 'decrypt'), encrypted.key, { signal: ctrl.signal }));
  const output = await open(outputPath);
  try {
    const digest = createHash('sha256');
    for await (const data of output.createReadStream({ autoClose: false })) digest.update(data);
    if (digest.digest('hex') !== reference.digest('hex')) throw new Error('Round-trip digest mismatch');
  } finally {
    await output.close();
  }
  if (size > chunk + 4096) {
    for (const [name, offset, length] of [
      ['aligned', 0, 4096], ['unaligned', 137, 4096], ['crossing', chunk - 2048, 4096],
    ]) {
      const expected = await input.read(offset, length);
      let position = 0;
      await phase(name, async measure => decryptRange(archive, {
        async write(bytes) {
          measure();
          if (!Buffer.from(bytes).equals(expected.subarray(position, position + bytes.length))) {
            throw new Error('Range mismatch');
          }
          position += bytes.length;
        },
        async commit() { if (position !== length) throw new Error('Range length mismatch'); },
        async abort() {},
      }, encrypted.key, offset, length, { signal: ctrl.signal }));
      record.phases[name].requestedBytes = length;
    }
  }
  record.status = 'ok';
} catch (error) {
  record.status = 'failed';
  record.error = String(error);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await reader?.close();
  await rm(dir, { recursive: true, force: true });
  await appendFile(results, JSON.stringify(record) + '\n');
  console.log(record.id, record.status, sizeMiB, chunkKiB);
}

async function phase(name, run) {
  const start = performance.now();
  const samples = [];
  const sample = () => samples.push({ t: performance.now() - start, ...process.memoryUsage() });
  const metrics = record.phases[name] = { samples };
  sample();
  const timer = setInterval(sample, 25);
  try {
    const result = await run(() => {
      metrics.firstOutputMs ??= performance.now() - start;
    });
    const { peakFrameBytes, retrievedBytes, reads } = result;
    Object.assign(metrics, { peakFrameBytes, retrievedBytes, reads });
    return result;
  } finally {
    clearInterval(timer);
    metrics.ms = performance.now() - start;
    sample();
  }
}

async function fileSink(path, measure) {
  const file = await open(path, 'wx');
  return {
    async write(bytes) {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
        if (!bytesWritten) throw new Error('Zero-byte file write');
        offset += bytesWritten;
      }
      measure();
    },
    commit: () => file.close(),
    async abort() {
      await file.close();
      await rm(path, { force: true });
    },
  };
}

async function destination(path, measure, name) {
  const diskSink = await fileSink(path, measure);
  if (variant === 'B2') return diskSink;
  const chunks = [];
  let retainedBytes = 0;
  record.phases[name].accumulatedBytes = 0;
  return {
    async write(bytes, signal) {
      signal?.throwIfAborted();
      chunks.push(bytes);
      retainedBytes += bytes.byteLength;
      record.phases[name].accumulatedBytes = retainedBytes;
    },
    async commit() {
      for (const bytes of chunks) {
        ctrl.signal.throwIfAborted();
        await diskSink.write(bytes);
      }
      chunks.length = 0;
      await diskSink.commit();
    },
    async abort() {
      chunks.length = 0;
      await diskSink.abort();
    },
  };
}
