import assert from 'node:assert/strict';
import {test} from 'node:test';
import {projectKeyExpression} from '@taskcup/shared';
import {asanaProjectKey} from '../src/modules/peer-sync/providers/asana-project';
import {azureProjectKey} from '../src/modules/peer-sync/providers/azure-devops-projects';
import {clickUpProjectKey} from '../src/modules/peer-sync/providers/clickup-spaces';
import {githubProjectKey} from '../src/modules/peer-sync/providers/github-project';
import {gitlabProjectKey} from '../src/modules/peer-sync/providers/gitlab-project-scope';
import {mondayBoardKey} from '../src/modules/peer-sync/providers/monday-keys';
import {redmineProjectKey} from '../src/modules/peer-sync/providers/redmine-http';
import {trelloBoardKeys} from '../src/modules/peer-sync/providers/trello-project-boards';

const defaultPolicy=new RegExp('^(?:'+projectKeyExpression({projectKeyFormat:'letters-and-digits',projectKeyMaxLength:10})+')$','u');
const maxLength=10;
const names=['Warehouse Ops','warehouse-ops','inventory_management_2025','1c-sync','_legacy','a','Склад','Q3 → релиз','verylongprojectidentifier'];

function accepted(provider:string,keys:string[]) {
  for (const key of keys) assert.ok(defaultPolicy.test(key) && key.length<=maxLength,provider+' suggests '+key+', which the default site key format rejects');
}

test('A suggested project key passes the default site key format for every provider that derives one',()=>{
  accepted('Asana',names.map(name=>asanaProjectKey(name,'1204567890123456')));
  accepted('Azure DevOps',names.map(name=>azureProjectKey({id:'6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c',name})));
  accepted('Azure DevOps',names.map(name=>azureProjectKey({id:'6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c',name:'Fabrikam',abbreviation:name})));
  accepted('GitHub',names.map(githubProjectKey));
  accepted('monday.com',names.map(name=>mondayBoardKey(name,'1234567890')));
  accepted('Redmine',names.map((name,index)=>redmineProjectKey(name,String(index+1))));
});

// https://developer.clickup.com/reference/getspaces: current space ids have eleven digits; "CU" and the whole id exceed ten characters.
test('ClickUp suggests a project key in the default site key format',()=>{
  accepted('ClickUp',names.map(name=>clickUpProjectKey(name,'90151234567')));
});

// https://docs.gitlab.com/api/projects/: a path may hold dots, dashes and underscores and run to 255 characters.
test('GitLab suggests a project key in the default site key format',()=>{
  accepted('GitLab',[...names,'warehouse/ops','acme-corp/inventory-management','stock-control.v2','x','___'].map(gitlabProjectKey));
});

// Trello boards have no key: it comes from the board name, and boards with the same name are told apart by their short links.
test('Trello suggests board keys in the default site key format, distinct for boards with the same name',()=>{
  const boards=[...names,'Warehouse Ops','Склад'].map((name,index)=>({name,shortLink:'Wl8pLa'+String(index).padStart(2,'0')}));
  const keys=trelloBoardKeys(boards);
  accepted('Trello',keys);
  assert.equal(new Set(keys.filter((_,index)=>['Warehouse Ops','Склад'].includes(boards[index]!.name))).size,4,'boards sharing a name get distinct keys');
});
