import { useState, type FormEvent } from 'react';
import { post } from '../api';
import { Mascot, Wordmark } from './Brand';

export function Login({ ownerConfigured, onSignedIn }: { ownerConfigured: boolean; onSignedIn: () => void }) {
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);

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
              {/* An account name for iPhone's Passwords app, which only offers to save a password that has one */}
              <input className="sr-only" type="text" name="username" autoComplete="username" value="Command Handler" readOnly tabIndex={-1} aria-hidden="true" />
              <label className="field">
                <span>Passphrase</span>
                <input type="password" name="password" autoComplete="current-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoFocus required />
              </label>
              {error && <p className="form-error" role="alert">{error}</p>}
              <button className="btn primary wide login-go" disabled={busy || !passphrase}>{busy ? 'Signing in…' : 'Sign in'}</button>
              {forgot ? (
                <div className="login-help">
                  <p><strong>Set a new passphrase on the server.</strong> In the Hetzner console, type:</p>
                  <pre>workbench passphrase</pre>
                  <p>Type the new one twice (nothing shows while you type), then sign in here. Every device is signed out.</p>
                  <p className="muted small">Not on a server set up with the installer? In the gateway folder run <code>npm run set-passphrase</code>.</p>
                </div>
              ) : (
                <button type="button" className="link login-forgot" onClick={() => setForgot(true)}>Forgot your passphrase?</button>
              )}
            </>
          ) : (
            <div className="login-help">
              <p><strong>No passphrase is set yet.</strong> In the server console, type:</p>
              <pre>workbench passphrase</pre>
              <p className="muted small">Not on a server set up with the installer? In the gateway folder run <code>npm run set-passphrase</code>.</p>
            </div>
          )}
        </form>
      </div>
    </main>
  );
}
