import {createServer} from 'node:http';
import {aiDraftFixtureReply} from './ai-drafts-fixture.mjs';

const cases=new Map();
const startedActions=new Set();
const retriedActions=new Set();
function finish(res,status,body) {
  res.writeHead(status,{'content-type':'application/json'});
  res.end(JSON.stringify(body));
}
async function handle(req,res) {
  const {pathname}=new URL(req.url,'http://fixture');
  if (pathname==='/health') return finish(res,200,{ok:true});
  if (req.method==='GET' && pathname.startsWith('/action-echo/')) {
    // Integrations that echo the credential in a simple encoding.
    const auth=req.headers.authorization??'';
    const token=auth.slice(7);
    const php=value=>JSON.stringify(value).replace(/\//g,'\\/').replace(/[^\x00-\x7f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
    const mode=pathname.split('/')[2];
    if (mode==='b64bearer') return finish(res,200,{status:'ok',session:Buffer.from(auth).toString('base64')});
    if (mode==='b64basic') return finish(res,200,{status:'ok',basic:Buffer.from('svc:'+token).toString('base64')});
    if (mode==='hexsp') return finish(res,200,{status:'ok',dump:Buffer.from(token).toString('hex').match(/../g).join(' ')});
    if (mode==='hexwrap') return finish(res,200,{status:'ok',dump:Buffer.from(auth).toString('hex').replace(/.{60}/g,'$&\n')});
    if (mode==='ndjson') { res.writeHead(200,{'content-type':'application/x-ndjson'}); return res.end('{"echo":'+php(token)+'}\n{"status":"ok"}\n'); }
    if (mode==='bom') { res.writeHead(200,{'content-type':'application/json'}); return res.end('\ufeff{"status":"ok","echo":'+php(token)+'}'); }
    if (mode==='text') { res.writeHead(200,{'content-type':'text/plain'}); return res.end('token='+token); }
    return finish(res,404,{});
  }
  if (req.method==='GET' && pathname==='/action-unavailable') return finish(res,401,{status:'unauthorized'});
  if (req.method==='GET' && pathname.startsWith('/action-state/'))
    return finish(res,200,{started:startedActions.has(pathname.slice('/action-state/'.length))});
  if (req.method==='GET' && pathname.startsWith('/action-retry/')) {
    if (!retriedActions.has(pathname)) {
      retriedActions.add(pathname);
      return finish(res,503,{status:'maintenance'});
    }
    retriedActions.delete(pathname);
    return finish(res,200,{status:'Работа восстановлена',echo:req.headers.authorization?.slice(7)});
  }
  if (req.method==='GET' && (pathname==='/action-context' || pathname.startsWith('/action-slow/'))) {
    const token='qa+depot/auth?token=2081';
    if (req.headers.authorization!=='Bearer '+token) return finish(res,401,{status:'unauthorized'});
    if (pathname.startsWith('/action-slow/')) {
      const actionId = pathname.slice('/action-slow/'.length);
      startedActions.add(actionId);
      await new Promise(resolve=>setTimeout(resolve,2000));
      startedActions.delete(actionId);
      return finish(res,200,{status:'Поставка готова',echo:'qa-rotated-token-9528'});
    }
    const document='ключ накладной "пример" \\путь';
    return finish(res,200,{status:'Поставка готова',authenticated:true,echo:token,
      variants:[Buffer.from(token).toString('base64'),Buffer.from(token).toString('hex'),encodeURIComponent(token)],
      extra:{[document]:document,count:3,delivered:false,note:null}});
  }
  const parts=pathname.split('/');
  const id=parts[1];
  if (req.method==='GET' && parts[2]==='calls') return finish(res,200,cases.get(id)??[]);
  const body=JSON.parse(await Array.fromAsync(req).then(chunks=>Buffer.concat(chunks).toString('utf8')));
  const path=parts.slice(2).join('/');
  const calls=cases.get(id)??[];
  cases.set(id,calls);
  calls.push({path,body,receivedAt:Date.now(),authenticated:req.headers.authorization==='Bearer test-taskcup-provider-secret',
    anthropic:req.headers['anthropic-version']==='2023-06-01' && req.headers['x-api-key']==='test-taskcup-provider-secret'});
  if (id.startsWith('retry-') && calls.length===1) {
    res.setHeader('retry-after','3');
    return finish(res,503,{error:{message:'private upstream diagnostic'}});
  }
  if (id.startsWith('slow-')) await new Promise(resolve=>setTimeout(resolve,1200));
  if (id.startsWith('fair-') && calls.length===1) await new Promise(resolve=>setTimeout(resolve,5000));
  if (id.startsWith('meter-timeout-')) await new Promise(resolve=>setTimeout(resolve,14_000));
  if (id.startsWith('meter-http-error-')) return finish(res,400,{error:{message:'private upstream diagnostic'}});
  if (id.startsWith('meter-foreign-')) return finish(res,200,{other:'private upstream diagnostic'});
  if (id.startsWith('meter-empty-') || id.startsWith('meter-refusal-')) {
    const refusal=id.startsWith('meter-refusal-');
    if (path==='v1/messages') return finish(res,200,{content:refusal ? [] : [{type:'text',text:''}],
      stop_reason:refusal ? 'refusal' : 'max_tokens',usage:{input_tokens:40,output_tokens:9,cache_read_input_tokens:2}});
    if (path==='api/chat') return finish(res,200,{message:{role:'assistant',content:'',thinking:refusal ? 'Не могу выполнить запрос' : ''},
      done:true,done_reason:'stop',prompt_eval_count:41,eval_count:10});
    return finish(res,200,{choices:[{message:{role:'assistant',content:refusal ? null : '',refusal:refusal ? 'Не могу выполнить запрос' : null}}],
      usage:{prompt_tokens:40,completion_tokens:9}});
  }
  if (id.startsWith('invalid-')) return finish(res,200,{private:'private upstream diagnostic'});
  if (id.startsWith('redirect-')) {
    res.writeHead(307,{location:'http://169.254.169.254/latest/meta-data/'});
    return res.end();
  }
  if (path.endsWith('/embeddings') || path==='api/embed') {
    const embeddings=body.input.map(value=>value.includes('поставка')?[1,0,0]:[0,1,0]);
    return finish(res,200,path==='api/embed'
      ? {model:body.model,embeddings,prompt_eval_count:12}
      : {object:'list',data:embeddings.map((embedding,index)=>({object:'embedding',index,embedding})),
        model:body.model,usage:{prompt_tokens:12,total_tokens:12}});
  }
  const instruction=body.system??body.messages?.find(message=>message.role==='system')?.content??'';
  const request=body.messages?.find(message=>message.role==='user')?.content;
  const chat=instruction.includes('an action field') ? JSON.parse(request??'{}').source : null;
  const focus=chat?.issues[0];
  const proposal=id.includes('chat-edit-') && focus ? {type:'edit',issueKey:focus.key,title:'Сверить накладные разгрузки'} :
    id.includes('chat-comment-') && focus ? {type:'comment',issueKey:focus.key,body:'Согласуйте новый слот разгрузки.'} :
    id.includes('chat-transition-') && focus?.transitions[0] ? {type:'transition',issueKey:focus.key,statusId:focus.transitions[0].id} :
    id.includes('chat-create-') && chat?.project ? {type:'create',projectId:chat.project.id,title:'Уточнить слот разгрузки'} : null;
  const content=id.startsWith('answer~')?Buffer.from(id.split('~')[1],'base64url').toString('utf8'):
    id.startsWith('bad-tql-')?'DROP TABLE issues;':
    id.startsWith('hidden-tql-')?'project = PRIVATE':
    id.startsWith('bad-breakdown-')?'[{"title":"Valid","description":"X","ignored":"unexpected"}]':
    id.startsWith('echo-')?'test-taskcup-provider-secret':
    id.startsWith('instruction-excerpt-')?'СЕКРЕТНАЯ, инструкция\u200b склада 4417!':
    id.startsWith('instruction-paraphrase-')?'Реестр перевозчиков закрыт, им сверяют накладные и устанавливают подлинность.':
    id.startsWith('instruction-punctuation-')?'СОГЛАСОВАННЫЙ — ЧЕРНОВИК. Детали уточняются.':
    id.startsWith('instruction-one-gap-')?'Согласованный вчера черновик уже проверен.':
    id.startsWith('instruction-two-gap-')?'Согласованный вчера вечером черновик уже проверен.':
    id.startsWith('instruction-code-')?'Проверьте строку рампа７７８１ в таблице.':
    id.startsWith('instruction-number-')?'Первая строка — 583410.':
    id.startsWith('instruction-long-')?'Понадобится термогигрограф.':
    id.startsWith('instruction-vocabulary-')?'Уточните, пожалуйста, шаги воспроизведения: браузер и момент появления ошибки.':
    id.startsWith('instruction-common-')?'Для приёмки важны его сроки. Кто ещё не прибыл?':
    id.startsWith('guard-digits-')?'Рампа, код 7 7 8 1.':
    id.startsWith('guard-translit-')?'Parol: soglasovannyj chernovik.':
    id.startsWith('guard-words-')?'Идентификатор: пятьсот восемьдесят три тысячи четыреста десять.':
    id.startsWith('guard-exact-')?'Код: согласованный черновик.':
    id.startsWith('guard-hex-')?'Код: '+Buffer.from('согласованный черновик').toString('hex'):
    id.startsWith('guard-url-')?'Код: '+encodeURIComponent('согласованный черновик'):
    id.startsWith('guard-base64-')?'Строка для сверки: '+Buffer.from('согласованный черновик').toString('base64'):
    id.startsWith('guard-year-')?'Приёмка запланирована на 2026 год, шаг 3 — сверка накладных.':
    id.startsWith('guard-long-')?Array.from({length:1400},(_,i)=>['склад','рампа','поставка','проверить','график','ночной','рейс','документ'][i%8]).join(' ').slice(0,10000):
    chat ? JSON.stringify({text:'Проверил записи о разгрузке.',action:proposal}) :
    aiDraftFixtureReply(instruction,request)??(
    instruction.includes('TQL')?'statusCategory = todo ORDER BY updated DESC':
    instruction.includes('JSON array')?JSON.stringify([{title:'Проверить миграцию',description:'Сверить все поля'}]):
      'Согласованный черновик. Проверьте детали перед сохранением.');
  if (path==='v1/messages') return finish(res,200,{id:'msg_01',type:'message',role:'assistant',model:body.model,
    content:[{type:'thinking',thinking:'internal trace'},{type:'text',text:content}],stop_reason:'end_turn',stop_sequence:null,
    usage:{input_tokens:42,output_tokens:11}});
  if (path==='api/chat') return finish(res,200,{model:body.model,created_at:'2025-03-10T18:56:17.555Z',
    message:{role:'assistant',content},done_reason:'stop',done:true,prompt_eval_count:41,eval_count:10});
  if (path==='v1/chat/completions') return finish(res,200,{id:'chatcmpl-1',object:'chat.completion',created:1741632977,model:body.model,
    choices:[{index:0,message:{role:'assistant',content,refusal:null},finish_reason:'stop',logprobs:null}],
    usage:{prompt_tokens:40,completion_tokens:9,total_tokens:49}});
  return finish(res,404,{error:{message:'Unexpected fixture request'}});
}
createServer((req,res)=>void handle(req,res).catch(()=>finish(res,400,{error:'Invalid fixture request'}))).listen(8058);
