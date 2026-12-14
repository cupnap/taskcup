import {useState} from 'react';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {boardAdminPath, saveBoardSystemSettings, type BoardSystemSettings as Settings} from './api';

export function BoardSystemSettings() {
  const {t} = useText();
  const {user} = useSession();
  const permitted = user?.actions?.includes('board.configureSystem');
  const settings = useResource<Settings>(permitted ? boardAdminPath : null);
  const [draft, setDraft] = useState<boolean>();
  const [saved, setSaved] = useState(false);
  const task = useTask();
  const value = draft ?? settings.data?.parallelSprints;
  return <>
    <Title title={t('boards.composition.systemSettings')} />
    <Notice error={permitted ? settings.error ?? task.error : 'FORBIDDEN'} />
    {permitted && !settings.data && !settings.error && <Loading />}
    {settings.data && <form className="panel stack board-system-settings" onSubmit={(event) => {
      event.preventDefault();
      if (value === undefined || task.busy) return;
      void task.run(async () => {
        setDraft((await saveBoardSystemSettings({parallelSprints:value})).parallelSprints);
        setSaved(true);
        settings.refresh();
      });
    }}>
      <div className="board-system-setting">
        <label className="board-setting-checkbox">
          <input type="checkbox" checked={!!value} aria-describedby="parallel-sprints-help" onChange={(event) => {
            setSaved(false);
            setDraft(event.target.checked);
          }} />
          <span>{t('boards.composition.parallelSprints')}</span>
        </label>
        <p className="muted" id="parallel-sprints-help">{t('boards.composition.parallelSprintsHint')}</p>
      </div>
      {saved && <p className="notice success" role="status">{t('boards.composition.saved')}</p>}
      <div className="button-row">
        <button className="btn primary" type="submit" disabled={task.busy || value === settings.data.parallelSprints || saved}>
          {t('workspace.save')}
        </button>
      </div>
    </form>}
  </>;
}
