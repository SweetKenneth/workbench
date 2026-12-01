// Minimal, safe Markdown for agent replies: fenced code, inline code, bold, italics,
// headings, lists and links. Everything is rendered as React text, never as HTML.
import { Fragment, type ReactNode } from 'react';
import { CopyButton } from './ui';

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyBase}-${i++}`;
    if (token.startsWith('`')) out.push(<code key={key}>{token.slice(1, -1)}</code>);
    else if (token.startsWith('**')) out.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith('[')) {
      const label = token.slice(1, token.indexOf(']'));
      out.push(<a key={key} href={match[2]} target="_blank" rel="noreferrer noopener">{label}</a>);
    } else out.push(<em key={key}>{token.slice(1, -1)}</em>);
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```(\S*)/.exec(line);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) code.push(lines[i++]);
      i += 1;
      const body = code.join('\n');
      blocks.push(
        <div key={key++} className="md-code-wrap">
          <div className="md-code-bar">
            <span>{fence[1] || 'code'}</span>
            <CopyButton text={body} />
          </div>
          <pre className="md-code" data-lang={fence[1] || undefined}><code>{body}</code></pre>
        </div>,
      );
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push(<p key={key++} className={`md-h md-h${heading[1].length}`}>{inline(heading[2], `h${key}`)}</p>);
      i += 1;
      continue;
    }
    if (/^\s*([-*]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+[.)])\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*]|\d+[.)])\s+/, ''));
        i += 1;
      }
      const List = ordered ? 'ol' : 'ul';
      blocks.push(<List key={key++} className="md-list">{items.map((item, n) => <li key={n}>{inline(item, `l${key}-${n}`)}</li>)}</List>);
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^```|^#{1,4}\s|^\s*([-*]|\d+[.)])\s+/.test(lines[i])) para.push(lines[i++]);
    blocks.push(<p key={key++}>{para.map((part, n) => <Fragment key={n}>{n > 0 && <br />}{inline(part, `p${key}-${n}`)}</Fragment>)}</p>);
  }
  return <div className="md">{blocks}</div>;
}
