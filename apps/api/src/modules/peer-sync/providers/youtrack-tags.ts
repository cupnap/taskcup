import {z} from 'zod';
import {entityId} from './youtrack-http';

const owner=z.object({id:entityId}).nullish();
const audience=z.object({permittedGroups:z.array(z.object({allUsersGroup:z.boolean().nullish(),project:owner,teamForProject:owner})).nullish()});
export const tagShape=z.object({name:z.string().trim().min(1),readSharingSettings:audience.nullish().catch(null)});
// A team names its project as "project" since YouTrack 2026.1 and as "teamForProject" before.
export const tagFields='name,readSharingSettings(permittedGroups(id,allUsersGroup,project(id),teamForProject(id)))';

// A tag belongs to its owner: https://www.jetbrains.com/help/youtrack/devportal/api-entity-Tag.html. Everyone who sees a Taskcup
// issue sees its labels, so only a tag shared with all users or with the team of the project becomes one.
export const openTag=({readSharingSettings}:z.infer<typeof tagShape>,projectId:string)=>
  Boolean(readSharingSettings?.permittedGroups?.some(group=>group.allUsersGroup || group.project?.id===projectId || group.teamForProject?.id===projectId));
