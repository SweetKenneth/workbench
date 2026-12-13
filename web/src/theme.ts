import { useEffect, useState } from 'react';
/* The app's look: Workstation, an old computer reimagined (default), or the pop art dusk desert.
   The choice is stored on this device; public/boot.js applies it before the first paint. */

export type Theme = 'workstation' | 'pop';
const KEY = 'wb.theme';

export function getTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === 'pop' ? 'pop' : 'workstation';
  } catch {
    return 'workstation';
  }
}

/* Each look is its own stylesheet, injected on its own, so one never leaks into the other */
const sheets: Partial<Record<Theme, string>> = {};

export function registerThemeCss(map: Partial<Record<Theme, string>>) {
  Object.assign(sheets, map);
}

export function applyTheme(theme: Theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const css = sheets[theme];
  if (css !== undefined) {
    let el = document.getElementById('wb-theme-css') as HTMLStyleElement | null;
    if (!el) {
      el = document.createElement('style');
      el.id = 'wb-theme-css';
      document.head.appendChild(el);
    }
    if (el.dataset.theme !== theme) {
      el.textContent = css;
      el.dataset.theme = theme;
    }
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'workstation' ? '#e3e1dc' : '#121a4f');
}

export function setTheme(theme: Theme) {
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    /* private browsing: applies for this visit only */
  }
  applyTheme(theme);
  window.dispatchEvent(new CustomEvent('wb-theme', { detail: theme }));
}

/** The current look, kept in step with the Look setting */
export function useTheme(): Theme {
  const [theme, setLocal] = useState<Theme>(getTheme);
  useEffect(() => {
    const onChange = (event: Event) => setLocal((event as CustomEvent<Theme>).detail);
    window.addEventListener('wb-theme', onChange);
    return () => window.removeEventListener('wb-theme', onChange);
  }, []);
  return theme;
}
