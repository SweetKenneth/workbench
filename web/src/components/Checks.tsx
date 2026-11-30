import { useState } from 'react';
import { post } from '../api';
import { useWorkspace } from '../store';
import { editor } from '../editorStore';
import { Icon } from '../icons';
import { Empty } from './ui';

export function Checks() {
  const { projectId, project, diagnostics, run, notify } = useWorkspace();
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const shown = result ?? (diagnostics && !diagnostics.running ? diagnostics : null);

  async function typecheck() {
    if (!projectId) return;
    setBusy(true);
    try {
      setResult(await post(`/api/v1/projects/${projectId}/diagnostics/typecheck`));
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function fix() {
    if (!projectId || !shown?.errors?.length) return;
    try {
      await post(`/api/v1/projects/${projectId}/runs`, {
        mode: 'build',
        prompt: `Fix these TypeScript errors without changing behavior beyond what is needed:\n${shown.errors.slice(0, 25).map((e: any) => `${e.file}:${e.line}:${e.column} ${e.code} ${e.message}`).join('\n')}`,
      });
      notify('Repair run started');
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }

  if (!project?.profile?.typescript) {
    return <Empty icon="check" title="No type checker configured">This project has no tsconfig.json. Build and runtime errors still show in Logs and in the preview.</Empty>;
  }

  return (
    <div className="checks">
      <div className="panel-bar">
        <button className="btn small" onClick={() => void typecheck()} disabled={busy}>{busy ? 'Checking…' : 'Run type check'}</button>
        <span className="muted small">Runs <code>tsc --noEmit</code> in the project. Builds run it automatically.</span>
      </div>
      {diagnostics?.running && <p className="muted pad">Type check running after the last build…</p>}
      {shown && (
        <div className="check-result">
          <p className={`check-head ${shown.ok ? 'ok' : 'bad'}`}>
            <Icon name={shown.ok ? 'check' : 'alert'} size={16} />
            {shown.ok ? 'No type errors.' : `${shown.errorCount} type error${shown.errorCount === 1 ? '' : 's'}.`}
            {!shown.ok && <button className="btn small" disabled={Boolean(run)} onClick={() => void fix()}><Icon name="wrench" size={14} /> Fix with AI</button>}
          </p>
          <ul className="diag-list">
            {(shown.errors ?? []).map((error: any, index: number) => (
              <li key={index}>
                <button onClick={() => editor.open(error.file, error.line)}>
                  <span className="diag-loc">{error.file}:{error.line}:{error.column}</span>
                  <span className="diag-msg">{error.code} {error.message}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
