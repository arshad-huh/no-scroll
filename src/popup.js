/* No Scroll for Shorts — popup */
(() => {
  'use strict';

  const input = document.getElementById('enabled');
  const hint = document.getElementById('hint');

  const HINTS = {
    on: 'Scroll, swipe and arrow keys are blocked.',
    off: 'Shorts behaves normally.',
  };

  function paint(enabled) {
    input.checked = enabled;
    hint.textContent = enabled ? HINTS.on : HINTS.off;
  }

  chrome.storage.sync.get({ enabled: true }, (data) => {
    const error = chrome.runtime && chrome.runtime.lastError;
    paint(!error && data ? data.enabled !== false : true);
  });

  input.addEventListener('change', () => {
    const enabled = input.checked;
    paint(enabled);
    chrome.storage.sync.set({ enabled });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes.enabled) return;
    paint(changes.enabled.newValue !== false);
  });
})();
