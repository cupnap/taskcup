import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const languages = ['en','es','de','ja','fr','pt-BR','ru','it','nl','pl','tr','id','zh-CN','fa','cs'];
for (const name of ['zapier','make','n8n','workato','power-automate']) {
  test(`${name} has a standalone Taskcup archive with a localized administration panel`,()=>{
    const source=process.env.CONNECTOR_TEST_SOURCE??'plugins';
    const panel=join(source,name,'taskcup');
    const file=join(panel,'manifest.json');
    assert.ok(existsSync(file),`${name} must be available as a Taskcup plugin package`);
    const manifest=JSON.parse(readFileSync(file,'utf8'));
    assert.equal(manifest.key,'connector-'+name);
    assert.equal(manifest.kind,'static');
    assert.deepEqual(manifest.scopes,[]);
    assert.deepEqual(manifest.events,[]);
    const module=manifest.modules[0];
    assert.equal(module.slot,'admin.page');
    assert.deepEqual(Object.keys(module.title).sort(), [...languages].sort());
    const markup=readFileSync(join(panel,module.url.slice(1)),'utf8');
    assert.match(markup, /<html lang="en">/);
    assert.deepEqual([...markup.matchAll(/data-language="([^"]+)"/g)].map(([, language]) => language).sort(),
      [...languages].sort());
    assert.ok(existsSync(join(panel,'panel.css')));

    const sections = [...markup.matchAll(/<section lang="([^"]+)"([^>]*)><h1>([^<]+)<\/h1>/g)]
      .map(([, lang, attributes, heading]) => ({
        lang, dir: attributes?.includes('dir="rtl"') ? 'rtl' : '',
        hidden: attributes?.includes(' hidden'), querySelector: () => ({textContent:heading}),
      }));
    assert.deepEqual(sections.filter(({hidden}) => !hidden).map(({lang}) => lang), ['en']);
    const document = {documentElement:{lang:'en',dir:'ltr',dataset:{}}, title:'',
      querySelector: () => ({}), querySelectorAll: (selector:string) => selector === '[data-language]' ? sections : []};
    const parent = {postMessage: () => undefined};
    let receive: (event: unknown) => void = () => assert.fail('No connector context listener');
    runInNewContext(readFileSync(join(panel,'panel.js'),'utf8'), {
      document,parent,ResizeObserver:class {observe() {}},
      addEventListener: (_event: string, handler: typeof receive) => {receive = handler;},
    });
    for (const [locale, language, expected, direction] of [
      ['es','en','es','ltr'], ['fa','en','fa','rtl'], [undefined,'ru','ru','ltr'], ['und',undefined,'en','ltr'],
    ]) {
      receive({source:parent,data:{type:'contextChanged',data:{locale,language}}});
      assert.equal(document.documentElement.lang, expected);
      assert.equal(document.documentElement.dir, direction);
      assert.deepEqual(sections.filter(({hidden}) => !hidden).map(({lang}) => lang), [expected]);
    }
  });
}
