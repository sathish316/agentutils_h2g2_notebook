// Bridge to the desktop app (Electron). In a browser every call here is a safe no-op, so pages can use it unconditionally.
// The preload script (desktop/preload.cjs) exposes window.h2g2Desktop; js/boot.js sets <html data-desktop="darwin|win32|linux">.

const bridge = window.h2g2Desktop || null;

export const isDesktop = !!bridge;
export const platform = bridge?.platform || '';
export const isMac = bridge ? bridge.platform === 'darwin' : /Mac|iPhone|iPad/.test(navigator.userAgent);

/**
 * A system notification, shown only when the window is not focused (the in-page toast covers the focused case).
 * Clicking it brings the window forward and runs onClick. Does nothing in a browser.
 */
export function notify({ title, body = '', onClick } = {}) {
  if (!bridge || document.hasFocus()) return;
  try {
    const n = new Notification(title, { body, silent: false });
    n.onclick = () => { bridge.focusWindow(); onClick?.(); };
  } catch { /* notifications unavailable */ }
}

/** Dock badge (macOS) for things waiting on the reader, e.g. setBadge(1) while an agent asks for permission. 0 clears it. */
export function setBadge(count) {
  bridge?.setBadge(count > 0 ? String(count) : '');
}

/** Show a notebook's directory in Finder / Explorer. Returns false in a browser, where there is nothing to open. */
export function revealNotebook(name) {
  if (!bridge) return false;
  bridge.revealNotebook(name);
  return true;
}

/** Open another app window on a path of this site (e.g. `/notebooks/kafka/`). In a browser it opens a tab. */
export function openWindow(path) {
  if (bridge) bridge.openWindow(path); else window.open(path, '_blank', 'noopener');
}
