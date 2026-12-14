import {describe,it,expect} from 'vitest';
import {readPluginMessage} from './bridge';

describe('plugin bridge',()=>{
  it('navigates to internal Taskcup pages including installed administration modules',()=>{
    const source={} as Window;
    for (const path of ['/','/profile','/admin/plugins/install/stock.report','/api-reference']) {
      const data={type:'navigate',id:'go',path};
      expect(readPluginMessage(source,{source,data})).toEqual(data);
    }
    for (const path of ['/api/admin/users','/socket.io','/projects/../api','//outside.test/project']) {
      expect(readPluginMessage(source,{source,data:{type:'navigate',id:'go',path}})).toBeNull();
    }
  });
  it('accepts only its mounted frame and the declared message schema',()=>{
    const mine={} as Window,other={} as Window;
    const data={type:'resize',id:'1',height:240};
    expect(readPluginMessage(mine,{source:mine,data})).toEqual(data);
    expect(readPluginMessage(mine,{source:other,data})).toBeNull();
    expect(readPluginMessage(null,{source:null,data})).toBeNull();
    for(const bad of [null,'resize',{...data,height:-1},{...data,pluginKey:'other'},{type:'unrecognized',id:'3'},
      {type:'request',id:'4',path:'https://outside.test',method:'GET'},{type:'navigate',id:'5',path:'/api/health'}])
      expect(readPluginMessage(mine,{source:mine,data:bad})).toBeNull();
  });
  it('accepts named remote operations and external paths relative to the enrolled origin',()=>{
    const source={} as Window;
    const remote={id:'1',type:'remote',operation:'pages.list'};
    const external={id:'2',type:'external',path:'/oauth/start?ticket=1234',label:'Подключить'};
    expect(readPluginMessage(source,{source,data:remote})).toEqual(remote);
    expect(readPluginMessage(source,{source,data:external})).toEqual(external);
    for (const data of [{...remote,operation:'../admin'},{...remote,url:'https://outside.test'},
      {...external,path:'//outside.test/oauth/start'},{...external,path:'https://outside.test/oauth/start'}])
      expect(readPluginMessage(source,{source,data})).toBeNull();
  });
});
