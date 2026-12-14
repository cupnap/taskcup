import {useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject} from 'react';
import {RequestError} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Notice} from '../../ui/components';
import {anchorOf, Floating, type Anchor} from '../../ui/editor/floating';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {deliverExport, type DownloadFormat} from './download';
import './style.css';

export type ExportChoice = {label: MessageKey; url: string; format: DownloadFormat};
type ExportOption = ExportChoice | {label: MessageKey; action: () => void};
export type ExportGroup = {label?: MessageKey; choices: readonly ExportOption[]};

function focusChoice(menu: HTMLElement | null, intent: 'first' | 'last' | 'next' | 'previous') {
  const choices = Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const active = choices.findIndex(choice => choice === document.activeElement);
  const positions = {
    first: 0, last: choices.length - 1,
    next: (active + 1) % choices.length,
    previous: active <= 0 ? choices.length - 1 : active - 1,
  };
  choices[positions[intent]]?.focus();
}

export function ExportActions({labelKey, groups, quick, compact, describedBy, onLimit, triggerRef, available = true}: {
  labelKey: MessageKey;
  groups: readonly ExportGroup[];
  quick?: ExportChoice;
  compact?: boolean;
  describedBy?: string;
  onLimit?: (choice?: ExportChoice) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  available?: boolean;
}) {
  const {t} = useText();
  const task = useTask();
  const menuId = useId();
  const localButton = useRef<HTMLButtonElement>(null);
  const button = triggerRef ?? localButton;
  const menu = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<Anchor>();
  const edge = useRef<'first' | 'last'>('first');
  useEffect(() => {
    if (!anchor || !available) return;
    const frame = window.requestAnimationFrame(() => focusChoice(menu.current, edge.current));
    const reanchor = () => {
      if (button.current) setAnchor(anchorOf(button.current.getBoundingClientRect()));
    };
    window.addEventListener('resize', reanchor);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', reanchor);
    };
  }, [anchor, available]);

  function show(first: 'first' | 'last' = 'first') {
    if (!button.current || task.busy) return;
    edge.current = first;
    setAnchor(anchorOf(button.current.getBoundingClientRect()));
  }
  function close() {
    setAnchor(undefined);
    button.current?.focus();
  }
  function select(choice: ExportOption) {
    if (task.busy) return;
    if (anchor) close();
    if ('action' in choice) {
      task.clear();
      choice.action();
      return;
    }
    onLimit?.();
    void task.run(async () => {
      try {
        await deliverExport(choice.url, choice.format);
      } catch (error) {
        if (!onLimit || !(error instanceof RequestError) || error.code !== 'TQL_EXPORT_LIMIT') throw error;
        const details = error.details;
        if (details && typeof details === 'object' && 'backgroundAvailable' in details && details.backgroundAvailable === false)
          throw error;
        onLimit(choice);
      }
    });
  }
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const position = ({
      ArrowDown: 'next', ArrowUp: 'previous', Home: 'first', End: 'last',
    } as const)[event.key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'];
    if (position) {
      event.preventDefault();
      focusChoice(menu.current, position);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') close();
  }

  if (!available) return null;
  return <div className="export-actions" onBlur={event => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setAnchor(undefined);
  }}>
    <div className={'export-actions-buttons' + (quick ? ' export-actions-split' : '')}>
      {quick && <a className="btn" download href={quick.url} aria-describedby={describedBy} aria-disabled={task.busy || undefined}
        onClick={event => {
          if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
          event.preventDefault();
          select(quick);
        }}>{t(quick.label)}</a>}
      <button type="button" className={'btn' + (compact ? ' issue-small-button' : '')} ref={button}
        aria-label={t(labelKey)} title={t(labelKey)} aria-describedby={describedBy} aria-disabled={task.busy || undefined}
        aria-haspopup="menu" aria-expanded={!!anchor} aria-controls={anchor ? menuId : undefined}
        onClick={() => anchor ? close() : show()} onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show(event.key === 'ArrowDown' ? 'first' : 'last');
          }
        }}>
        {!quick && <><Icon name="download" />{t('export.short')}</>}
        <Icon name="down" />
      </button>
    </div>
    {anchor && <Floating anchor={anchor} role="presentation" close={() => setAnchor(undefined)} owner={button} className="export-menu-popup">
      <div id={menuId} ref={menu} role="menu" aria-label={t(labelKey)} onKeyDown={navigate} className="export-menu">
        {groups.map(({label: heading, choices}) => <div key={heading ?? choices[0]?.label}
          role={heading ? 'group' : 'presentation'} aria-label={heading ? t(heading) : undefined} className="export-menu-group">
          {heading && <div className="export-menu-heading" aria-hidden="true">{t(heading)}</div>}
          {choices.map(choice => <button type="button" role="menuitem" tabIndex={-1} key={choice.label}
            onClick={() => select(choice)}>{t(choice.label)}</button>)}
        </div>)}
      </div>
    </Floating>}
    {task.busy && <p role="status" className="export-preparing">{t('export.preparing')}</p>}
    <Notice error={task.error} />
  </div>;
}
