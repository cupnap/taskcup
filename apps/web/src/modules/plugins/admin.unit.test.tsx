import { expect, it } from 'vitest';
import { features } from '../../registry';

it('offers the installed plugin catalog to users with the installation grant', () => {
  expect(features.flatMap(item => item.navigation ?? []).find(item => item.to === '/admin/plugins'))
    .toMatchObject({permission:'plugins.configure',label:'plugins.title'});
  expect(features.flatMap(item => item.pages ?? []).some(item => item.path === 'admin/plugins')).toBe(true);
});

it('opens each administration module on its own address',()=>{
  expect(features.flatMap(feature=>feature.pages??[]).some(page=>page.path==='admin/plugins/:installation/:moduleKey')).toBe(true);
});
