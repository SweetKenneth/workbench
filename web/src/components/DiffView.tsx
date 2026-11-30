// Unified diff, split into files, readable on a phone: line numbers collapse,
// long lines wrap, each file folds.
import { useMemo, useState } from 'react';
import { Icon } from '../icons';

interface DiffLine { kind: 'add' | 'del' | 'ctx' | 'hunk'; text: string; oldNo?: number; newNo?: number }
interface DiffFile { path: string; status: string; lines: DiffLine[]; additions: number; deletions: number; binary: boolean }

export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const match = / b\/(.+)$/.exec(raw);
      file = { path: match?.[1] ?? raw.slice(11), status: 'M', lines: [], additions: 0, deletions: 0, binary: false };
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith('new file mode')) file.status = 'A';
    else if (raw.startsWith('deleted file mode')) file.status = 'D';
    else if (raw.startsWith('Binary files')) file.binary = true;
    else if (raw.startsWith('@@')) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(raw);
      oldNo = Number(match?.[1] ?? 0);
      newNo = Number(match?.[2] ?? 0);
      file.lines.push({ kind: 'hunk', text: match?.[3]?.trim() || raw });
    } else if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('index ')) {
      continue;
    } else if (raw.startsWith('+')) {
      file.lines.push({ kind: 'add', text: raw.slice(1), newNo: newNo++ });
      file.additions += 1;
    } else if (raw.startsWith('-')) {
      file.lines.push({ kind: 'del', text: raw.slice(1), oldNo: oldNo++ });
      file.deletions += 1;
    } else if (raw.startsWith(' ')) {
      file.lines.push({ kind: 'ctx', text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return files;
}

export function DiffView({ diff, truncated, onOpenFile }: { diff: string; truncated?: boolean; onOpenFile?: (path: string, line?: number) => void }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  if (!diff.trim()) return <p className="muted pad">No differences.</p>;
  return (
    <div className="diff">
      {files.map((file) => (
        <section key={file.path} className="diff-file">
          <header className="diff-head">
            <button className="diff-toggle" onClick={() => setClosed((all) => ({ ...all, [file.path]: !all[file.path] }))} aria-expanded={!closed[file.path]}>
              <Icon name={closed[file.path] ? 'chevron' : 'chevronDown'} size={14} />
              <span className={`file-status s-${file.status}`}>{file.status}</span>
              <span className="diff-path">{file.path}</span>
            </button>
            <span className="diff-stat"><span className="plus">+{file.additions}</span> <span className="minus">-{file.deletions}</span></span>
            {onOpenFile && file.status !== 'D' && <button className="icon-btn small" onClick={() => onOpenFile(file.path, file.lines.find((l) => l.kind === 'add')?.newNo)} aria-label={`Open ${file.path}`}><Icon name="code" size={14} /></button>}
          </header>
          {!closed[file.path] && (
            file.binary ? <p className="muted small pad">Binary file</p> : (
              <div className="diff-lines" role="table">
                {file.lines.map((line, index) => (
                  <div key={index} className={`dl ${line.kind}`} role="row">
                    <span className="ln">{line.kind === 'hunk' ? '' : line.kind === 'del' ? line.oldNo : line.newNo}</span>
                    <span className="sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'hunk' ? '' : ' '}</span>
                    <code>{line.text || ' '}</code>
                  </div>
                ))}
              </div>
            )
          )}
        </section>
      ))}
      {truncated && <p className="muted small pad">The diff was cut short. Open files to see everything.</p>}
    </div>
  );
}
