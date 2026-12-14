export const gitlabPushDocs = 'https://docs.gitlab.com/user/project/integrations/webhook_events/#push-events';
export const gitlabTagDocs = 'https://docs.gitlab.com/user/project/integrations/webhook_events/#tag-events';
export const gitlabMergeRequestDocs = 'https://docs.gitlab.com/user/project/integrations/webhook_events/#merge-request-events';
export const gitlabRestDocs = 'https://docs.gitlab.com/api/rest/#pagination';
export const gitlabUsersDocs = 'https://docs.gitlab.com/api/users/#retrieve-a-single-user';

export const gitlabPush = {
  object_kind:'push',
  event_name:'push',
  before:'1111111111111111111111111111111111111111',
  after:'2222222222222222222222222222222222222222',
  ref:'refs/heads/master',
  ref_protected:true,
  checkout_sha:'2222222222222222222222222222222222222222',
  message:'Hello World',
  user_id:4,
  user_name:'Example Maintainer',
  user_username:'example-maintainer',
  user_email:'maintainer@example.test',
  project_id:15,
  project:{
    id:15,
    name:'Inventory demo',
    description:'',
    web_url:'http://example.com/example-group/inventory-demo',
    avatar_url:null,
    git_ssh_url:'git@example.com:example-group/inventory-demo.git',
    git_http_url:'http://example.com/example-group/inventory-demo.git',
    namespace:'Example Group',
    visibility_level:0,
    path_with_namespace:'example-group/inventory-demo',
    default_branch:'master',
    ci_config_path:null,
  },
  commits:[
    {
      id:'3333333333333333333333333333333333333333',
      message:'Add a sample inventory label.\n\nSee https://inventory.example.test/labels for details.',
      title:'Add a sample inventory label.',
      timestamp:'2011-12-12T14:27:31+02:00',
      url:'http://example.com/example-group/inventory-demo/commit/3333333333333333333333333333333333333333',
      author:{name:'Example Author',email:'author@example.test'},
      added:['CHANGELOG'],
      modified:['app/controller/application.rb'],
      removed:[],
    },
    {
      id:'2222222222222222222222222222222222222222',
      message:'fixed readme',
      title:'fixed readme',
      timestamp:'2012-01-03T23:36:29+02:00',
      url:'http://example.com/example-group/inventory-demo/commit/2222222222222222222222222222222222222222',
      author:{name:'Example Contributor',email:'contributor@workstation.example.test.(none)'},
      added:['CHANGELOG'],
      modified:['app/controller/application.rb'],
      removed:[],
    },
  ],
  total_commits_count:4,
};

const nullSha = '0'.repeat(40);
export const gitlabCreatedBranch = {
  ...gitlabPush,ref:'refs/heads/FLY-123-validation/fix',before:nullSha,commits:[],total_commits_count:0,
};
export const gitlabDeletedBranch = {
  ...gitlabCreatedBranch,before:gitlabCreatedBranch.after,after:nullSha,checkout_sha:null,
};
export const gitlabTag = {
  ...gitlabPush,
  object_kind:'tag_push', event_name:'tag_push', before:nullSha,
  after:'4444444444444444444444444444444444444444',
  checkout_sha:'4444444444444444444444444444444444444444',
  ref:'refs/tags/v1.0.0',message:'Tag message',user_id:1,project_id:1,
  project:{...gitlabPush.project,id:1,name:'Example',path_with_namespace:'example-maintainer/example',
    web_url:'http://example.com/example-maintainer/example'},
  commits:[],total_commits_count:0,
};

const flightProject = {
  id:2,
  name:'Flight Management',
  description:'Flight management application for tracking aircraft status.',
  web_url:'http://gitlab.example.com/example-group/flight-management',
  path_with_namespace:'example-group/flight-management',
  avatar_url:null,
  visibility_level:0,
  default_branch:'main',
};
const requestAuthor = {id:1,name:'Example Request Author',username:'example-request-author',email:'request-author@example.test'};
const reviewer = {id:25,name:'Reviewer',username:'reviewer',email:'reviewer@example.com',state:'unreviewed'};
export const gitlabOpened = {
  object_kind:'merge_request',
  event_type:'merge_request',
  user:requestAuthor,
  project:flightProject,
  object_attributes:{
    author_id:1,
    description:'This merge request adds input validation to the booking form.',
    draft:false,
    head_pipeline_id:null,
    id:93,
    iid:16,
    merge_commit_sha:null,
    merged_at:null,
    source_branch:'feature/booking-validation',
    source_project_id:2,
    state:'opened',
    state_id:1,
    target_branch:'main',
    target_project_id:2,
    title:'Add input validation to booking form',
    updated_at:'2026-01-16T05:56:25.000Z',
    url:'http://gitlab.example.com/example-group/flight-management/-/merge_requests/16',
    action:'open',
    actioned_at:'2026-01-16T05:56:26.000Z',
  },
  reviewers:[reviewer],
};

export const gitlabMerged = {
  ...gitlabOpened,user:reviewer,
  object_attributes:{
    ...gitlabOpened.object_attributes,state:'merged',state_id:3,action:'merge',
    merge_commit_sha:'5555555555555555555555555555555555555555',
    merged_at:'2026-01-16T08:56:25.000+03:00',
    updated_at:'2026-01-16T08:56:25.000+03:00',
  },
};
export const gitlabClosed = {
  ...gitlabOpened,user:reviewer,
  object_attributes:{
    ...gitlabOpened.object_attributes,state:'closed',state_id:2,action:'close',
    description:null,source_branch:null,updated_at:'2026-01-17 12:44:50 UTC',
  },
};

export const gitlabApiBranch = {
  name:'main',
  merged:false,
  protected:true,
  default:true,
  developers_can_push:false,
  developers_can_merge:false,
  can_push:true,
  web_url:'https://gitlab.example.com/my-group/my-project/-/tree/main',
  commit:{
    id:'6666666666666666666666666666666666666666',
    authored_date:'2024-06-27T05:51:39-07:00',
    committed_date:'2024-06-28T03:44:20-07:00',
    web_url:'https://gitlab.example.com/my-group/my-project/-/commit/6666666666666666666666666666666666666666',
  },
};
export const gitlabApiRequest = {
  id:93,iid:16,project_id:2,target_project_id:2,title:gitlabOpened.object_attributes.title,
  description:null,source_branch:'feature/booking-validation',state:'merged',draft:false,
  updated_at:'2026-01-16T08:56:25.000+03:00',
  web_url:'http://gitlab.example.com/example-group/flight-management/-/merge_requests/16',
  author:requestAuthor,reviewers:[reviewer],merged_at:'2026-01-16T08:56:25.000+03:00',
};
export const gitlabApiProjects = [
  gitlabPush.project,
  flightProject,
];
