import assert from 'node:assert/strict';
import { readFile, readdir, appendFile, mkdtemp, rm, statfs } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { cpus, freemem, totalmem, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';

const variant = process.env.BIO_COMPARE;
const url =
  process.env.BIO_DEMO_URL ??
  (variant ? 'http://127.0.0.1:8000/comparison.html' : 'http://127.0.0.1:8000/demo.html');
if (variant && !['legacy', 'streaming'].includes(variant))
  throw new Error('Unknown comparison variant');
const engine = process.env.BIO_BROWSER ?? 'chromium';
if (variant && (engine !== 'chromium' || process.platform !== 'linux')) {
  throw new Error('Controlled memory comparison requires Chromium on Linux');
}
const sizeMiB = Number(process.env.BIO_SIZE_MIB ?? 10);
const chunkKiB = Number(process.env.BIO_CHUNK_KIB ?? 1024);
if (
  !Number.isSafeInteger(sizeMiB * 2 ** 20) ||
  sizeMiB < 0 ||
  sizeMiB > 8192 ||
  ![256, 1024, 4096, 8192].includes(chunkKiB)
) {
  throw new Error('Unsupported browser benchmark size or chunk size');
}
if (!['chromium', 'firefox', 'webkit'].includes(engine)) {
  throw new Error('Expected chromium, firefox or webkit');
}
const intervalMs = 250;
const run = {
  id: randomUUID(),
  timestamp: new Date().toISOString(),
  commit: process.env.GITHUB_SHA ?? null,
  os: `${platform()} ${release()}`,
  cpu: cpus()[0]?.model,
  ram: totalmem(),
  freeRam: freemem(),
  runtime: process.version,
  engine,
  variant,
  trial: process.env.BIO_TRIAL,
  sizeMiB,
  chunkKiB,
  seed: 2027,
  concurrency: 1,
  intervalMs,
  adapter: variant ? 'OPFS input, archive and output' : 'synthetic input; OPFS archive and output',
  rendererScope: 'all Chromium renderer descendants',
  samples: [],
  phases: {},
};

async function processMemory(root) {
  if (process.platform !== 'linux') return null;
  const entries = await readdir('/proc', { withFileTypes: true });
  const processes = await Promise.all(
    entries
      .filter((e) => /^\d+$/.test(e.name))
      .map(async ({ name }) => {
        try {
          const stat = await readFile(`/proc/${name}/stat`, 'utf8');
          const [, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          return { pid: Number(name), parent: Number(parent) };
        } catch {
          return null;
        }
      })
  );
  let parents = [root];
  const descendants = [root];
  while (parents.length) {
    parents = processes.filter((p) => p && parents.includes(p.parent)).map((p) => p.pid);
    descendants.push(...parents);
  }
  return Promise.all(
    descendants.map(async (pid) => {
      try {
        const [args, memory] = await Promise.all([
          readFile(`/proc/${pid}/cmdline`, 'utf8'),
          readFile(`/proc/${pid}/smaps_rollup`, 'utf8'),
        ]);
        const kb = (name) =>
          Number(memory.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))?.[1]) || null;
        const renderer = /[\0 ]--type=renderer(?:[\0 ]|$)/.test(args);
        return { pid, renderer, rssKiB: kb('Rss'), pssKiB: kb('Pss') };
      } catch {
        return { pid, rssKiB: null, pssKiB: null };
      }
    })
  );
}

let profile;
let context;
let activeSample;
let timer;
let page;
let guardError;
try {
  const playwright = await import('playwright');
  const disk = await statfs(tmpdir());
  if (disk.bavail * disk.bsize < (variant ? 3 : 2) * sizeMiB * 2 ** 20 + 64 * 2 ** 20) {
    throw new Error('Insufficient browser profile filesystem space');
  }
  profile = await mkdtemp(join(tmpdir(), `bio-${engine}-`));
  context = await playwright[engine].launchPersistentContext(profile, { headless: true });
  page = context.pages()[0];
  await page.goto(url);
  const session = engine === 'chromium' ? await context.newCDPSession(page) : null;
  run.browser = session
    ? (await session.send('Browser.getVersion')).product
    : await page.evaluate(() => navigator.userAgent);
  run.opfsWritable = await page.evaluate(
    () =>
      typeof navigator.storage?.getDirectory === 'function' &&
      typeof globalThis.FileSystemFileHandle?.prototype.createWritable === 'function'
  );
  if (!run.opfsWritable) {
    run.browserChecks = await page.evaluate(async () => {
      const codecUrl = new URL(
        './build/nextjs-frontend/lib/authenticated-streaming/index.js',
        location.href
      );
      const { blobSource, encrypt, decrypt, decryptRange } = await import(codecUrl.href);
      const input = Uint8Array.from({ length: 65537 }, (_, index) => index % 251);
      function collect() {
        const frames = [];
        let committed = false;
        return {
          async write(bytes) {
            frames.push(bytes);
          },
          async commit() {
            committed = true;
          },
          async abort() {
            frames.length = 0;
          },
          blob() {
            if (!committed) throw new Error('Output was not committed');
            return new Blob(frames);
          },
        };
      }
      const output = collect();
      const { key, id } = await encrypt(blobSource(new Blob([input])), output, 65536);
      const archive = blobSource(output.blob());
      const full = collect();
      const range = collect();
      await decrypt(archive, full, key, { expectedId: id });
      await decryptRange(archive, range, key, 65535, 2, { expectedId: id });
      for (const [destination, expected] of [
        [full, input],
        [range, input.subarray(65535)],
      ]) {
        const actual = new Uint8Array(await destination.blob().arrayBuffer());
        if (
          actual.length !== expected.length ||
          actual.some((byte, index) => byte !== expected[index])
        ) {
          throw new Error('In-memory browser plaintext mismatch');
        }
      }
      return { inMemoryRoundTripVerified: true, inMemoryCrossChunkRangeVerified: true };
    });
    throw new Error(
      'Browser codec smoke passed, but this browser lacks the required OPFS writable API'
    );
  }
  if (variant === 'legacy') {
    const info = await readFile('/proc/meminfo', 'utf8');
    run.availableRam = Number(/^MemAvailable:\s+(\d+)/m.exec(info)?.[1]) * 1024;
  }
  let phase = variant ? 'prepare' : 'idle';
  const size = sizeMiB * 2 ** 20;
  const chunk = chunkKiB * 1024;
  if (variant === 'legacy' && !(sizeMiB <= 500 && run.availableRam >= 3 * 2 ** 30)) {
    throw new Error('Legacy guard requires at least 3 GiB free RAM and limits input to 500 MiB');
  }
  const sample = async () => {
    if (!session) return;
    const sampledPhase = phase;
    const processes = (await processMemory(process.pid))?.slice(1) ?? null;
    if (
      variant === 'legacy' &&
      processes?.reduce((sum, p) => sum + (p.pssKiB ?? 0), 0) > 3 * 1024 ** 2
    ) {
      guardError = new Error('Legacy exceeded the 3 GiB sampled Chromium PSS guard');
      process.kill(processes[0].pid, 'SIGKILL');
    }
    let timeout;
    const heap = await Promise.race([
      session.send('Runtime.getHeapUsage').catch(() => null),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, 200, null);
      }),
    ]).finally(() => clearTimeout(timeout));
    run.samples.push({ timestamp: performance.now(), phase: sampledPhase, heap, processes });
    if (guardError) throw guardError;
  };
  await sample();
  if (session) {
    timer = setInterval(() => {
      if (activeSample) return;
      activeSample = sample()
        .catch((error) => {
          run.sampleError = String(error);
        })
        .finally(() => {
          activeSample = undefined;
        });
    }, intervalMs);
  }
  const quota = await page.evaluate(() => navigator.storage.estimate());
  run.storageEstimate = quota;
  await sample();
  if (quota.quota - quota.usage < (variant ? 3 : 2) * sizeMiB * 2 ** 20 + 64 * 2 ** 20) {
    throw new Error('Insufficient estimated OPFS quota');
  }
  if (variant) {
    await page.waitForFunction(() => window.comparison);
    await page.evaluate(
      ([size, variant]) => window.comparison.prepare(size, variant),
      [size, variant]
    );
    phase = 'idle';
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await sample();
    }
    phase = 'encrypt';
    run.phases.encrypt = await page.evaluate(
      ([variant, chunk]) => window.comparison.encrypt(variant, chunk),
      [variant, chunk]
    );
    await sample();
    phase = 'decrypt';
    run.phases.decrypt = await page.evaluate(
      (variant) => window.comparison.decrypt(variant),
      variant
    );
    await sample();
    phase = 'verify';
    await page.evaluate((size) => window.comparison.verify(size), size);
    run.roundTripVerified = true;
    if (variant === 'streaming') {
      phase = 'range';
      run.ranges = await page.evaluate((chunk) => window.comparison.range(chunk), chunk);
    }
  } else {
    await page.locator('#size').fill(String(sizeMiB));
    await page.locator('#chunk').selectOption(String(chunkKiB));
    async function operation(name, expected, label = name) {
      phase = label;
      await page.locator('#status').evaluate((node) => {
        node.textContent = '';
      });
      await page.locator('#' + name).click();
      await page.waitForFunction(
        () => document.querySelector('#status').textContent.startsWith('{'),
        undefined,
        { timeout: 600_000 }
      );
      const result = JSON.parse(await page.locator('#status').textContent());
      assert.equal(result[expected], true, result.error);
      run.phases[label] = result;
      await sample();
    }
    await operation('encrypt', 'committed');
    await operation('decrypt', 'roundTripVerified');
    if (sizeMiB * 2 ** 20 >= 4096) {
      await operation('range', 'requestedRangeVerified');
      assert.equal(run.phases.range.reads, 2);
      assert.equal(
        run.phases.range.retrievedBytes,
        52 + Math.min(chunkKiB * 1024, sizeMiB * 2 ** 20) + 16
      );
    }
    const chunkBytes = chunkKiB * 1024;
    if (sizeMiB * 2 ** 20 >= chunkBytes + 2048) {
      await page.locator('#offset').fill(String(chunkBytes - 2048));
      await operation('range', 'requestedRangeVerified', 'crossChunkRange');
      assert.equal(run.phases.crossChunkRange.reads, 3);
      assert.equal(
        run.phases.crossChunkRange.retrievedBytes,
        52 + chunkBytes + Math.min(chunkBytes, sizeMiB * 2 ** 20 - chunkBytes) + 32
      );
    }
    await operation('clean', 'deleted');
    phase = 'adversarial';
    run.browserChecks = await page.evaluate(async () => {
      const codecUrl = new URL(
        './build/nextjs-frontend/lib/authenticated-streaming/index.js',
        location.href
      );
      const { decrypt, blobSource, writableSink } = await import(codecUrl.href);
      const streamUrl = new URL('./byte-stream.js', codecUrl);
      const { encryptByteStream } = await import(streamUrl.href);
      const chunks = [];
      const result = await encryptByteStream(
        new Blob([new Uint8Array(65537)]).stream(),
        65537,
        {
          async write(bytes) {
            chunks.push(bytes);
          },
          async commit() {},
          async abort() {},
        },
        65536
      );
      if (result.peakFrameBytes !== 2 * 65536 + 16)
        throw new Error('Unexpected frame-buffer count');
      const last = chunks.at(-1);
      last[last.length - 1] ^= 1;
      let committed = false;
      let aborted = false;
      let released = 0;
      const root = await navigator.storage.getDirectory();
      const directoryName = 'bio-tamper-' + crypto.randomUUID();
      const directory = await root.getDirectoryHandle(directoryName, { create: true });
      try {
        const file = await directory.getFileHandle('plaintext', { create: true });
        const original = await file.createWritable();
        const canary = 'previously committed content';
        await original.write(canary);
        await original.close();
        const destination = writableSink(await file.createWritable());
        try {
          await decrypt(
            blobSource(new Blob(chunks)),
            {
              async write(bytes) {
                await destination.write(bytes);
                released += bytes.length;
              },
              async commit() {
                await destination.commit();
                committed = true;
              },
              async abort(reason) {
                await destination.abort(reason);
                aborted = true;
              },
            },
            result.key,
            { expectedId: result.id }
          );
          throw new Error('Tampered archive was accepted');
        } catch (error) {
          if (error.code !== 'AUTH' || committed || !aborted || released !== 65536) throw error;
        }
        if ((await (await file.getFile()).text()) !== canary) {
          throw new Error('Aborted decryption changed the published OPFS file');
        }
        return {
          frameBufferBound: true,
          tamperingRejected: true,
          sinkAborted: true,
          opfsRollbackVerified: true,
        };
      } finally {
        await root.removeEntry(directoryName, { recursive: true });
      }
    });
  }
  run.status = 'ok';
} catch (error) {
  run.status = 'failed';
  run.error = String(guardError ?? error);
  if (page)
    run.pageStatus = await page
      .locator('#status')
      .textContent({ timeout: 1000 })
      .catch(() => null);
  process.exitCode = 1;
} finally {
  clearInterval(timer);
  await activeSample;
  try {
    await context?.close();
  } finally {
    await appendFile(
      process.env.BIO_BROWSER_RESULTS ?? 'browser-results.jsonl',
      JSON.stringify(run) + '\n'
    );
    if (profile) await rm(profile, { recursive: true, force: true });
  }
}
