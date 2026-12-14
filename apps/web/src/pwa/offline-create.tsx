import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {Language} from '../i18n';
import {CreateIssueDialog} from '../modules/issues/CreateIssue';
import {SessionContext} from '../session';
import {creationReads} from './creation-catalog';
import type {OfflineCreationCatalog,readOffline} from './storage';
import '../ui/styles/base.css';
import '../ui/styles/buttons.css';
import '../ui/styles/panels.css';
import '../ui/styles/forms.css';
import '../modules/issues/style.css';
import '../modules/editor/style.css';
import '../modules/customfields/style.css';
import '../modules/releases/style.css';
import '../modules/teams/style.css';
import '../modules/screens/issue-ui.css';

const noop = () => {};

export function createOfflineComposer(host:HTMLElement) {
  const root = createRoot(host);
  return {
    close: () => flushSync(() => root.render(null)),
    open(data:NonNullable<ReturnType<typeof readOffline>>,catalog:OfflineCreationCatalog,projectId:string|undefined,close:()=>void) {
      const projects = catalog.projects.map(({project}) => ({
        ...project,description:'',leadId:'',leadName:'',archived:false,role:null,
      }));
      const cached = new Map(catalog.projects.map(project=>[
        project.project.id,{
          options:project.options,renderer:project.renderer,templates:project.templates,
          subtasks:catalog.subtasks,unassigned:catalog.unassigned,reads:creationReads(catalog,project,data.issues),
        },
      ]));
      const user = {
        id:data.userId,name:'',email:'',active:true,sysadmin:false,status:'active' as const,
        language:data.language,theme:data.theme,actions:catalog.actions,
      };
      root.render(<MemoryRouter><Language value={data.language} timeZone={catalog.timeZone}>
        <SessionContext.Provider value={{
          user,setUser:noop,signOut:async () => {},setAuthLanguage:noop,required:false,webSetupEnabled:false,setRequired:noop,projectVersion:0,refreshProjects:noop,
        }}>
          <CreateIssueDialog request={{projectId}} projects={projects} hasMore={false} busy={false} more={noop} close={close} cached={cached}/>
        </SessionContext.Provider>
      </Language></MemoryRouter>);
    },
  };
}
