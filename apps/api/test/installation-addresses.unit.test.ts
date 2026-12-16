import assert from 'node:assert/strict';
import {test} from 'node:test';
import {installationAddresses} from '../src/modules/peer-sync/installation-addresses';

const shown=(path:string)=>'<'+path+'>';
const cleaned=(text:string,origin='https://taskcup.example')=>installationAddresses([origin]).replace(text,shown);

const delimiters=['',' ',',',';','/','|','(',')','[',']','{','}','](','<','>','"','\'','`','=','&','?','#','*','«','»','…',', ','; ',' — ','),(','\n','\t','。','、','，'];
const own=['https://taskcup.example/projects/SHOP?token=1','http://TASKCUP.example/browse/SHOP-404','https:/taskcup.example/inbox','//taskcup.example/inbox',
  'https%3A%2F%2Ftaskcup.example%2Fprojects%2FSHOP','https://olga:pw@taskcup.example:443/reports#c',...['%2E','。'].map(dot=>'https://taskcup.example/inbox'.replace('.',dot)),'https://taskcup.example'];
const foreign=['https://nottaskcup.example/a','https://taskcup.example.org/a','https://docs.taskcup.example/a','https://my-taskcup.example/a','https://taskcup.example:8443/a',
  'https://taskcup-example.test/a','https://docs.example/a'];

// Letters glued to a name make another name, and slashes before an address without a scheme join it to the text they follow.
const another=(before:string,address:string,after:string)=>!/^https?/iu.test(address) && /(?:^|[/\\])$/u.test(before) || !after && address.endsWith('.example');

test('an own address leaves the text between any delimiters, and a similar address of another host stays',()=>{
  let checked=0;
  for (const address of own) for (const before of delimiters) for (const after of delimiters) for (const other of foreign) {
    if (another(before,address,after)) continue;
    for (const text of [other+before+address+after,'накладная'+before+address+after+'акт',before+address+after+other]) {
      const result=cleaned(text),left=decodeURIComponent(result).replaceAll(/<\/[^>]*>/gu,'').replaceAll(other,'');
      assert.doesNotMatch(left,/taskcup[.。]example/iu,JSON.stringify({text,result}));
      // An address that follows with nothing or a query mark in between is a part of the own one.
      const separate=!text.endsWith(other) || /[,;()[\]{}<>"'`|/\s]$/u.test(after);
      if (text.includes(other) && separate) assert.ok(result.includes(other),JSON.stringify({text,result,lost:other}));
      checked++;
    }
  }
  assert.ok(checked>10_000,String(checked));
});

test('text without an own address stays as it is',()=>{
  for (const text of [...foreign,'ops@taskcup.example, mailto:ops@taskcup.example','*.taskcup.example','github.com/acme/taskcup.example/issues/3',
    'https://taskcup.example@evil.example/x','https://github.com/acme/taskcup.example','https://docs.example/?to=ops%40taskcup.example','Отгрузка 12/16, v1.2/3, и/или']) assert.equal(cleaned(text),text);
});

test('an address written without a scheme or a path, or inside another address, is found',()=>{
  for (const [text,expected] of [
    ['taskcup.example','</>'],['Открыть taskcup.example.','Открыть </>.'],['см...taskcup.example/inbox','см...</inbox>'],['накладнаяhttps://taskcup.example'+'акт','накладная</>акт'],['taskcup.example?token=1','</?token=1>'],
    ['taskcup.example:443#x','</#x>'],['-taskcup.example/inbox','-</inbox>'],['src=taskcup.example/inbox','src=</inbox>'],['акт/taskcup.example/inbox','акт/</inbox>'],
    ['https://docs.example/a,акт/taskcup.example/inbox','https://docs.example/a,акт/</inbox>'],
    ['https://docs.example/go?to=https://taskcup.example/projects/SHOP?token=1','https://docs.example/go?to=</projects/SHOP?token=1>'],
    ['https://docs.example/go?to=https%3A%2F%2Ftaskcup.example%2Fprojects%2FSHOP%3Ftoken%3D1&lang=ru','https://docs.example/go?to=%3C%2Fprojects%2FSHOP%3Ftoken%3D1%3E&lang=ru'],
    ['https://docs.example/go?to=https%253A%252F%252Ftaskcup.example%252Finbox','https://docs.example/go?to=%3C%2Finbox%3E'],
    ['[https://docs.example/a](https://taskcup.example/projects/SHOP?token=1)','[https://docs.example/a](</projects/SHOP?token=1>)'],
    ['[https://taskcup.example/inbox](https://docs.example/a)','[</inbox>](https://docs.example/a)'],
  ]) assert.equal(cleaned(text!),expected);
  assert.equal(cleaned('ЗАДАЧИ.TEST/inbox https://xn--80aalki3g.test/inbox','https://задачи.test'),'</inbox> </inbox>');
});

// Such a name is also an ordinary word or a number, so only a scheme, the port or an issue path makes it an address.
test('a host of one word or an IP address is found only where it is written as an address',()=>{
  const cases:[origin:string,text:string,expected:string][]=[
    ['http://web','папка web/docs и web/1.3, web? Да','папка web/docs и web/1.3, web? Да'],
    ['http://web','\\\\web\\docs','\\\\web\\docs'],
    ['http://web','http://web/docs, web/browse/SHOP-4','</docs>, </browse/SHOP-4>'],
    ['http://10.0.0.5','подсеть 10.0.0.5/24, узел 10.0.0.5','подсеть 10.0.0.5/24, узел 10.0.0.5'],
    ['http://10.0.0.5','http://10.0.0.5/24','</24>'],
    ['http://10.0.0.5:3000','10.0.0.5:3000/inbox и 10.0.0.5/24','</inbox> и 10.0.0.5/24'],
    ['http://localhost','localhost/ssd','localhost/ssd'],
    ['http://[::1]:5173','http://[::1]:5173/inbox','</inbox>'],
  ];
  for (const [origin,text,expected] of cases) assert.equal(cleaned(text,origin),expected);
});

test('long text without addresses is scanned in linear time',()=>{
  for (const part of ['накладная ','/','a.','https:','%25','taskcup.example@','-']) {
    const text=part.repeat(Math.ceil(200_000/part.length)),started=performance.now();
    cleaned(text);
    assert.ok(performance.now()-started<2_000,JSON.stringify(part)+' took '+String(performance.now()-started));
  }
});
