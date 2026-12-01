import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { get, setUnauthorizedHandler } from './api';
import { WorkspaceProvider } from './store';
import { Login } from './components/Login';
import { Shell } from './components/Shell';
import { useKeyboardInset } from './components/ui';
import '@fontsource/figtree/latin-400.css';
import '@fontsource/figtree/latin-500.css';
import '@fontsource/figtree/latin-600.css';
import '@fontsource/figtree/latin-700.css';
import '@fontsource/exo-2/latin-700-italic.css';
import '@fontsource/exo-2/latin-800-italic.css';
import './styles.css';

function App() {
  const [session, setSession] = useState<{ authenticated: boolean; ownerConfigured: boolean } | null>(null);
  useKeyboardInset();
  const check = useCallback(async () => {
    try {
      setSession(await get('/api/v1/auth/session'));
    } catch {
      setSession({ authenticated: false, ownerConfigured: true });
    }
  }, []);
  useEffect(() => {
    setUnauthorizedHandler(() => setSession((current) => (current ? { ...current, authenticated: false } : current)));
    void check();
  }, [check]);

  if (!session) return <div className="boot" aria-busy="true" />;
  if (!session.authenticated) return <Login ownerConfigured={session.ownerConfigured} onSignedIn={check} />;
  return (
    <WorkspaceProvider>
      <Shell onSignedOut={check} />
    </WorkspaceProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
