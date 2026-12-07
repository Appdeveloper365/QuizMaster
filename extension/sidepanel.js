/* AI Trivia side panel — loads the hosted app in an iframe. */
(async function () {
  'use strict';

  const loading = document.getElementById('loading');
  const error = document.getElementById('error');
  const errorMsg = document.getElementById('error-msg');
  const frame = document.getElementById('app-frame');
  const openSettings = document.getElementById('open-settings');

  openSettings.addEventListener('click', () => {
    // Open the extension's popup-style settings in a new tab.
    chrome.runtime.openOptionsPage
      ? chrome.runtime.openOptionsPage()
      : chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
  });

  function showError(message) {
    loading.hidden = true;
    frame.hidden = true;
    errorMsg.textContent = message;
    error.hidden = false;
  }

  try {
    const { appUrl } = await chrome.storage.sync.get('appUrl');

    if (!appUrl) {
      showError('No app URL configured. Open the toolbar popup and set your AI Trivia URL first.');
      return;
    }

    // Basic validation.
    let url;
    try {
      url = new URL(appUrl);
    } catch {
      showError('The configured app URL is not valid. Check it in the popup settings.');
      return;
    }
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
      showError('For security, the app URL must use HTTPS (localhost is allowed for development).');
      return;
    }
    if (url.hostname !== 'appdeveloper365.github.io' && url.hostname !== 'localhost') {
      showError(
        'This build only loads the QuizMaster app from appdeveloper365.github.io. ' +
        'Update host_permissions in manifest.json to allow other hosts.'
      );
      return;
    }

    // Load the app. If the host blocks framing (X-Frame-Options / CSP),
    // surface a helpful error instead of a blank panel.
    frame.src = url.toString();

    frame.addEventListener('load', () => {
      loading.hidden = true;
      frame.hidden = false;
    });

    // Timeout: if the frame never loads (blocked or offline), offer a fallback.
    setTimeout(() => {
      if (loading.hidden === false) {
        showError(
          'The app did not load in the side panel. Your site may block embedding — ' +
          'you can still open it in a tab from the toolbar popup.'
        );
      }
    }, 12000);
  } catch (err) {
    showError('Unexpected error: ' + err.message);
  }
})();