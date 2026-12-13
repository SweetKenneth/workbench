import { useState } from 'react';
import { setSplashEnabled, splashEnabled } from './Splash';
import { getTheme, setTheme, type Theme } from '../theme';

/* The app's look and its opening screen, under More > Look, music and intro (and the desktop settings) */

export function LookCard() {
  const [theme, setLocal] = useState<Theme>(getTheme);
  const pick = (next: Theme) => { setTheme(next); setLocal(next); };
  return (
    <div className="settings-list">
      <section className="setting-card">
        <div className="setting-head"><h3>Look</h3></div>
        <fieldset className="choice-group">
          <legend className="sr-only">Look</legend>
          <label className={`choice${theme === 'workstation' ? ' on' : ''}`}>
            <input type="radio" name="look" checked={theme === 'workstation'} onChange={() => pick('workstation')} />
            <span><strong>Workstation</strong><small>An old computer, reimagined: a platinum case, keys that press, and a green screen where the machine talks.</small></span>
          </label>
          <label className={`choice${theme === 'pop' ? ' on' : ''}`}>
            <input type="radio" name="look" checked={theme === 'pop'} onChange={() => pick('pop')} />
            <span><strong>Pop art</strong><small>Comic panels over a surreal dusk desert, with melting paint.</small></span>
          </label>
        </fieldset>
        <p className="small muted">The opening screen follows the look you pick.</p>
      </section>
    </div>
  );
}

export function SplashCard() {
  const [on, setOn] = useState(splashEnabled);
  return (
    <div className="settings-list">
      <section className="setting-card">
        <div className="setting-head"><h3>Opening screen</h3></div>
        <p className="small muted">The 8 second intro that plays when you open the app. Tap it any time to skip.</p>
        <label className="check-row">
          <input type="checkbox" checked={on} onChange={(event) => { setSplashEnabled(event.target.checked); setOn(event.target.checked); }} />
          <span>Play the intro when the app opens</span>
        </label>
      </section>
    </div>
  );
}
