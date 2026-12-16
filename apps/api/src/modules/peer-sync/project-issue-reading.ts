import {SourceFailure,type ProjectSource,type SourceProject,type SourceIssueIdentity,type SourceRenderContext} from './project-source';

// Only the issue endpoint can confirm that an entire issue has become unavailable.
// A broken response for one identified issue is reported by its queue consumer.
export async function readQueuedIssue(source:ProjectSource,project:SourceProject,requested:SourceIssueIdentity,context:SourceRenderContext) {
  try {
    const issue=await source.readIssue?.(project,requested,context);
    return issue?.id===requested.id?issue:undefined;
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    if (error.reason==='unavailable') return {...requested,availability:'unavailable' as const};
    if (error.reason==='invalid-response' || error.reason==='retry' && error.retryAfterMs===undefined) return undefined;
    throw error;
  }
}
