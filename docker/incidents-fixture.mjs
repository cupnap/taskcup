import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';

const sentry=new Map();
const heldSentry=new Map();
const zoom=new Map();
const meetings=new Map();
const heldMeetings=new Map();
let meetingSequence=0;

function json(res,status,value) {
  res.writeHead(status,{'content-type':'application/json'});
  res.end(JSON.stringify(value));
}

async function wireBody(req) {
  const chunks=[];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function payload(req) {
  return JSON.parse(await wireBody(req));
}

async function route(req,res) {
  const url=new URL(req.url,'https://incidents-fixture:9444');
  const paths=url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (paths[0]==='fixture' && paths[1]==='release-zoom' && req.method==='POST') {
    const send=heldMeetings.get(paths[2]);
    if (send) send();
    return json(res,200,{released:!!send});
  }
  if (paths[0]==='fixture' && paths[1]==='release-sentry' && req.method==='POST') {
    const send=heldSentry.get(paths[2]);
    if (send) send();
    return json(res,200,{released:!!send});
  }
  if (paths[0]==='fixture') {
    const state=(paths[1]==='sentry'?sentry:zoom).get(paths[2]);
    return json(res,200,state??null);
  }
  if (paths[0]==='api' && paths[1]==='0' && paths[2]==='organizations' && paths[4]==='issues') {
    const organization=paths[3];
    if (req.headers.authorization!=='Bearer test-sentry-token-'+organization) return json(res,401,{detail:'Unauthorized'});
    if (!/^\d+$/.test(paths[5])) return json(res,404,{detail:'Issue not found'});
    const record=sentry.get(organization)??{requests:[],status:'unresolved',assignedTo:null,comments:[]};
    sentry.set(organization,record);
    if (paths[6]==='notes') {
      if (req.method==='GET') return json(res,200,record.comments);
      const current=record.comments.find(comment=>comment.id===paths[7]);
      if (req.method==='DELETE' && current) {
        record.comments.splice(record.comments.indexOf(current),1);
        return res.writeHead(204).end();
      }
      if (req.method!=='POST' && (req.method!=='PUT' || !current)) return json(res,404,{detail:'Note not found'});
      const body=await payload(req);
      if (typeof body.text!=='string') return json(res,400,{detail:'Expected note text'});
      const id=String(record.comments.length+1234);
      const value=current??{id,commentId:id,dateCreated:new Date().toISOString(),data:{},type:'note',source:null};
      value.data.text=body.text;
      if (!current) record.comments.push(value);
      if (!current && body.text.startsWith('Ответ Sentry потерян')) return json(res,503,{detail:'Response lost after creation'});
      return json(res,current?200:201,value);
    }
    if (req.method!=='PUT') return json(res,404,{detail:'Issue not found'});
    const body=await payload(req);
    if (typeof body.assignedTo==='string') {
      record.assignedTo=body.assignedTo||null;
      return json(res,200,{id:paths[5],assignedTo:record.assignedTo?{type:'user',id:'1',email:record.assignedTo}:null});
    }
    if (!['resolved','unresolved'].includes(body.status)) return json(res,400,{detail:'Invalid status'});
    record.requests.push({id:paths[5],status:body.status});
    if (record.requests.length===1) return json(res,503,{detail:'Temporarily unavailable'});
    if (record.requests.length===3) {
      heldSentry.set(organization,()=>json(res,503,{detail:'Temporarily unavailable'}));
      res.once('close',()=>heldSentry.delete(organization));
      return;
    }
    record.status=body.status;
    return json(res,200,{id:paths[5],status:record.status,statusDetails:{},isPublic:false});
  }
  if (url.pathname==='/oauth/token' && req.method==='POST') {
    const form=new URLSearchParams(await wireBody(req));
    if (form.get('grant_type')==='authorization_code' || form.get('grant_type')==='refresh_token') {
      const updating=form.get('grant_type')==='refresh_token';
      const supplied=form.get(updating?'refresh_token':'code');
      const key=new RegExp('^test-zoom-'+(updating?'refresh':'code')+'-([a-f0-9-]+)$').exec(supplied??'')?.[1];
      const login='Basic '+Buffer.from('client-'+key+':test-zoom-secret-'+key).toString('base64');
      if (!key || req.headers.authorization!==login ||
          (!updating&&!form.get('redirect_uri')?.endsWith('/api/incidents/zoom/oauth/callback'))) return json(res,401,{error:'invalid_grant'});
      const record=zoom.get(key)??{tokenRequests:0,creates:[],cancels:[],moves:[],hosts:[]};
      record.tokenRequests++;
      zoom.set(key,record);
      return json(res,200,{access_token:'zoom-token-'+key,refresh_token:'test-zoom-refresh-'+key,
        token_type:'bearer',expires_in:updating?3599:10,api_url:'https://api.zoom.us'});
    }
    const account=form.get('account_id');
    const login='Basic '+Buffer.from('client-'+account+':test-zoom-secret-'+account).toString('base64');
    if (form.get('grant_type')!=='account_credentials' || req.headers.authorization!==login ||
        req.headers['content-type']!=='application/x-www-form-urlencoded')
      return json(res,401,{reason:'Invalid credentials'});
    const record=zoom.get(account)??{tokenRequests:0,creates:[],cancels:[],moves:[],hosts:[]};
    record.tokenRequests++;
    zoom.set(account,record);
    if (record.tokenRequests===1) return json(res,503,{reason:'Temporarily unavailable'});
    return json(res,200,{access_token:'zoom-token-'+account,token_type:'bearer',expires_in:3599,api_url:'https://api.zoom.us'});
  }
  const account=/^Bearer zoom-token-([a-f0-9-]+)$/.exec(req.headers.authorization??'')?.[1];
  const record=account&&zoom.get(account);
  if (!record) return json(res,401,{code:124,message:'Invalid access token'});
  if (paths[0]==='v2' && paths[1]==='users' && ['host@example.test','me'].includes(paths[2]) && paths[3]==='meetings') {
    if (req.method==='GET') return json(res,200,{
      next_page_token:'',page_size:100,meetings:[
        {id:999,uuid:'AAAAAAAAAAAAAAAAAAAAAQ==',type:3,agenda:'Регулярная встреча без времени'},
        ...[...meetings.values()].filter(item=>item.account===account).map(item=>item.value),
      ],
    });
    const body=await payload(req);
    if (body.type!==2 || typeof body.topic!=='string' || typeof body.start_time!=='string' ||
        !Number.isInteger(body.duration) || body.timezone!=='UTC' || typeof body.agenda!=='string')
      return json(res,400,{code:300,message:'Invalid meeting'});
    const id=++meetingSequence;
    const meetingNumber=String(id).padStart(11,'0');
    record.hosts.push(paths[2]);
    record.creates.push({id,topic:body.topic,start:body.start_time,duration:body.duration});
    const value={id,uuid:'AAAAAAAAAAAAAAAAAAAAAg==',type:2,topic:body.topic,agenda:body.agenda,
      start_time:body.start_time.replace(/\.\d+Z$/,'Z'),
      duration:body.duration,timezone:'UTC',join_url:'https://us02web.zoom.us/j/'+meetingNumber+'?pwd=meeting-passcode',
      start_url:'https://zoom.us/s/'+meetingNumber+'?zak=private-host-token'};
    meetings.set(String(id),{account,value});
    if (body.topic.startsWith('Ответ потерян')) return res.destroy();
    if (body.topic.startsWith('Ответ задержан')) {
      heldMeetings.set(account,()=>json(res,201,value));
      res.once('close',()=>heldMeetings.delete(account));
      return;
    }
    return json(res,201,value);
  }
  if (paths[0]==='v2' && paths[1]==='meetings' && req.method==='PATCH') {
    const meeting=meetings.get(paths[2]);
    if (!meeting || meeting.account!==account) return json(res,404,{code:3001,message:'Meeting does not exist'});
    const body=await payload(req);
    if (typeof body.start_time!=='string' || body.timezone!=='UTC') return json(res,400,{code:300,message:'Invalid meeting'});
    meeting.value.start_time=body.start_time.replace(/\.\d+Z$/,'Z');
    record.moves.push({id:paths[2],start:body.start_time});
    return res.writeHead(204).end();
  }
  if (paths[0]==='v2' && paths[1]==='meetings' && req.method==='GET') {
    const meeting=meetings.get(paths[2]);
    if (!meeting || meeting.account!==account) return json(res,404,{code:3001,message:'Meeting does not exist'});
    if (paths[3]==='recordings') return json(res,200,{id:meeting.value.id,share_url:'https://us02web.zoom.us/rec/share/test_recording?pwd=private-passcode',
      recording_files:[{id:'AAAAAAAAAAAAAAAAAAAAAg==',status:'completed',file_type:'MP4'}]});
    return json(res,200,meeting.value);
  }
  if (paths[0]==='v2' && paths[1]==='meetings' && req.method==='DELETE') {
    if (meetings.get(paths[2])?.account!==account) return json(res,404,{code:3001,message:'Meeting does not exist'});
    meetings.delete(paths[2]);
    record.cancels.push(paths[2]);
    res.writeHead(204);
    return res.end();
  }
  return json(res,404,{message:'Resource not found'});
}

createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},(req,res)=>{
  void route(req,res).catch(()=>json(res,400,{message:'Invalid request'}));
}).listen(9444,'0.0.0.0');
