// @vitest-environment jsdom
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect,it,vi} from 'vitest';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {RequestError,send} from '../../client';
import {Language} from '../../i18n';
import {ProjectSyncPreviewForm} from './ProjectSyncPreview';

vi.mock('../../client',async original=>({...await original<typeof import('../../client')>(),send:vi.fn()}));

it('project preview accepts a different key after both preview and start conflicts',async()=>{
  Reflect.set(globalThis,'IS_REACT_ACT_ENVIRONMENT',true);
  const host=document.createElement('div');
  document.body.append(host);
  const root=createRoot(host),changed=vi.fn();
  const options={types:[],statuses:[],priorities:[],people:[]};
  const preview:ProjectSyncPreview={project:{id:'417',key:'SHOP',name:'Orders'},keyOccupied:true,
    counts:{issues:5,comments:0,worklogs:0,people:0,attachments:0},problems:[],options,targets:options};
  const field=()=>host.querySelector<HTMLInputElement>('input')!;
  const start=()=>host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const type=(value:string)=>act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field(),value);
    field().dispatchEvent(new Event('input',{bubbles:true}));
  });
  try {
    await act(async()=>root.render(<Language value="ru">
      <ProjectSyncPreviewForm preview={preview} path="/transfer" changed={changed}/>
    </Language>));
    expect(host.querySelector('label')?.textContent).toBe('Ключ проекта в Taskcup');
    expect(field().value).toBe('SHOP');
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(start().disabled).toBe(true);
    type('stock');
    expect(start().disabled).toBe(false);
    vi.mocked(send).mockRejectedValueOnce(new RequestError('PROJECT_KEY_OCCUPIED',409));
    await act(async()=>start().click());
    expect(field().value).toBe('STOCK');
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('STOCK');
    expect(start().disabled).toBe(true);
    type('orders');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    vi.mocked(send).mockResolvedValueOnce({pass:null});
    await act(async()=>start().click());
    expect(send).toHaveBeenLastCalledWith('/transfer/start','POST',expect.anything(),
      expect.objectContaining({targetKey:'ORDERS',remoteProject:'417'}));
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    act(()=>root.unmount());
    host.remove();
  }
});
