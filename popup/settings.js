// Octofetch – Popup Controller (classic script, no module)

let pollingTimer = null;
let saveDebounceTimer = null;

// ── Formatting Helpers ───────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + units[i];
}

function formatSpeed(bytesPerSec) {
  return formatBytes(bytesPerSec) + '/s';
}

function fileIcon(filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  if (['mp4', 'mkv', 'avi', 'mov', 'webm'].includes(ext)) return '🎬';
  if (['mp3', 'aac', 'flac', 'wav', 'ogg'].includes(ext)) return '🎵';
  if (ext === 'pdf') return '📄';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '📦';
  return '📥';
}

// ── Rendering ────────────────────────────────────────────────────────────────
function renderActiveItem(dl) {
  const pct = dl.totalBytes > 0
    ? Math.round((dl.bytesReceived / dl.totalBytes) * 100)
    : 0;
  const received = formatBytes(dl.bytesReceived);
  const total = dl.totalBytes > 0 ? formatBytes(dl.totalBytes) : '?';
  const speed = dl.currentSpeed > 0 ? formatSpeed(dl.currentSpeed) : '…';

  const el = document.createElement('div');
  el.className = 'active-item';
  el.dataset.id = dl.id;
  el.innerHTML = `
    <div class="active-header">
      <div class="active-name" title="${dl.filename}">${dl.filename}</div>
      <div class="active-pct">${dl.totalBytes > 0 ? pct + '%' : '…'}</div>
    </div>
    <div class="progress-track">
      <div class="progress-fill" style="width:${pct}%"></div>
    </div>
    <div class="active-meta">${received} / ${total}  •  ${speed}</div>
    <button class="retry-btn cancel-btn" data-id="${dl.id}" style="margin-top:5px;color:#f87171">Cancel</button>
  `;
  return el;
}

function updateActiveItem(existing, dl) {
  const pct = dl.totalBytes > 0
    ? Math.round((dl.bytesReceived / dl.totalBytes) * 100)
    : 0;
  const received = formatBytes(dl.bytesReceived);
  const total = dl.totalBytes > 0 ? formatBytes(dl.totalBytes) : '?';
  const speed = dl.currentSpeed > 0 ? formatSpeed(dl.currentSpeed) : '…';

  existing.querySelector('.active-name').textContent = dl.filename;
  existing.querySelector('.active-pct').textContent = dl.totalBytes > 0 ? pct + '%' : '…';
  existing.querySelector('.progress-fill').style.width = pct + '%';
  existing.querySelector('.active-meta').textContent =
    `${received} / ${total}  •  ${speed}`;
}

function renderHistoryItem(dl) {
  const el = document.createElement('div');
  el.className = 'dl-item';

  const isError = dl.state === 'error' || dl.state === 'cancelled';
  const isComplete = dl.state === 'complete';
  const statusText = isComplete
    ? formatBytes(dl.bytesReceived)
    : dl.state === 'cancelled'
      ? 'Cancelled'
      : `Error: ${dl.error || 'unknown'}`;

  const actions = isComplete && dl.savePath
    ? `<div class="item-actions">
         <button class="finder-btn" data-path="${dl.savePath}" title="Show in Finder">📂</button>
       </div>`
    : isError
      ? `<div class="item-actions">
           <button class="retry-btn" data-url="${dl.url}" data-filename="${dl.filename}">Retry</button>
         </div>`
      : '';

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

function renderDownloadsView({ active, history }) {
  const dlCount = document.getElementById('dl-count');
  const activeList = document.getElementById('active-list');
  const dlList = document.getElementById('dl-list');

  dlCount.textContent = active.length > 0 ? `· ${active.length} active` : '';

  // Reconcile active items by data-id (avoid flicker)
  const existingIds = new Set();
  activeList.querySelectorAll('.active-item').forEach(el => existingIds.add(el.dataset.id));

  const incomingIds = new Set(active.map(d => d.id));

  // Remove stale items
  activeList.querySelectorAll('.active-item').forEach(el => {
    if (!incomingIds.has(el.dataset.id)) el.remove();
  });

  // Add or update items
  active.forEach(dl => {
    const existing = activeList.querySelector(`[data-id="${dl.id}"]`);
    if (existing) {
      updateActiveItem(existing, dl);
    } else {
      activeList.appendChild(renderActiveItem(dl));
    }
  });

  // Bind cancel buttons
  activeList.querySelectorAll('.cancel-btn').forEach(btn => {
    btn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD', id: btn.dataset.id });
    };
  });

  // Full replace history list
  dlList.innerHTML = '';
  history.forEach(dl => dlList.appendChild(renderHistoryItem(dl)));

  // Bind retry buttons
  dlList.querySelectorAll('.retry-btn').forEach(btn => {
    btn.onclick = async () => {
      await chrome.runtime.sendMessage({
        type: 'RETRY_DOWNLOAD',
        url: btn.dataset.url,
        filename: btn.dataset.filename,
      });
    };
  });

  // Bind show-in-finder buttons
  dlList.querySelectorAll('.finder-btn').forEach(btn => {
    btn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'SHOW_IN_FINDER', path: btn.dataset.path });
    };
  });

  // Empty state
  if (active.length === 0 && history.length === 0) {
    dlList.innerHTML = `
      <div class="empty-state">
        <div class="big">🐙</div>
        <p>No downloads yet.<br>Click any download link to get started.</p>
      </div>
    `;
  }
}

// ── Polling ───────────────────────────────────────────────────────────────────
async function poll() {
  try {
    const data = await chrome.runtime.sendMessage({ type: 'GET_DOWNLOADS' });
    if (data) renderDownloadsView(data);
  } catch (e) {
    // SW may be sleeping; ignore
  }
}

function startPolling() {
  poll();
  pollingTimer = setInterval(poll, 1000);
}

function stopPolling() {
  clearInterval(pollingTimer);
  pollingTimer = null;
}

// ── View Switching ────────────────────────────────────────────────────────────
function setupViewSwitching() {
  const btnDownloads = document.getElementById('btn-downloads');
  const btnSettings = document.getElementById('btn-settings');
  const viewDownloads = document.getElementById('view-downloads');
  const viewSettings = document.getElementById('view-settings');

  btnDownloads.addEventListener('click', () => {
    btnDownloads.classList.add('active');
    btnSettings.classList.remove('active');
    viewDownloads.classList.add('active');
    viewSettings.classList.remove('active');
    startPolling();
  });

  btnSettings.addEventListener('click', () => {
    btnSettings.classList.add('active');
    btnDownloads.classList.remove('active');
    viewSettings.classList.add('active');
    viewDownloads.classList.remove('active');
    stopPolling();
    loadSettings();
  });
}

// ── Settings ──────────────────────────────────────────────────────────────────
async function loadSettings() {
  const settings = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (!settings) return;
  document.getElementById('enabled').checked = settings.enabled !== false;
  document.getElementById('speedLimit').value = settings.speedLimit ?? 0;
  document.getElementById('connections').value = settings.connections ?? 1;
}

async function saveSettings() {
  const settings = {
    enabled: document.getElementById('enabled').checked,
    speedLimit: parseInt(document.getElementById('speedLimit').value, 10) || 0,
    connections: parseInt(document.getElementById('connections').value, 10) || 1,
  };
  await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings });

  const status = document.getElementById('save-status');
  status.textContent = 'Saved!';
  setTimeout(() => { status.textContent = ''; }, 1500);
}

function setupSettingsListeners() {
  // Toggle saves immediately
  document.getElementById('enabled').addEventListener('change', saveSettings);

  // Number inputs debounced 600ms
  ['speedLimit', 'connections'].forEach(id => {
    document.getElementById(id).addEventListener('input', () => {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = setTimeout(saveSettings, 600);
    });
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  startPolling();
  setupViewSwitching();
  setupSettingsListeners();

  document.getElementById('btn-clear').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_HISTORY' });
    poll();
  });
});
