export const eventDocs = 'https://support.atlassian.com/bitbucket-cloud/docs/event-payloads/';
export const apiDocs = 'https://developer.atlassian.com/cloud/bitbucket/rest/intro/#pagination';
export const webhookDocs = 'https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/#validating-webhook-deliveries';

export const author = {
  type:'user', display_name:'Inez Duarte', nickname:'inez-duarte',
  uuid:'{00000000-0000-4000-8000-000000000001}',
  account_id:'000000:00000000-0000-4000-8000-000000000002',
};
const reviewer = {
  type:'user', display_name:'Ева Савина', nickname:'eva-savina',
  uuid:'{00000000-0000-4000-8000-000000000003}',
};
export const repository = {
  type:'repository', full_name:'yard-logistics/dispatch-board', name:'Dispatch board',
  uuid:'{00000000-0000-4000-8000-000000000004}',
  is_private:true, description:null, owner:author,
  links:{
    self:{href:'https://api.bitbucket.org/2.0/repositories/yard-logistics/dispatch-board'},
    html:{href:'https://bitbucket.org/yard-logistics/dispatch-board'},
  },
};
const hash = '1a237b65f09582bb6f08dd5f9335c0122365e388';
export const commit = {
  type:'commit', hash,
  author:{raw:'Inez Duarte <author@example.test>',user:author,type:'author'},
  message:'SHIP-1 #comment Табло показывает очередь погрузки\n',
  date:'2024-06-05T05:34:18+00:00',
  parents:[{type:'commit',hash:'9feb701f0064c17e1c959b1e6e9d8b38173a1282'}],
  links:{html:{href:`https://bitbucket.org/yard-logistics/dispatch-board/commits/${hash}`}},
};
export const ref = {
  type:'branch', name:'feature/SHIP-1',
  target:commit,
  links:{html:{href:'https://bitbucket.org/yard-logistics/dispatch-board/branch/feature/SHIP-1'}},
};
const change = {
  new:ref, old:ref, created:false, closed:false, forced:false, truncated:false,
  links:{commits:{href:'https://api.bitbucket.org/2.0/repositories/yard-logistics/dispatch-board/commits/main'}},
  commits:[commit],
};
export const push = {actor:author,repository,push:{changes:[change]}};
export const branchCreated = {...push,push:{changes:[{...change,old:null,created:true}]}};
export const branchDeleted = {...push,push:{changes:[{...change,new:null,closed:true,commits:[]}]}};
export const tagCreated = {...push,push:{changes:[{...change,new:{...ref,type:'tag',name:'v1.0.1'},old:null,created:true}]}};

export const pullRequest = {
  type:'pullrequest', id:37, title:'SHIP-1 Highlight the next truck', description:null,
  state:'OPEN', draft:false, author, reviewers:[reviewer],
  source:{branch:{name:ref.name},commit:{hash},repository},
  destination:{branch:{name:'main'},repository},
  links:{html:{href:'https://bitbucket.org/yard-logistics/dispatch-board/pull-requests/37'}},
  merge_commit:null, closed_by:null,
  created_on:'2024-06-06T14:16:25.198513+00:00',
  updated_on:'2024-06-07T06:28:10.843791+00:00',
};
export const pullOpened = {actor:author,repository,pullrequest:pullRequest};
export const pullMerged = {...pullOpened,pullrequest:{...pullRequest,state:'MERGED',merge_commit:{hash},closed_by:author}};
export const pullDeclined = {...pullOpened,pullrequest:{...pullRequest,state:'DECLINED',closed_by:reviewer}};
