chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== 'CREATE_BLOB') return;
  const blob = new Blob(msg.chunks, { type: msg.mimeType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  sendResponse({ url });
  // Auto-revoke after 60s (enough time for chrome.downloads.download to start)
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
});
