import { ArchiveError, decrypt, encrypt, type Options, type Sink, type Source } from './index.js';

/** The stream must be constructed with type: 'bytes' so that reads can be capped. */
export function encryptByteStream(stream: ReadableStream<Uint8Array>, size: number, sink: Sink,
                                  chunkSize?: number, options: Options = {}) {
  return withByteStream(stream, size, sink, options.signal,
    (source, destination) => encrypt(source, destination, chunkSize, options));
}

export function decryptByteStream(stream: ReadableStream<Uint8Array>, size: number, sink: Sink,
                                  key: CryptoKey, options: Options & { expectedId?: Uint8Array } = {}) {
  return withByteStream(stream, size, sink, options.signal,
    (source, destination) => decrypt(source, destination, key, options));
}

async function withByteStream<T>(stream: ReadableStream<Uint8Array>, size: number, sink: Sink,
                                 signal: AbortSignal | undefined,
                                 run: (source: Source, destination: Sink) => Promise<T>): Promise<T> {
  let reader: ReadableStreamBYOBReader;
  try {
    reader = stream.getReader({ mode: 'byob' });
  } catch (cause) {
    const error = new ArchiveError('IO', 'Expected an unlocked readable byte stream', cause);
    try {
      await sink.abort(error);
    } catch (cleanup) {
      throw new ArchiveError('IO', 'Byte stream setup and destination cleanup failed',
        new AggregateError([error, cleanup]));
    }
    throw error;
  }
  let position = 0;
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    cancellation ??= reader.cancel(signal?.reason);
    // The cleanup path awaits the same promise after the pending read settles.
    void cancellation.catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });

  function checkCancellation() {
    if (signal?.aborted) throw new ArchiveError('CANCELLED', 'Operation cancelled', signal.reason);
  }

  const source: Source = {
    size,
    async read(offset, length) {
      if (offset !== position) throw new ArchiveError('RANGE', 'Sequential byte stream offset mismatch');
      let buffer = new ArrayBuffer(length);
      let filled = 0;
      while (filled < length) {
        checkCancellation();
        const { done, value } = await reader.read(new Uint8Array(buffer, filled));
        checkCancellation();
        if (done) throw new ArchiveError('IO', 'Byte stream ended before its declared length');
        buffer = value.buffer as ArrayBuffer;
        filled += value.byteLength;
      }
      position += length;
      return new Uint8Array(buffer);
    },
  };

  try {
    return await run(source, {
      write: (bytes, writeSignal) => sink.write(bytes, writeSignal),
      async commit() {
        const { done } = await reader.read(new Uint8Array(1));
        checkCancellation();
        if (!done) throw new ArchiveError('FORMAT', 'Unexpected trailing bytes in the stream');
        await sink.commit();
      },
      abort: reason => sink.abort(reason),
    });
  } catch (error) {
    try {
      await (cancellation ?? reader.cancel(error));
    } catch (cleanup) {
      throw new ArchiveError(error instanceof ArchiveError ? error.code : 'IO',
        'Archive operation and input cleanup failed', new AggregateError([error, cleanup]));
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
