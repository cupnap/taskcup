import type { WebFeature } from '../../feature';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Notice, Title } from '../../ui/components';
import { Backups, siteExportPath } from './Backups';
import { MaintenanceAnnouncement, MaintenanceSettings, MaintenanceUnavailable, maintenancePath } from './Maintenance';
import { ProjectTransfer } from './ProjectTransfer';
import './style.css';

function Administration({maintenance = false}:{maintenance?:boolean}) {
  const {t} = useText();
  const {user} = useSession();
  const actions = user?.actions ?? [];
  const manage = actions.includes('site-export.manage');
  const view = actions.includes('site-export.view');
  const allowed = maintenance ? manage : view;
  return <div className="site-export-page">
    <Title title={t(maintenance ? 'site-export.maintenance' : 'site-export.backups')}/>
    {allowed ? maintenance ? <MaintenanceSettings/> :
      <Backups manage={manage} download={actions.includes('site-export.download')}/> : <Notice error="FORBIDDEN"/>}
  </div>;
}

export default {
  pages:[
    {path:siteExportPath.slice(1),element:<Administration/>},
    {path:maintenancePath.slice(1),element:<Administration maintenance/>},
  ],
  navigation:[
    {to:siteExportPath,label:'site-export.backups',icon:'siteBackup',order:89,group:'system',permission:'site-export.view'},
    {to:maintenancePath,label:'site-export.maintenance',icon:'maintenance',order:90,group:'system',permission:'site-export.manage'},
  ],
  projectPages:[{
    path:'settings/site-export',label:'site-export.projectTitle',permission:'site-export.project.view',
    settingsNavigation:true,order:78,icon:'archive',element:<ProjectTransfer/>,
  }],
  announcementSlot:<MaintenanceAnnouncement/>,
  sessionError:(code,retry)=>code==='SITE_MAINTENANCE' ? <MaintenanceUnavailable retry={retry}/> : undefined,
} satisfies WebFeature;
