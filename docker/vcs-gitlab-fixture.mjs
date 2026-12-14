import { createServer } from 'node:http';

const origin = 'http://vcs-gitlab:3200';
const repository = {
  id:15,
  name:'Складская платформа',
  path_with_namespace:'warehouse/dispatch',
  web_url:origin+'/warehouse/dispatch',
};
const actor = {id:4,username:'example-owner',name:'Пример Владельца',state:'active',bot:false,public_email:'vcs-owner@example.test'};
const content = new Map([
  ['/api/v4/user',actor],
  ['/api/v4/users/4',actor],
  ['/api/v4/projects',[repository]],
  ['/api/v4/projects/15',repository],
  ['/api/v4/projects/15/repository/branches',[{
    name:'SHIP-1-priemka',web_url:repository.web_url+'/-/tree/SHIP-1-priemka',
    commit:{committed_date:'2026-11-20T08:32:00+02:00'},
  }]],
  ['/api/v4/projects/15/merge_requests',[{
    iid:44,title:'SHIP-1 · Приёмка заказов',description:null,source_branch:'SHIP-1-priemka',
    state:'opened',draft:false,updated_at:'2026-11-21T18:15:00+02:00',
    web_url:repository.web_url+'/-/merge_requests/44',author:actor,
    reviewers:[{name:'Пример Рецензента',username:'example-reviewer'}],
  }]],
]);

createServer((request,response) => {
  const pathname = new URL(request.url ?? '/',origin).pathname;
  if (pathname==='/health') { response.end('ok'); return; }
  const payload = content.get(pathname);
  if (request.headers['private-token']!=='fixture-gitlab-token') response.writeHead(401);
  else if (payload===undefined) response.writeHead(404);
  else response.setHeader('content-type','application/json');
  response.end(JSON.stringify(payload ?? {}));
}).listen(3200,'0.0.0.0');
