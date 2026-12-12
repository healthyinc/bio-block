import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blobSource, decryptRange, encrypt } from './build/nextjs-frontend/lib/authenticated-streaming/index.js';
import { httpRangeSource } from './build/nextjs-frontend/lib/authenticated-streaming/http-range.js';
import { synthetic } from './build/benchmarks/authenticated-streaming/synthetic.js';

test('live HTTP server delivers only versioned authenticated frames', async t => {
  const chunk = 65536;
  const input = await synthetic(chunk * 4).read(0, chunk * 4);
  const frames = [];
  const { key, id } = await encrypt(blobSource(new Blob([input])), {
    async write(bytes) { frames.push(bytes); },
    async commit() {},
    async abort() {},
  }, chunk);
  const archive = Buffer.concat(frames);
  const etag = '"local-test-v1"';
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.headers.range, req.headers['if-match']]);
    if (req.url === '/full') {
      res.writeHead(200).end(archive);
      return;
    }
    if (req.headers['if-match'] !== etag) {
      res.writeHead(412).end();
      return;
    }
    const [, from, through] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range) ?? [];
    if (from === undefined || Number(through) >= archive.length) {
      res.writeHead(416).end();
      return;
    }
    res.writeHead(206, { ETag: etag, 'Content-Range': `bytes ${from}-${through}/${archive.length}` });
    res.end(archive.subarray(Number(from), Number(through) + 1));
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    if (process.env.BIO_ALLOW_NO_LISTEN === '1' && error.code === 'EPERM') {
      t.skip('Sandbox disallows loopback listener');
      return;
    }
    throw error;
  }
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const output = [];
  const result = await decryptRange(httpRangeSource(url, archive.length, etag), {
    async write(bytes) { output.push(bytes); },
    async commit() {},
    async abort() { output.length = 0; },
  }, key, chunk - 12, 24, { expectedId: id });
  assert.deepEqual(Buffer.concat(output), Buffer.from(input.subarray(chunk - 12, chunk + 12)));
  assert.equal(result.retrievedBytes, 52 + 2 * (chunk + 16));
  assert.deepEqual(calls, [
    ['bytes=0-51', etag],
    [`bytes=52-${52 + chunk + 15}`, etag],
    [`bytes=${52 + chunk + 16}-${52 + 2 * (chunk + 16) - 1}`, etag],
  ]);
  await assert.rejects(httpRangeSource(url + '/full', archive.length, etag).read(0, 52), { code: 'IO' });
  await assert.rejects(httpRangeSource(url, archive.length, '"different-version"').read(0, 52), { code: 'IO' });
});
