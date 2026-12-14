import type { IconName } from '../../ui/icon';

export const issueConfigIcons = {
  'check-square': 'checkSquare', bolt: 'bolt', bookmark: 'bookmark',
  bug: 'bug', flag: 'flag', layers: 'layers', arrow: 'arrow',
} as const satisfies Record<string, IconName>;

export function issueConfigIcon(value: string | null | undefined, fallback: IconName): IconName {
  if (value === 'check') return 'checkSquare';
  return value && Object.hasOwn(issueConfigIcons, value)
    ? issueConfigIcons[value as keyof typeof issueConfigIcons] : fallback;
}
