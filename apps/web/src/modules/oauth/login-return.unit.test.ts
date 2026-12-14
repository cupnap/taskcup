import {afterEach,expect,it,vi} from 'vitest';
import {afterLogin,clearIssueLink,rememberIssueLink} from './login-return';

function session() {
  const values=new Map<string,string>();
  vi.stubGlobal('sessionStorage',{
    setItem:(key:string,value:string)=>values.set(key,value),
    getItem:(key:string)=>values.get(key),
    removeItem:(key:string)=>values.delete(key),
  });
}
afterEach(()=>{vi.unstubAllGlobals();});

it('returns to an incoming plugin issue link through login and clears it after visiting',()=>{
  session();
  const path='/browse/SHIP-27?plugin-figma=https%3A%2F%2Fwww.figma.com%2Fdesign%2F8nnEwMQdT48sz2X6Kg4h1a';
  rememberIssueLink(path);
  expect(afterLogin()).toBe(path);
  clearIssueLink(path);
  expect(afterLogin()).toBe('/projects');
});

it('ignores external and malformed continuations',()=>{
  session();
  for (const path of ['//outside.test/browse/SHIP-27?plugin-x=link','/browse/SHIP-27/../login?plugin-x=link',
    '/browse/SHIP-27?search=other','/browse/SHIP-27\\@outside.test?plugin-x=link']) {
    rememberIssueLink(path);
    expect(afterLogin()).toBe('/projects');
  }
});
