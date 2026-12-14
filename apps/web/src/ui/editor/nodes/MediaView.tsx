import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useRef, type CSSProperties, type PointerEvent } from 'react';
import { useText } from '../../../i18n';
import { Glyph } from '../icons';

export type MediaOptions = {mediaUrl?: (id: string) => string | undefined};

const minimumWidth = 5;
const maximumWidth = 100;
const keyboardStep = 5;
const clamp = (value: number) => Math.min(maximumWidth, Math.max(minimumWidth, Math.round(value)));

export function MediaView({node, selected, updateAttributes, extension, editor}: ReactNodeViewProps) {
  const {t, number} = useText();
  const frame = useRef<HTMLDivElement>(null);
  const id = node.attrs.id as string | null;
  const url = id ? (extension.options as MediaOptions).mediaUrl?.(id) : undefined;
  const width = typeof node.attrs.width === 'number' ? node.attrs.width : maximumWidth;
  const name = String(node.attrs.name || '');
  function drag(event: PointerEvent<HTMLSpanElement>) {
    const host = frame.current?.parentElement;
    if (!host || !editor.isEditable) return;
    event.preventDefault();
    event.stopPropagation();
    const start = event.clientX;
    const full = host.getBoundingClientRect().width || 1;
    const initial = width;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const move = (next: globalThis.PointerEvent) => updateAttributes({width: clamp(initial + ((next.clientX - start) * 200) / full)});
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }
  return (
    <NodeViewWrapper className="rt-media rt-media-edit" data-selected={selected || undefined} data-drag-handle="">
      <div ref={frame} className="rt-media-frame" style={{'--rt-media-width': width + '%'} as CSSProperties}>
        {url
          ? <img src={url} alt={String(node.attrs.alt ?? name)} draggable={false} />
          : <div className="rt-media-missing"><Glyph name="media" /><span>{t('issues.editor.mediaUnavailable')}</span></div>}
        {editor.isEditable && (
          <span role="slider" tabIndex={0} className="rt-media-handle" aria-label={t('issues.editor.resizeMedia')}
            aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width}
            aria-valuetext={t('issues.editor.mediaWidthValue', {value: number(width)})} onPointerDown={drag}
            onKeyDown={(event) => {
              let next: number;
              switch (event.key) {
                case 'ArrowLeft':
                case 'ArrowDown': next = width - keyboardStep; break;
                case 'ArrowRight':
                case 'ArrowUp': next = width + keyboardStep; break;
                case 'Home': next = minimumWidth; break;
                case 'End': next = maximumWidth; break;
                default: return;
              }
              event.preventDefault();
              event.stopPropagation();
              updateAttributes({width: clamp(next)});
            }} />
        )}
      </div>
    </NodeViewWrapper>
  );
}
