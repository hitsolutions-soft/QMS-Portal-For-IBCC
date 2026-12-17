import { useCallback, useEffect, useState } from 'react';

/*
 * Browser fullscreen for the whole portal document.
 * Uses the standard Fullscreen API with the WebKit-prefixed fallback
 * (older Safari / iPadOS). iPhone Safari offers neither for documents, so
 * `supported` is false there and the header hides the button.
 */

type WebkitDocument = Document & {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type WebkitElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

function getDoc(): WebkitDocument | null {
  return typeof document === 'undefined' ? null : (document as WebkitDocument);
}

export function isFullscreenSupported(): boolean {
  const doc = getDoc();
  if (!doc) return false;
  const root = doc.documentElement as WebkitElement;
  const enabled = doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled ?? false;
  const canRequest = typeof root.requestFullscreen === 'function' || typeof root.webkitRequestFullscreen === 'function';
  return Boolean(enabled && canRequest);
}

function getFullscreenElement(): Element | null {
  const doc = getDoc();
  if (!doc) return null;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export function useFullscreen() {
  const [supported] = useState(isFullscreenSupported);
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(getFullscreenElement()));

  // Track every way of leaving fullscreen (Esc, F11, browser UI), not only our button.
  useEffect(() => {
    const doc = getDoc();
    if (!doc) return;
    const sync = () => setIsFullscreen(Boolean(getFullscreenElement()));
    doc.addEventListener('fullscreenchange', sync);
    doc.addEventListener('webkitfullscreenchange', sync);
    sync();
    return () => {
      doc.removeEventListener('fullscreenchange', sync);
      doc.removeEventListener('webkitfullscreenchange', sync);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const doc = getDoc();
    if (!doc || !supported) return;
    try {
      if (getFullscreenElement()) {
        if (typeof doc.exitFullscreen === 'function') await doc.exitFullscreen();
        else await doc.webkitExitFullscreen?.();
      } else {
        const root = doc.documentElement as WebkitElement;
        if (typeof root.requestFullscreen === 'function') await root.requestFullscreen({ navigationUI: 'hide' });
        else await root.webkitRequestFullscreen?.();
      }
    } catch {
      // The browser refused (permissions policy, no user gesture); state follows the change events.
    } finally {
      setIsFullscreen(Boolean(getFullscreenElement()));
    }
  }, [supported]);

  return { supported, isFullscreen, toggleFullscreen };
}
