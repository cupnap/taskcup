import { useEffect, useRef, type ReactNode } from 'react';
import type { ReleaseProgress, ReleaseVersion } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Badge } from '../../ui/components';
import { Icon } from '../../ui/icon';

export function VersionStatus({version}: {version: ReleaseVersion}) {
  const {t} = useText();
  return <Badge text={t(`releases.${version.status}`)} variant={'release-status ' + version.status} />;
}

export function VersionDate({value}: {value: string | null}) {
  const {t, dateOnly} = useText();
  if (!value) return <span className="muted">{t('issues.none')}</span>;
  return <time dateTime={value}>{dateOnly(value)}</time>;
}

export function Overdue({version}: {version: ReleaseVersion}) {
  const {t} = useText();
  if (version.status !== 'unreleased' || !version.releaseDate || version.releaseDate >= new Date().toISOString().slice(0, 10))
    return null;
  return <span className="release-warning"><Icon name="info" />{t('releases.overdue')}</span>;
}

export function VersionProgress({progress, detailed = false}: {progress: ReleaseProgress; detailed?: boolean}) {
  const {t, number} = useText();
  const {todo, inProgress, done} = progress;
  const total = todo + inProgress + done;
  const label = t('releases.progressCounts', {done: number(done), total: number(total)});
  const detail = t('releases.progressDetail', {todo: number(todo), inProgress: number(inProgress), done: number(done)});
  return (
    <div className="release-progress">
      <span>{total ? label : t('releases.noIssues')}</span>
      {total > 0 && (
        <div className="release-progress-track" aria-label={label} role="progressbar"
          aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} title={detail}>
          {(['todo', 'inProgress', 'done'] as const).map(kind => (
            <span key={kind} className={kind} style={{width: progress[kind] / total * 100 + '%'}} />
          ))}
        </div>
      )}
      {detailed && total > 0 && <span className="muted">{detail}</span>}
    </div>
  );
}

export type VersionAction = 'edit' | 'release' | 'unrelease' | 'archive' | 'unarchive' | 'merge' | 'delete';
const actions: Record<ReleaseVersion['status'], VersionAction[]> = {
  unreleased: ['edit', 'release', 'archive', 'merge', 'delete'],
  released: ['edit', 'unrelease', 'archive', 'merge', 'delete'],
  archived: ['edit', 'unarchive', 'merge', 'delete'],
};

export function VersionActions({version, choose, children, highlightRelease = false}: {
  version: ReleaseVersion;
  choose: (action: VersionAction) => void;
  children?: ReactNode;
  highlightRelease?: boolean;
}) {
  const {t} = useText();
  const group = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function outside(event: PointerEvent) {
      const current = group.current;
      if (current && event.target instanceof Node && !current.contains(event.target)) current.open = false;
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  return (
    <div className="release-actions">
      {children}
      {highlightRelease && version.status === 'unreleased' && (
        <button type="button" className="btn primary" onClick={() => choose('release')}>{t('releases.release')}</button>
      )}
      <details ref={group} className="release-menu" onKeyDown={event => {
        if (event.key === 'Escape' && event.currentTarget.open) {
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }
      }}>
        <summary className="icon-btn" aria-label={t('releases.actions', {name: version.name})}><Icon name="dots" /></summary>
        <div className="release-menu-items">
          {actions[version.status].filter(action => !highlightRelease || action !== 'release').map(action => (
            <button type="button" key={action} className={action === 'delete' ? 'danger' : undefined}
              onClick={() => {
                group.current!.open = false;
                group.current!.querySelector('summary')?.focus();
                choose(action);
              }}>{t(`releases.${action}`)}</button>
          ))}
        </div>
      </details>
    </div>
  );
}
