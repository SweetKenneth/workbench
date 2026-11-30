// Open editor tabs and unsaved drafts, shared by the file tree and the code view.
import { useSyncExternalStore } from 'react';

interface EditorState {
  projectId: string | null;
  tabs: string[];
  active: string | null;
  drafts: Record<string, string>;
  reveal: { path: string; line: number } | null;
}

let state: EditorState = { projectId: null, tabs: [], active: null, drafts: {}, reveal: null };
const listeners = new Set<() => void>();
const set = (next: Partial<EditorState>) => {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
};

export const editor = {
  reset(projectId: string | null) {
    if (state.projectId !== projectId) set({ projectId, tabs: [], active: null, drafts: {}, reveal: null });
  },
  open(path: string, line?: number) {
    set({ tabs: state.tabs.includes(path) ? state.tabs : [...state.tabs, path].slice(-8), active: path, reveal: line ? { path, line } : null });
  },
  close(path: string) {
    const tabs = state.tabs.filter((tab) => tab !== path);
    const drafts = { ...state.drafts };
    delete drafts[path];
    set({ tabs, drafts, active: state.active === path ? tabs[tabs.length - 1] ?? null : state.active });
  },
  setDraft(path: string, content: string | null) {
    const drafts = { ...state.drafts };
    if (content === null) delete drafts[path];
    else drafts[path] = content;
    set({ drafts });
  },
  clearReveal() {
    set({ reveal: null });
  },
};

export function useEditor(): EditorState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
