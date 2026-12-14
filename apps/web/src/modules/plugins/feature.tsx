import type { WebFeature } from '../../feature';
import { AdminPage } from './AdminPages';
import { Plugins } from './Admin';
import { AppsDirectory } from './Requests';
import './admin.css';

export default {
  pages:[{path:'plugins',element:<AppsDirectory/>},{path:'admin/plugins',element:<Plugins/>},
    {path:'admin/plugins/:installation/:moduleKey',element:<AdminPage/>}],
  navigation:[{to:'/admin/plugins',label:'plugins.title',icon:'puzzle',order:46,permission:'plugins.configure',group:'integrations'}],
} satisfies WebFeature;
