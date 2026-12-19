/**
 * Startup helpers for the public portal on slow phones and networks.
 *
 * Web fonts are added from script, so they never block the first paint: text shows at once
 * in the phone's own font and switches when the web font arrives (display=swap). On Save-Data
 * or 2G connections the web fonts are skipped entirely and the system font stays.
 */
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&display=swap';
const URDU_FONT_CSS = 'https://fonts.googleapis.com/css2?family=Noto+Nastaliq+Urdu:wght@400;600&display=swap';

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function onConstrainedNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!connection) return false;
  return connection.saveData === true || /(^|-)2g$/.test(connection.effectiveType ?? '');
}

function addLink(id: string, rel: string, href: string, crossOrigin = false) {
  if (typeof document === 'undefined' || document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = rel;
  link.href = href;
  if (crossOrigin) link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
}

/** Open the connection to the API early, while the page is still starting. */
export function preconnect(origin: string) {
  if (origin) addLink('pub-preconnect-api', 'preconnect', origin, true);
}

export function loadPublicFonts() {
  if (onConstrainedNetwork()) return;
  if (document.querySelector('link[href*="IBM+Plex+Sans"]')) return;
  addLink('pub-preconnect-fonts', 'preconnect', 'https://fonts.gstatic.com', true);
  addLink('pub-font', 'stylesheet', FONT_CSS);
}

/** The Urdu font is large, so it is only downloaded once Urdu is chosen. */
export function loadUrduFont() {
  if (onConstrainedNetwork()) return;
  addLink('pub-font-urdu', 'stylesheet', URDU_FONT_CSS);
}
