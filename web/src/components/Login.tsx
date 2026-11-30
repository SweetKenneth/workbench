import { useState, type FormEvent } from 'react';
import { post } from '../api';
import { Mascot, Wordmark } from './Brand';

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
      <div className="login-stage">
        <Mascot mood="idle" className="login-mascot" />
        <form className="login-card" onSubmit={submit}>
          <Wordmark size="lg" />
          <p className="login-tag">Your AI development command center.</p>
          {ownerConfigured ? (
            <>
              <label className="field">
                <span>Passphrase</span>
                <input type="password" autoComplete="current-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoFocus required />
              </label>
              {error && <p className="form-error" role="alert">{error}</p>}
              <button className="btn primary wide login-go" disabled={busy || !passphrase}>{busy ? 'Signing in…' : 'Sign in'}</button>
            </>
          ) : (
            <p className="form-error">No owner passphrase is set yet. On the server, run <code>npm run set-passphrase</code> in the gateway folder.</p>
          )}
        </form>
      </div>
    </main>
  );
}
