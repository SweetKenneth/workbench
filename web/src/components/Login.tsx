import { useState, type FormEvent } from 'react';
import { post } from '../api';

export function Login({ ownerConfigured, onSignedIn }: { ownerConfigured: boolean; onSignedIn: () => void }) {
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await post('/api/v1/auth/login', { passphrase });
      setPassphrase('');
      onSignedIn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="login-mark" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="44" height="44"><path d="M17 22l9 10-9 10" fill="none" stroke="var(--accent)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" /><path d="M31 44h16" stroke="var(--text)" strokeWidth="5" strokeLinecap="round" /></svg>
        </div>
        <h1>Workbench</h1>
        <p className="muted">Your private coding workspace.</p>
        {ownerConfigured ? (
          <>
            <label className="field">
              <span>Passphrase</span>
              <input type="password" autoComplete="current-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoFocus required />
            </label>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="btn primary wide" disabled={busy || !passphrase}>{busy ? 'Signing in…' : 'Sign in'}</button>
          </>
        ) : (
          <p className="form-error">No owner passphrase is set yet. On the dev machine, run <code>npm run set-passphrase</code> in the gateway folder.</p>
        )}
      </form>
    </main>
  );
}
