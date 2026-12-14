import type {WebFeature} from '../../feature';
import {CategoriesPage} from './Page';
import './style.css';

export default {
  projectPages: [{
    path: 'settings/categories',
    contextPath: 'categories/context',
    label: 'categories.title',
    permission: 'categories.manage',
    settingsNavigation: true,
    order: 26,
    icon: 'projectCategories',
    element: <CategoriesPage />,
  }],
} satisfies WebFeature;
