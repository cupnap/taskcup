import type { IssueWebExtensions } from '../issues/extensions';
import { IssueSecurity } from './Levels';

export default {
  detailFields: [{ id: 'permissions.security', Field: IssueSecurity }],
} satisfies IssueWebExtensions;
