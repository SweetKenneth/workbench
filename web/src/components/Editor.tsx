import { useEffect, useRef } from 'react';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { bracketMatching, foldGutter, indentOnInput, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';

function language(path: string): Extension {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (['ts', 'tsx', 'mts', 'cts'].includes(ext)) return javascript({ typescript: true, jsx: ext === 'tsx' });
  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) return javascript({ jsx: ext === 'jsx' || ext === 'js' });
  if (['css', 'scss'].includes(ext)) return css();
  if (['html', 'htm', 'svg', 'vue'].includes(ext)) return html();
  if (ext === 'json') return json();
  if (['md', 'mdx'].includes(ext)) return markdown();
  return [];
}

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword], color: 'var(--syn-kw, #8fb3ff)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syn-str, #9fd6a8)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syn-num, #f0b66b)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--syn-com, #5f6876)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--syn-fn, #d7dcff)' },
  { tag: [tags.typeName, tags.className, tags.tagName], color: 'var(--syn-type, #7fd4e6)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--syn-prop, #c3c9d4)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syn-op, #8a93a3)' },
  { tag: tags.heading, color: 'var(--syn-head, #e6e8ec)', fontWeight: '600' },
  { tag: tags.link, color: 'var(--syn-link, #8fb3ff)', textDecoration: 'underline' },
]);

const theme = EditorView.theme(
  {
    '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--text)', fontSize: 'var(--code-size)' },
    '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
    '.cm-content': { caretColor: 'var(--accent)', padding: '10px 0' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--text-3)', border: 'none' },
    '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.025)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-2)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--syn-sel, rgba(61,123,255,0.28)) !important' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-foldGutter span': { color: 'var(--text-3)' },
  },
  { dark: true },
);

export function Editor({ path, value, onChange, onSave, revealLine }: { path: string; value: string; onChange: (value: string) => void; onSave: () => void; revealLine?: number | null }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const handlers = useRef({ onChange, onSave });
  handlers.current = { onChange, onSave };

  useEffect(() => {
    if (!host.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        foldGutter(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        syntaxHighlighting(highlight),
        language(path),
        theme,
        EditorView.lineWrapping,
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => { handlers.current.onSave(); return true; } },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) handlers.current.onChange(update.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current });
    return () => view.current?.destroy();
    // Recreate only when the file changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    const current = view.current;
    if (current && current.state.doc.toString() !== value) {
      current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    const current = view.current;
    if (!current || !revealLine) return;
    const line = current.state.doc.line(Math.min(Math.max(1, revealLine), current.state.doc.lines));
    current.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    current.focus();
  }, [revealLine, path]);

  return <div className="editor" ref={host} />;
}
