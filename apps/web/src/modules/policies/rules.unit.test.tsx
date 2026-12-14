import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Language} from '../../i18n';
import {DataRules} from './Rules';

it('names active MCP restrictions in Russian and English',()=>{
  const rule={name:'Внешние приложения',blocks:['mcp' as const],classifications:[],projectIds:[],exceptProjectIds:[]};
  const render=(locale:'ru'|'en')=>renderToStaticMarkup(<Language value={locale}><DataRules rules={[rule]} save={async()=>{}}/></Language>);
  expect(render('ru')).toContain('>Доступ через MCP<');
  expect(render('en')).toContain('>MCP access<');
});
