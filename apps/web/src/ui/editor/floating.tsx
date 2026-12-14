import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';

export type Anchor = {left: number; top: number; bottom: number};
export const anchorOf = (rect: DOMRect | {left: number; top: number; bottom: number}): Anchor =>
  ({left: rect.left, top: rect.top, bottom: rect.bottom});

const gap = 6;
const margin = 8;

export function Floating({anchor, children, className, label, role = 'dialog', close, id, owner}: {
  anchor: Anchor;
  children: ReactNode;
  className?: string;
  label?: string;
  role?: 'dialog' | 'menu' | 'listbox' | 'presentation';
  close?: () => void;
  id?: string;
  owner?: RefObject<HTMLElement | null>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({left: anchor.left, top: anchor.bottom + gap, ready: false});
  useLayoutEffect(() => {
    function place() {
      const node = box.current;
      if (!node) return;
      const {width, height} = node.getBoundingClientRect();
      const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin));
      let top = anchor.bottom + gap;
      if (top + height > window.innerHeight - margin && anchor.top - height - gap > margin) top = anchor.top - height - gap;
      setPosition({left, top: Math.max(margin, Math.min(top, window.innerHeight - height - margin)), ready: true});
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor.left, anchor.top, anchor.bottom]);
  useEffect(() => {
    if (!close) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || box.current?.contains(event.target) || owner?.current?.contains(event.target)) return;
      close();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [close, owner]);
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || !close) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }
  return (
    <div ref={box} id={id} className={'rt-floating' + (className ? ' ' + className : '')} role={role} aria-label={label}
      style={{left: position.left, top: position.top, visibility: position.ready ? undefined : 'hidden'}} onKeyDown={keydown}>
      {children}
    </div>
  );
}
