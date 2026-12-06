import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { get, setUnauthorizedHandler } from './api';
import { WorkspaceProvider } from './store';
import { Login } from './components/Login';
import { Shell } from './components/Shell';
import { Splash, shouldShowSplash } from './components/Splash';
import { ScreenBoundary, useKeyboardInset } from './components/ui';
import '@fontsource/figtree/latin-400.css';
import '@fontsource/figtree/latin-500.css';
import '@fontsource/figtree/latin-600.css';
import '@fontsource/figtree/latin-700.css';
import '@fontsource/exo-2/latin-700-italic.css';
import '@fontsource/exo-2/latin-800-italic.css';
import '@fontsource/bangers/latin-400.css';
import '@fontsource/doto/latin-700.css';
import '@fontsource/doto/latin-900.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-700.css';
import '@fontsource/yellowtail/latin-400.css';
import './styles.css';
import './components.css';
import popCss from './theme-pop.css?inline';
import dotCss from './theme-dot.css?inline';
import { applyTheme, getTheme, registerThemeCss } from './theme';

registerThemeCss({ pop: popCss, dot: dotCss });
applyTheme(getTheme());

function App() {
  const [session, setSession] = useState<{ authenticated: boolean; ownerConfigured: boolean } | null>(null);
  const [splash, setSplash] = useState(shouldShowSplash);
  useKeyboardInset();
  const check = useCallback(async () => {
    try {
      setSession(await get('/api/v1/auth/session'));
    } catch {
      setSession({ authenticated: false, ownerConfigured: true });
    }
  }, []);
  useEffect(() => {
    (window as unknown as { __wbMounted?: boolean }).__wbMounted = true;
    setUnauthorizedHandler(() => setSession((current) => (current ? { ...current, authenticated: false } : current)));
    void check();
  }, [check]);

  const screen = !session ? (
    <div className="boot" aria-busy="true" />
  ) : !session.authenticated ? (
    <Login ownerConfigured={session.ownerConfigured} onSignedIn={check} />
  ) : (
    <WorkspaceProvider>
      <Shell onSignedOut={check} />
    </WorkspaceProvider>
  );
  return (
    <>
      {screen}
      {splash && <Splash onDone={() => setSplash(false)} />}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ScreenBoundary resetKey="app">
      <App />
    </ScreenBoundary>
  </StrictMode>,
);
