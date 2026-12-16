import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {environmentResponse,environmentValues} from './project-source-environment';
import {comments,issue,project,upload,worklog} from './project-source-jira';

const credentials=Buffer.from('import@example.test:local-test-token').toString('base64');
const restrictedIssue={id:'10016',key:'SHOP-16',fields:{project,security:{id:'17'}}};
let title=issue.fields.summary,updated=issue.fields.updated;
createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},(req,res)=>{
  const path=new URL(req.url??'/','https://peer-fixture:9443').pathname;
  const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
  if (req.headers.authorization!=='Basic '+credentials) return res.writeHead(401).end();
  if (path==='/fixture/edit'&&req.method==='POST') {title='Проверить остаток после поставки';updated=new Date().toISOString();return json({});}
  const fields={...issue.fields,...environmentValues,summary:title,updated};
  const extra=environmentResponse(path,fields);
  if (extra) return json(extra);
  if (req.method!=='GET') return res.writeHead(405).end();
  if (path==='/rest/api/3/serverInfo') return json({serverTime:new Date().toISOString()});
  if (path==='/rest/api/3/project/search') return json({startAt:0,maxResults:50,total:1,isLast:true,values:[project]});
  if (path==='/rest/api/3/search/jql') return json({isLast:true,issues:[{...issue,fields},restrictedIssue]});
  if (path==='/rest/api/3/issue/'+issue.id) return json({...issue,fields});
  if (path==='/rest/api/3/issue/'+issue.id+'/comment') return json({startAt:0,maxResults:50,total:comments.length,comments});
  if (path==='/rest/api/3/issue/'+issue.id+'/worklog') return json({startAt:0,maxResults:50,total:1,worklogs:[worklog]});
  if (path==='/rest/api/3/attachment/content/'+upload.id) return res.writeHead(200,{'content-length':5}).end('cargo');
  return res.writeHead(404).end();
}).listen(9443);
