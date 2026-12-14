import type {APIRequestContext} from '@playwright/test';
import type {SiteSettings} from '../packages/shared/src';
import {expect, signInOwner, test} from './fixtures';
import {captureScreen} from './screen-audit';

const settings = '/api/admin/settings';
const banner = '<p>Обслуживание склада <strong>в пятницу</strong>.</p><ul><li>С 21:00 до 22:00</li></ul>' +
  '<p><a href="/projects">Проверить проекты</a></p><iframe src="/login"></iframe>';
const labels = {
  ru:{preview:'Предпросмотр', previewRegion:'Предпросмотр объявления', announcement:'Объявление сайта'},
  en:{preview:'Preview', previewRegion:'Announcement preview', announcement:'Site announcement'},
};

async function current(request:APIRequestContext) {
  const result = await request.get(settings);
  expect(result.ok(),await result.text()).toBeTruthy();
  return await result.json() as SiteSettings;
}

test('formatted announcements can be previewed, dismissed by keyboard and published again', async ({page,browser,baseURL}) => {
  test.setTimeout(180_000);
  const headers = await signInOwner(page.request,baseURL!);
  const initial = await current(page.request);
  const profileResult = await page.request.get('/api/profile');
  expect(profileResult.ok()).toBeTruthy();
  const profile = await profileResult.json() as {name:string;language:'ru'|'en';theme:'light'|'dark'|'system'};
  const visitor = await browser.newPage({baseURL});
  async function locale(language:'ru'|'en') {
    const result = await page.request.patch('/api/profile',{headers,data:{name:profile.name,language,theme:'system'}});
    expect(result.ok(),await result.text()).toBeTruthy();
    await page.reload();
  }
  async function persist(value:SiteSettings['banner']) {
    const {version} = await current(page.request);
    const result = await page.request.patch(settings,{headers,data:{version,banner:value}});
    expect(result.ok(),await result.text()).toBeTruthy();
  }
  try {
    await page.goto('/admin/settings?section=banner');
    await locale('ru');
    await page.getByLabel('Показывать баннер').check();
    await page.getByLabel('Формат сообщения').selectOption('html');
    await page.getByLabel('Сообщение баннера').fill(banner);
    await page.getByLabel('Видимость баннера').selectOption('signed-in');
    await page.getByRole('checkbox',{name:'Разрешить закрывать объявление'}).check();
    await page.getByRole('button',{name:'Предпросмотр',exact:true}).click();
    const preview = page.getByRole('region',{name:'Предпросмотр объявления'});
    await expect(preview.locator('strong')).toHaveText('в пятницу');
    await expect(preview.locator('iframe')).toHaveCount(0);
    await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
    const region = page.getByRole('region',{name:'Объявление сайта'});
    await expect(region.getByRole('link',{name:'Проверить проекты'})).toHaveAttribute('href','/projects');
    await visitor.goto('/login');
    await expect(visitor.getByRole('region',{name:/Объявление сайта|Site announcement/})).toHaveCount(0);

    for (const language of ['ru','en'] as const) {
      await locale(language);
      const dict = labels[language];
      await captureScreen(page,'announcement-screens','announcement-editor',undefined,async () => {
        const preview = page.getByRole('region',{name:dict.previewRegion});
        if (!await preview.isVisible()) await page.getByRole('button',{name:dict.preview,exact:true}).click();
        await expect(preview.locator('strong')).toBeVisible();
        await expect(page.getByRole('region',{name:dict.announcement})).toBeVisible();
      },language);
    }

    await locale('ru');
    await region.getByRole('button',{name:'Закрыть объявление'}).focus();
    await page.keyboard.press('Enter');
    await expect(region).toHaveCount(0);
    await expect(page.locator('main#main')).toBeFocused();
    await page.reload();
    await expect(region).toHaveCount(0);

    await persist({format:'html',audience:'everyone',dismissible:true,message:banner.replace('в пятницу','в субботу')});
    await page.reload();
    await expect(region.locator('strong')).toHaveText('в субботу');
    await visitor.reload();
    for (const language of ['ru','en'] as const) {
      const dict = labels[language];
      await visitor.getByRole('combobox',{name:/^(Язык|Language)$/}).selectOption(language);
      await captureScreen(visitor,'announcement-screens','announcement-visitor',undefined,async () => {
        await expect(visitor.getByRole('region',{name:dict.announcement}).locator('strong')).toHaveText('в субботу');
      },language);
    }
    await visitor.getByRole('button',{name:'Dismiss announcement'}).click();
    await visitor.reload();
    await expect(visitor.getByRole('region',{name:'Site announcement'})).toHaveCount(0);
    await expect(region).toBeVisible();
  } finally {
    await visitor.close();
    await persist(initial.banner);
    const result = await page.request.patch('/api/profile',{headers,data:{name:profile.name,language:profile.language,theme:profile.theme}});
    expect(result.ok(),await result.text()).toBeTruthy();
  }
});

const marker = 'Инструктаж смены №42';
type MarkupCase = {name:string;markup:string;href?:string;text?:string;title?:string};
const markupCases: MarkupCase[] = [
  ...['onclick','onfocus','onerror','onload','onpointerenter','OnMouseOver','ontoggle','onanimationstart','onbeforeinput']
    .map(attribute => ({name:attribute,markup:'<p '+attribute+'="">Текст</p>'})),
  ...['script','style','iframe','object','embed','template','noscript','textarea','title','svg','math','form','audio','video','x-note']
    .map(tag => ({name:tag,markup:'<'+tag+'><strong>Текст</strong></'+tag+'>'})),
  ...[
    'javascript:void(0)','JaVaScRiPt:void(0)','&#106;avascript&colon;void(0)',
    'jav&#x09;ascript:void(0)','javascript&#10;:void(0)','javascript&#13;:void(0)',
    'javascript%3Avoid(0)','java\u200Bscript:void(0)','javascript：void(0)',
    'data:text/plain,Текст','vbscript:inactive','file:///fixture','ftp://example.test/fixture',
    '//example.test/fixture','/\\example.test/fixture','https://user@example.test/fixture',
  ].map(address => ({name:address,markup:'<a href="'+address+'">Памятка</a>'})),
  {name:'style URL',markup:'<p style="background:url(/favicon.ico)">Текст</p>'},
  {name:'style expression',markup:'<b style="width:expression(0)">Текст</b>'},
  {name:'mixed attributes',markup:'<a href="/projects" class="test" style="color:red" target="_blank" onfocus="">Текст</a>',href:'/projects'},
  {name:'attribute entities',markup:'<b title="Текст &quot;А&quot; &lt; B">Текст</b>',title:'Текст "А" < B'},
  {name:'escaped markup and Unicode',markup:'<p>&lt;em&gt;Москва &amp; 北京 🧰&lt;/em&gt;</p>',text:'<em>Москва & 北京 🧰</em>'},
  {name:'escaped attribute-like text',markup:'<p>&lt;a href=&quot;data:text/plain,Текст&quot;&gt;</p>',text:'<a href="data:text/plain,Текст">'},
  {name:'comment and custom elements',markup:'<!-- черновик <em> --><x-note><b>Текст</b></x-note>',text:'Текст'},
  {name:'misnested formatting',markup:'<strong><em>Порядок</strong> погрузки</em>',text:'Порядок погрузки'},
  {name:'unclosed tags',markup:'<p>Секция <strong>А<ul><li>Проход',text:'Секция АПроход'},
  {name:'nested anchors',markup:'<a href="/projects"><strong>Зона<a href="data:text/plain,Текст"> 2</strong></a>',href:'/projects',text:'Зона 2'},
  {name:'SVG HTML integration point',markup:'<svg><foreignObject><p title="&lt;b&gt;">Текст</p></foreignObject></svg>'},
  {name:'MathML HTML integration point',markup:'<math><annotation-xml encoding="text/html"><p>Текст</p></annotation-xml></math>'},
  {name:'foreign nesting and HTML reparenting',markup:'<math><mtext><table><mglyph><style><!-- текст --></style></mglyph></table></mtext></math>'},
  {name:'SVG raw text and malformed comment',markup:'<svg><desc><style><!-- памятка </desc></svg><p>Текст</p>'},
  {name:'HTTP URL',markup:'<a href="http://example.test/fixture">Памятка</a>',href:'http://example.test/fixture'},
  {name:'HTTPS URL and entity',markup:'<a href="https://example.test/Памятка?x=1&amp;y=2">Памятка</a>',href:'https://example.test/Памятка?x=1&y=2'},
  {name:'mailto URL',markup:'<a href="mailto:help@example.test">Памятка</a>',href:'mailto:help@example.test'},
];

test('announcement markup keeps the allowlist through repeated Chromium parsing', async ({page,baseURL}) => {
  test.setTimeout(90_000);
  const headers = await signInOwner(page.request,baseURL!);
  await page.goto('/');
  expect(markupCases.length).toBeGreaterThanOrEqual(40);
  for (const {name,markup,href,text,title} of markupCases) {
    await test.step(name,async () => {
      const response = await page.request.post(settings+'/banner/preview',{
        headers,data:{format:'html',audience:'signed-in',message:'<p>'+marker+'</p>'+markup},
      });
      expect(response.ok(),await response.text()).toBeTruthy();
      const {message} = await response.json() as {message:string};
      // Parse only the API output and keep the DOM detached from the page.
      const passes = await page.evaluate(html => {
        function parse(value:string) {
          const bannerCopy = document.createElement('div');
          bannerCopy.innerHTML = value;
          const elements = Array.from(bannerCopy.querySelectorAll('*'),element => ({
            tag:element.localName,
            namespace:element.namespaceURI,
            attributes:Array.from(element.attributes,attribute => ({
              name:attribute.name,value:attribute.value,namespace:attribute.namespaceURI,
            })),
          }));
          return {html:bannerCopy.innerHTML,text:bannerCopy.textContent,elements};
        }
        const first = parse(html);
        return [first,parse(first.html)];
      },message);
      for (const pass of passes) {
        expect(pass.text).toContain(marker);
        if (text !== undefined) expect(pass.text).toBe(marker+text);
        const urls: string[] = [];
        const titles: string[] = [];
        for (const {tag,namespace,attributes} of pass.elements) {
          expect(namespace).toBe('http://www.w3.org/1999/xhtml');
          expect(['a','b','blockquote','br','code','em','i','li','ol','p','s','strong','u','ul']).toContain(tag);
          for (const attribute of attributes) {
            expect(attribute.namespace).toBeNull();
            expect(tag === 'a' ? ['href','title'] : ['title']).toContain(attribute.name);
            if (attribute.name === 'href') urls.push(attribute.value);
            if (attribute.name === 'title') titles.push(attribute.value);
          }
        }
        expect(urls).toEqual(href === undefined ? [] : [href]);
        expect(titles).toEqual(title === undefined ? [] : [title]);
      }
    });
  }
});
