import type {QueryColumn} from '@taskcup/shared';
import type {MessageKey} from '../../i18n';

export type SearchColumnExtension = {
  id: QueryColumn;
  label: MessageKey;
  date?: 'day' | 'time';
  format?: 'duration' | 'percent';
};
const modules = import.meta.glob<{default: readonly SearchColumnExtension[]}>('../*/query-extensions.ts', {eager: true});
export const searchColumnExtensions = Object.values(modules).flatMap(module => module.default);
