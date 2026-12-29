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

// A dropped connection is retried from the byte where it stopped, this many times per part.
const RETRIES = 3;

async function downloadRange({ url, size, version, start, end, sink, onBytes, signal }) {
  const writer = sink.getWriter();
  let received = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      let refused = false;
      try {
        const from = start + received;
        const headers = { Range: `bytes=${from}-${end}` };
        // If the file changed since the probe, the server sends all of it (200) instead of a mixed-up part.
        if (version) headers['If-Range'] = version;
        const res = await request(url, headers, signal);
        if (res.status !== 206 || res.headers.get('Content-Range') !== `bytes ${from}-${end}/${size}`) {
          refused = true; // asking again would get the same answer
          res.body?.cancel();
          throw new Error(`Server answered ${res.status} to a range request`);
        }
        for await (const chunk of res.body) {
          await writer.write(chunk);
          received += chunk.byteLength;
          onBytes?.(chunk.byteLength);
        }
        if (received !== end - start + 1) throw new Error('A part ended early');
        break;
      } catch (e) {
        if (refused || signal.aborted || attempt === RETRIES) throw e;
        console.warn(`Retrying a part after: ${e.message}`);
        await new Promise(done => setTimeout(done, 1000 * (attempt + 1)));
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
export async function downloadParts({ url, size, version, openSink, onBytes, signal }) {
  const failed = new AbortController();
  const stop = AbortSignal.any([signal, failed.signal]);
  let error;

  await Promise.all(splitRanges(size).map(async ([start, end], i) => {
    try {
      await downloadRange({ url, size, version, start, end, sink: await openSink(i), onBytes, signal: stop });
    } catch (e) {
      error ??= e;
      failed.abort();
    }
  }));

  signal.throwIfAborted();
  if (error) throw error;
}
