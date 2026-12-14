import type {WebFeature} from '../../feature';
import {AiAdmin,AiProfileUsage} from './Admin';
import {AiAvailabilityProbe} from './availability';
import {AiSearch,AiSearchLink} from './Search';
import './style.css';

export default {
  pages:[{path:'admin/ai',element:<AiAdmin/>},{path:'search/sources',element:<AiSearch/>}],
  navigation:[{to:'/admin/ai',label:'ai.title',group:'integrations',icon:'sparkles',order:54,permission:'ai.manage'}],
  toolbarSlot:<><AiAvailabilityProbe/><AiSearchLink compact/></>,
  profileSlot:<AiProfileUsage/>,
} satisfies WebFeature;
