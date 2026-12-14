import {componentCreateSchema, createVersionSchema, type ImportJobOptions, type ImportPreview, type ImportProblem} from '@taskcup/shared';
import {parse} from '../../core/errors';
import {entries, person, project, roleGrant, rowObject, storedFields, systemDocument, type ImportItem} from './preview-schemas';

type State = {
  sectionOffset?:number; rowOffset?:number; report:ImportPreview; job?:ImportJobOptions; people:Set<string>;
  filePeople:Set<string>; fileProjects:Set<string>; items:ImportItem[]; problem:(entry:ImportProblem)=>void;
};

// Users, projects with their catalogues and members, and links of a system import file; issues nested in projects
// keep the order of the sections in the file.
export function systemSections(document:unknown,decoded:unknown,state:State) {
  const file = parse(systemDocument,document);
  const projects = entries(file.projects,state.sectionOffset);
  const users = entries(file.users,state.sectionOffset);
  const links = entries(file.links,state.sectionOffset);
  Object.assign(state.report.entities,{projects:projects.length,users:users.length,links:links.length});
  for (const {row,value} of users) {
    const parsed = person.safeParse(value);
    if (!parsed.success) state.problem({row,section:'users',code:'INVALID_FIELD'});
    else {
      if (!state.job || state.job.createUsers || state.people.has(parsed.data.email)) state.filePeople.add(parsed.data.email);
      else state.problem({row,section:'users',code:'NOT_ALLOWED'});
      if (state.job?.createUsers) state.items.push({row,kind:'user',person:parsed.data});
    }
  }
  const nestedIssues:unknown[] = [];
  for (const {row,value} of projects) {
    const parsed = project.safeParse(value);
    if (!parsed.success) {
      state.problem({row,section:'projects',code:'INVALID_FIELD'});
      const source = rowObject.safeParse(value);
      if (source.success && Array.isArray(source.data.issues)) for (const issue of source.data.issues) {
        const object = rowObject.safeParse(issue);
        nestedIssues.push(object.success ? {...object.data,projectKey:undefined} : issue);
      }
      continue;
    }
    const {key,components,versions,members,issues: projectIssues,...details} = parsed.data;
    state.fileProjects.add(key);
    if (state.job) state.items.push({row,kind:'project',project:{key,...details,
      components:components?.filter(item => componentCreateSchema.safeParse(item).success && storedFields(item)),
      versions:versions?.filter(item => createVersionSchema.safeParse(item).success && storedFields(item)),
    }});
    for (const entry of members ?? []) {
      const grant = roleGrant.safeParse(entry);
      if (!grant.success) state.problem({row,section:'projects',code:'INVALID_FIELD'});
      else if (!state.job?.grantProjectRoles) state.problem({row,section:'projects',code:'NOT_ALLOWED'});
      else if (!state.people.has(grant.data.user.toLowerCase()) && !state.filePeople.has(grant.data.user.toLowerCase()))
        state.problem({row,section:'projects',code:'UNKNOWN_REFERENCE'});
      else state.items.push({row,kind:'role',projectKey:key,grant:grant.data});
    }
    for (const [field,items,schema] of [['components',components,componentCreateSchema],['versions',versions,createVersionSchema]] as const) {
      state.report.entities[field] += items?.length ?? 0;
      if (items?.some(item => !schema.safeParse(item).success || !storedFields(item))) state.problem({row,section:'projects',field,code:'INVALID_FIELD'});
    }
    for (const issue of projectIssues ?? []) {
      const object = rowObject.safeParse(issue);
      nestedIssues.push(object.success ? {...object.data,projectKey:key} : issue);
    }
  }
  const sections = Object.keys(decoded as object);
  const issuesAt = sections.findIndex(key => key === 'issues' || key === 'workItems' || key === 'work items');
  const projectFirst = issuesAt >= 0 && sections.indexOf('projects') >= 0 && sections.indexOf('projects') < issuesAt;
  const issues = entries(projectFirst ? [...nestedIssues,...file.issues ?? []] : [...file.issues ?? [],...nestedIssues],state.rowOffset);
  return {issues,links};
}
