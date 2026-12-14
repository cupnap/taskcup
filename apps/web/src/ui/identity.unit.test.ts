import { expect, it } from 'vitest';
import { initials } from './identity';

it('uses first and last name for localized project and profile avatars', () => {
  expect(initials('  Единый   Образец   Ярлыка ', 'ru')).toBe('ЕЯ');
  expect(initials('ismail özdemir', 'tr')).toBe('İÖ');
  expect(initials('Метка', 'ru')).toBe('М');
});
