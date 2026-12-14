import { useEffect, useState, type RefObject } from 'react';
import { useText } from '../../i18n';
import './wallboard.css';

export function WallboardButton({target}: {target: RefObject<HTMLElement | null>}) {
  const {t} = useText();
  const [active, setActive] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const sync = () => setActive(!!target.current && document.fullscreenElement === target.current);
    document.addEventListener('fullscreenchange', sync);
    sync();
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [target]);
  useEffect(() => {
    async function exitOnEscape() {
      setError(false);
      setBusy(true);
      try {
        await document.exitFullscreen();
      } catch {
        // The browser can perform its own Escape exit before our request settles.
        if (target.current && document.fullscreenElement === target.current) setError(true);
      } finally {
        setBusy(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat ||
          !target.current || document.fullscreenElement !== target.current) return;
      event.preventDefault();
      void exitOnEscape();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [target]);
  async function toggle() {
    if (busy) return;
    setError(false);
    setBusy(true);
    try {
      if (document.fullscreenElement === target.current && document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (target.current?.requestFullscreen) {
        await target.current.requestFullscreen();
      } else {
        throw new Error('Fullscreen unavailable');
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return <div className="board-wallboard-controls">
    <button type="button" className="btn" aria-pressed={active} disabled={busy} onClick={() => {void toggle();}}>
      {t(active ? 'boards.wallboard.exit' : 'boards.wallboard.enter')}
    </button>
    {error && <p className="notice error" role="alert">{t('boards.wallboard.error')}</p>}
  </div>;
}
