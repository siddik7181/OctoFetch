// Offscreen document: does the downloading. Unlike the service worker it stays alive and can
// make blob URLs. It only has chrome.runtime, so it reports back by message.
import { downloadParts, probe } from './engine.js';

const aborters = new Map(); // job id → AbortController
const blobs = new Map();    // blob URL → job id
const storage = navigator.storage.getDirectory();

// Delete parts left behind by a closed browser or a crash.
const ready = storage.then(async root => {
  for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
});

const removeParts = async id => (await storage).removeEntry(id, { recursive: true }).catch(() => {});

async function run(job) {
  const aborter = new AbortController();
  aborters.set(job.id, aborter);
  const report = (type, extra) => chrome.runtime.sendMessage({ type, job, ...extra });
  const files = [];
  let lastTime = performance.now();
  let lastBytes = 0;

  try {
    await ready;
    const dir = await (await storage).getDirectoryHandle(job.id, { create: true });
    await downloadParts({
      url: job.fetchUrl,
      size: job.totalBytes,
      version: job.version,
      signal: aborter.signal,
      // Ask the original link for a new address if the old one has expired.
      refresh: async () => {
        const file = await probe(job.url);
        return file?.size === job.totalBytes ? file.url : null;
      },
      openSink: async i => {
        files[i] = await dir.getFileHandle(String(i), { create: true });
        return files[i].createWritable();
      },
      onBytes: n => {
        job.bytesReceived += n;
        const now = performance.now();
        if (now - lastTime < 300) return;
        job.currentSpeed = (job.bytesReceived - lastBytes) * 1000 / (now - lastTime);
        lastTime = now;
        lastBytes = job.bytesReceived;
        report('PROGRESS');
      },
    });
    // A Blob made of files is read from disk when saved; the parts are not loaded into memory.
    const parts = await Promise.all(files.map(f => f.getFile()));
    if (parts.reduce((sum, p) => sum + p.size, 0) !== job.totalBytes) throw new Error('Parts on disk are incomplete');
    const blobUrl = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
    blobs.set(blobUrl, job.id);
    job.bytesReceived = job.totalBytes;
    report('PARTS_DONE', { blobUrl });
  } catch (e) {
    await removeParts(job.id);
    report(aborter.signal.aborted ? 'CANCELLED' : 'FAILED', { error: e.message });
  } finally {
    aborters.delete(job.id);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'START') run(msg.job);
  if (msg.type === 'CANCEL') aborters.get(msg.id)?.abort();
  if (msg.type === 'CLEANUP') {
    const id = blobs.get(msg.blobUrl);
    URL.revokeObjectURL(msg.blobUrl);
    blobs.delete(msg.blobUrl);
    // Reply after the disk space is free: a failed save is retried right after this.
    (id ? removeParts(id) : Promise.resolve()).then(() => reply({ ok: true }));
    return true;
  }
  reply({ ok: true });
});
