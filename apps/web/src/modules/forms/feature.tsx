import type {WebFeature} from '../../feature';
import {ProjectForms} from './ProjectForms';
import {SharedForm} from './SharedForm';
import './style.css';

export default {
  projectPages:[{
    path:'settings/forms',contextPath:'forms/context',label:'forms.title',permission:'forms.read',
    element:<ProjectForms/>,settingsNavigation:true,order:36,icon:'file',
  }],
  publicPages:[{path:'/forms/share/:id',element:<SharedForm/>,sessionIndependent:true}],
} satisfies WebFeature;
