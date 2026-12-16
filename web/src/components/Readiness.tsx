// Why a message can't be sent, in plain words, with the button that fixes it. Both message boxes
// (Home and Chat) show this above the box before you type, and keep a failed send's reason under
// it until you change the message, so the reason never disappears in a notification.
import { useWorkspace } from '../store';
import { navigate } from './ui';
import { Icon } from '../icons';

export interface Blocker {
  message: string;
  action?: { label: string; screen: string };
}

const AGENT_NAME: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };

/** Raw errors from the gateway and engine, turned into what happened and what to do */
export function plainError(raw: string | null | undefined): Blocker {
  const text = String(raw ?? '').trim() || 'Sending failed without a reason.';
  const patch = /Engine patch level is (\S+), gateway needs ([\w-]+(?:\.[\w-]+)*)/i.exec(text);
  if (patch) {
    return {
      message: `The engine didn't finish its last update (it has ${patch[1]}, this version needs ${patch[2]}), so messages can't be sent. Run the update again.`,
      action: { label: 'Open Updates', screen: 'updates' },
    };
  }
  if (/Engine unreachable|engine answered 5\d\d|ECONNREFUSED|fetch failed|Engine is not ready/i.test(text)) {
    return {
      message: "The engine isn't answering, so messages can't be sent. Right after an update it can take a minute to start. If it stays like this, run the update again.",
      action: { label: 'Open Updates', screen: 'updates' },
    };
  }
  if (/already in progress|still finishing a run/i.test(text)) {
    return { message: 'The agent is still finishing the last message. Wait for it, or stop it from the bar at the top of Chat.' };
  }
  if (/isn't signed in anymore|is signed out|sign in again|not logged in|please run \/login|credentials were refused/i.test(text)) {
    return { message: text.replace(/^Claude Code failed:\s*/i, ''), action: { label: 'Sign in', screen: 'agents' } };
  }
  if (/Governance declined/i.test(text)) return { message: text };
  if (/Not signed in|session expired|401/i.test(text)) return { message: 'Your session on this phone ended. Reload the page and sign in again.' };
  return { message: text };
}

/** What stops a send right now, before anything is typed */
export function useSendBlocker(): Blocker | null {
  const { status, project } = useWorkspace();
  if (!status || !project) return null;
  const engine = status.engine as { ok?: boolean; error?: string } | undefined;
  if (engine && engine.ok === false) return plainError(engine.error ?? 'Engine is not ready');
  // A full disk makes every save, install and commit fail in confusing ways: say so before sending
  const disk = (status as { disk?: { free: number } | null }).disk;
  if (disk && disk.free < 600 * 1024 * 1024) {
    return {
      message: `The server's disk is almost full (${Math.max(0, Math.round(disk.free / 1024 / 1024))} MB left), so the agent couldn't save its work. Remove projects you're done with to free space.`,
      action: { label: 'Open Projects', screen: 'projects' },
    };
  }
  const agent = project.settings.agent ?? 'claude';
  const auth = status.agents?.[agent] as { signedIn?: boolean; error?: string } | undefined;
  if (auth && auth.signedIn === false) {
    return {
      message: `${AGENT_NAME[agent] ?? agent} is signed out${auth.error ? ` (${auth.error.replace(/\.$/, '')})` : ''}, so it can't take messages. Sign in again and you're back.`,
      action: { label: 'Sign in', screen: 'agents' },
    };
  }
  return null;
}

/** The notice itself: readable in every look, with its fix one tap away */
export function SendNotice({ blocker, onDismiss }: { blocker: Blocker; onDismiss?: () => void }) {
  return (
    <div className="send-notice" role="alert">
      <Icon name="alert" size={16} />
      <p>{blocker.message}</p>
      <div className="send-notice-actions">
        {blocker.action && (
          <button type="button" className="btn small primary" onClick={() => navigate(blocker.action!.screen)}>{blocker.action.label}</button>
        )}
        {onDismiss && <button type="button" className="btn small ghost" onClick={onDismiss}>OK</button>}
      </div>
    </div>
  );
}
