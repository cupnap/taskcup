import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type RefObject,
} from 'react';
import {useLocation} from 'react-router-dom';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';
import {phoneScreen, useMediaQuery} from '../../ui/media';
import {useKeyboardCommand} from '../keyboard/commands';
import {resetSidebarWidth, saveSidebarLayout, setSidebarHidden, setSidebarWidth, sidebarWidth, useSidebarLayout} from './sidebar-layout';
import './sidebar-panel.css';

export const sidebarId = 'workspace-sidebar';
const sidebarKeys = 'Ctrl+[';
const openDelay = 120;
const closeDelay = 280;
const step = 16;

export function useSidebarPanel() {
  const {hidden, width} = useSidebarLayout();
  const {pathname} = useLocation();
  const panel = useRef<HTMLElement>(null);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [peek, setPeek] = useState(false);

  const plan = useCallback((open: boolean, delay = 0) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (open || !panel.current?.querySelector('dialog[open]')) setPeek(open);
    }, delay);
  }, []);
  const toggle = useCallback(() => {
    const active = document.activeElement;
    moveFocus.current = !!active && (active === toggleButton.current || !!panel.current?.contains(active));
    clearTimeout(timer.current);
    setPeek(false);
    setSidebarHidden(!hidden);
  }, [hidden]);
  useLayoutEffect(() => {
    if (moveFocus.current) toggleButton.current?.focus({preventScroll: true});
    moveFocus.current = false;
  }, [hidden]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    clearTimeout(timer.current);
    setPeek(false);
  }, [pathname]);
  useEffect(() => {
    if (!peek) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !toggleButton.current?.contains(event.target)) plan(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) plan(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [peek, plan]);

  const enter = (event: PointerEvent) => {
    if (hidden && event.pointerType === 'mouse') plan(true, openDelay);
  };
  const leave = (event: PointerEvent) => {
    if (hidden && event.pointerType === 'mouse') plan(false, closeDelay);
  };
  return {
    hidden, width, peek, toggle, panel, toggleButton,
    hover: {onPointerEnter: enter, onPointerLeave: leave},
    style: (width ? {'--sidebar-width': width + 'px'} : undefined) as CSSProperties | undefined,
  };
}

export type SidebarPanel = ReturnType<typeof useSidebarPanel>;

export function SidebarToggle({panel: {hidden, toggle, toggleButton, hover}}: {panel: SidebarPanel}) {
  const {t} = useText();
  const label = t(hidden ? 'workspace.showSidebar' : 'workspace.hideSidebar');
  return <button type="button" className="icon-btn sidebar-toggle" ref={toggleButton} aria-label={label} title={t('workspace.sidebarShortcut', {action: label, keys: sidebarKeys})}
    aria-expanded={!hidden} aria-controls={sidebarId} aria-keyshortcuts="Control+[" onClick={toggle} {...(hidden ? hover : {})}>
    <Icon name="panel" />
  </button>;
}

export function SidebarShortcut({toggle}: {toggle: () => void}) {
  const {t} = useText();
  const phone = useMediaQuery(phoneScreen);
  useKeyboardCommand(phone ? undefined : {
    id: 'toggle-sidebar', label: t('keyboard.catalog.sidebar'), keys: sidebarKeys, group: 'global', run: toggle,
  });
  return null;
}

export function SidebarResizer({panel, width}: {panel: RefObject<HTMLElement | null>; width?: number}) {
  const {t} = useText();
  const rtl = () => !!panel.current && getComputedStyle(panel.current).direction === 'rtl';
  const place = (event: PointerEvent) => {
    const box = panel.current?.getBoundingClientRect();
    if (box) setSidebarWidth(rtl() ? box.right - event.clientX : event.clientX - box.left, false);
  };
  const press = (event: ReactKeyboardEvent) => {
    const own = panel.current?.getBoundingClientRect().width ?? sidebarWidth.initial;
    const grow = rtl() ? 'ArrowLeft' : 'ArrowRight';
    const shrink = rtl() ? 'ArrowRight' : 'ArrowLeft';
    const next = {[grow]: own + step, [shrink]: own - step, Home: sidebarWidth.min, End: sidebarWidth.max}[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setSidebarWidth(next, true);
  };
  return <div className="sidebar-resizer" role="separator" tabIndex={0} aria-orientation="vertical" aria-controls={sidebarId}
    aria-label={t('workspace.resizeSidebar')} aria-valuemin={sidebarWidth.min} aria-valuemax={sidebarWidth.max}
    aria-valuenow={width ?? sidebarWidth.initial}
    // The browser's own drag or text selection would cancel the pointer in the middle of resizing.
    onMouseDown={event => event.preventDefault()}
    onPointerDown={event => {
      if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) place(event);
    }}
    onLostPointerCapture={saveSidebarLayout}
    onDoubleClick={resetSidebarWidth} onKeyDown={press} />;
}
