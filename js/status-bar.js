/* Shared by the app and Storybook. State ownership stays with app.js. */
globalThis.TripStatusBar = {
  render(dom, { visible, update, notice, retrying }) {
    dom.updateBanner.classList.toggle('visible', visible);
    dom.updateBtn.hidden = !visible || (!update && notice === 'offline');
    dom.statusDismissBtn.hidden = !visible || update;
    dom.updateBtn.disabled = !update && retrying;
    const message = update ? 'A new version is available'
      : notice === 'offline' ? 'Offline · Using saved data'
      : notice === 'saved' ? 'Using saved camera data'
      : notice === 'unavailable' ? 'Some feeds unavailable' : '';
    if (dom.statusMessage.textContent !== message) dom.statusMessage.textContent = message;
    dom.statusMessage.title = message;
    dom.updateBtn.textContent = update ? 'Refresh' : retrying ? 'Retrying…' : 'Retry';
  },
};
