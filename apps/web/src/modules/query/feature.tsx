import type { WebFeature } from '../../feature';
import { Search, SavedSearch } from './Search';
import { FilterAdministration } from './FilterOwnership';
import { FilterSubscriptionAdministration } from './FilterSubscriptionLimits';
import { OwnedFilterSubscriptions } from './FilterSubscriptions';
import './style.css';
export default {
  pages: [
    { path: 'search', element: <Search /> },
    { path: 'search/filters/:filterId', element: <SavedSearch /> },
    { path: 'search/subscriptions', element: <OwnedFilterSubscriptions /> },
    { path: 'admin/filters', element: <FilterAdministration /> },
    { path: 'admin/filter-subscriptions', element: <FilterSubscriptionAdministration /> },
  ],
  navigation: [
    {to: '/search', label: 'query.title', icon: 'search', order: 20},
    {to: '/admin/filters', label: 'query.filterAdmin', icon: 'filter', order: 60, permission: 'query.filters.admin', group: 'system'},
    {to: '/admin/filter-subscriptions', label: 'query.subscriptionAdminTitle', icon: 'mailSchedule', order: 61, permission: 'query.subscriptions.admin', group: 'system'},
  ],
} satisfies WebFeature;
