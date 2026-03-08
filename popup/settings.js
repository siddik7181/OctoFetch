// Octofetch – Popup Controller

let pollingTimer = null;

// ── Formatting ────────────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + units[i];
}

function formatSpeed(bytesPerSec) {
  return formatBytes(bytesPerSec) + '/s';
}

function formatDuration(startTime, endTime) {
  if (!startTime || !endTime) return '';
  const secs = Math.round((new Date(endTime) - new Date(startTime)) / 1000);
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60), s = secs % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function calcPct(dl) {
  return dl.totalBytes > 0 ? Math.round((dl.bytesReceived / dl.totalBytes) * 100) : 0;
}

function formatMeta(dl) {
  const total = dl.totalBytes > 0 ? formatBytes(dl.totalBytes) : '?';
  const speed = dl.currentSpeed > 0 ? formatSpeed(dl.currentSpeed) : '…';
  return `${formatBytes(dl.bytesReceived)} / ${total}  •  ${speed}`;
}

function fileIcon(filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  if (['mp4', 'mkv', 'avi', 'mov', 'webm'].includes(ext)) return '🎬';
  if (['mp3', 'aac', 'flac', 'wav', 'ogg'].includes(ext)) return '🎵';
  if (ext === 'pdf') return '📄';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '📦';
  return '📥';
}

// ── Rendering ─────────────────────────────────────────────────────────────────
function renderActiveItem(dl) {
  const pct = calcPct(dl);
  const pctLabel = dl.totalBytes > 0 ? `${pct}%` : '…';

  const el = document.createElement('div');
  el.className = 'active-item';
  el.dataset.id = dl.id;
  el.innerHTML = `
    <div class="active-header">
      <div class="active-name" title="${dl.filename}">${dl.filename}</div>
      <div class="active-pct">${pctLabel}</div>
    </div>
    <div class="progress-track">
      <div class="progress-fill" style="width:${pct}%"></div>
    </div>
    <div class="active-meta">${formatMeta(dl)}</div>
    <button class="cancel-btn" data-id="${dl.id}">Cancel</button>
  `;
  return el;
}

function updateActiveItem(el, dl) {
  const pct = calcPct(dl);
  el.querySelector('.active-name').textContent   = dl.filename;
  el.querySelector('.active-pct').textContent    = dl.totalBytes > 0 ? `${pct}%` : '…';
  el.querySelector('.progress-fill').style.width = `${pct}%`;
  el.querySelector('.active-meta').textContent   = formatMeta(dl);
}

function renderHistoryItem(dl) {
  const isComplete = dl.state === 'complete';
  const isError    = dl.state === 'error' || dl.state === 'cancelled';
  const duration   = isComplete ? formatDuration(dl.startTime, dl.endTime) : '';
  const statusText = isComplete
    ? formatBytes(dl.bytesReceived) + (duration ? ` · ${duration}` : '')
    : dl.state === 'cancelled'
      ? 'Cancelled'
      : `Error: ${dl.error || 'unknown'}`;

  const actions = isComplete && dl.savePath
    ? `<div class="item-actions"><button class="finder-btn" data-path="${dl.savePath}" title="Show in Finder">📂</button></div>`
    : isError
      ? `<div class="item-actions"><button class="retry-btn" data-url="${dl.url}" data-filename="${dl.filename}">Retry</button></div>`
      : '';

  const el = document.createElement('div');
  el.className = 'dl-item';
  el.innerHTML = `
    <div class="dl-icon">${fileIcon(dl.filename)}</div>
    <div class="dl-info">
      <div class="dl-name" title="${dl.filename}">${dl.filename}</div>
      <div class="dl-meta">${statusText}</div>
    </div>
    ${actions}
  `;
  return el;
}

// URL to the latest .pkg on GitHub Releases — update after publishing
const PKG_DOWNLOAD_URL = 'https://github.com/YOUR_USERNAME/octofetch/releases/latest/download/octofetch-host.pkg';

// ── Main render ───────────────────────────────────────────────────────────────
function renderDownloadsView({ active, history, nativeHostMissing }) {
  const banner = document.getElementById('install-banner');
  document.getElementById('install-link').href = PKG_DOWNLOAD_URL;
  banner.style.display = nativeHostMissing ? 'block' : 'none';

  const activeList = document.getElementById('active-list');
  const dlList     = document.getElementById('dl-list');

  document.getElementById('dl-count').textContent =
    active.length > 0 ? `· ${active.length} active` : '';

  // Reconcile active items
  const incomingIds = new Set(active.map(d => d.id));
  activeList.querySelectorAll('.active-item').forEach(el => {
    if (!incomingIds.has(el.dataset.id)) el.remove();
  });
  active.forEach(dl => {
    const existing = activeList.querySelector(`[data-id="${dl.id}"]`);
    existing ? updateActiveItem(existing, dl) : activeList.appendChild(renderActiveItem(dl));
  });

  activeList.querySelectorAll('.cancel-btn').forEach(btn => {
    btn.onclick = () => chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD', id: btn.dataset.id });
  });

  dlList.innerHTML = '';
  history.forEach(dl => dlList.appendChild(renderHistoryItem(dl)));

  dlList.querySelectorAll('.retry-btn').forEach(btn => {
    btn.onclick = () => chrome.runtime.sendMessage({
      type: 'RETRY_DOWNLOAD', url: btn.dataset.url, filename: btn.dataset.filename,
    });
  });
  dlList.querySelectorAll('.finder-btn').forEach(btn => {
    btn.onclick = () => chrome.runtime.sendMessage({ type: 'SHOW_IN_FINDER', path: btn.dataset.path });
  });

  if (active.length === 0 && history.length === 0) {
    dlList.innerHTML = `
      <div class="empty-state">
        <div class="big">🐙</div>
        <p>No downloads yet.<br>Click any download link to get started.</p>
      </div>`;
  }
}

// ── Polling ───────────────────────────────────────────────────────────────────
async function poll() {
  try {
    const data = await chrome.runtime.sendMessage({ type: 'GET_DOWNLOADS' });
    if (data) {
      renderDownloadsView(data);
      // Poll fast while downloads are active, slow when idle
      const interval = data.active?.length > 0 ? 300 : 2000;
      if (pollingTimer) clearTimeout(pollingTimer);
      pollingTimer = setTimeout(poll, interval);
    }
  } catch (_) {
    pollingTimer = setTimeout(poll, 2000);
  }
}

// ── Toggle ────────────────────────────────────────────────────────────────────
async function initToggle() {
  const toggle = document.getElementById('enabled');
  const settings = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  toggle.checked = settings?.enabled !== false;
  toggle.addEventListener('change', () => {
    chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      settings: { ...settings, enabled: toggle.checked },
    });
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initToggle();
  poll(); // poll() reschedules itself adaptively

  document.getElementById('btn-clear').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_HISTORY' });
    poll();
  });
});
