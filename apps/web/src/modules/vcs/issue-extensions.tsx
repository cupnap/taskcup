import type { IssueWebExtensions } from '../issues/extensions';
import { Development } from './Development';

export default {
  detailFields:[{id:'vcs.development',Field:Development}],
} satisfies IssueWebExtensions;
