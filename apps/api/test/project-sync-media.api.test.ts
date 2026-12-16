import {issueFixture,response} from './issues-fixture';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {documentReferences,documentToHtml,type IssueAttachment,type ProjectSyncPreview,type RichDocument} from '@taskcup/shared';
import {JiraOAuth} from '../src/modules/peer-sync/jira-oauth';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {environmentResponse} from './fixtures/project-source-environment';
import {comments,issue,localSourceServer,project,upload,worklog} from './fixtures/project-source-jira';

const media='4478e39c-cf9b-41d1-ba92-68589487cd75';
const other='315f6899-58e0-4563-90e6-e0f8e301dd71';
const doc={version:1,type:'doc',content:[media,other].map(id=>({type:'mediaSingle',content:[{type:'media',attrs:{
  id,type:'file',collection:'MediaServicesSample',alt:'scan.png',width:225,height:225,
}}]}))};
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=','base64');
const docs='https://developer.atlassian.com/cloud/jira/platform/';
test(docs+'rest/v3/api-group-issue-attachments/ and '+docs+'apis/document/nodes/media/ link verified images to the imported file',async t=>{
  withWebhookEnv(t);
  const files=[{...upload,filename:'scan.png',mimeType:'image/png',size:image.length},{...upload,id:'10212',filename:'scan.png',mimeType:'image/png',size:image.length}];
  const entry={...issue,fields:{...issue.fields,description:doc,comment:{total:1},attachment:files}};
  const tenant=randomUUID(),requests:string[]=[],attachmentRequests:string[]=[];
  const base=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    const path=url.pathname.slice(('/ex/jira/'+tenant+'/rest/api/3/').length);
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
    requests.push(path);
    const catalog=environmentResponse(url.pathname.slice(('/ex/jira/'+tenant).length),entry.fields);
    if (catalog!==undefined) json(catalog);
    else if (path==='serverInfo') json({serverTime:new Date().toISOString()});
    else if (path==='project/search') json({startAt:0,maxResults:50,total:1,isLast:true,values:[project]});
    else if (path==='search/jql') json({isLast:true,issues:[entry]});
    else if (path==='issue/'+issue.id) json(entry);
    else if (path==='comment/list') json({startAt:0,total:1,isLast:true,values:[comments[0]]});
    else if (path==='issue/'+issue.id+'/comment/'+comments[0]!.id) json({...comments[0],body:doc});
    else if (path==='issue/'+issue.id+'/comment') json({startAt:0,maxResults:50,total:1,comments:[{...comments[0],body:doc}]});
    else if (path==='issue/'+issue.id+'/worklog') json({startAt:0,maxResults:50,total:1,worklogs:[{...worklog,comment:doc}]});
    else if (path.startsWith('attachment/content/')) {
      const file=path.split('/').pop()!;
      attachmentRequests.push(file+':'+url.searchParams.get('redirect'));
      if (url.searchParams.get('redirect')==='false') res.writeHead(200,{'content-length':image.length}).end(image);
      else res.writeHead(303,{location:file===upload.id?'https://api.media.atlassian.com/file/'+media+'/binary?token=signed':
        'https://other.example/file/'+other+'/binary?token=signed'}).end();
    } else res.writeHead(404).end();
  });
  const f=await issueFixture(t);
  t.mock.method(f.app.get(JiraOAuth),'cloudOrigin',()=>base);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'jira-cloud',name:'Warehouse',baseUrl:'https://warehouse.example'}),201);
  const path=sites+'/'+site.id;
  await response(await f.request(f.admin,path+'/sync','PUT',{enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null,
    credential:{kind:'token',token:'read-project',email:'connector@example.test',cloudId:tenant}}),200);
  const action=path+'/project-sync',selection={remoteProject:project.id};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping={statuses:{},types:Object.fromEntries(preview.options.types.map(x=>[x.id,x.suggested??preview.targets.types[0]!.id])),priorities:{},people:{}};
  await response(await f.request(f.admin,action+'/start','POST',{...selection,mapping}),200);
  const local=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{id:string;file:string;comment:RichDocument;worklog:RichDocument}>(`SELECT b.issue_id AS id,
      a.local_id AS file,c.body_doc AS comment,w.comment_doc AS worklog FROM peer_project_passes p
      JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN peer_sync_items a ON a.binding_id=b.id AND a.kind='attachment' AND a.remote_id=$2
      JOIN issue_comments c ON c.issue_id=b.issue_id JOIN worklog_entries w ON w.issue_id=b.issue_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[site.id,upload.id]);
    return row;
  },'the project must finish importing its files and documents',20_000);
  const card=await response<{descriptionDocument:RichDocument;description:string}>(await f.request(f.admin,'/issues/'+issue.key),200);
  for (const body of [card.descriptionDocument,local.comment,local.worklog])
    assert.deepEqual(documentReferences(body).mediaIds,[local.file],'only a file confirmed by the source within this issue may be embedded');
  const url='/issues/'+issue.key+'/attachments/'+local.file;
  const meta=await response<IssueAttachment>(await f.request(f.admin,url+'/meta'),200);
  assert.equal(meta.preview,true);
  const html=documentToHtml(card.descriptionDocument,{media:id=>id===meta.id?{name:meta.name,contentType:meta.contentType,url:'/api'+url}:undefined});
  assert.ok(html.includes('<img src="/api'+url+'" alt="scan.png"'));
  const bytes=await f.request(f.admin,url);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),image);
  assert.ok(attachmentRequests.includes(upload.id+':true'));
  const first=requests.indexOf('attachment/content/'+upload.id);
  const last=requests.lastIndexOf('attachment/content/10212');
  assert.ok(first>=0 && last>first);
  assert.deepEqual(requests.slice(first,last+1).filter(request=>request.startsWith('issue/')),[],
    'two staged attachments share one metadata/audience check before and one after download');
  assert.equal(JSON.stringify(card).includes('token=signed'),false);
});
