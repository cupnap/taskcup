import type {WebFeature} from '../../feature';
import {BulkTaskPage} from './Task';
import './style.css';

export default {
  pages: [{path:'bulk/tasks/:taskId',element:<BulkTaskPage />}],
} satisfies WebFeature;
