import {useCallback, useLayoutEffect, useRef, useState} from 'react';

type Sizes = {room: number; gap: number; widths: Record<string, number>};

export const menuSize = 'menu:';
export const pinnedSize = 'pinned:';

// A hidden ruler holds every entry at its natural width, so entries can move between the bar and the menu without flicker.
export function useStripFit() {
  const strip = useRef<HTMLElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<Sizes>();
  useLayoutEffect(() => {
    const row = strip.current;
    const samples = ruler.current;
    if (!row || !samples) return;
    const measure = () => {
      const next: Sizes = {
        room: row.clientWidth,
        gap: parseFloat(getComputedStyle(samples).columnGap) || 0,
        widths: Object.fromEntries(Array.from(samples.children, sample =>
          [(sample as HTMLElement).dataset.section ?? '', sample.getBoundingClientRect().width])),
      };
      setSizes(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(samples);
    return () => observer.disconnect();
  }, []);
  const fits = useCallback((ids: readonly string[], withMenu: boolean) => {
    if (!sizes) return true;
    const entries = [...ids, ...(withMenu ? [menuSize] : []), ...(pinnedSize in sizes.widths ? [pinnedSize] : [])];
    const width = entries.reduce((sum, id) => sum + (sizes.widths[id] ?? 0), 0) + sizes.gap * Math.max(0, entries.length - 1);
    return width <= sizes.room;
  }, [sizes]);
  return {strip, ruler, fits};
}
