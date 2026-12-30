// Run: node test/engine.test.mjs
// Downloads from a real local server and checks the joined parts match the file.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { downloadParts, probe, splitRanges } from '../background/engine.js';

assert.deepEqual(splitRanges(10, 3), [[0, 3], [4, 7], [8, 9]]);
assert.deepEqual(splitRanges(2, 6), [[0, 0], [1, 1]]);

const data = randomBytes(1_000_003);
const dropped = new Set();
const stalled = new Set();
const server = createServer((req, res) => {
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
  if (!range || req.url === '/no-ranges') return res.end(data);
  const [start, end] = [Number(range[1]), Number(range[2])];
  if (req.url === '/expired') return res.writeHead(403).end();
  if (req.url === '/gone') return res.writeHead(404).end();
  if (req.url === '/broken' && start > 0) return res.writeHead(500).end();
  res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${data.length}`, ETag: '"v1"', 'Content-Length': end - start + 1 });
  if (req.url === '/flaky' && end > start && !dropped.has(end)) {
    dropped.add(end);
    return res.write(data.subarray(start, start + 1000), () => res.destroy());
  }
  if (req.url === '/stalls' && end > start && !stalled.has(end)) {
    stalled.add(end);
    return res.write(data.subarray(start, start + 1000)); // then silence, connection left open
  }
  if (req.url === '/drops' && end > start && end - start >= 20_000) {
    return res.write(data.subarray(start, start + 20_000), () => res.destroy()); // every connection dies early
  }
  res.end(data.subarray(start, end + 1));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const url = path => `http://127.0.0.1:${server.address().port}${path}`;

async function download(path, options) {
  const parts = [];
  await downloadParts({
    url: url(path),
    size: data.length,
    signal: new AbortController().signal,
    stallMs: 300,
    retryMs: 5,
    ...options,
    openSink: i => {
      parts[i] = [];
      return new WritableStream({ write: chunk => { parts[i].push(chunk); } });
    },
  });
  return Buffer.concat(parts.flat());
}

assert.deepEqual(await probe(url('/file')), { url: url('/file'), size: data.length, version: '"v1"' });
assert.equal(await probe(url('/no-ranges')), null);
assert.ok(data.equals(await download('/file')));
assert.ok(data.equals(await download('/flaky')));
assert.equal(dropped.size, 6);
assert.ok(data.equals(await download('/stalls')));
assert.equal(stalled.size, 6);
assert.ok(data.equals(await download('/drops'))); // more drops per part than RETRIES
assert.ok(data.equals(await download('/expired', { refresh: async () => url('/file') })));
await assert.rejects(download('/expired'), /403/);
await assert.rejects(download('/gone'), /404/);
await assert.rejects(download('/broken'), /500/);
await assert.rejects(download('/no-ranges'), /200/);

server.close();
console.log('engine ok');
