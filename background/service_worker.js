// Octofetch – takes over large downloads and fetches them in parallel parts.
// offscreen.js does the downloading; this file decides, saves the result and keeps history.
import { probe } from './engine.js';

// Smaller files stay with Chrome.
const MIN_SIZE = 5 * 1024 * 1024;
// Disk space to leave free on top of what a download needs.
const SPARE = 256 * 1024 * 1024;

// Active downloads. Every message from offscreen.js carries the whole record,
// so a restarted service worker fills this in again.
const downloads = new Map();

// ── Utilities ─────────────────────────────────────────────────────────────────
async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { enabled: true, ...settings };
}

function updateBadge() {
  const count = downloads.size;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#38bdf8' });
}

function showNotification(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message,
  });
}

// ── Offscreen document ────────────────────────────────────────────────────────
let opening = null;

function ensureOffscreen() {
  opening ??= (async () => {
    const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (open.length) return;
    await chrome.offscreen.createDocument({
      url: 'background/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Join downloaded parts into one file',
    });
  })().finally(() => { opening = null; });
  return opening;
}

const sendToOffscreen = msg => chrome.runtime.sendMessage({ target: 'offscreen', ...msg });

// ── Download lifecycle ────────────────────────────────────────────────────────
// The parts and the saved file exist at the same time, so there must be room for both.
async function hasRoom(size) {
  const { quota, usage } = await navigator.storage.estimate();
  const promised = [...downloads.values()].reduce((sum, job) => sum + 2 * job.totalBytes - job.bytesReceived, 0);
  return quota - usage - promised > 2 * size + SPARE;
}

// Returns a job if the server can send this exact file in parts, otherwise null.
// `url` is the original link; `source` is the address to ask, after any redirects.
// `expectedSize` is what Chrome is receiving. A different answer means a second request gets
// something else (one-time link, form result, login page), so that download is left alone.
async function prepare(url, source, filename, expectedSize) {
  const file = await probe(source);
  if (!file || file.size < MIN_SIZE || (expectedSize && file.size !== expectedSize)) return null;
  if (!(await hasRoom(file.size))) return null; // Chrome needs room for one copy only
  await ensureOffscreen();
  return {
    id: crypto.randomUUID(),
    url,
    fetchUrl: file.url,
    filename,
    totalBytes: file.size,
    version: file.version,
    bytesReceived: 0,
    currentSpeed: 0,
    state: 'downloading',
    startTime: new Date().toISOString(),
  };
}

async function launch(job) {
  downloads.set(job.id, job);
  updateBadge();
  // Also stored, so a job lost to a closed browser still shows up (see recover).
  await chrome.storage.local.set({ [`job:${job.id}`]: job });
  await sendToOffscreen({ type: 'START', job }).catch(e => fail(job, e.message));
}

async function finish(job, patch) {
  downloads.delete(job.id);
  updateBadge();
  await chrome.storage.local.remove(`job:${job.id}`);
  const { downloadHistory = [] } = await chrome.storage.local.get('downloadHistory');
  const entry = { ...job, endTime: new Date().toISOString(), ...patch };
  await chrome.storage.local.set({ downloadHistory: [entry, ...downloadHistory].slice(0, 200) });
}

// Anything that goes wrong hands the file back to Chrome's normal download.
async function fail(job, error) {
  await finish(job, { state: 'error', error: `${error}. Chrome is downloading it normally.` });
  // A redirected address may have expired by now; then start again from the original link.
  const alive = await probe(job.fetchUrl).catch(() => null);
  await chrome.downloads.download({ url: alive ? job.fetchUrl : job.url });
}

// Runs after a browser start or extension reload, when nothing can still be downloading.
// ponytail: no resume; the entry gets a Retry button.
async function recover() {
  const stored = await chrome.storage.local.get(null);
  const lost = Object.keys(stored).filter(key => key.startsWith('job:'));
  for (const key of lost) await finish(stored[key], { state: 'error', error: 'Chrome closed before it finished' });
  if (lost.length) await ensureOffscreen(); // opening it deletes the leftover parts
}
chrome.runtime.onStartup.addListener(recover);
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'chrome_update') recover(); // a Chrome update also fires onStartup
});

async function save(job, blobUrl) {
  // Stored before download() so the listeners below always find it, even after a restart.
  await chrome.storage.session.set({ [blobUrl]: job });
  await chrome.downloads.download({ url: blobUrl });
}

chrome.downloads.onChanged.addListener(async ({ id, state }) => {
  if (!state || state.current === 'in_progress') return;
  const [item] = await chrome.downloads.search({ id });
  if (!item) return;
  const { [item.url]: job } = await chrome.storage.session.get(item.url);
  if (!job) return; // not one of our saves

  await chrome.storage.session.remove(item.url);
  await sendToOffscreen({ type: 'CLEANUP', blobUrl: item.url }).catch(() => {}); // frees the parts
  if (state.current === 'complete') {
    await finish(job, { state: 'complete', downloadId: id });
    showNotification('Download Complete', job.filename);
  } else if (item.error === 'USER_CANCELED') {
    await finish(job, { state: 'cancelled' });
  } else {
    await fail(job, `Could not save the file (${item.error})`);
  }
});

// ── Interceptor ───────────────────────────────────────────────────────────────
async function takeOver(item) {
  const source = item.finalUrl || item.url;
  if (item.incognito || !/^https?:/.test(source) || !(item.totalBytes >= MIN_SIZE)) return;
  if (item.danger !== 'safe' && item.danger !== 'accepted') return; // Chrome shows its warning
  if (!(await getSettings()).enabled) return;

  const job = await prepare(item.url, source, item.filename, item.totalBytes);
  if (!job) return;
  await chrome.downloads.cancel(item.id);
  await chrome.downloads.erase({ id: item.id }); // no stray "cancelled" entry in Chrome's list
  await launch(job);
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId === chrome.runtime.id) {
    // Our own save: name it here, because download()'s filename is ignored when this listener exists.
    chrome.storage.session.get(item.url)
      .then(({ [item.url]: job }) => suggest(job && { filename: job.filename, conflictAction: 'uniquify' }));
  } else {
    takeOver(item).catch(console.error).finally(() => suggest());
  }
  // Chrome waits for suggest(), so the download cannot finish while we decide.
  return true;
});

// ── Message Handler ───────────────────────────────────────────────────────────
async function handleMessage(msg) {
  switch (msg.type) {
    case 'PROGRESS':
      downloads.set(msg.job.id, msg.job);
      updateBadge();
      return;

    case 'PARTS_DONE':
      downloads.set(msg.job.id, Object.assign(msg.job, { state: 'saving' }));
      return save(msg.job, msg.blobUrl).catch(e => fail(msg.job, e.message));

    case 'FAILED':
      return fail(msg.job, msg.error);

    case 'CANCELLED':
      return finish(msg.job, { state: 'cancelled' });

    case 'GET_DOWNLOADS': {
      const { downloadHistory = [] } = await chrome.storage.local.get('downloadHistory');
      return { active: [...downloads.values()], history: downloadHistory };
    }

    case 'GET_SETTINGS':
      return getSettings();

    case 'SAVE_SETTINGS':
      await chrome.storage.local.set({ settings: msg.settings });
      return { ok: true };

    case 'CANCEL_DOWNLOAD':
      await sendToOffscreen({ type: 'CANCEL', id: msg.id });
      return { ok: true };

    case 'RETRY_DOWNLOAD': {
      const job = await prepare(msg.url, msg.url, msg.filename).catch(() => null);
      if (job) await launch(job);
      else await chrome.downloads.download({ url: msg.url });
      return { ok: true };
    }

    case 'CLEAR_HISTORY':
      await chrome.storage.local.set({ downloadHistory: [] });
      return { ok: true };

    default:
      return { error: 'Unknown message type' };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  handleMessage(msg).then(reply).catch(e => reply({ error: e.message }));
  return true; // keep port open for async reply
});
