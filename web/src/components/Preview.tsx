import { useEffect, useRef, useState } from 'react';
import { post } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { Empty } from './ui';

type Device = 'desktop' | 'tablet' | 'phone';
const WIDTHS: Record<Device, number | null> = { desktop: null, tablet: 820, phone: 390 };

export function Preview({ mobile }: { mobile?: boolean }) {
  const { projectId, preview, refreshPreview, previewErrors, setSelection, notify, project } = useWorkspace();
  const [device, setDevice] = useState<Device>('desktop');
  const [route, setRoute] = useState('/');
  const [picking, setPicking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const origin = preview.url ? new URL(preview.url).origin : null;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!origin || event.origin !== origin) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'claudable:preview:route') setRoute(String(data.path || '/'));
      if (data.type === 'claudable:inspector:select' && data.element) {
        setSelection({ selector: String(data.element.selector), tag: String(data.element.tag), text: String(data.element.text ?? ''), route: String(data.element.route ?? '/') });
        setPicking(false);
        notify('Element attached to your next prompt');
      }
      if (data.type === 'claudable:inspector:cancelled') setPicking(false);
      if (data.type === 'claudable:preview:error') setRuntimeError(String(data.message ?? data.error ?? 'Runtime error'));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin, setSelection, notify]);

  const togglePicker = () => {
    const next = !picking;
    setPicking(next);
    frame.current?.contentWindow?.postMessage({ type: 'claudable:inspector:toggle', enabled: next }, origin ?? '*');
  };

  async function start() {
    if (!projectId) return;
    setStarting(true);
    try {
      await post(`/api/v1/projects/${projectId}/preview/start`);
      await refreshPreview();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setStarting(false);
    }
  }

  async function stop() {
    if (!projectId) return;
    await post(`/api/v1/projects/${projectId}/preview/stop`).catch(() => undefined);
    await refreshPreview();
  }

  if (!preview.url) {
    return (
      <div className="preview">
        <Empty icon="preview" title={preview.status === 'starting' || starting ? 'Starting the dev server…' : 'Preview is stopped'}>
          {project?.profile && !project.profile.previewScript ? (
            <p>This repository has no dev script, so there is nothing to preview yet.</p>
          ) : (
            <>
              <p>Installs dependencies from the lockfile if needed, then runs {project?.profile?.previewScript ? <code>{project.profile.previewScript}</code> : 'the dev script'} privately on the dev machine.</p>
              <button className="btn primary" onClick={() => void start()} disabled={starting || preview.status === 'starting'}>{starting ? 'Starting…' : 'Start preview'}</button>
            </>
          )}
        </Empty>
      </div>
    );
  }

  const width = WIDTHS[device];
  return (
    <div className={`preview${fullscreen ? ' fullscreen' : ''}`}>
      <div className="preview-bar">
        <button className="icon-btn" onClick={() => setReloadKey((k) => k + 1)} aria-label="Reload preview" title="Reload"><Icon name="refresh" size={16} /></button>
        <span className="address" title={preview.url}>{route}</span>
        {!mobile && (
          <div className="device-switch" role="radiogroup" aria-label="Device width">
            {(['desktop', 'tablet', 'phone'] as Device[]).map((item) => (
              <button key={item} role="radio" aria-checked={device === item} className={device === item ? 'on' : ''} onClick={() => setDevice(item)} aria-label={item}><Icon name={item} size={15} /></button>
            ))}
          </div>
        )}
        <button className={`icon-btn${picking ? ' active' : ''}`} onClick={togglePicker} aria-pressed={picking} aria-label="Select an element" title="Select an element to attach it to your prompt"><Icon name="target" size={16} /></button>
        <a className="icon-btn" href={preview.url + route.replace(/^\//, '')} target="_blank" rel="noreferrer" aria-label="Open in a new tab"><Icon name="external" size={16} /></a>
        <button className="icon-btn" onClick={() => setFullscreen((value) => !value)} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}><Icon name="expand" size={16} /></button>
        <button className="btn small ghost" onClick={() => void stop()}>Stop</button>
      </div>
      {picking && <p className="picker-hint">{mobile ? 'Tap' : 'Click'} an element in the preview to attach it to your next prompt. Press Esc to cancel.</p>}
      {(runtimeError || previewErrors.length > 0) && (
        <div className="preview-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{runtimeError ?? previewErrors[previewErrors.length - 1]}</span>
          <button className="icon-btn small" onClick={() => setRuntimeError(null)} aria-label="Dismiss"><Icon name="close" size={13} /></button>
        </div>
      )}
      <div className="frame-wrap">
        <iframe
          key={reloadKey}
          ref={frame}
          title="Live preview"
          src={preview.url}
          style={width ? { width, maxWidth: '100%' } : undefined}
          className={width ? 'framed' : ''}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
        />
      </div>
    </div>
  );
}
