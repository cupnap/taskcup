import {useState} from 'react';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SecurityDialog} from '../mfa/Dialog';

export function SectionEditor<Id extends string>({title, hint, items, current, save, close}: {
  title: string;
  hint?: string;
  items: readonly {id: Id; label: string}[];
  current: readonly Id[];
  save: (sections: Id[]) => Promise<void>;
  close: () => void;
}) {
  const {t} = useText();
  const [order, setOrder] = useState(() => [...current, ...items.map(item => item.id).filter(id => !current.includes(id))]);
  const [visible, setVisible] = useState(() => new Set(current));
  const task = useTask();
  const labels = new Map(items.map(item => [item.id, item.label]));

  function move(index: number, by: number) {
    const next = [...order];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    setOrder(next);
  }
  function toggle(id: Id, checked: boolean) {
    const next = new Set(visible);
    if (checked) next.add(id);
    else next.delete(id);
    setVisible(next);
  }

  return <SecurityDialog title={title} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        await save(order.filter(id => visible.has(id)));
        close();
      });
    }}>
      {hint && <p className="muted">{hint}</p>}
      {order.map((id, index) => {
        const name = labels.get(id) ?? id;
        return <div className="views-sidebar-setting" key={id}>
          <label><input type="checkbox" checked={visible.has(id)} onChange={event => toggle(id, event.target.checked)} />
            {name}
          </label>
          <button className="icon-btn views-up" type="button" disabled={index === 0}
            aria-label={t('views.sectionUp', {name})} onClick={() => move(index, -1)}><Icon name="down" /></button>
          <button className="icon-btn" type="button" disabled={index === order.length - 1}
            aria-label={t('views.sectionDown', {name})} onClick={() => move(index, 1)}><Icon name="down" /></button>
        </div>;
      })}
      <Notice error={task.error} />
      <div className="views-sidebar-actions">
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
      </div>
    </form>
  </SecurityDialog>;
}
