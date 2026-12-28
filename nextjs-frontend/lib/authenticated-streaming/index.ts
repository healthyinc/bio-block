export interface Source {
  readonly size: number;
  // Return exactly length bytes from a stable snapshot.
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
}

export interface Sink {
  write(bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  commit(): Promise<void>;
  abort(reason: unknown): Promise<void>;
}

export interface Options {
  signal?: AbortSignal;
  progress?: (bytes: number) => void;
}

export class ArchiveError extends Error {
  constructor(readonly code: 'FORMAT' | 'AUTH' | 'RANGE' | 'IO' | 'CANCELLED', message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ArchiveError';
  }
}

const BODY = 36;
const TAG = 16;
const HEADER = BODY + TAG;
const LIMIT = 8 * 1024 ** 3;

function layout(size: number, chunk: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > LIMIT ||
      !Number.isSafeInteger(chunk) || chunk < 65536 || chunk > 8 * 1024 ** 2) {
    throw new ArchiveError('FORMAT', 'Unsupported archive dimensions');
  }
  const count = Math.ceil(size / chunk);
  return { size, chunk, count, archiveBytes: HEADER + size + count * TAG };
}

function check(signal?: AbortSignal) {
  if (signal?.aborted) throw new ArchiveError('CANCELLED', 'Operation cancelled', signal.reason);
}

function params(body: Uint8Array<ArrayBuffer>, counter: number, length: number): AesGcmParams {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, counter);
  if (counter === 0) return { name: 'AES-GCM', iv, additionalData: body, tagLength: 128 };
  const aad = new Uint8Array(BODY + 8);
  aad.set(body);
  const view = new DataView(aad.buffer);
  view.setUint32(BODY, counter);
  view.setUint32(BODY + 4, length);
  return { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 };
}

async function open(key: CryptoKey, spec: AesGcmParams, bytes: Uint8Array<ArrayBuffer>) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt(spec, key, bytes));
  } catch (cause) {
    throw new ArchiveError('AUTH', 'Archive authentication failed', cause);
  }
}

async function read(source: Source, offset: number, length: number, signal?: AbortSignal) {
  check(signal);
  const bytes = await source.read(offset, length, signal);
  check(signal);
  if (bytes.length !== length) throw new ArchiveError('IO', 'Short source read');
  return bytes;
}

async function transaction<T>(sink: Sink, options: Options, run: () => Promise<T>) {
  try {
    check(options.signal);
    const result = await run();
    check(options.signal);
    await sink.commit();
    return result;
  } catch (cause) {
    const error = cause instanceof ArchiveError ? cause : options.signal?.aborted
      ? new ArchiveError('CANCELLED', 'Operation cancelled', cause)
      : new ArchiveError('IO', 'Archive operation failed', cause);
    try {
      await sink.abort(error);
    } catch (cleanup) {
      throw new ArchiveError(error.code, 'Archive operation and destination cleanup failed',
        new AggregateError([error, cleanup]));
    }
    throw error;
  }
}

async function write(sink: Sink, bytes: Uint8Array, options: Options) {
  check(options.signal);
  await sink.write(bytes, options.signal);
  check(options.signal);
}

export function encrypt(source: Source, sink: Sink, chunkSize = 1024 ** 2, options: Options = {}) {
  return transaction(sink, options, async () => {
    const info = layout(source.size, chunkSize);
    const header = new Uint8Array(HEADER);
    const body = new Uint8Array(BODY);
    body.set([66, 66, 65, 49, 1, 1]);
    const id = crypto.getRandomValues(new Uint8Array(16));
    body.set(id, 8);
    const view = new DataView(body.buffer);
    view.setBigUint64(24, BigInt(info.size));
    view.setUint32(32, info.chunk);

    const bytes = crypto.getRandomValues(new Uint8Array(32));
    let key: CryptoKey;
    let decryptKey: CryptoKey;
    try {
      key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt']);
      decryptKey = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
    } finally {
      bytes.fill(0);
    }
    header.set(body);
    header.set(new Uint8Array(await crypto.subtle.encrypt(params(body, 0, 0), key, new Uint8Array())), BODY);
    await write(sink, header, options);
    let peakFrameBytes = 0;
    for (let i = 0; i < info.count; i++) {
      const offset = i * info.chunk;
      const length = Math.min(info.chunk, info.size - offset);
      const input = await read(source, offset, length, options.signal);
      const frame = new Uint8Array(await crypto.subtle.encrypt(params(body, i + 1, length), key, input));
      peakFrameBytes = Math.max(peakFrameBytes, input.length + frame.length);
      await write(sink, frame, options);
      options.progress?.(offset + length);
    }
    return { key: decryptKey, id, archiveBytes: info.archiveBytes, peakFrameBytes };
  });
}

async function authenticate(source: Source, key: CryptoKey, options: Options & { expectedId?: Uint8Array }) {
  if (key.algorithm.name !== 'AES-GCM' || (key.algorithm as AesKeyAlgorithm).length !== 256 ||
      !key.usages.includes('decrypt')) throw new ArchiveError('AUTH', 'Expected an AES-256-GCM decryption key');
  if (!Number.isSafeInteger(source.size) || source.size < HEADER) {
    throw new ArchiveError('FORMAT', 'Truncated archive header or invalid source size');
  }
  const header = await read(source, 0, HEADER, options.signal);
  const body = header.slice(0, BODY);
  await open(key, params(body, 0, 0), header.subarray(BODY));
  if ([66, 66, 65, 49, 1, 1, 0, 0].some((value, index) => value !== body[index])) {
    throw new ArchiveError('FORMAT', 'Unsupported archive format');
  }
  const view = new DataView(body.buffer, body.byteOffset, BODY);
  const info = layout(Number(view.getBigUint64(24)), view.getUint32(32));
  if (source.size !== info.archiveBytes) throw new ArchiveError('FORMAT', 'Unexpected archive size');
  const id = body.slice(8, 24);
  if (options.expectedId &&
      (options.expectedId.length !== id.length || id.some((value, index) => value !== options.expectedId![index]))) {
    throw new ArchiveError('AUTH', 'Unexpected archive identity');
  }
  return { ...info, body, id };
}

type ReadOptions = Options & { expectedId?: Uint8Array };

async function retrieve(source: Source, sink: Sink, key: CryptoKey, options: ReadOptions,
                        range?: { offset: number; length: number }) {
  return transaction(sink, options, async () => {
    const info = await authenticate(source, key, options);
    const { offset, length } = range ?? { offset: 0, length: info.size };
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 0 || offset > info.size || length > info.size - offset) {
      throw new ArchiveError('RANGE', 'Invalid plaintext range');
    }
    const end = offset + length;
    let peakFrameBytes = 0;
    let retrievedBytes = HEADER;
    let reads = 1;
    let written = 0;
    for (let i = Math.floor(offset / info.chunk); length > 0 && i * info.chunk < end; i++) {
      const start = i * info.chunk;
      const frameLength = Math.min(info.chunk, info.size - start);
      const frame = await read(source, HEADER + i * (info.chunk + TAG), frameLength + TAG, options.signal);
      const plain = await open(key, params(info.body, i + 1, frameLength), frame);
      const selected = plain.subarray(Math.max(0, offset - start), Math.min(frameLength, end - start));
      peakFrameBytes = Math.max(peakFrameBytes, frame.length + plain.length);
      retrievedBytes += frame.length;
      reads++;
      await write(sink, selected, options);
      written += selected.length;
      options.progress?.(written);
    }
    return { id: info.id, peakFrameBytes, retrievedBytes, reads };
  });
}

export function decrypt(source: Source, sink: Sink, key: CryptoKey, options: ReadOptions = {}) {
  return retrieve(source, sink, key, options);
}

export function decryptRange(source: Source, sink: Sink, key: CryptoKey,
                             offset: number, length: number, options: ReadOptions = {}) {
  return retrieve(source, sink, key, options, { offset, length });
}

export function blobSource(blob: Blob): Source {
  return {
    size: blob.size,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

export function writableSink(stream: WritableStream<Uint8Array>): Sink {
  const writer = stream.getWriter();
  return {
    write: bytes => writer.write(bytes),
    async commit() {
      await writer.close();
      writer.releaseLock();
    },
    async abort(reason) {
      try {
        await writer.abort(reason);
      } finally {
        writer.releaseLock();
      }
    },
  };
}
