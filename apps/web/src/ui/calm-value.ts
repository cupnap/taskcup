import {useEffect, useState, type RefObject} from 'react';

// Links must not trade places between aiming and clicking, so a hovered panel keeps its rows.
export function useCalmValue<T>(value: T | undefined, anchor: RefObject<HTMLElement | null>, panelSelector: string) {
  const [shown, show] = useState(value);
  useEffect(() => {
    const panel = anchor.current?.closest(panelSelector);
    if (value === undefined || !panel?.matches(':hover')) {
      show(value);
      return;
    }
    show(current => current ?? value);
    const settle = () => show(value);
    panel.addEventListener('pointerleave', settle, {once: true});
    return () => panel.removeEventListener('pointerleave', settle);
  }, [anchor, panelSelector, value]);
  return shown;
}
