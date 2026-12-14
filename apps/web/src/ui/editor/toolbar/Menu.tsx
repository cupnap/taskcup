import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useText } from '../../../i18n';
import { anchorOf, Floating, type Anchor } from '../floating';
import { Glyph, type GlyphName } from '../icons';

export const keepFocus = (event: MouseEvent) => event.preventDefault();

export function ToolButton({label, glyph, active, disabled, onClick, className, keys}: {
  label: string; glyph: GlyphName; active?: boolean; disabled?: boolean; onClick: () => void; className?: string; keys?: string;
}) {
  const {t} = useText();
  return (
    <button type="button" className={'rt-tool' + (className ? ' ' + className : '')} aria-label={label} aria-pressed={active}
      title={keys ? t('issues.editor.shortcut', {label, keys}) : label} aria-keyshortcuts={keys?.replaceAll('Ctrl', 'Control')}
      disabled={disabled} onMouseDown={keepFocus} onClick={onClick}>
      <Glyph name={glyph} />
    </button>
  );
}

function focusItem(menu: HTMLElement | null, step: number | 'first' | 'last') {
  const items = Array.from(menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])') ?? []);
  if (!items.length) return;
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = step === 'first' ? 0 : step === 'last' ? items.length - 1 : (index + step + items.length) % items.length;
  items[next]?.focus();
}

export function MenuButton({label, glyph, text, className, children, active}: {
  label: string; glyph?: GlyphName; text?: string; className?: string; active?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<Anchor>();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const dismiss = useCallback(() => {
    setAnchor(undefined);
    button.current?.focus();
  }, []);
  const close = useCallback(() => setAnchor(undefined), []);
  useEffect(() => {
    if (anchor) window.requestAnimationFrame(() => focusItem(menu.current, 'first'));
  }, [anchor]);
  function open() {
    if (button.current) setAnchor(anchorOf(button.current.getBoundingClientRect()));
  }
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusItem(menu.current, event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusItem(menu.current, event.key === 'Home' ? 'first' : 'last');
    } else if (event.key === 'Tab') close();
  }
  return (
    <>
      <button ref={button} type="button" className={'rt-tool rt-menu-button' + (text ? ' rt-tool-text' : '') + (className ? ' ' + className : '')}
        aria-label={text ? undefined : label} title={label} aria-haspopup="menu" aria-expanded={Boolean(anchor)} aria-pressed={active}
        onMouseDown={keepFocus} onClick={() => anchor ? close() : open()}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !anchor) {
            event.preventDefault();
            open();
          }
        }}>
        {glyph && <Glyph name={glyph} />}{text && <span>{text}</span>}<span className="rt-caret"><Glyph name="chevron" /></span>
      </button>
      {anchor && (
        <Floating anchor={anchor} role="presentation" close={dismiss} owner={button} className="rt-menu-pop">
          <div ref={menu} role="menu" aria-label={label} onKeyDown={keydown}>{children(close)}</div>
        </Floating>
      )}
    </>
  );
}

export function MenuItem({glyph, label, hint, keys, checked, disabled, onSelect, swatch}: {
  glyph?: GlyphName; label: string; hint?: string; keys?: string; checked?: boolean; disabled?: boolean;
  onSelect: () => void; swatch?: string;
}) {
  return (
    <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked} tabIndex={-1}
      className="rt-menu-item" disabled={disabled} onMouseDown={keepFocus} onClick={onSelect} title={swatch ? label : undefined}>
      {glyph && <Glyph name={glyph} />}
      {swatch && <span className="rt-swatch" style={{background: swatch}} aria-hidden="true" />}
      <span className="rt-menu-text"><span>{label}</span>{hint && <small>{hint}</small>}</span>
      {keys && <kbd>{keys}</kbd>}
    </button>
  );
}
