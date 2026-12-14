import {useOutletContext} from 'react-router-dom';
import {type ClassificationResult,type PolicyBlock,type Project} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {Buttons,RestrictedList} from './controls';

export function Classification() {
  const {project}=useOutletContext<{project:Project}>();
  const {t}=useText();
  const {user}=useSession();
  const path='/projects/'+project.id;
  const classification=useResource<ClassificationResult>(path+'/classification');
  const showCoverage=(project.readActions??project.actions).includes('project.settings.view');
  const coverage=useResource<{blocks:PolicyBlock[]}>(showCoverage?path+'/policy-coverage':null);
  const task=useTask();
  const value=classification.data?.classification;
  return <section className="panel policy-panel"><h2>{t('policies.classification')}</h2>
    <p className="muted">{t('policies.classificationHint')}</p>
    <Notice error={classification.error}/>
    {classification.data?user?.actions?.includes('policies.manage')?<form className="policy-form" onSubmit={event=>{
      event.preventDefault();const value=new FormData(event.currentTarget).get('level');
      void task.run(async()=>{await command(path+'/classification','PUT',{classification:value||null});classification.refresh();coverage.refresh();},'workspace.saved');
    }}><Field label={t('policies.level')}><select name="level" key={project.id} defaultValue={value??''}>
      <option value="">{t('policies.unset')}</option>
      {classification.data.levels.map(level=><option key={level} value={level}>{t(`policies.level.${level}`)}</option>)}
    </select></Field><Buttons busy={task.busy}/><Notice {...task}/></form>:
    <><p>{value?t(`policies.level.${value}`):t('policies.unset')}</p><details><summary>{t('policies.classes')}</summary>
      <RestrictedList labels={classification.data.levels.map(level=>t(`policies.level.${level}`))}/></details></>:!classification.error&&<Loading/>}
    {showCoverage&&<div className="policy-summary"><h3>{t('policies.blocked')}</h3><Notice error={coverage.error}/>
      {coverage.data?coverage.data.blocks.length?<RestrictedList labels={coverage.data.blocks.map(block=>t(`policies.block.${block}`))}/>:
        <p className="muted">{t('policies.noBlocks')}</p>:!coverage.error&&<Loading/>}
    </div>}
  </section>;
}
