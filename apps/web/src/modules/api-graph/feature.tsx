import type {WebFeature} from '../../feature';
import {GraphExplorer} from './GraphExplorer';
import './styles.css';

export default {
  pages:[{path:'api-reference/graphql',element:<GraphExplorer/>}],
  navigation:[{to:'/api-reference/graphql',label:'api-graph.title',icon:'graphApi',order:81,group:'integrations'}],
} satisfies WebFeature;
