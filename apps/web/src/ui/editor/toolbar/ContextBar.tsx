import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { useEditorState } from '@tiptap/react';
import { documentPalette, editorHighlightPalette, panelTypes, safeHref, type PanelType } from '@taskcup/shared';
import { useText, type MessageKey } from '../../../i18n';
import type { CommandContext } from '../commands';
import { linkAttributes } from '../links';
import { colorLabel, themeColor } from '../palette';
import { panelIcons } from '../view/blocks';
import { MenuButton, MenuItem, ToolButton } from './Menu';

const panelLabel = (type: PanelType) => ('issues.editor.block.panel' + type[0]!.toUpperCase() + type.slice(1)) as MessageKey;
const widths = [25, 50, 75, 100] as const;

function useContextState(editor: Editor) {
  return useEditorState({editor, selector: ({editor: current}) => {
    const selection = current.state.selection;
    const media = selection instanceof NodeSelection && selection.node.type.name === 'mediaSingle' ? selection.node : undefined;
    return {
      table: current.isActive('table'),
      panel: current.isActive('panel') ? current.getAttributes('panel').panelType as PanelType : undefined,
      media: media ? {width: (media.attrs.width as number | null) ?? 100} : undefined,
      link: current.isActive('link') ? current.getAttributes('link').href as string | undefined : undefined,
      cell: current.getAttributes('tableCell').background as string | undefined ?? current.getAttributes('tableHeader').background as string | undefined,
      merge: current.can().mergeCells(), split: current.can().splitCell(),
    };
  }});
}

export function ContextBar({editor, context}: {editor: Editor; context: CommandContext}) {
  const {t, number} = useText();
  const state = useContextState(editor);
  const chain = () => editor.chain().focus();
  if (!state.table && !state.panel && !state.media && !state.link) return null;
  const href = state.link ? safeHref(state.link) : null;
  return (
    <div className="rt-context" role="toolbar" aria-label={t(state.table ? 'issues.editor.table' : state.panel ? 'issues.editor.panelType' : 'issues.editor.block.link')}>
      {state.link && (
        <span className="rt-context-group">
          {href && <a className="rt-tool rt-tool-text" href={href} {...linkAttributes}>{t('issues.editor.linkOpen')}</a>}
          <ToolButton label={t('issues.editor.block.link')} glyph="link" onClick={() => context.open('link')} />
          <ToolButton label={t('issues.editor.linkRemove')} glyph="clear" onClick={() => chain().extendMarkRange('link').unsetLink().run()} />
        </span>
      )}
      {state.media && (
        <span className="rt-context-group">
          {widths.map((width) => (
            <button key={width} type="button" className="rt-tool rt-tool-text" aria-pressed={Math.round(state.media!.width) === width}
              aria-label={t('issues.editor.mediaWidthLabel', {value: number(width)})}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chain().updateAttributes('mediaSingle', {width: width === 100 ? null : width}).run()}>
              {t('issues.editor.mediaWidthValue', {value: number(width)})}
            </button>
          ))}
          <ToolButton label={t('issues.editor.mediaRemove')} glyph="trash" onClick={() => chain().deleteSelection().run()} />
        </span>
      )}
      {state.panel && !state.table && (
        <span className="rt-context-group">
          {panelTypes.map((type) => (
            <ToolButton key={type} label={t(panelLabel(type))} glyph={panelIcons[type]} active={state.panel === type}
              className={'rt-panel-tool'} onClick={() => chain().updateAttributes('panel', {panelType: type, palette: documentPalette}).run()} />
          ))}
          <ToolButton label={t('issues.editor.removePanel')} glyph="trash" onClick={() => chain().lift('panel').run()} />
        </span>
      )}
      {state.table && (
        <span className="rt-context-group">
          <ToolButton label={t('issues.editor.rowBefore')} glyph="rowAbove" onClick={() => chain().addRowBefore().run()} />
          <ToolButton label={t('issues.editor.rowAfter')} glyph="rowBelow" onClick={() => chain().addRowAfter().run()} />
          <ToolButton label={t('issues.editor.columnBefore')} glyph="columnBefore" onClick={() => chain().addColumnBefore().run()} />
          <ToolButton label={t('issues.editor.columnAfter')} glyph="columnAfter" onClick={() => chain().addColumnAfter().run()} />
          <ToolButton label={t('issues.editor.mergeCells')} glyph="merge" disabled={!state.merge} onClick={() => chain().mergeCells().run()} />
          <ToolButton label={t('issues.editor.splitCell')} glyph="split" disabled={!state.split} onClick={() => chain().splitCell().run()} />
          <ToolButton label={t('issues.editor.headerRow')} glyph="header" onClick={() => chain().toggleHeaderRow().run()} />
          <ToolButton label={t('issues.editor.headerColumn')} glyph="headerColumn" onClick={() => chain().toggleHeaderColumn().run()} />
          <MenuButton label={t('issues.editor.cellColor')} glyph="paint" active={Boolean(state.cell)}>
            {(close) => (
              <div className="rt-swatches">
                <MenuItem label={t('issues.editor.color.ffffff')} swatch="#ffffff" checked={state.cell === '#ffffff'}
                  onSelect={() => {chain().setCellAttribute('background', null).run(); close();}} />
                {editorHighlightPalette.map((color) => (
                  <MenuItem key={color.light} label={t(colorLabel(color.label))} swatch={themeColor(color)}
                    checked={state.cell === color.light}
                    onSelect={() => {chain().setCellAttribute('background', color.light).run(); close();}} />
                ))}
              </div>
            )}
          </MenuButton>
          <ToolButton label={t('issues.editor.deleteRow')} glyph="deleteRow" className="rt-danger-tool" onClick={() => chain().deleteRow().run()} />
          <ToolButton label={t('issues.editor.deleteColumn')} glyph="deleteColumn" className="rt-danger-tool" onClick={() => chain().deleteColumn().run()} />
          <ToolButton label={t('issues.editor.deleteTable')} glyph="trash" className="rt-danger-tool" onClick={() => chain().deleteTable().run()} />
        </span>
      )}
    </div>
  );
}
