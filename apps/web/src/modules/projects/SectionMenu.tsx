import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {useLocation} from 'react-router-dom';
import {useText, type MessageKey} from '../../i18n';
import {Icon} from '../../ui/icon';
import type {arrangeSections, MenuGroup, ProjectSection} from './project-sections';

type Menu = NonNullable<ReturnType<typeof arrangeSections>['menu']>;

const headings: Partial<Record<MenuGroup, MessageKey>> = {
  development: 'projects.sectionsDevelopment', project: 'views.project', apps: 'plugins.apps',
};
const panelWidth = 230;

function BottomSheet({id, label, close, children}: {id: string; label: string; close: () => void; children: ReactNode}) {
  const sheet = useRef<HTMLDialogElement>(null);
  // Closing before the sheet leaves the page returns focus to the button that opened it.
  useLayoutEffect(() => {
    const node = sheet.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return <dialog id={id} className="project-sections-sheet" aria-label={label} ref={sheet}
    onCancel={event => {
      event.preventDefault();
      close();
    }}
    onClick={event => {
      if (event.target === sheet.current) close();
    }}>
    <div className="project-sections-body">{children}</div>
  </dialog>;
}

export function SectionMenu({menu, phone, link, customize}: {
  menu: Menu; phone: boolean; link: (section: ProjectSection) => ReactNode; customize?: () => void;
}) {
  const {t, number} = useText();
  const {pathname} = useLocation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [alignEnd, setAlignEnd] = useState(false);
  const count = menu.overflow.length + menu.groups.reduce((sum, group) => sum + group.sections.length, 0);
  const close = useCallback(() => setOpen(false), []);
  useEffect(close, [close, pathname, phone]);
  useEffect(() => {
    if (!open || phone) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      close();
      button.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, phone, close]);

  function toggle() {
    const row = root.current?.parentElement?.getBoundingClientRect();
    const own = root.current?.getBoundingClientRect();
    if (row && own) {
      const rtl = getComputedStyle(root.current!).direction === 'rtl';
      setAlignEnd((rtl ? own.left - row.left : row.right - own.right) + own.width < panelWidth);
    }
    setOpen(value => !value);
  }

  const settings = menu.groups.find(({group}) => group === 'settings')?.sections ?? [];
  const content = <>
    {menu.overflow.length > 0 && <div className="project-sections-group">{menu.overflow.map(link)}</div>}
    {menu.groups.filter(({group}) => group !== 'settings').map(({group, sections}) =>
      <div className="project-sections-group" key={group} role="group" aria-labelledby={id + group}>
        <p className="nav-heading" id={id + group}>{t(headings[group]!)}</p>
        {sections.map(link)}
      </div>)}
    {(settings.length > 0 || customize) && <div className="project-sections-group project-sections-foot">
      {settings.map(link)}
      {customize && <button type="button" onClick={() => {
        button.current?.focus();
        close();
        customize();
      }}><Icon name="edit" /><span>{t('projects.customizeSections')}</span></button>}
    </div>}
  </>;

  return <div className="project-sections-menu" ref={root}>
    <button type="button" className="project-sections-toggle" ref={button} aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={toggle}>
      <span>{t('projects.moreSections')}</span>
      {count > 0 && <span className="project-tabs-count">{number(count)}</span>}
      <Icon name="down" />
    </button>
    {open && (phone ? <BottomSheet id={id} label={t('projects.projectNav')} close={close}>{content}</BottomSheet> :
      <div id={id} className={alignEnd ? 'project-sections-panel align-end' : 'project-sections-panel'}>{content}</div>)}
  </div>;
}
