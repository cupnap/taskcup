import type {WebFeature} from '../../feature';
import {GlobalPluginPage,PluginProjectPage} from './PluginSlots';
import {IssuePluginPage} from './IssuePage';

export default {
  projectPages:[{path:'plugins/:installation/:moduleKey',element:<PluginProjectPage/>}],
  pages:[
    {path:'plugins/pages/:installation/:moduleKey',element:<GlobalPluginPage/>},
    {path:'plugins/issue/:issueKey/:installation/:moduleKey',element:<IssuePluginPage/>},
  ],
} satisfies WebFeature;
