/* The app's look: the dot-matrix printout (default) or the pop art dusk desert. The choice is
   stored on this device; public/boot.js applies it before the first paint. */

export type Theme = 'dot' | 'pop';
const KEY = 'wb.theme';

export function getTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === 'pop' ? 'pop' : 'dot';
  } catch {
    return 'dot';
  }
}

export function applyTheme(theme: Theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dot' ? '#efe9d6' : '#121a4f');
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
