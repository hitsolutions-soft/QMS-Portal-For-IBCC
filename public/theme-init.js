/*
 * Applies the saved portal theme before the first paint, so the page never
 * flashes the wrong theme. Loaded as a blocking classic script from <head>
 * (the CSP allows only same-origin scripts, so this cannot be inline).
 * Keep in step with src/lib/theme.ts: key "qms_theme", values "light" | "dark".
 */
(function () {
  var theme = 'light';
  try {
    var stored = window.localStorage.getItem('qms_theme');
    if (stored === 'light' || stored === 'dark') {
      theme = stored;
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      theme = 'dark';
    }
  } catch (error) {
    // Storage blocked: fall back to the light theme.
  }
  var root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b1220' : '#ffffff');
})();
