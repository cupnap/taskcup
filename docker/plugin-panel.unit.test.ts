import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

it('the sample panel updates language, theme and height without reloading the same issue', () => {
  const key={textContent:''}, title={textContent:''}, root={lang:'',dataset:{theme:''}};
  const body={getBoundingClientRect:()=>({height:78})};
  const parent={postMessage:vi.fn()};
  const listeners=new Map<string,(event:{source:object;data:unknown})=>void>();
  const window={parent,addEventListener:(name:string,fn:(event:{source:object;data:unknown})=>void)=>listeners.set(name,fn)};
  const document={documentElement:root,body,querySelector:(selector:string)=>selector==='#key'?key:title};
  class ResizeObserver {
    constructor(readonly notify:()=>void) {}
    observe() {this.notify();}
  }
  runInNewContext(readFileSync(new URL('../examples/plugins/issue-panel/panel.js',import.meta.url),'utf8'),{window,document,ResizeObserver});
  const deliver=(data:unknown)=>listeners.get('message')!({source:parent,data});
  const light={issueKey:'WAY-7',language:'ru',theme:'light'};
  deliver({type:'response',id:'ctx',ok:true,data:light});
  const requests=()=>parent.postMessage.mock.calls.map(([msg])=>msg).filter(msg=>msg.type==='request');
  expect(requests()).toHaveLength(1);
  deliver({type:'response',id:requests()[0].id,ok:true,data:{title:'Мурманск'}});
  deliver({type:'contextChanged',data:{...light,language:'en',theme:'dark'}});
  expect(root.dataset.theme).toBe('dark');
  expect(root.lang).toBe('en');
  expect(requests()).toHaveLength(1);
  expect(title.textContent).toBe('Мурманск');
  expect(parent.postMessage.mock.calls.some(([msg])=>msg.type==='resize' && msg.height===78)).toBe(true);
});
