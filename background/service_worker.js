// Octofetch – Phase 2: Native Host Download Manager
// ES Module (manifest declares "type": "module")

// ── In-Memory State ───────────────────────────────────────────────────────────
// Mirrors active downloads reported by the native host.
// key: UUID string
// value: { id, url, filename, bytesReceived, totalBytes, currentSpeed, state, startTime, endTime, error }
const downloads = new Map();

// ── Native Host Connection ────────────────────────────────────────────────────
const HOST_NAME = 'com.octofetch.host';
let nativePort = null;

function connectNativeHost() {
  nativePort = chrome.runtime.connectNative(HOST_NAME);
  nativePort.onMessage.addListener(handleNativeMessage);
  nativePort.onDisconnect.addListener(() => {
    nativePort = null;
    const err = chrome.runtime.lastError?.message ?? '';
    // "Specified native messaging host not found" means the .pkg was never installed
    const missing = err.toLowerCase().includes('not found') || err.toLowerCase().includes('cannot find');
    chrome.storage.local.set({ nativeHostMissing: missing });
    if (err) console.error('[Octofetch] Native host disconnected:', err);
  });
  // Clear missing flag on successful connect
  chrome.storage.local.set({ nativeHostMissing: false });
}

function ensureNativePort() {
  if (!nativePort) connectNativeHost();
  return nativePort;
}

function sendToHost(msg) {
  ensureNativePort().postMessage(msg);
}

// ── Native Message Handler ────────────────────────────────────────────────────
function handleNativeMessage(msg) {
  switch (msg.type) {
    case 'PROGRESS': {
      const dl = downloads.get(msg.id);
      if (dl) {
        dl.bytesReceived = msg.bytesReceived;
        dl.totalBytes    = msg.totalBytes;
        dl.currentSpeed  = msg.speed;
      }
      break;
    }
    case 'COMPLETE': {
      const dl = finalizeDownload(msg.id, { state: 'complete', savePath: msg.savePath });
      if (dl) showNotification('Download Complete', msg.filename);
      break;
    }
    case 'ERROR': {
      const dl = finalizeDownload(msg.id, { state: 'error', error: msg.error });
      if (dl) showNotification('Download Failed', dl.filename);
      break;
    }
    case 'CANCELLED':
      finalizeDownload(msg.id, { state: 'cancelled' });
      break;
    case 'DOWNLOADS_LIST': {
      // Reconcile: restore any in-progress downloads we lost when the SW was killed
      for (const record of (msg.active ?? [])) {
        if (!downloads.has(record.id)) {
          downloads.set(record.id, { ...record });
        }
      }
      updateBadge();
      break;
    }
  }
}

// ── Utilities ─────────────────────────────────────────────────────────────────
function extractFilename(url) {
  try {
    const pathname = new URL(url).pathname;
    const name = pathname.split('/').pop();
    return decodeURIComponent(name) || 'download';
  } catch {
    return 'download';
  }
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return settings ?? { enabled: true, speedLimit: 0, connections: 1 };
}

function finalizeDownload(id, patch = {}) {
  const dl = downloads.get(id);
  if (!dl) return null;
  Object.assign(dl, { endTime: new Date().toISOString(), ...patch });
  addToHistory(id); // fire-and-forget — snapshot dl before deletion
  downloads.delete(id);
  updateBadge();
  return dl;
}

async function addToHistory(id) {
  const dl = downloads.get(id);
  if (!dl) return;
  const { downloadHistory = [] } = await chrome.storage.local.get('downloadHistory');
  const updated = [{ ...dl }, ...downloadHistory].slice(0, 200);
  await chrome.storage.local.set({ downloadHistory: updated });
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

async function buildDownloadsList() {
  const active = [...downloads.values()];
  const { downloadHistory = [], nativeHostMissing = false } = await chrome.storage.local.get(['downloadHistory', 'nativeHostMissing']);
  return { active, history: downloadHistory, nativeHostMissing };
}

// ── Core: startDownload ───────────────────────────────────────────────────────
async function startDownload({ url, filename, referrer = '' }) {
  const id = crypto.randomUUID();

  downloads.set(id, {
    id,
    url,
    filename,
    bytesReceived: 0,
    totalBytes:    0,
    currentSpeed:  0,
    state:         'downloading',
    startTime:     new Date().toISOString(),
  });
  updateBadge();

  const [settings, cookies] = await Promise.all([
    getSettings(),
    chrome.cookies.getAll({ url }).catch(() => []),
  ]);
  const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

  sendToHost({
    type: 'START_DOWNLOAD',
    id, url, filename,
    cookies: cookieHeader,
    referrer,
    connections: settings.connections || (8 + Math.floor(Math.random() * 9)), // randomise 8–16 to avoid CDN pattern detection
  });
  return { ok: true, id };
}

// ── Interceptor ───────────────────────────────────────────────────────────────
function onDeterminingFilename(downloadItem, suggest) {
  const filename = downloadItem.filename || extractFilename(downloadItem.url);

  // Must call suggest() synchronously — Chrome invalidates the callback after this tick
  suggest({ filename });

  getSettings().then(settings => {
    if (!settings.enabled) return;
    setTimeout(() => chrome.downloads.cancel(downloadItem.id), 0);
    startDownload({ url: downloadItem.url, filename, referrer: downloadItem.referrer || '' });
  });
}

// ── Message Handler ───────────────────────────────────────────────────────────
async function handleMessage(msg) {
  switch (msg.type) {
    case 'GET_DOWNLOADS':
      return buildDownloadsList();

    case 'GET_SETTINGS':
      return getSettings();

    case 'SAVE_SETTINGS': {
      await chrome.storage.local.set({ settings: msg.settings });
      return { ok: true };
    }

    case 'CANCEL_DOWNLOAD': {
      if (!downloads.has(msg.id)) return { ok: false, error: 'Not found' };
      sendToHost({ type: 'CANCEL_DOWNLOAD', id: msg.id });
      return { ok: true };
    }

    case 'RETRY_DOWNLOAD':
      return startDownload({ url: msg.url, filename: msg.filename });

    case 'SHOW_IN_FINDER':
      sendToHost({ type: 'SHOW_IN_FINDER', path: msg.path });
      return { ok: true };

    case 'CLEAR_HISTORY':
      await chrome.storage.local.set({ downloadHistory: [] });
      sendToHost({ type: 'CLEAR_HISTORY' });
      return { ok: true };

    default:
      return { error: 'Unknown message type' };
  }
}

// ── Top-Level Init ────────────────────────────────────────────────────────────
chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename);

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  handleMessage(msg).then(reply).catch(e => reply({ error: e.message }));
  return true; // keep port open for async reply
});

chrome.alarms.create('keepalive', { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener(() => {});

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) {
    await chrome.storage.local.set({
      settings: { enabled: true, speedLimit: 0, connections: 1 },
      downloadHistory: [],
    });
  }
  // Sync any downloads that survived a previous SW termination
  sendToHost({ type: 'GET_DOWNLOADS' });
});

chrome.runtime.onStartup.addListener(() => {
  sendToHost({ type: 'GET_DOWNLOADS' });
});

// PHASE 3 – Parallel Segments (IDM-style)
// In native host fetch(): HEAD → Accept-Ranges: bytes → split into N ranges
// Parallel fetch with Range headers → merge ordered chunks → write to file
