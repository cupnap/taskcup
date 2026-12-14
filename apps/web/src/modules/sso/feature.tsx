import type {WebFeature} from '../../feature';
import {Auth} from '../identity/Auth';
import {SsoAdmin} from './Admin';
import './style.css';

export default {
  pages:[{path:'admin/sso',element:<SsoAdmin />}],
  publicPages:[{path:'/signup',element:<Auth mode="signup" key="signup" />}],
  navigation:[{to:'/admin/sso',label:'sso.title',icon:'globe',order:23,group:'security',permission:'sso.manage'}],
} satisfies WebFeature;
