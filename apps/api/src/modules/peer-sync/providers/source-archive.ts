import type {SourceStatus} from '../project-environment';

// An archived record leaves the flow of its board. The person importing chooses its Taskcup status: a Taskcup archive
// would freeze the issue and stop its synchronization.
export const archivedStatus:SourceStatus={id:'archived',name:'Archived',category:'done'};
