import type {WebFeature} from '../../feature';
import {PlanPage, PlansDirectory} from './Plans';
import './style.css';

export default {
  pages: [{path:'plans',element:<PlansDirectory/>},{path:'plans/:planId',element:<PlanPage/>}],
  navigation: [{to:'/plans',label:'plans.title',order:22,icon:'calendar'}],
} satisfies WebFeature;
