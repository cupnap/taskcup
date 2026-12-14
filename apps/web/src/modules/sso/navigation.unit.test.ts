import {expect, it} from 'vitest';
import {features} from '../../registry';

it('places single sign-on in the security administration sidebar and exposes public signup', () => {
  expect(features.flatMap(feature => feature.navigation ?? []).find(item => item.to === '/admin/sso'))
    .toMatchObject({group:'security',permission:'sso.manage'});
  expect(features.flatMap(feature => feature.publicPages ?? []).some(page => page.path === '/signup')).toBe(true);
});
