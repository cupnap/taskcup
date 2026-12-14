import {useOutletContext} from 'react-router-dom';
import {availableProjectFeatures, projectFeatureEnabled, type Project, updateProjectSchema} from '@taskcup/shared';
import {useText} from '../../i18n';
import {send} from '../../client';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import type {ProjectContext} from './Detail';

export function ProjectFeatures() {
  const {t} = useText();
  const {project,base,refresh} = useOutletContext<ProjectContext>();
  const task = useTask();
  const edit = project.actions.includes('project.update');
  const available = availableProjectFeatures(project.management);
  return <div className="form-column">
    <h2 className="section-heading">{t('projects.features')}</h2>
    <form className="panel stack" key={JSON.stringify(project.features ?? {})} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const features = Object.fromEntries(available.flatMap(feature => {
        const enabled = values.has(feature);
        return enabled === projectFeatureEnabled(project,feature) ? [] : [[feature,enabled]];
      }));
      void task.run(async () => {
        if (Object.keys(features).length) {
          await send<Project>(base,'PATCH',updateProjectSchema,{features});
          refresh();
        }
      },'workspace.saved');
    }}>
      <p className="muted">{t('projects.featuresHelp')}</p>
      <div className="project-feature-grid">
        {available.map(feature => <label key={feature} className="project-toggle">
          <input type="checkbox" name={feature} role="switch" defaultChecked={projectFeatureEnabled(project,feature)} disabled={!edit || task.busy} />
          {t(`projects.feature.${feature}`)}
        </label>)}
      </div>
      <Notice {...task} />
      {edit && <div><button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>}
    </form>
  </div>;
}
