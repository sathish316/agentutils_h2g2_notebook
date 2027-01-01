// Runs before the first paint (a classic script in <head>): theme, text size and desktop-app flags,
// so a page never flashes the wrong theme while its module scripts load. Keep it tiny and dependency-free.
(function () {
  var root = document.documentElement;
  var get = function (key) { try { return localStorage.getItem(key); } catch (e) { return null; } };
  var theme = get('h2g2:theme') || 'auto';
  root.dataset.theme = theme === 'dark' || (theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  var text = get('h2g2:textSize');
  if (text && text !== 'm') root.dataset.text = text;
  // window.h2g2Desktop is exposed by the Electron preload (desktop/preload.cjs); it is absent in a browser.
  if (window.h2g2Desktop) {
    root.dataset.desktop = window.h2g2Desktop.platform;
    if (window.h2g2Desktop.fullscreen) root.dataset.fullscreen = '';
  }
})();
