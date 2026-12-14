import type {WebFeature} from '../../feature';
import {DirectorySyncAdmin} from './Admin';
import './style.css';

export default {
  pages:[{path:'admin/directory-sync',element:<DirectorySyncAdmin />}],
  navigation:[{to:'/admin/directory-sync',label:'directory-sync.title',icon:'sync',order:26,group:'users',permission:'directory-sync.manage'}],
} satisfies WebFeature;
