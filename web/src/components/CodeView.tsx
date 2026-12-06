import { lazy, Suspense, useEffect, useState } from 'react';
import { get, put } from '../api';
import { useWorkspace } from '../store';
import { editor, useEditor } from '../editorStore';
import { Icon } from '../icons';
import { FileTree } from './FileTree';
import { Empty } from './ui';

// CodeMirror loads only when a file is opened, keeping the first load light on a phone
const Editor = lazy(() => import('./Editor').then((module) => ({ default: module.Editor })));

export function CodeView({ mobile }: { mobile?: boolean }) {
  const { projectId, revision, notify, run } = useWorkspace();
  const { tabs, active, drafts, reveal } = useEditor();
  const [contents, setContents] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [showTree, setShowTree] = useState(!mobile);

  useEffect(() => {
    if (!projectId || !active) return;
    let cancelled = false;
    get<{ content: string }>(`/api/v1/projects/${projectId}/file?path=${encodeURIComponent(active)}`)
      .then((file) => {
        if (!cancelled) {
          setContents((all) => ({ ...all, [active]: file.content }));
          setError('');
        }
      })
      .catch((err) => !cancelled && setError((err as Error).message));
    return () => {
      cancelled = true;
    };
  }, [projectId, active, revision]);

  async function save() {
    if (!projectId || !active || drafts[active] === undefined) return;
    if (run) {
      notify('An agent is running. Save after it finishes so its checkpoint stays clean.', 'error');
      return;
    }
    setSaving(true);
    try {
      await put(`/api/v1/projects/${projectId}/file`, { path: active, content: drafts[active] });
      setContents((all) => ({ ...all, [active]: drafts[active] }));
      editor.setDraft(active, null);
      notify(`Saved ${active}`, 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  }

  const showTreeNow = mobile ? !active || showTree : showTree;
  return (
    <div className={`codeview${mobile ? ' code-mobile' : ''}`}>
      {showTreeNow && (
        <div className="code-tree">
          <FileTree large={mobile} onOpen={() => mobile && setShowTree(false)} />
        </div>
      )}
      {(!mobile || !showTreeNow) && (
        <div className="code-main">
          <div className="editor-tabs scroll-x">
            <button className="icon-btn small" onClick={() => setShowTree((v) => !v)} aria-label={showTreeNow ? 'Hide files' : 'Show files'} title="Files"><Icon name="folder" size={15} /></button>
            {tabs.map((tab) => (
              <div key={tab} className={`editor-tab${tab === active ? ' on' : ''}`}>
                <button onClick={() => editor.open(tab)} title={tab}>
                  {tab.split('/').pop()}
                  {drafts[tab] !== undefined && <i className="dirty" aria-label="Unsaved" />}
                </button>
                <button className="tab-close" onClick={() => editor.close(tab)} aria-label={`Close ${tab}`}><Icon name="close" size={12} /></button>
              </div>
            ))}
            <span className="bar-spacer" />
            {active && drafts[active] !== undefined && (
              <button className="btn small primary" onClick={() => void save()} disabled={saving}><Icon name="save" size={14} /> {saving ? 'Saving…' : 'Save'}</button>
            )}
          </div>
          {active ? (
            error ? (
              <p className="form-error pad">{error}</p>
            ) : contents[active] === undefined ? (
              <p className="muted pad">Loading…</p>
            ) : (
              <>
                <div className="crumbs">{active}</div>
                <Suspense fallback={<p className="muted pad">Loading editor…</p>}>
                  <Editor
                    path={active}
                    value={drafts[active] ?? contents[active]}
                    onChange={(value) => editor.setDraft(active, value === contents[active] ? null : value)}
                    onSave={() => void save()}
                    revealLine={reveal?.path === active ? reveal.line : null}
                  />
                </Suspense>
              </>
            )
          ) : (
            <Empty icon="code" title="Open a file">Pick a file from the tree. Edits you save here are included in the next checkpoint.</Empty>
          )}
        </div>
      )}
    </div>
  );
}
