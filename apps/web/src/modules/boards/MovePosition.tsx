import { Fragment, type ChangeEvent } from 'react';
import { useText } from '../../i18n';
import { Field, Notice } from '../../ui/components';
import type { BoardCardsSearch } from './api';
import { useBoardCards } from './api';
import type { BacklogAnchors } from './backlog-operations';

export function useMovePositions(boardId: string | null, search: BoardCardsSearch, revision: number, excluded: readonly string[], position: string) {
  const page = useBoardCards(boardId, search, revision);
  const omit = new Set(excluded);
  const anchors = page.items.filter(({id}) => !omit.has(id));
  let placement: BacklogAnchors | undefined;
  if (position === 'bottom') placement = {};
  else if (position === 'top' && page.loaded && !page.stale && (anchors.length > 0 || !page.hasMore))
    placement = {beforeId: anchors[0]?.id};
  else if (anchors.some(({id}) => position === 'before:' + id)) placement = {beforeId: position.slice('before:'.length)};
  else if (anchors.some(({id}) => position === 'after:' + id)) placement = {afterId: position.slice('after:'.length)};
  return {page, anchors, placement};
}

export function MovePosition({value, choose, choices, backlog = false}: {
  value: string;
  choose: (event: ChangeEvent<HTMLSelectElement>) => void;
  choices: ReturnType<typeof useMovePositions>;
  backlog?: boolean;
}) {
  const {t} = useText();
  const {page, anchors} = choices;
  return <>
    <Field label={t(backlog ? 'boards.backlog.position' : 'boards.viewMovePlacement')}>
      <select value={value} onChange={choose}>
        <option value="bottom">{t(backlog ? 'boards.backlog.positionBottom' : 'boards.viewMoveBottom')}</option>
        <option value="top" disabled={!page.loaded || page.stale || !anchors.length && page.hasMore}>
          {t(backlog ? 'boards.backlog.positionTop' : 'boards.viewMoveTop')}
        </option>
        {anchors.map(({id, key}) => (
          <Fragment key={id}>
            <option value={'before:' + id}>{t('boards.viewMoveBefore', {key})}</option>
            <option value={'after:' + id}>{t('boards.viewMoveAfter', {key})}</option>
          </Fragment>
        ))}
      </select>
    </Field>
    {page.hasMore && <button type="button" className="btn" disabled={page.busy} onClick={page.more}>
      {t('boards.moreMovePositions')}
    </button>}
    <Notice error={page.error} />
  </>;
}
