import type {WebFeature} from '../../feature';
import {McpAdmin} from './Admin';
import {AssistantLink,Assistants} from './Assistants';
import './style.css';

export default {
  profileSlot:<AssistantLink/>,
  pages:[{path:'admin/mcp',element:<McpAdmin/>},{path:'profile/mcp',element:<Assistants/>}],
  navigation:[{to:'/admin/mcp',label:'mcp.title',group:'integrations',icon:'context',order:48,permission:'mcp.manage'}],
} satisfies WebFeature;
