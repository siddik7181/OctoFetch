// Parallel range download. No chrome.* calls here, so the test runs it in Node.

// Chrome opens at most 6 HTTP/1.1 connections to a server, so more parts would only queue.
export const PARTS = 6;

// 'no-store' also keeps Chrome's cache from making requests for one URL wait on each other.
const request = (url, headers, signal) =>
  fetch(url, { headers, signal, credentials: 'include', cache: 'no-store' });

// Address (after redirects), size and version tag if the server serves byte ranges, otherwise null.
export async function probe(url) {
  const res = await request(url, { Range: 'bytes=0-0' }, AbortSignal.timeout(5000));
  res.body?.cancel();
  const size = Number(res.headers.get('Content-Range')?.match(/^bytes 0-0\/(\d+)$/)?.[1]);
  if (res.status !== 206 || !size) return null;
  const etag = res.headers.get('ETag');
  return { url: res.url, size, version: etag && !etag.startsWith('W/') ? etag : res.headers.get('Last-Modified') };
}

export function splitRanges(size, parts = PARTS) {
  const step = Math.ceil(size / parts);
  return Array.from({ length: Math.ceil(size / step) }, (_, i) => [i * step, Math.min(size, (i + 1) * step) - 1]);
}

// A connection that sends nothing for this long is treated as dead.
const STALL_MS = 30_000;
// Tries in a row while nothing at all arrives. The waits (1, 2, 4, 8, 16, 30 s) add up to about a minute.
const RETRIES = 6;

const pause = (ms, signal) => new Promise(done => {
  const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); done(); };
  const timer = setTimeout(finish, ms);
  signal.addEventListener('abort', finish);
});

// Downloads one range, reconnecting from the byte where it stopped. `progress` is shared by all parts.
// `refresh` returns a new address for the file, for signed links that expire during a long download.
async function downloadRange({ url, size, version, start, end, sink, progress, onBytes, refresh, signal, stallMs, retryMs }) {
  const writer = sink.getWriter();
  let received = 0;
  let failures = 0;
  let mark = 0;
  try {
    while (received < end - start + 1) {
      const silent = new AbortController();
      let timer;
      const heard = () => {
        clearTimeout(timer);
        timer = setTimeout(() => silent.abort(new Error('The connection went silent')), stallMs);
      };
      try {
        const from = start + received;
        const headers = { Range: `bytes=${from}-${end}` };
        // If the file changed since the probe, the server sends all of it (200) instead of a mixed-up part.
        if (version) headers['If-Range'] = version;
        heard();
        const res = await request(url, headers, AbortSignal.any([signal, silent.signal]));
        if (res.status !== 206 || res.headers.get('Content-Range') !== `bytes ${from}-${end}/${size}`) {
          res.body?.cancel();
          throw Object.assign(new Error(`Server answered ${res.status} to a range request`), { status: res.status });
        }
        for await (const chunk of res.body) {
          // A write error (disk full) will not be fixed by reconnecting.
          await writer.write(chunk).catch(e => { throw Object.assign(e, { fatal: true }); });
          received += chunk.byteLength;
          progress.bytes += chunk.byteLength;
          onBytes?.(chunk.byteLength);
          heard();
        }
        if (received !== end - start + 1) throw new Error('A part ended early');
      } catch (e) {
        const expired = refresh && (e.status === 403 || e.status === 410);
        const temporary = !e.status || e.status === 429 || e.status >= 500;
        if (signal.aborted || e.fatal || !(expired || temporary)) throw e;
        // While other parts are still moving, keep waiting (some servers cap connections).
        if (progress.bytes > mark) failures = 0;
        mark = progress.bytes;
        if (++failures > RETRIES) throw e;
        console.warn(`Retrying a part after: ${e.message}`);
        await pause(Math.min(retryMs * 2 ** (failures - 1), 30 * retryMs), signal);
        signal.throwIfAborted();
        if (expired) url = (await refresh().catch(() => null)) ?? url;
      } finally {
        clearTimeout(timer);
      }
    }
    await writer.close();
  } catch (e) {
    await writer.abort().catch(() => {});
    throw e;
  }
}

// Writes each range into its own sink. Rejects if any part fails, after all parts have stopped.
// ponytail: no resume after a browser restart; parts are deleted and the user retries.
export async function downloadParts({ url, size, version, openSink, onBytes, refresh, signal, stallMs = STALL_MS, retryMs = 1000 }) {
  const failed = new AbortController();
  const stop = AbortSignal.any([signal, failed.signal]);
  const progress = { bytes: 0 };
  let error;

  await Promise.all(splitRanges(size).map(async ([start, end], i) => {
    try {
      const sink = await openSink(i);
      await downloadRange({ url, size, version, start, end, sink, progress, onBytes, refresh, signal: stop, stallMs, retryMs });
    } catch (e) {
      error ??= e;
      failed.abort();
    }
  }));

  signal.throwIfAborted();
  if (error) throw error;
}
