import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { encrypt, decrypt, decryptRange, blobSource } from './build/nextjs-frontend/lib/authenticated-streaming/index.js';
import { synthetic } from './build/benchmarks/authenticated-streaming/synthetic.js';

const C = 65536;
const source = bytes => blobSource(new Blob([bytes]));
function collector() {
  const chunks = [];
  return {
    committed: false,
    aborted: false,
    async write(bytes) { chunks.push(bytes.slice()); },
    async commit() { this.committed = true; },
    async abort() { this.aborted = true; chunks.length = 0; },
    bytes: () => Buffer.concat(chunks),
  };
}

async function fixture(length = 2 * C + 17) {
  const input = await synthetic(length).read(0, length);
  const archive = collector();
  const result = await encrypt(source(input), archive, C);
  return { input, bytes: archive.bytes(), ...result };
}

for (const length of [0, 1, 1024, C - 1, C, C + 1, 3 * C, 3 * C + 21]) {
  test(`round trip ${length} bytes`, async () => {
    const { input, bytes, key, id, peakFrameBytes } = await fixture(length);
    const output = collector();
    await decrypt(source(bytes), output, key, { expectedId: id });
    assert.deepEqual(output.bytes(), Buffer.from(input));
    assert.equal(output.committed, true);
    assert.equal(bytes.length, 52 + length + Math.ceil(length / C) * 16);
    assert.ok(peakFrameBytes <= 2 * C + 16);
    assert.deepEqual(key.usages, ['decrypt']);
    assert.equal(key.extractable, false);
  });
}

function referenceArchive(changes = () => {}) {
  const raw = Buffer.alloc(32, 7);
  const body = Buffer.alloc(36, 0);
  body.set([66, 66, 65, 49, 1, 1]);
  body.writeBigUInt64BE(3n, 24);
  body.writeUInt32BE(C, 32);
  changes(body);
  const seal = (position, plaintext, aad) => {
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(position, 8);
    const cipher = createCipheriv('aes-256-gcm', raw, nonce);
    cipher.setAAD(aad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  };
  const aad = Buffer.alloc(44);
  body.copy(aad);
  aad.writeUInt32BE(1, 36);
  aad.writeUInt32BE(3, 40);
  return { raw, bytes: Buffer.concat([body, seal(0, Buffer.alloc(0), body), seal(1, Buffer.from('hit'), aad)]) };
}

test('AES-256-GCM zero-key known answer and independent OpenSSL archive', async () => {
  const zeroKey = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, ['encrypt']);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) },
    zeroKey, new Uint8Array(16));
  assert.equal(Buffer.from(sealed).toString('hex'), 'cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919');
  const { raw, bytes } = referenceArchive();
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const output = collector();
  await decrypt(source(bytes), output, key);
  assert.equal(output.bytes().toString(), 'hit');
});

const flip = (bytes, index) => { bytes[index] ^= 1; return bytes; };
const frame = C + 16;
const mutations = {
  'header magic': b => flip(b, 0),
  'header tag': b => flip(b, 51),
  'header identity': b => flip(b, 8),
  'ciphertext halfway through': b => flip(b, 52 + frame),
  'data tag': b => flip(b, 52 + C),
  'truncated header': b => b.subarray(0, 51),
  'truncated ciphertext': b => b.subarray(0, 52 + 20),
  'truncated final tag': b => b.subarray(0, -1),
  'appended data': b => Buffer.concat([b, Buffer.alloc(1)]),
  'missing chunk': b => Buffer.concat([b.subarray(0, 52), b.subarray(52 + frame)]),
  'duplicated chunk': b => { b.copyWithin(52 + frame, 52, 52 + frame); return b; },
  'reordered chunks': b => Buffer.concat([b.subarray(0, 52), b.subarray(52 + frame, 52 + 2 * frame),
    b.subarray(52, 52 + frame), b.subarray(52 + 2 * frame)]),
};
for (const [name, mutate] of Object.entries(mutations)) {
  test(`rejects ${name}`, async () => {
    const { bytes, key } = await fixture();
    const output = collector();
    await assert.rejects(decrypt(source(mutate(bytes)), output, key), { name: 'ArchiveError' });
    assert.equal(output.committed, false);
    assert.equal(output.aborted, true);
    assert.equal(output.bytes().length, 0);
  });
}

for (const [name, mutate] of [
  ['version', b => { b[4] = 2; }],
  ['algorithm', b => { b[5] = 2; }],
  ['reserved bytes', b => { b[6] = 1; }],
  ['oversized plaintext', b => b.writeBigUInt64BE(2n ** 63n, 24)],
  ['oversized chunk', b => b.writeUInt32BE(0xffffffff, 32)],
]) {
  test(`rejects authenticated invalid ${name} after a fixed header read`, async () => {
    const { raw, bytes } = referenceArchive(mutate);
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const reads = [];
    await assert.rejects(decrypt({
      size: bytes.length,
      async read(offset, length) { reads.push(length); return bytes.subarray(offset, offset + length); },
    }, collector(), key), { code: 'FORMAT' });
    assert.deepEqual(reads, [52]);
  });
}

test('archive identity, wrong keys and cross-archive substitution', async () => {
  const a = await fixture();
  const b = await fixture();
  assert.notDeepEqual(a.id, b.id);
  await assert.rejects(decrypt(source(a.bytes), collector(), b.key), { code: 'AUTH' });
  await assert.rejects(decrypt(source(a.bytes), collector(), a.key, { expectedId: b.id }), { code: 'AUTH' });
  b.bytes.copy(a.bytes, 52, 52, 52 + frame);
  await assert.rejects(decryptRange(source(a.bytes), collector(), a.key, 0, 1), { code: 'AUTH' });
});

test('seeded range properties and exact read accounting', async () => {
  const { input, bytes, key } = await fixture();
  for (let i = 0; i < 64; i++) {
    const offset = (2027 + i * 40507) % input.length;
    const length = Math.min(i * 19, input.length - offset);
    const calls = [];
    const output = collector();
    const result = await decryptRange({
      size: bytes.length,
      async read(start, count) { calls.push([start, count]); return bytes.subarray(start, start + count); },
    }, output, key, offset, length);
    assert.deepEqual(output.bytes(), Buffer.from(input.subarray(offset, offset + length)));
    const expected = [[0, 52]];
    if (length) {
      for (let p = Math.floor(offset / C); p <= Math.floor((offset + length - 1) / C); p++) {
        expected.push([52 + p * frame, Math.min(C, input.length - p * C) + 16]);
      }
    }
    assert.deepEqual(calls, expected);
    assert.equal(result.retrievedBytes, expected.reduce((sum, [, n]) => sum + n, 0));
  }
  await assert.rejects(decryptRange(source(bytes), collector(), key, Number.MAX_SAFE_INTEGER, 1), { code: 'RANGE' });
});

test('random payloads and seeded dimensions', async () => {
  for (let i = 0; i < 12; i++) {
    const chunk = C + i * 391;
    const bytes = randomBytes((2027 + i * 12347) % (3 * C));
    const archive = collector();
    const out = collector();
    const { key } = await encrypt(source(bytes), archive, chunk);
    await decrypt(source(archive.bytes()), out, key);
    assert.deepEqual(out.bytes(), bytes);
  }
});

test('backpressure and cancellation stop reads and abort the sink', async () => {
  const ctrl = new AbortController();
  const out = collector();
  let reads = 0;
  let unblock;
  let entered;
  const writing = new Promise(resolve => { entered = resolve; });
  out.write = async bytes => {
    if (bytes.length !== 52) {
      entered();
      await new Promise(resolve => { unblock = resolve; });
    }
  };
  const operation = encrypt({
    size: 3 * C,
    async read() { reads++; return new Uint8Array(C); },
  }, out, C, { signal: ctrl.signal });
  await writing;
  assert.equal(reads, 1);
  ctrl.abort();
  unblock();
  await assert.rejects(operation, { code: 'CANCELLED' });
  assert.equal(reads, 1);
  assert.equal(out.aborted, true);
});

for (const mode of ['read', 'write', 'commit', 'cleanup', 'short']) {
  test(`handles ${mode} failures`, async () => {
    const out = collector();
    const fail = async () => { throw new Error(mode); };
    if (mode === 'write' || mode === 'cleanup') out.write = fail;
    if (mode === 'commit') out.commit = fail;
    if (mode === 'cleanup') out.abort = fail;
    await assert.rejects(encrypt({
      size: 1,
      read: mode === 'read' ? fail : async () => new Uint8Array(mode === 'short' ? 0 : 1),
    }, out, C), { code: 'IO' });
    assert.equal(out.aborted, mode !== 'cleanup');
  });
}

test('HTTP range adapter validates response and cancels invalid bodies', async t => {
  const { httpRangeSource } = await import('./build/nextjs-frontend/lib/authenticated-streaming/http-range.js');
  const adapter = httpRangeSource('https://example.invalid/archive', 1024, '"version1"');
  const signal = new AbortController().signal;
  const headers = { 'Content-Range': 'bytes 2-4/1024', ETag: '"version1"' };
  let response;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.invalid/archive');
    assert.equal(options.headers.Range, 'bytes=2-4');
    assert.equal(options.headers['If-Match'], '"version1"');
    assert.equal(options.signal, signal);
    return response;
  });
  response = new Response(Uint8Array.of(2, 3, 4), { status: 206, headers });
  assert.deepEqual(await adapter.read(2, 3, signal), Uint8Array.of(2, 3, 4));
  response = new Response(Uint8Array.of(2, 3), { status: 206, headers });
  await assert.rejects(adapter.read(2, 3, signal), { code: 'IO' });
  response = new Response(Uint8Array.of(2, 3, 4, 5), { status: 206, headers });
  await assert.rejects(adapter.read(2, 3, signal), { code: 'IO' });
  for (const [status, responseHeaders] of [
    [200, headers], [206, { ...headers, ETag: '"version2"' }], [206, { ...headers, 'Content-Range': 'bytes 0-2/1024' }],
  ]) {
    let cancelled = false;
    response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
      status, headers: responseHeaders,
    });
    await assert.rejects(adapter.read(2, 3, signal), { code: 'IO' });
    assert.equal(cancelled, true);
  }
  await assert.rejects(adapter.read(1023, 3, signal), { code: 'RANGE' });
  assert.throws(() => httpRangeSource('https://example.invalid', 10, 'W/"weak"'), { code: 'RANGE' });
  assert.equal(fetchMock.mock.callCount(), 6);
});

test('WritableStream sink closes after successful completion and aborts on errors', async () => {
  const { writableSink } = await import('./build/nextjs-frontend/lib/authenticated-streaming/index.js');
  const output = collector();
  await encrypt(source(Uint8Array.of(1)), writableSink(new WritableStream({
    write: bytes => output.write(bytes),
    close: () => output.commit(),
  })), C);
  assert.equal(output.committed, true);
  assert.equal(output.bytes().length, 69);
  await assert.rejects(encrypt(source(new Uint8Array()), writableSink(new WritableStream({
    abort: reason => output.abort(reason),
  })), -1), { code: 'FORMAT' });
  assert.equal(output.aborted, true);
});

function fragmentedBytes(input, seed) {
  let offset = 0;
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      await Promise.resolve();
      const request = controller.byobRequest;
      if (offset === input.length) {
        controller.close();
        request.respond(0);
        return;
      }
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const length = Math.min(1 + seed % 2048, request.view.byteLength, input.length - offset);
      request.view.set(input.subarray(offset, offset + length));
      offset += length;
      request.respond(length);
    },
  });
}

test('fragmented BYOB input and archive round trip with seeded boundaries', async () => {
  const { encryptByteStream, decryptByteStream } =
    await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  for (const length of [0, 1, C - 1, C, C + 1, 2 * C + 7]) {
    const bytes = await synthetic(length).read(0, length);
    const input = fragmentedBytes(bytes, 2027);
    const archive = collector();
    const { key, id } = await encryptByteStream(input, length, archive, C);
    assert.equal(input.locked, false);
    const received = fragmentedBytes(archive.bytes(), 42);
    const output = collector();
    await decryptByteStream(received, archive.bytes().length, output, key, { expectedId: id });
    assert.equal(received.locked, false);
    assert.deepEqual(output.bytes(), Buffer.from(bytes));
  }
});

test('BYOB input refuses truncated and trailing archives before commit', async () => {
  const { decryptByteStream, encryptByteStream } =
    await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  const { bytes, key } = await fixture(C + 1);
  for (const [input, code] of [
    [bytes.subarray(0, -1), 'IO'],
    [Buffer.concat([bytes, Buffer.of(3)]), 'FORMAT'],
  ]) {
    const stream = fragmentedBytes(input, 2027);
    const output = collector();
    await assert.rejects(decryptByteStream(stream, bytes.length, output, key), { code });
    assert.equal(output.aborted, true);
    assert.equal(output.committed, false);
    assert.equal(stream.locked, false);
  }
  const out = collector();
  await assert.rejects(encryptByteStream(fragmentedBytes(Uint8Array.of(1), 2027), 0, out, C),
    { code: 'FORMAT' });
  assert.equal(out.committed, false);
});

test('BYOB cancellation interrupts a pending source read and releases it', async () => {
  const { encryptByteStream } = await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  const controller = new AbortController();
  let cancelled = false;
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  const stream = new ReadableStream({
    type: 'bytes',
    pull() { started(); },
    cancel() { cancelled = true; },
  });
  const out = collector();
  const operation = encryptByteStream(stream, 1, out, C, { signal: controller.signal });
  await reading;
  controller.abort();
  await assert.rejects(operation, { code: 'CANCELLED' });
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
  assert.equal(out.aborted, true);
});

test('BYOB rejects an ordinary stream and aborts its destination', async () => {
  const { encryptByteStream } = await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  const out = collector();
  await assert.rejects(encryptByteStream(new ReadableStream(), 0, out, C), { code: 'IO' });
  assert.equal(out.aborted, true);
});

test('maximum declared archive produces a bounded header and stops on cancellation', async () => {
  const limit = 8 * 1024 ** 3;
  const abort = new AbortController();
  let header;
  let reads = 0;
  const destination = collector();
  destination.write = async bytes => {
    header = bytes.slice();
    abort.abort();
  };
  const input = { size: limit, async read() { reads++; throw new Error('unexpected read'); } };
  await assert.rejects(encrypt(input, destination, C, { signal: abort.signal }), { code: 'CANCELLED' });
  assert.equal(reads, 0);
  assert.equal(destination.aborted, true);
  assert.equal(header.byteLength, 52);
  const view = new DataView(header.buffer);
  assert.equal(view.getBigUint64(24), BigInt(limit));
  assert.equal(view.getUint32(32), C);
  assert.equal(limit / view.getUint32(32), 131072);
  await assert.rejects(encrypt({ ...input, size: limit + 1 }, collector(), C), { code: 'FORMAT' });
  assert.equal(reads, 0);
});

test('reports an input cancellation failure while preserving the primary error', async () => {
  const { encryptByteStream } = await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  const stream = new ReadableStream({
    type: 'bytes',
    cancel() { throw new Error('upstream cleanup failed'); },
  });
  const out = collector();
  await assert.rejects(encryptByteStream(stream, 1, out, -1), error => {
    assert.equal(error.code, 'FORMAT');
    assert.equal(error.cause.errors[0].code, 'FORMAT');
    assert.match(error.cause.errors[1].message, /upstream cleanup failed/);
    return true;
  });
  assert.equal(out.aborted, true);
  assert.equal(stream.locked, false);
});

test('BYOB cancellation during final EOF verification prevents publication', async () => {
  const { encryptByteStream } = await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  const controller = new AbortController();
  let started;
  const checkingEnd = new Promise(resolve => { started = resolve; });
  const stream = new ReadableStream({ type: 'bytes', pull() { started(); } });
  const out = collector();
  const operation = encryptByteStream(stream, 0, out, C, { signal: controller.signal });
  await checkingEnd;
  controller.abort();
  await assert.rejects(operation, { code: 'CANCELLED' });
  assert.equal(out.committed, false);
  assert.equal(out.aborted, true);
  assert.equal(stream.locked, false);
});

test('exact reads may reuse their backing buffer after each read', async () => {
  const { input, bytes, key, id } = await fixture();
  const scratch = new Uint8Array(C + 16);
  const output = collector();
  await decrypt({
    size: bytes.length,
    async read(offset, length) {
      scratch.set(bytes.subarray(offset, offset + length));
      return scratch.subarray(0, length);
    },
  }, output, key, { expectedId: id });
  assert.deepEqual(output.bytes(), Buffer.from(input));
});

test('a sink may consume the header buffer after staging it', async () => {
  const archive = collector();
  const write = archive.write;
  archive.write = async bytes => {
    await write(bytes);
    bytes.fill(0);
  };
  const { key } = await encrypt(source(Uint8Array.of(12)), archive, C);
  const output = collector();
  await decrypt(source(archive.bytes()), output, key);
  assert.deepEqual(output.bytes(), Buffer.from([12]));
});

test('retry after commit failure starts a new archive with new key material', async () => {
  const input = source(Uint8Array.of(7));
  const first = collector();
  let unpublished;
  first.commit = async () => {
    unpublished = first.bytes();
    throw new Error('Publication failed');
  };
  await assert.rejects(encrypt(input, first, C), { code: 'IO' });
  assert.equal(first.aborted, true);
  const second = collector();
  const { key, id } = await encrypt(input, second, C);
  assert.notDeepEqual(unpublished.subarray(8, 24), Buffer.from(id));
  await assert.rejects(decrypt(source(unpublished), collector(), key), { code: 'AUTH' });
  await decrypt(source(second.bytes()), collector(), key);
});

test('writable sink releases its lock after commit, abort, and underlying failures', async () => {
  const { writableSink } = await import('./build/nextjs-frontend/lib/authenticated-streaming/index.js');
  for (const mode of ['success', 'abort', 'close-error', 'abort-error']) {
    const stream = new WritableStream({
      close() { if (mode === 'close-error') throw new Error('close failed'); },
      abort() { if (mode === 'abort-error') throw new Error('abort failed'); },
    });
    const operation = encrypt(source(Uint8Array.of(1)), writableSink(stream), mode.includes('abort') ? -1 : C);
    if (mode === 'success') await operation;
    else await assert.rejects(operation, { code: mode === 'close-error' ? 'IO' : 'FORMAT' });
    assert.equal(stream.locked, false, mode);
  }
});

test('byte stream setup preserves the initialization and cleanup failures', async () => {
  const { encryptByteStream } = await import('./build/nextjs-frontend/lib/authenticated-streaming/byte-stream.js');
  const cleanup = new Error('abort failed');
  const output = collector();
  output.abort = async () => { throw cleanup; };
  await assert.rejects(encryptByteStream(new ReadableStream(), 0, output, C), error => {
    assert.equal(error.code, 'IO');
    assert.equal(error.cause.errors[0].code, 'IO');
    assert.equal(error.cause.errors[1], cleanup);
    return true;
  });
});

test('HTTP range rejects encoding and retains errors when cancelling a bad body fails', async t => {
  const { httpRangeSource } = await import('./build/nextjs-frontend/lib/authenticated-streaming/http-range.js');
  const adapter = httpRangeSource('https://example.invalid/archive', 3, '""');
  const cleanup = new Error('body cancellation failed');
  const headers = { 'Content-Range': 'bytes 0-2/3', ETag: '""' };
  const mock = t.mock.method(globalThis, 'fetch');
  for (const invalidHeaders of [{ ...headers, 'Content-Encoding': 'gzip' }, headers]) {
    let body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(4)); },
      cancel() { throw cleanup; },
    });
    mock.mock.mockImplementation(async () => new Response(body, { status: 206, headers: invalidHeaders }));
    await assert.rejects(adapter.read(0, 3), error => {
      assert.equal(error.code, 'IO');
      assert.equal(error.cause.errors[0].code, 'IO');
      assert.equal(error.cause.errors[1], cleanup);
      return true;
    });
    assert.equal(body.locked, false);
  }
});

test('rejects an incompatible key before reading source data', async () => {
  for (const [algorithm, length, usages] of [
    ['AES-CBC', 32, ['decrypt']],
    ['AES-GCM', 16, ['decrypt']],
    ['AES-GCM', 32, ['encrypt']],
  ]) {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(length), algorithm, false, usages);
    const output = collector();
    await assert.rejects(decrypt({
      size: 52,
      async read() { assert.fail('source was read with an incompatible key'); },
    }, output, key), { code: 'AUTH' });
    assert.equal(output.aborted, true);
  }
});

test('progress-triggered cancellation prevents publication after the last frame', async () => {
  const bytes = Uint8Array.of(9);
  const archive = collector();
  const sealController = new AbortController();
  await assert.rejects(encrypt(source(bytes), archive, C, {
    signal: sealController.signal,
    progress(total) { assert.equal(total, 1); sealController.abort(); },
  }), { code: 'CANCELLED' });
  assert.equal(archive.committed, false);
  const valid = collector();
  const { key } = await encrypt(source(bytes), valid, C);
  const destination = collector();
  const openController = new AbortController();
  await assert.rejects(decrypt(source(valid.bytes()), destination, key, {
    signal: openController.signal,
    progress(total) { assert.equal(total, 1); openController.abort(); },
  }), { code: 'CANCELLED' });
  assert.equal(destination.committed, false);
  assert.equal(destination.bytes().length, 0);
});

test('sparse independent final frame at 8 GiB keeps exact offsets and counters', async () => {
  const size = 8 * 1024 ** 3;
  const count = size / C;
  const raw = Buffer.alloc(32, 5);
  const body = Buffer.alloc(36);
  body.set([66, 66, 65, 49, 1, 1]);
  body.writeBigUInt64BE(BigInt(size), 24);
  body.writeUInt32BE(C, 32);
  function seal(counter, plaintext, aad) {
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(counter, 8);
    const cipher = createCipheriv('aes-256-gcm', raw, nonce).setAAD(aad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }
  const header = Buffer.concat([body, seal(0, Buffer.alloc(0), body)]);
  const aad = Buffer.alloc(44);
  body.copy(aad);
  aad.writeUInt32BE(count, 36);
  aad.writeUInt32BE(C, 40);
  const frame = seal(count, Buffer.alloc(C, 42), aad);
  const reads = [];
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const output = collector();
  await decryptRange({
    size: 52 + size + count * 16,
    async read(offset, length) {
      reads.push([offset, length]);
      return Uint8Array.from(offset === 0 ? header : frame);
    },
  }, output, key, size - 1, 1);
  assert.deepEqual(reads, [[0, 52], [52 + (count - 1) * (C + 16), C + 16]]);
  assert.deepEqual(output.bytes(), Buffer.from([42]));
});
