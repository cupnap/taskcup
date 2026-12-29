import type { WebFeature } from '../../feature';
import { ProjectPage } from '../projects/Detail';
import { CodePage, DevelopmentPage } from './ProjectPages';
import { WorkflowTriggers } from './WorkflowTriggers';
import { RetentionSettings } from './RetentionSettings';
import './style.css';

export default {
  pages:[{path:'admin/devops-retention',element:<RetentionSettings/>}],
  navigation:[{to:'/admin/devops-retention',label:'devops.retentionTitle',permission:'devops.retention.manage',
    order:45,icon:'archive',group:'integrations'}],
  projectPages:[
    {path:'code',label:'devops.code',group:'development',permission:'vcs.view',order:51,icon:'git',
      element:<ProjectPage permission="vcs.view"><CodePage/></ProjectPage>},
    {path:'deployments',label:'devops.deployments',group:'development',permission:'vcs.view',order:52,icon:'layers',
      element:<ProjectPage permission="vcs.view"><DevelopmentPage view="deployments"/></ProjectPage>},
    {path:'security',label:'devops.security',group:'development',permission:'devops.security',order:53,icon:'shield',
      element:<ProjectPage permission="vcs.view"><ProjectPage permission="devops.security">
        <DevelopmentPage view="security"/>
      </ProjectPage></ProjectPage>},
    {path:'settings/development-triggers',label:'devops.workflowTitle',permission:'workflow.manage',
      order:31,icon:'bolt',settingsNavigation:true,
      element:<ProjectPage permission="vcs.view"><WorkflowTriggers/></ProjectPage>},
  ],
} satisfies WebFeature;
