import { ArchiveError, type Source } from './index.js';

const MAX_READ = 8 * 1024 ** 2 + 16;

/** The caller supplies the size and strong ETag for a fixed object version. */
export function httpRangeSource(url: string, size: number, etag: string): Source {
  if (!Number.isSafeInteger(size) || size < 0 || !/^"[\x21\x23-\x7e]*"$/.test(etag)) {
    throw new ArchiveError('RANGE', 'Expected an exact object size and strong ETag');
  }
  return {
    size,
    async read(offset, length, signal) {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
          offset < 0 || length <= 0 || length > MAX_READ || length > size - offset) {
        throw new ArchiveError('RANGE', 'Invalid HTTP byte range');
      }
      const end = offset + length - 1;
      const response = await fetch(url, {
        headers: { Range: `bytes=${offset}-${end}`, 'If-Match': etag },
        signal,
        redirect: 'error',
        cache: 'no-store',
      });
      const { headers, body } = response;
      const encoding = headers.get('Content-Encoding');
      if (response.status !== 206 || headers.get('Content-Range') !== `bytes ${offset}-${end}/${size}` ||
          headers.get('ETag') !== etag || (encoding && encoding !== 'identity') || !body) {
        const error = new ArchiveError('IO', 'Server did not return the exact versioned byte range');
        try {
          await body?.cancel();
        } catch (cleanup) {
          throw new ArchiveError('IO', error.message, new AggregateError([error, cleanup]));
        }
        throw error;
      }

      const reader = body.getReader();
      try {
        const result = new Uint8Array(length);
        let position = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.length > length - position) throw new ArchiveError('IO', 'Oversized HTTP byte range');
          result.set(value, position);
          position += value.length;
        }
        if (position !== length) throw new ArchiveError('IO', 'Truncated HTTP byte range');
        return result;
      } catch (error) {
        try {
          await reader.cancel();
        } catch (cleanup) {
          throw new ArchiveError('IO', 'HTTP range read and response cleanup failed',
            new AggregateError([error, cleanup]));
        }
        throw error;
      } finally {
        reader.releaseLock();
      }
    },
  };
}
