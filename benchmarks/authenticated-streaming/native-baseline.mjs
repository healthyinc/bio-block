import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir, freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { synthetic } from './build/benchmarks/authenticated-streaming/synthetic.js';

const [checkout, sizeMiB = '10', results = 'native-results.jsonl'] = process.argv.slice(2);
const size = Number(sizeMiB) * 2 ** 20;
if (!checkout || !Number.isSafeInteger(size) || size < 0 || size > 100 * 2 ** 20) {
  throw new Error('Expected a pinned upstream checkout and a smoke size of at most 100 MiB');
}
const idle = process.memoryUsage();
const run = {
  id: randomUUID(), timestamp: new Date().toISOString(), variant: 'B0', size, seed: 2027,
  runtime: process.version, idle, samples: [], intervalMs: 25, adapter: 'disk-backed Blob; native accumulated output',
};
const start = performance.now();
const sample = () => run.samples.push({ ms: performance.now() - start, ...process.memoryUsage() });
const sampler = setInterval(sample, 25);
let dir;
let moduleDir;
try {
  if (freemem() < 1024 ** 3) throw new Error('Insufficient free RAM for native smoke run');
  const root = resolve(checkout);
  run.commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const changes = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', 'nextjs-frontend/lib/streamingEncryption.ts'],
    { encoding: 'utf8' }).trim();
  if (changes) throw new Error('Native baseline source has local changes');
  const source = execFileSync('git', ['-C', root, 'show', `${run.commit}:nextjs-frontend/lib/streamingEncryption.ts`],
    { encoding: 'utf8' });
  const build = new URL('./build/', import.meta.url);
  await mkdir(build, { recursive: true });
  moduleDir = await mkdtemp(new URL('native-', build));
  const modulePath = join(moduleDir, 'streamingEncryption.mjs');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  await writeFile(modulePath, outputText);
  const { default: StreamingEncryption } = await import(pathToFileURL(modulePath));
  process.env.NEXT_PUBLIC_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  const engine = new StreamingEncryption();
  run.chunk = engine.getOptimalChunkSize(size);
  dir = await mkdtemp(join(tmpdir(), 'bio-native-'));
  const filePath = join(dir, 'fixture');
  const file = await open(filePath, 'wx');
  const input = synthetic(size, run.seed);
  const expected = createHash('sha256');
  try {
    for (let offset = 0; offset < size;) {
      const bytes = await input.read(offset, Math.min(2 ** 20, size - offset));
      expected.update(bytes);
      const { bytesWritten } = await file.write(bytes);
      assert.equal(bytesWritten, bytes.length);
      offset += bytesWritten;
    }
  } finally {
    await file.close();
  }
  const blob = await openAsBlob(filePath);
  let phaseStart = performance.now();
  const ciphertext = await engine.encryptFileStream(blob);
  run.encryptMs = performance.now() - phaseStart;
  run.firstEncryptedOutputMs = run.encryptMs;
  run.ciphertextBytes = ciphertext.length;
  sample();
  phaseStart = performance.now();
  const plaintext = await engine.decryptFileStream(ciphertext);
  run.decryptMs = performance.now() - phaseStart;
  run.firstPlaintextOutputMs = run.decryptMs;
  sample();
  assert.equal(createHash('sha256').update(plaintext).digest('hex'), expected.digest('hex'));
  run.status = 'ok';
} catch (error) {
  run.status = 'failed';
  run.error = String(error);
  console.error(run.error);
  process.exitCode = 1;
} finally {
  clearInterval(sampler);
  if (dir) await rm(dir, { recursive: true, force: true });
  if (moduleDir) await rm(moduleDir, { recursive: true, force: true });
  await appendFile(results, JSON.stringify(run) + '\n');
}
