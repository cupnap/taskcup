import {pull, push} from './github-payloads';

// Keep the signed delivery actor separate from the author recorded in Git.
const author = {name:'Example Contributor', email:'contributor@example.test', username:'example_contributor'};
const repository = {
  id:Number.MAX_SAFE_INTEGER,
  name:'Dispatch Demo',
  full_name:'example_workspace/dispatch-demo',
  html_url:'https://forge.example.test/example_workspace/dispatch-demo',
};
export const pushWithSeparateAuthor = {
  ...push,
  ref:'refs/heads/master',
  repository,
  pusher:{name:'example_sender', email:'sender@example.test'},
  sender:{id:Number.MAX_SAFE_INTEGER - 1, login:'example_sender', type:'User'},
  commits:[{
    id:'c'.repeat(40),
    timestamp:'2026-01-03T08:20:00Z',
    message:'Check delivery windows',
    url:repository.html_url+'/commit/'+'c'.repeat(40),
    author,
  }],
};

const request = {
  ...pull,
  id:Number.MAX_SAFE_INTEGER - 2,
  number:2,
  repository,
  html_url:repository.html_url+'/pull/2',
  title:'Validate delivery dates',
  body:'Keep pickup and delivery dates in order.',
  head:{ref:'delivery-dates'},
  user:{login:author.username},
  requested_reviewers:[],
  requested_teams:[],
  updated_at:'2026-01-03T08:30:00Z',
  merged:false,
};
export const openedRequest = {action:'opened', number:request.number, repository, pull_request:request};
export const closedRequest = {
  ...openedRequest,
  action:'closed',
  pull_request:{...request, state:'closed', requested_reviewers:[{login:'example_reviewer'}],
    updated_at:'2026-01-03T08:40:00Z'},
};
