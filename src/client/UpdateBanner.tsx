import { useEffect, useRef, useState } from 'react';
import { ApiError, updateApi } from './api';
import { bannerText, nextUpdateState, updateActionView, updateLinks, type UpdateState } from './update-view';
import { watchUpdateVersion } from './update-poll';

type Props = { current: string; latest: string; upstream: string; branch?: string; repoUrl: string; canUpdate?: boolean; onLater: () => void };

export function UpdateBanner({ current, latest, upstream, branch = 'release', repoUrl, canUpdate = false, onLater }: Props) {
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  const applying = useRef<AbortController | null>(null);
  const links = updateLinks(upstream, repoUrl, branch);
  const view = updateActionView(canUpdate, state);
  const startedAt = state.phase === 'waiting' ? state.startedAt : null;
  useEffect(() => {
    if (!view.poll || startedAt === null) return;
    return watchUpdateVersion(current, startedAt, setState);
  }, [current, startedAt, view.poll]);
  useEffect(() => () => { applying.current?.abort(); applying.current = null; }, []);

  async function apply() {
    if (applying.current || view.disabled || view.action !== 'apply') return;
    const controller = new AbortController();
    applying.current = controller;
    setState((previous) => nextUpdateState(previous, { type: 'apply' }, current));
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const { result } = await updateApi.apply(controller.signal);
      if (!controller.signal.aborted) setState((previous) => nextUpdateState(previous, { type: 'accepted', result, now: Date.now() }, current));
    } catch (error) {
      if (applying.current === controller) setState((previous) => nextUpdateState(previous, {
        type: 'error', message: error instanceof ApiError ? error.message : '通信できませんでした。接続を確認して、もう一度お試しください。',
      }, current));
    } finally { clearTimeout(timeout); if (applying.current === controller) applying.current = null; }
  }

  return <section className="update-banner" role="status">
    <p className="update-banner-title">{bannerText(current, latest)}</p>
    <p>{view.description}</p>
    {view.message && <p>{view.message}</p>}
    <div className="update-banner-actions">
      {view.action === 'github'
        ? <a className="update-banner-primary" href={links.update} target="_blank" rel="noopener noreferrer">{view.label}</a>
        : <button className="update-banner-primary" type="button" disabled={view.disabled}
          onClick={view.action === 'reload' ? () => location.reload() : () => { void apply(); }}>{view.label}</button>}
      {view.showGithub && <a href={links.update} target="_blank" rel="noopener noreferrer">GitHub で確かめる</a>}
      <a href={links.changelog} target="_blank" rel="noopener noreferrer">変わったこと</a>
      <button type="button" onClick={onLater}>あとで</button>
    </div>
  </section>;
}
