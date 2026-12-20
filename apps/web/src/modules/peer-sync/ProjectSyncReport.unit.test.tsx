// @vitest-environment jsdom
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect,it,vi} from 'vitest';
import {Language} from '../../i18n';
import {ProjectSyncReport} from './ProjectSyncProgress';

it('names lost web links and dependency delays in the transfer report',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const host=document.createElement('div'),root=createRoot(host);
  await act(async()=>root.render(<Language value="ru"><ProjectSyncReport problems={[{reason:'web-link',count:2},{reason:'link-delay',count:1}]}/></Language>));
  expect([...host.querySelectorAll('li')].map(row=>row.textContent)).toEqual(['Веб-ссылки, которые не удалось перенести2','Задержка зависимости не перенесена1']);
  await act(async()=>root.unmount());
});
