// Command Handler brand pieces: the wordmark (C/H mark + type) and the mascot,
// whose mood follows what the agent is actually doing.
import type { Run } from '../types';
import { useTheme } from '../theme';
import { AiHead, aiHeadAvatarUrl } from './AiHead';

export function Wordmark({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const theme = useTheme();
  if (theme === 'dot') {
    return (
      <span className={`wordmark-dm ${size}`} aria-label="Command Handler">
        <span aria-hidden="true">COMMAND</span><i aria-hidden="true">//</i><span aria-hidden="true">HANDLER</span>
      </span>
    );
  }
  return (
    <span className={`wordmark-ch ${size}`}>
      <img src="/brand/mark.webp" alt="" width={64} height={64} />
      <span className="wordmark-text"><span>Command</span><span className="spectrum-text">Handler</span></span>
    </span>
  );
}

export type MascotMood = 'idle' | 'working' | 'planning' | 'done' | 'trouble';

export function moodFor(run: Run | null, last: Run | null): MascotMood {
  if (run) return run.mode === 'plan' ? 'planning' : 'working';
  if (!last) return 'idle';
  if (last.status === 'failed' || (last.diagnostics && last.diagnostics.ok === false)) return 'trouble';
  if (last.status === 'succeeded' && last.finishedAt && Date.now() - Date.parse(last.finishedAt) < 10 * 60_000) return 'done';
  return 'idle';
}

export function Mascot({ mood = 'idle', size = 'md', className = '', emote }: { mood?: MascotMood; size?: 'sm' | 'md' | 'lg'; className?: string; emote?: string }) {
  const theme = useTheme();
  if (theme === 'dot') return <AiHead mood={mood} size={size} className={className} emote={emote} />;
  return (
    <div className={`mascot ${size} mood-${mood} ${className}`} aria-hidden="true">
      <span className="mascot-glow" />
      <img src={size === 'sm' ? '/brand/mascot-sm.webp' : '/brand/mascot.webp'} alt="" />
      {emote && <span key={emote} className="emote">{emote}</span>}
    </div>
  );
}

/** The emote the mascot shows when nothing is running */
export const MOOD_EMOTE: Record<MascotMood, string | undefined> = { idle: undefined, working: '⚡', planning: '💭', done: '✅', trouble: '⚠️' };

export function Avatar({ size = 28 }: { size?: number }) {
  const theme = useTheme();
  if (theme === 'dot') return <img className="avatar-ch avatar-dm" src={aiHeadAvatarUrl()} alt="" width={size} height={size} />;
  return <img className="avatar-ch" src="/brand/avatar.webp" alt="" width={size} height={size} />;
}
