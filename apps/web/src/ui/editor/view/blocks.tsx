import { useState, type CSSProperties } from 'react';
import { editorHighlightPalette, type DocBlock, type DocListItem, type DocTableCell, type DocTaskItem, type DocTaskList, type PanelType } from '@taskcup/shared';
import { useText, type MessageKey } from '../../../i18n';
import { copyText } from '../clipboard';
import { HighlightedCode } from '../highlight';
import { Glyph, type GlyphName } from '../icons';
import { editorColorStyle } from '../palette';
import { useView } from './context';
import { InlineContent } from './inline';

export const panelIcons: Record<PanelType, GlyphName> = {info: 'info', note: 'note', warning: 'warning', success: 'success', error: 'error'};
const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

function CodeBlock({text, language}: {text: string; language?: string}) {
  const {t} = useText();
  const [copied, setCopied] = useState(false);
  const label = language && language !== 'plaintext' ? language : t('issues.editor.lang.plaintext');
  return (
    <figure className="rt-code" aria-label={t('issues.editor.codeOf', {language: label})}>
      <figcaption>
        <span>{label}</span>
        <button type="button" className="rt-code-copy" onClick={() => {
          void copyText(text).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }, () => setCopied(false));
        }}>
          <Glyph name={copied ? 'check' : 'copy'} /><span>{t(copied ? 'issues.editor.copied' : 'issues.editor.copyCode')}</span>
        </button>
      </figcaption>
      <pre dir="ltr"><code data-language={language}><HighlightedCode code={text} language={language} /></code></pre>
    </figure>
  );
}

function TaskItem({item}: {item: DocTaskItem}) {
  const {t} = useText();
  const view = useView();
  const state = view.taskState(item.attrs.localId, item.attrs.state);
  const text = (item.content ?? []).map((node) => node.type === 'text' ? node.text : '').join('').trim();
  return (
    <li className="rt-task" data-state={state}>
      <input
        type="checkbox" checked={state === 'DONE'} disabled={!view.toggleTask || !!view.isBusy?.(item.attrs.localId)}
        aria-label={t('issues.editor.checklistItem', {text: text || t('issues.editor.checklistEmpty')})}
        onChange={(event) => view.toggleTask?.(item.attrs.localId, event.target.checked ? 'DONE' : 'TODO')}
      />
      <div><InlineContent nodes={item.content} /></div>
    </li>
  );
}

function TaskList({list}: {list: DocTaskList}) {
  return (
    <ul className="rt-tasks">
      {list.content.map((child, index) => child.type === 'taskItem'
        ? <TaskItem key={child.attrs.localId} item={child} />
        : <li key={index} className="rt-task-nested"><TaskList list={child} /></li>)}
    </ul>
  );
}

function Media({block}: {block: Extract<DocBlock, {type: 'mediaSingle'}>}) {
  const {t} = useText();
  const {media} = useView();
  const [node] = block.content;
  const file = media(node.attrs.id);
  const width = block.attrs?.width;
  const style = width ? {'--rt-media-width': width + '%'} as CSSProperties : undefined;
  if (!file)
    return <div className="rt-media rt-media-missing" style={style}><Glyph name="media" /><span>{t('issues.editor.mediaUnavailable')}</span></div>;
  if (!file.preview)
    return (
      <div className="rt-media" style={style}>
        <a className="rt-file" href={file.url} download={file.name} aria-label={t('issues.editor.openFile', {name: file.name})}>
          <Glyph name="file" /><span>{file.name}</span>
        </a>
      </div>
    );
  return (
    <figure className="rt-media" data-layout={block.attrs?.layout} style={style}>
      <a href={file.url} target="_blank" rel="noopener noreferrer" aria-label={t('issues.editor.openFile', {name: file.name})}>
        <img src={file.url} alt={node.attrs.alt ?? file.name} loading="lazy"
          width={node.attrs.width} height={node.attrs.height} />
      </a>
    </figure>
  );
}

function Cell({cell}: {cell: DocTableCell}) {
  const Tag = cell.type === 'tableHeader' ? 'th' : 'td';
  const style = cell.attrs?.background ? editorColorStyle(cell.attrs.background, editorHighlightPalette, '--rt-cell') : undefined;
  const width = cell.attrs?.colwidth?.[0];
  return (
    <Tag colSpan={cell.attrs?.colspan} rowSpan={cell.attrs?.rowspan} style={width ? {...style, minWidth: width} : style}
      data-background={cell.attrs?.background ? true : undefined}>
      <Blocks nodes={cell.content} />
    </Tag>
  );
}

function Table({block}: {block: Extract<DocBlock, {type: 'table'}>}) {
  const {t} = useText();
  return (
    <div className="rt-table-wrap" role="region" aria-label={t('issues.editor.tableRegion')} tabIndex={0}>
      <table className="rt-table">
        <tbody>
          {block.content.map((row, rowIndex) => (
            <tr key={rowIndex}>{row.content.map((cell, cellIndex) => <Cell key={cellIndex} cell={cell} />)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ListItems({items}: {items: DocListItem[]}) {
  return <>{items.map((item, index) => <li key={index}><Blocks nodes={item.content} /></li>)}</>;
}

function Block({block}: {block: DocBlock}) {
  const {t} = useText();
  switch (block.type) {
  case 'paragraph': return <p><InlineContent nodes={block.content} /></p>;
  case 'heading': {
    const Heading = headings[block.attrs.level - 1] ?? 'h6';
    return <Heading className="rt-heading"><InlineContent nodes={block.content} /></Heading>;
  }
  case 'bulletList': return <ul><ListItems items={block.content} /></ul>;
  case 'orderedList': return <ol start={block.attrs?.order}><ListItems items={block.content} /></ol>;
  case 'taskList': return <TaskList list={block} />;
  case 'blockquote': return <blockquote><Blocks nodes={block.content} /></blockquote>;
  case 'codeBlock': return <CodeBlock text={(block.content ?? []).map((node) => node.text).join('')} language={block.attrs?.language} />;
  case 'rule': return <hr />;
  case 'panel': {
    const type = block.attrs.panelType;
    const label = t(('issues.editor.block.panel' + type[0]!.toUpperCase() + type.slice(1)) as MessageKey);
    return (
      <section className="rt-panel" data-panel-type={type} data-palette={block.attrs.palette} aria-label={label}>
        <span className="rt-panel-icon"><Glyph name={panelIcons[type]} /></span>
        <div className="rt-panel-body"><Blocks nodes={block.content} /></div>
      </section>
    );
  }
  case 'expand':
    return (
      <details className="rt-expand">
        <summary><span className="rt-expand-chevron"><Glyph name="chevron" /></span><span>{block.attrs?.title || t('issues.editor.expandUntitled')}</span></summary>
        <div className="rt-expand-body"><Blocks nodes={block.content} /></div>
      </details>
    );
  case 'table': return <Table block={block} />;
  case 'mediaSingle': return <Media block={block} />;
  }
}

export function Blocks({nodes}: {nodes: DocBlock[]}) {
  return <>{nodes.map((node, index) => <Block key={index} block={node} />)}</>;
}
