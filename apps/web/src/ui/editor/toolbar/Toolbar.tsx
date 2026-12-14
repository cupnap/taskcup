import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { editorHighlightPalette, editorTextPalette } from '@taskcup/shared';
import { useText, type MessageKey } from '../../../i18n';
import { insertItems, type CommandContext } from '../commands';
import { colorLabel, themeColor } from '../palette';
import { MenuButton, MenuItem, ToolButton } from './Menu';

const levels = [1, 2, 3, 4, 5, 6] as const;

function useToolbarState(editor: Editor) {
  return useEditorState({editor, selector: ({editor: current}) => {
    const level = levels.find((value) => current.isActive('heading', {level: value}));
    return {
      level: level ?? 0,
      code: current.isActive('codeBlock'),
      bold: current.isActive('bold'), italic: current.isActive('italic'), underline: current.isActive('underline'),
      strike: current.isActive('strike'), inlineCode: current.isActive('code'),
      sub: current.isActive('subsup', {type: 'sub'}), sup: current.isActive('subsup', {type: 'sup'}),
      bullet: current.isActive('bulletList'), ordered: current.isActive('orderedList'), task: current.isActive('taskList'),
      link: current.isActive('link'),
      color: current.getAttributes('textColor').color as string | undefined,
      highlight: current.getAttributes('backgroundColor').color as string | undefined,
      undo: current.can().undo(), redo: current.can().redo(),
    };
  }});
}

function ColorMenu({editor, state}: {editor: Editor; state: ReturnType<typeof useToolbarState>}) {
  const {t} = useText();
  const chain = () => editor.chain().focus();
  return (
    <MenuButton label={t('issues.editor.textColor')} glyph="textColor" className="rt-color-button" active={Boolean(state.color || state.highlight)}>
      {(close) => (
        <div className="rt-palette">
          <p>{t('issues.editor.textColor')}</p>
          <div className="rt-swatches">
            {editorTextPalette.map((color) => (
              <MenuItem key={color.light} label={t(colorLabel(color.label))} swatch={themeColor(color)} checked={state.color === color.light}
                onSelect={() => {chain().setMark('textColor', {color: color.light}).run(); close();}} />
            ))}
          </div>
          <p>{t('issues.editor.highlight')}</p>
          <div className="rt-swatches">
            {editorHighlightPalette.map((color) => (
              <MenuItem key={color.light} label={t(colorLabel(color.label))} swatch={themeColor(color)} checked={state.highlight === color.light}
                onSelect={() => {chain().setMark('backgroundColor', {color: color.light}).run(); close();}} />
            ))}
          </div>
          <MenuItem label={t('issues.editor.removeColor')} glyph="clear" onSelect={() => {
            chain().unsetMark('textColor').unsetMark('backgroundColor').run();
            close();
          }} />
        </div>
      )}
    </MenuButton>
  );
}

export function EditorToolbar({editor, context}: {editor: Editor; context: CommandContext}) {
  const {t} = useText();
  const state = useToolbarState(editor);
  const chain = () => editor.chain().focus();
  const marks = state.code;
  const styleLabel = t(state.level ? ('issues.editor.block.heading' + state.level) as MessageKey : 'issues.editor.block.paragraph');
  const toggleSubSup = (type: 'sub' | 'sup') => (state[type]
    ? chain().unsetMark('subsup').run()
    : chain().setMark('subsup', {type}).run());
  const run = (id: string) => insertItems.find((item) => item.id === id)!.run(context);
  return (
    <div className="rt-toolbar" role="toolbar" aria-label={t('issues.editor.toolbar')}>
      <MenuButton label={t('issues.editor.textStyle')} text={styleLabel} className="rt-style-button">
        {(close) => (
          <>
            <MenuItem label={t('issues.editor.block.paragraph')} checked={!state.level && !state.code} keys="Ctrl+Alt+0"
              onSelect={() => {chain().setParagraph().run(); close();}} />
            {levels.map((level) => (
              <MenuItem key={level} label={t(('issues.editor.block.heading' + level) as MessageKey)} checked={state.level === level}
                keys={'Ctrl+Alt+' + level} onSelect={() => {chain().setNode('heading', {level}).run(); close();}} />
            ))}
          </>
        )}
      </MenuButton>
      <span className="rt-divider" />
      <ToolButton label={t('issues.editor.bold')} glyph="bold" active={state.bold} disabled={marks} keys="Ctrl+B"
        onClick={() => chain().toggleBold().run()} />
      <ToolButton label={t('issues.editor.italic')} glyph="italic" active={state.italic} disabled={marks} keys="Ctrl+I"
        onClick={() => chain().toggleItalic().run()} />
      <MenuButton label={t('issues.editor.moreFormatting')} glyph="dots">
        {(close) => (
          <>
            <MenuItem glyph="underline" label={t('issues.editor.underline')} checked={state.underline} keys="Ctrl+U" disabled={marks}
              onSelect={() => {chain().toggleUnderline().run(); close();}} />
            <MenuItem glyph="strike" label={t('issues.editor.strike')} checked={state.strike} keys="Ctrl+Shift+S" disabled={marks}
              onSelect={() => {chain().toggleStrike().run(); close();}} />
            <MenuItem glyph="code" label={t('issues.editor.code')} checked={state.inlineCode} keys="Ctrl+E" disabled={marks}
              onSelect={() => {chain().toggleCode().run(); close();}} />
            <MenuItem glyph="subscript" label={t('issues.editor.subscript')} checked={state.sub} keys="Ctrl+," disabled={marks}
              onSelect={() => {toggleSubSup('sub'); close();}} />
            <MenuItem glyph="superscript" label={t('issues.editor.superscript')} checked={state.sup} keys="Ctrl+." disabled={marks}
              onSelect={() => {toggleSubSup('sup'); close();}} />
            <MenuItem glyph="clear" label={t('issues.editor.clearFormatting')}
              onSelect={() => {chain().unsetAllMarks().run(); close();}} />
          </>
        )}
      </MenuButton>
      <ColorMenu editor={editor} state={state} />
      <span className="rt-divider" />
      <ToolButton label={t('issues.editor.block.bulletList')} glyph="bulletList" active={state.bullet} keys="Ctrl+Shift+8"
        onClick={() => chain().toggleBulletList().run()} />
      <ToolButton label={t('issues.editor.block.orderedList')} glyph="orderedList" active={state.ordered} keys="Ctrl+Shift+7"
        onClick={() => chain().toggleOrderedList().run()} />
      <ToolButton className="rt-wide" label={t('issues.editor.block.taskList')} glyph="taskList" active={state.task} keys="Ctrl+Shift+9"
        onClick={() => chain().toggleTaskList().run()} />
      <span className="rt-divider rt-wide" />
      <ToolButton className="rt-wide" label={t('issues.editor.block.link')} glyph="link" active={state.link} keys="Ctrl+K" onClick={() => run('link')} />
      <ToolButton className="rt-wide" label={t('issues.editor.block.mention')} glyph="mention" onClick={() => run('mention')} />
      <ToolButton className="rt-wide" label={t('issues.editor.block.emoji')} glyph="emoji" onClick={() => run('emoji')} />
      <ToolButton className="rt-wide" label={t('issues.editor.block.table')} glyph="table" onClick={() => run('table')} />
      <ToolButton className="rt-wide" label={t('issues.editor.block.codeBlock')} glyph="codeBlock" active={state.code} onClick={() => run('codeBlock')} />
      <ToolButton className="rt-wide" label={t('issues.editor.block.media')} glyph="media" onClick={() => run('media')} />
      <MenuButton label={t('issues.editor.insert')} glyph="plus" className="rt-insert-button">
        {(close) => insertItems.filter((item) => !item.id.startsWith('heading') && item.id !== 'paragraph').map((item) => (
          <MenuItem key={item.id} glyph={item.glyph} label={t(item.label)} keys={item.keys}
            onSelect={() => {close(); item.run(context);}} />
        ))}
      </MenuButton>
      <span className="rt-toolbar-end">
        <ToolButton className="rt-wide" label={t('issues.editor.undo')} glyph="undo" disabled={!state.undo} keys="Ctrl+Z"
          onClick={() => chain().undo().run()} />
        <ToolButton className="rt-wide" label={t('issues.editor.redo')} glyph="redo" disabled={!state.redo} keys="Ctrl+Shift+Z"
          onClick={() => chain().redo().run()} />
      </span>
    </div>
  );
}
