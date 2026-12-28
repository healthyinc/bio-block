import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openAsBlob } from 'node:fs';
import { appendFile, mkdtemp, open, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  blobSource,
  decryptRange,
  encrypt,
} from './build/nextjs-frontend/lib/authenticated-streaming/index.js';
import { httpRangeSource } from './build/nextjs-frontend/lib/authenticated-streaming/http-range.js';
import { synthetic } from './build/benchmarks/authenticated-streaming/synthetic.js';

const output = process.argv[2] ?? 'range-research.jsonl';
const size = 32 * 2 ** 20 + 29;
const seed = 2027;
const input = synthetic(size, seed);
const profile = await mkdtemp(join(tmpdir(), 'bio-ranges-'));
let server;

try {
  for (const chunk of [256, 1024, 4096, 8192].map((kib) => kib * 1024)) {
    const filepath = join(profile, 'archive');
    const writer = await open(filepath, 'w');
    const { key, id, archiveBytes } = await encrypt(
      input,
      {
        async write(bytes) {
          assert.equal((await writer.write(bytes)).bytesWritten, bytes.length);
        },
        async commit() {
          await writer.close();
        },
        async abort() {
          await writer.close();
        },
      },
      chunk
    );
    const local = blobSource(await openAsBlob(filepath));
    const etag = '"bio-range-fixture"';
    let served = [];
    server = createServer(async (req, res) => {
      try {
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        if (!match || req.headers['if-match'] !== etag) return res.writeHead(412).end();
        const [start, end] = match.slice(1).map(Number);
        if (start > end || end >= archiveBytes) return res.writeHead(416).end();
        const length = end - start + 1;
        const bytes = await local.read(start, length);
        served.push([start, bytes.length]);
        res
          .writeHead(206, { ETag: etag, 'Content-Range': `bytes ${start}-${end}/${archiveBytes}` })
          .end(bytes);
      } catch {
        res.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const http = httpRangeSource(
      `http://127.0.0.1:${server.address().port}/archive`,
      archiveBytes,
      etag
    );
    let rng = seed;
    const random = (bound) => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng % bound;
    };
    const rows = [];
    for (const length of [1024, 4096, 65536, 1048576]) {
      for (const kind of ['aligned', 'unaligned', 'cross-frame', 'random']) {
        for (let index = 0; index < 16; index++) {
          const boundary = (1 + random(Math.floor((size - length) / chunk) - 1)) * chunk;
          const offset = {
            aligned: boundary,
            unaligned: boundary + 13,
            'cross-frame': boundary - Math.min(chunk, length / 2),
            random: random(size - length + 1),
          }[kind];
          const target = await input.read(offset, length);
          const first = Math.floor(offset / chunk);
          const last = Math.floor((offset + length - 1) / chunk);
          const expectedReads = [[0, 52]];
          for (let i = first; i <= last; i++) {
            expectedReads.push([52 + i * (chunk + 16), Math.min(chunk, size - i * chunk) + 16]);
          }
          for (const [adapter, backing] of index % 2
            ? [
                ['http', http],
                ['local', local],
              ]
            : [
                ['local', local],
                ['http', http],
              ]) {
            served = [];
            const reads = [];
            let verified = 0;
            const start = performance.now();
            const details = await decryptRange(
              {
                size: backing.size,
                async read(from, count, signal) {
                  const bytes = await backing.read(from, count, signal);
                  reads.push([from, bytes.length]);
                  return bytes;
                },
              },
              {
                async write(bytes) {
                  assert.deepEqual(bytes, target.subarray(verified, verified + bytes.length));
                  verified += bytes.length;
                },
                async commit() {
                  assert.equal(verified, length);
                },
                async abort() {},
              },
              key,
              offset,
              length,
              { expectedId: id }
            );
            const ms = performance.now() - start;
            assert.deepEqual(reads, expectedReads);
            if (adapter === 'http') assert.deepEqual(served, expectedReads);
            assert.equal(
              details.retrievedBytes,
              reads.reduce((sum, [, count]) => sum + count, 0)
            );
            rows.push({
              adapter,
              seed,
              size,
              chunk,
              kind,
              index,
              offset,
              length,
              ms,
              archiveBytes,
              bytes: details.retrievedBytes,
              reads,
              wirePayloadBytes: adapter === 'http' ? details.retrievedBytes : null,
            });
          }
        }
      }
    }
    await appendFile(output, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    console.log(`${chunk / 1024} KiB: ${rows.length} verified queries`);
    const closed = once(server, 'close');
    server.close();
    await closed;
    server = undefined;
  }
} finally {
  server?.closeAllConnections();
  server?.close();
  await rm(profile, { recursive: true, force: true });
}
