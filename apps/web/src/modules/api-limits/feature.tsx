import type {WebFeature} from '../../feature';
import {ApiLimitSettings} from './Settings';
import './style.css';

export default {
  pages:[{path:'admin/api-limits',element:<ApiLimitSettings/>}],
  navigation:[{to:'/admin/api-limits',label:'api-limits.title',icon:'gauge',order:25,group:'security',permission:'api-limits.inspect'}],
} satisfies WebFeature;
