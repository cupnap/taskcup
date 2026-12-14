import {useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {timelineChildSchedulingSchema, type Project, type TimelineSettings} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {saveTimelineSettings, timelineSettingsPath} from './api';
import './timeline.css';

const schedulingChoices = {
  off: 'timeline.planningOff',
  dates: 'timeline.planningDates',
  sprints: 'timeline.planningSprints',
} as const;

export function ProjectTimelineSettings() {
  const {t} = useText();
  const {project, refresh} = useOutletContext<{project: Project; refresh: () => void}>();
  const resource = useResource<TimelineSettings>(timelineSettingsPath(project.id));
  return <div className="form-column">
    <section className="panel">
      <h2>{t('timeline.settingsTitle')}</h2>
      {resource.data
        ? <TimelineSettingsForm key={project.id + ':' + resource.data.version} project={project}
          settings={resource.data} reload={resource.refresh} changed={refresh} />
        : resource.error ? <Notice error={resource.error} /> : <Loading />}
    </section>
  </div>;
}

function TimelineSettingsForm({project, settings, reload, changed}: {
  project: Project; settings: TimelineSettings; reload: () => void; changed: () => void;
}) {
  const {t} = useText();
  const [saved, setSaved] = useState(settings);
  const [childScheduling, setChildScheduling] = useState(settings.childScheduling);
  const task = useTask();
  const dirty = saved.childScheduling !== childScheduling;
  const stale = task.error === 'CONFLICT';
  const locked = task.busy || project.archived;
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    if (!dirty || stale || locked) return;
    void task.run(async () => {
      setSaved(await saveTimelineSettings(project.id, {childScheduling, version: saved.version}));
      changed();
    }, 'timeline.settingsSaved');
  }}>
    {project.archived && <p className="muted">{t('projects.readOnly')}</p>}
    <Field label={t('timeline.childPlanning')}>
      <select value={childScheduling} disabled={locked}
        onChange={event => setChildScheduling(timelineChildSchedulingSchema.parse(event.target.value))}>
        {timelineChildSchedulingSchema.options.map(mode => <option key={mode} value={mode}>{t(schedulingChoices[mode])}</option>)}
      </select>
    </Field>
    {stale
      ? <p role="alert" className="notice error">{t('timeline.settingsConflict')}</p>
      : <Notice error={task.error} success={task.success} />}
    <div className="issue-actions">
      <button className="btn primary" type="submit" disabled={!dirty || stale || locked}>{t('timeline.settingsSave')}</button>
      {stale && <button className="btn" type="button" onClick={reload}>{t('timeline.settingsReload')}</button>}
    </div>
  </form>;
}
