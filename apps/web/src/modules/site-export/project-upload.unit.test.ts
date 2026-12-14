import { requestLimits, type SiteProjectStreamHeader, type SiteProjectStreamRecord } from '@taskcup/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { uploadProjectArchive } from './project-upload';

const id = '196da9aa-8bad-4d06-8e89-db38705cc711';
const path = '/projects/'+id+'/site-export';
const revision = '7'.repeat(64);
const header:SiteProjectStreamHeader = {
  format:'taskcup-project',version:2,mode:'project',source:{key:'SKLAD',name:'Поставка и отгрузка'},
  types:[],priorities:[],screens:[],fields:[],resolutions:[],workflow:{
    statuses:[{id,name:'К выполнению',category:'todo',color:'#f3f3f3'}],
    workflows:[{id,name:'Рабочий процесс',typeIds:[],initialStatusId:id,statusIds:[id],transitions:[]}],
  },
};

function archive(records:SiteProjectStreamRecord[],trailer:unknown = {end:true,records:records.length}) {
  return new Blob([[header,...records,trailer].map(value=>JSON.stringify(value)).join('\n')+'\n']);
}

afterEach(()=>vi.unstubAllGlobals());

it('buffers one byte-bounded batch at a time and resumes at the acknowledged offset',async()=>{
  const description = 'Накладная на передачу инструментов, запчастей и оборудования. '.repeat(2_000);
  const records:SiteProjectStreamRecord[] = [1,2,3,4,5].map(number=>({kind:'issue',data:{number,description}}));
  const file = archive(records);
  expect(file.size).toBeGreaterThan(requestLimits.jsonBytes);
  const offsets:number[] = [];
  let uploads = 0;
  let lostConnection = false;
  const responses = vi.fn<typeof fetch>().mockImplementation(async (_url,init)=>{
    if (init?.method==='POST') {
      uploads++;
      return Response.json({id,records:0},{status:201});
    }
    expect(init?.method).toBe('PUT');
    const body = init?.body as string;
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(requestLimits.jsonBytes);
    const batch = JSON.parse(body) as {offset:number;records:SiteProjectStreamRecord[]};
    expect(batch.records).toEqual(records.slice(batch.offset,batch.offset+batch.records.length));
    offsets.push(batch.offset);
    if (batch.offset>0 && !lostConnection) {
      lostConnection = true;
      throw Error('Connection closed');
    }
    return Response.json({id,records:batch.offset+batch.records.length});
  });
  vi.stubGlobal('fetch',responses);
  const save = vi.fn<(next:{id:string;records:number})=>void>();
  await expect(uploadProjectArchive(path,file,revision,undefined,save)).rejects.toMatchObject({code:'NETWORK'});
  const prior = save.mock.lastCall?.[0];
  expect(prior?.records).toBeGreaterThan(0);
  await expect(uploadProjectArchive(path,file,revision,prior,save)).resolves.toMatchObject({
    uploadPath:path+'/uploads/'+id,end:{end:true,records:records.length},
  });
  expect(uploads).toBe(1);
  expect(offsets.slice(0,3)).toEqual([0,prior?.records,prior?.records]);
});

it('rejects a stream whose trailer disagrees with its contents',async()=>{
  const responses = vi.fn().mockResolvedValue(Response.json({id,records:0},{status:201}));
  vi.stubGlobal('fetch',responses);
  const file = archive([{kind:'comment',data:{text:'Документы у диспетчера'}}],{end:true,records:2});
  await expect(uploadProjectArchive(path,file,revision,undefined,vi.fn())).rejects.toMatchObject({code:'SITE_EXPORT_INVALID_ARCHIVE'});
  expect(responses).toHaveBeenCalledTimes(1);
});

it.each(['SITE_PROJECT_EXPORT_CHANGED','SITE_PROJECT_EXPORT_INTERRUPTED'])(
  'reports %s from an incomplete export before opening an upload',async code=>{
    const responses = vi.fn().mockResolvedValue(Response.json({id,records:0},{status:201}));
    vi.stubGlobal('fetch',responses);
    const file = archive([{kind:'comment',data:{body:'Документы у диспетчера. '.repeat(400)}}],{
      error:{code,message:'Download a new archive.'},
    });
    await expect(uploadProjectArchive(path,file,revision,undefined,vi.fn())).rejects.toMatchObject({code});
    expect(responses).not.toHaveBeenCalled();
  },
);
