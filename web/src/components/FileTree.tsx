import { useCallback, useEffect, useState } from 'react';
import { get } from '../api';
import { useWorkspace } from '../store';
import { editor, useEditor } from '../editorStore';
import { Icon } from '../icons';

interface Entry {
  path: string;
  type: 'dir' | 'file';
  hasChildren?: boolean;
}

const HIDDEN = new Set(['node_modules', '.git', '.next', 'dist', '.turbo', '.vercel']);

export function FileTree({ onOpen, large }: { onOpen?: () => void; large?: boolean }) {
  const { projectId, revision, git } = useWorkspace();
  const { active } = useEditor();
  const [children, setChildren] = useState<Record<string, Entry[]>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({ '.': true });
  const [error, setError] = useState('');
  const changed = new Set(git?.uncommitted ?? []);

  const load = useCallback(async (dir: string) => {
    if (!projectId) return;
    try {
      const entries = await get<Entry[]>(`/api/v1/projects/${projectId}/tree?dir=${encodeURIComponent(dir)}`);
      const sorted = [...entries]
        .filter((entry) => !HIDDEN.has(entry.path.split('/').pop() ?? ''))
        .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1));
      setChildren((all) => ({ ...all, [dir]: sorted }));
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }, [projectId]);

  useEffect(() => {
    editor.reset(projectId);
    setChildren({});
    setOpen({ '.': true });
    void load('.');
  }, [projectId, load]);

  useEffect(() => {
    // Refresh expanded folders after runs and checkpoints
    Object.keys(open).filter((dir) => open[dir]).forEach((dir) => void load(dir));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);

  const toggle = (dir: string) => {
    setOpen((all) => ({ ...all, [dir]: !all[dir] }));
    if (!children[dir]) void load(dir);
  };

  const render = (dir: string, depth: number) => (
    <ul className="tree" role={depth === 0 ? 'tree' : 'group'}>
      {(children[dir] ?? []).map((entry) => {
        const name = entry.path.split('/').pop();
        const isOpen = open[entry.path];
        return (
          <li key={entry.path} role="treeitem" aria-expanded={entry.type === 'dir' ? Boolean(isOpen) : undefined}>
            <button
              className={`tree-row${active === entry.path ? ' on' : ''}${large ? ' large' : ''}`}
              style={{ paddingLeft: 10 + depth * 14 }}
              onClick={() => {
                if (entry.type === 'dir') toggle(entry.path);
                else {
                  editor.open(entry.path);
                  onOpen?.();
                }
              }}
            >
              {entry.type === 'dir' ? <Icon name={isOpen ? 'chevronDown' : 'chevron'} size={13} /> : <span className="tree-spacer" />}
              <Icon name={entry.type === 'dir' ? 'folder' : 'file'} size={15} />
              <span className="tree-name">{name}</span>
              {entry.type === 'file' && changed.has(entry.path) && <i className="changed-dot" aria-label="Changed" />}
            </button>
            {entry.type === 'dir' && isOpen && render(entry.path, depth + 1)}
          </li>
        );
      })}
    </ul>
  );

  if (!projectId) return null;
  return (
    <div className="file-tree">
      {error && <p className="form-error small pad">{error}</p>}
      {render('.', 0)}
    </div>
  );
}
