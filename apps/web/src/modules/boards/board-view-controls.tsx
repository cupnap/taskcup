import {useId} from 'react';
import type {BoardColumn, boardGroupBySchema} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';

type BoardGroupBy = typeof boardGroupBySchema.options[number];

export function ColumnPicker({column,columns,counts,select}: {
  column:string; columns:readonly BoardColumn[]; counts:ReadonlyMap<string,{count:number}>;
  select:(id:string) => void;
}) {
  const id = useId();
  const {t,number} = useText();
  return <div className="board-column-picker">
    <label htmlFor={id}>{t('boards.viewColumnPicker')}</label>
    <select id={id} value={column} onChange={(event) => select(event.target.value)}>
      {columns.map(({id,name}) => {
        const count = counts.get(id)?.count;
        return <option value={id} key={id}>
          {count === undefined ? name : t('boards.viewColumnOption',{column:name,count:number(count)})}
        </option>;
      })}
    </select>
  </div>;
}

export function BusinessBoardControls({laneMode,changeGroup,groups,canCreateStatus,addStatus}: {
  laneMode:string; groups:readonly BoardGroupBy[]; changeGroup:(group:BoardGroupBy) => void;
  canCreateStatus?:boolean; addStatus:() => void;
}) {
  const {t} = useText();
  return <div className="board-business-controls">
    <Field label={t('boards.groupBy')}><select value={laneMode} onChange={event => {
      const selected = groups.find(value => value === event.target.value);
      if (selected) changeGroup(selected);
    }}>
      {groups.map(value => <option value={value} key={value}>{t(value === 'none'
        ? 'boards.settingsSwimlanes.status' : `boards.settingsSwimlanes.${value}`)}</option>)}
    </select></Field>
    {canCreateStatus && laneMode === 'none' && <button className="btn" type="button" onClick={addStatus}>
      <Icon name="plus" />{t('boards.addStatus')}
    </button>}
  </div>;
}
