import { NodeViewContent, NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useText } from '../../../i18n';
import { Glyph } from '../icons';

export function ExpandView({node, updateAttributes}: ReactNodeViewProps) {
  const {t} = useText();
  const open = node.attrs.open !== false;
  return (
    <NodeViewWrapper className="rt-expand rt-expand-edit" data-open={open || undefined}>
      <div className="rt-expand-head" contentEditable={false}>
        <button type="button" className="rt-expand-toggle" aria-expanded={open} aria-label={t('issues.editor.expandToggle')}
          onClick={() => updateAttributes({open: !open})}>
          <span className="rt-expand-chevron"><Glyph name="chevron" /></span>
        </button>
        <input value={String(node.attrs.title ?? '')} maxLength={255} aria-label={t('issues.editor.expandTitle')}
          placeholder={t('issues.editor.expandPlaceholder')}
          onChange={(event) => updateAttributes({title: event.target.value})}
          onKeyDown={(event) => event.stopPropagation()} />
      </div>
      <NodeViewContent className="rt-expand-body" hidden={!open} />
    </NodeViewWrapper>
  );
}
