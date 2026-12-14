import type { WebFeature } from '../../feature';
import { GlobalFields, ProjectFields } from './management';
import { FieldSchemeCatalog, ProjectFieldScheme } from './schemes';
import './style.css';
export default {
  pages:[
    {path:'admin/custom-fields',element:<GlobalFields/>},
    {path:'admin/custom-field-configurations',element:<FieldSchemeCatalog kind="configuration"/>},
    {path:'admin/custom-field-schemes',element:<FieldSchemeCatalog kind="scheme"/>},
  ],
  projectPages:[
    {path:'settings/custom-fields',label:'customfields.fields',permission:'customfields.manage',order:40,icon:'fields',
      settingsNavigation:true,element:<ProjectFields/>},
    {path:'settings/field-scheme',label:'customfields.projectScheme',permission:'customfields.manage',order:41,icon:'copy',
      settingsNavigation:true,element:<ProjectFieldScheme/>},
  ],
  projectRedirects:[{from:'custom-fields',to:'settings/custom-fields'}],
  navigation:[
    {to:'/admin/custom-fields',label:'customfields.fields',permission:'customfields.global',group:'issues',order:40,icon:'fields'},
    {to:'/admin/custom-field-configurations',label:'customfields.configurations',permission:'customfields.global',group:'issues',order:41,icon:'list'},
    {to:'/admin/custom-field-schemes',label:'customfields.schemes',permission:'customfields.global',group:'issues',order:42,icon:'copy'},
  ],
} satisfies WebFeature;
