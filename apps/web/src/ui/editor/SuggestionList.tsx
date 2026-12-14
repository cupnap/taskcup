import { useLayoutEffect, type KeyboardEvent } from 'react';
import { useText } from '../../i18n';
import { Avatar } from '../components';
import type { InsertItem } from './commands';
import type { EmojiEntry } from './emoji';
import { anchorOf, Floating } from './floating';
import { Glyph } from './icons';
import { Icon } from '../icon';
import { moveIndex, type SuggestState } from './suggest';

export type MentionPerson = {id: string; name: string; kind?: 'team'; withoutAccess?:true};

export const optionId = (listId: string, index: number) => listId + '-' + index;

function Option({state, item}: {state: SuggestState; item: unknown}) {
  const {t} = useText();
  if (state.kind === 'slash') {
    const entry = item as InsertItem;
    return (
      <>
        <span className="rt-option-icon"><Glyph name={entry.glyph} /></span>
        <span className="rt-menu-text"><span>{t(entry.label)}</span><small>{t(entry.hint)}</small></span>
        {entry.keys && <kbd>{entry.keys}</kbd>}
      </>
    );
  }
  if (state.kind === 'mention') {
    const person = item as MentionPerson;
    return <>{person.kind === 'team' ? <span className="rt-option-icon"><Icon name="users" /></span> : <Avatar name={person.name} />}
      <span className="rt-menu-text"><span>{person.name}</span>{person.kind === 'team' && <small>{t('issues.mention.team')}</small>}
        {person.withoutAccess && <small>{t('identity.mentionNoAccess')}</small>}</span></>;
  }
  const emoji = item as EmojiEntry;
  return <><span className="rt-option-emoji">{emoji.text}</span><span className="rt-menu-text"><span>{emoji.shortName}</span></span></>;
}

export function SuggestionList({state, listId, choose, hover, close}: {
  state: SuggestState;
  listId: string;
  choose: (item: unknown) => void;
  hover: (index: number) => void;
  close: () => void;
}) {
  const {t} = useText();
  const active = optionId(listId, state.index);
  useLayoutEffect(() => {
    document.getElementById(active)?.scrollIntoView({block: 'nearest'});
  }, [active]);
  if (!state.rect) return null;
  const label = t(state.kind === 'slash' ? 'issues.editor.blocksList' : state.kind === 'mention' ? 'issues.mention.choose' : 'issues.editor.emojiList');
  const empty = state.kind === 'mention' ? 'issues.mention.noMatches' : state.kind === 'emoji' ? 'issues.editor.emojiEmpty' : 'issues.editor.emptyMenu';
  function keydown(event: KeyboardEvent<HTMLUListElement>) {
    switch (event.key) {
      case 'ArrowDown': hover(moveIndex(state.index, state.items.length, 1)); break;
      case 'ArrowUp': hover(moveIndex(state.index, state.items.length, -1)); break;
      case 'Home': hover(0); break;
      case 'End': hover(state.items.length - 1); break;
      case 'Enter':
      case ' ': choose(state.items[state.index]); break;
      case 'Escape': close(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
  return (
    <Floating anchor={anchorOf(state.rect)} role="presentation" className="rt-suggest">
      {state.items.length ? <ul id={listId} role="listbox" aria-label={label}
        aria-activedescendant={active} tabIndex={0} onKeyDown={keydown}>
        {state.items.map((item, index) => (
          <li key={index} id={optionId(listId, index)} role="option" aria-selected={index === state.index}
            onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => hover(index)} onClick={() => choose(item)}>
            <Option state={state} item={item} />
          </li>
        ))}
      </ul> : <p role="status" className="rt-empty">{t(state.loading ? 'workspace.loading' : empty)}</p>}
    </Floating>
  );
}
