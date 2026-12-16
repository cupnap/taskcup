import {issue,person,project,taskType} from './project-source-jira';

const schema='com.atlassian.jira.plugin.system.customfieldtypes:';
export const sprint={id:37,name:'Dock inventory',state:'future',originBoardId:8};
const field=(id:string,name:string,custom:string,type='string')=>({id,name,custom:true,schema:{type,custom},scope:{type:'PROJECT',project:{id:project.id}}});
const definitions=[field('customfield_10012','Dispatch bay',schema+'textfield'),field('customfield_10013','Vendor reference',schema+'textfield'),
  field('customfield_10014','Ordre','com.pyxis.greenhopper.jira:gh-lexo-rank'),field('customfield_10015','Iteración','com.pyxis.greenhopper.jira:gh-sprint','array')];
export const environmentValues={fixVersions:[{id:'45',name:'Winter shipment'}],versions:[],components:[{id:'39',name:'Loading dock'}],
  customfield_10012:'Dock C',customfield_10013:null,customfield_10014:'0|i00000:',customfield_10015:[sprint]};
export function environmentResponse(path:string,fields:object) {
  const page=(values:unknown[])=>({values,isLast:true,startAt:0,maxResults:50,total:values.length});
  switch (path) {
    case '/rest/api/3/issuetype/project':return [taskType];
    case '/rest/api/3/project/10000/statuses':return [{...issue.fields.issuetype,subtask:false,statuses:[{...issue.fields.status,statusCategory:{key:'new'}}]}];
    case '/rest/api/3/project/10000/version':return page([{id:'45',name:'Winter shipment',released:true,archived:false,releaseDate:'2025-01-21'}]);
    case '/rest/api/3/project/10000/component':return page([{id:'39',name:'Loading dock'}]);
    case '/rest/api/3/field/search':return page(definitions);
    case '/rest/agile/1.0/board':return page([{id:8,type:'scrum',name:'Delivery'}]);
    case '/rest/agile/1.0/board/8/sprint':return page([sprint]);
    case '/rest/api/3/issue/bulkfetch':return {issues:[{...issue,fields}],issueErrors:[]};
    case '/rest/api/3/changelog/bulkfetch':return {issueChangeLogs:[{issueId:issue.id,changeHistories:[{
      id:'10082',created:Date.parse('2025-01-18T10:15:00Z'),author:person,
      items:[{fieldId:'summary',fieldtype:'jira',field:'summary',from:null,to:null,fromString:'Check manifest',toString:'Count winter stock'}],
    }]}]};
  }
}
