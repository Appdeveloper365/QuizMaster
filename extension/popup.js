/* AI Trivia extension — popup logic. */
(async function () {
  'use strict';

  const playBtn = document.getElementById('play-btn');
  const tabBtn = document.getElementById('tab-btn');
  const urlInput = document.getElementById('url-input');
  const panelMode = document.getElementById('panel-mode');
  const saveBtn = document.getElementById('save-btn');
  const saveStatus = document.getElementById('save-status');

  // ---- Load current settings ----
  const stored = await chrome.storage.sync.get(['appUrl', 'openInPanel']);
  urlInput.value = stored.appUrl || '';
  panelMode.checked = stored.openInPanel !== false;

  let appUrl = stored.appUrl;

  // ---- Save settings ----
  saveBtn.addEventListener('click', async () => {
    const url = urlInput.value.trim();
    if (url) {
      try {
        new URL(url);
      } catch {
        saveStatus.textContent = 'Invalid URL';
        return;
      }
      appUrl = url;
    }
    await chrome.storage.sync.set({ appUrl, openInPanel: panelMode.checked });

    // Keep the toolbar-icon behavior in sync with the checkbox.
    await chrome.sidePanel.setPanelBehavior({
      openPanelOnActionClick: panelMode.checked
    });

    saveStatus.textContent = 'Saved ✓';
    setTimeout(() => (saveStatus.textContent = ''), 2000);
  });

  // ---- Actions ----
  playBtn.addEventListener('click', async () => {
    if (!appUrl) {
      // No URL configured — nudge the user to settings.
      document.getElementById('settings').open = true;
      urlInput.focus();
      return;
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id != null) {
      chrome.runtime.sendMessage({ type: 'open-side-panel' });
      window.close();
    }
  });

  tabBtn.addEventListener('click', async () => {
    const url = urlInput.value.trim() || appUrl;
    if (url) chrome.tabs.create({ url });
    window.close();
  });
})();