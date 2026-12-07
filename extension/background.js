/* ============================================================
 * AI Trivia Extension — background service worker
 * - Opens the side panel when the toolbar icon is clicked
 *   (instead of the popup) when the user prefers that mode.
 * - Keeps the configured app URL in sync.
 * ============================================================ */

const DEFAULT_APP_URL = 'https://appdeveloper365.github.io/QuizMaster-app/';

chrome.runtime.onInstalled.addListener(async () => {
  // Seed the app URL on first install.
  const { appUrl } = await chrome.storage.sync.get('appUrl');
  if (!appUrl) {
    await chrome.storage.sync.set({ appUrl: DEFAULT_APP_URL });
  }

  // Open the side panel on toolbar-icon click by default.
  // (Users can switch to popup mode from the popup itself.)
  const { openInPanel } = await chrome.storage.sync.get('openInPanel');
  if (openInPanel !== false) {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const { openInPanel } = await chrome.storage.sync.get('openInPanel');
  await chrome.sidePanel.setPanelBehavior({
    openPanelOnActionClick: openInPanel !== false
  });
});

// Messages from popup/side panel: open the panel for the active tab.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'open-side-panel' && sender.tab?.id != null) {
    chrome.sidePanel.open({ tabId: sender.tab.id });
  }
});