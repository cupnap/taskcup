import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router-dom';
import {expect, it} from 'vitest';
import {Language} from '../../i18n';
import {SidebarVersion, VersionMenuLink} from './version';

const markup = (version: string | null) => renderToStaticMarkup(<Language value="en"><MemoryRouter>
  <SidebarVersion about={{version,releasedAt:null}}/><VersionMenuLink about={{version,releasedAt:null}}/>
</MemoryRouter></Language>);

it('links the installed version to the About page', () => {
  expect(markup('1.6.0')).toContain('href="/about"');
  expect(markup('1.6.0')).toContain('Taskcup 1.6.0');
});

it('marks a build without a release version', () => {
  expect(markup(null)).toContain('Taskcup dev');
});
