import type {WebFeature} from '../../feature';
import {McpAdmin} from './Admin';
import './style.css';

export default {
  pages:[{path:'admin/mcp',element:<McpAdmin/>}],
  navigation:[{to:'/admin/mcp',label:'mcp.title',group:'integrations',icon:'context',order:48,permission:'mcp.manage'}],
} satisfies WebFeature;
