import type { WebFeature } from '../../feature';
import { GitAdministration } from './Admin';
import './style.css';

export default {
  pages:[{path:'admin/git',element:<GitAdministration/>}],
  navigation:[{to:'/admin/git',label:'vcs.admin',icon:'git',order:44,permission:'vcs.manage',group:'integrations'}],
} satisfies WebFeature;
