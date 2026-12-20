import {SourceFailure,type ProjectSource,type SourceIssue,type SourceIssuePage} from './project-source';

type Issue=Extract<SourceIssue,{availability:'available'}>;
// What counting the comments, the time and the files of an issue takes.
export type PreviewedIssue=Pick<Issue,'id'|'key'|'comments'|'worklogs'|'attachments'|'previewItems'>;

// Lists of issues tell most for a request. The last requests go to the comments, time and files of a few issues.
const detailRequests=10;
// With fewer requests left a source shows a listed issue as it is instead of reading what the list leaves out.
const scarceRequests=25;

// Issues a source left out of a page of the preview.
export const previewLimit=(id:string)=>({id,reason:'preview-limit'});

// The preview of a source that limits requests reads a part of a large project and tells which: `issues` when the list of
// issues is cut, `details` when only their comments, time and files are.
export class PreviewSample {
  partial?:'issues'|'details';
  private readonly left?:()=>number;
  // Something has been read that is worth showing.
  started=false;
  private listed=false;
  private spared=false;
  private readonly postponed:PreviewedIssue[]=[];

  constructor(source:ProjectSource) {
    this.left=source.limitPreview?.();
  }

  async list(read:()=>Promise<SourceIssuePage>) {
    if (this.left && this.listed && this.left()<=detailRequests) return this.cut('issues');
    const page=await this.attempt(read,'issues');
    this.listed=true;
    this.started=true;
    const problems=page?.problems?.filter(problem=>problem.reason!=='preview-limit');
    if (problems?.length!==page?.problems?.length) this.cut('issues');
    return page && {...page,problems};
  }

  readonly spares=()=>{
    if (!this.left || this.left()>scarceRequests) return false;
    this.spared=true;
    return true;
  };

  // False: the caller counts the details of the issue at once.
  postpone({id,key,comments,worklogs,attachments,previewItems}:Issue) {
    if (this.left) this.postponed.push({id,key,comments,worklogs,attachments,previewItems});
    return this.left!==undefined;
  }

  async details(count:(issue:PreviewedIssue)=>Promise<void>) {
    for (const issue of this.postponed) {
      if (!await this.attempt(async()=>{
        await count(issue);
        return true;
      },'details')) return;
    }
    if (this.spared) this.cut('details');
  }

  // A source that refuses the very first request has shown nothing, and that is a failure.
  async attempt<T>(read:()=>Promise<T>,part:'issues'|'details') {
    try {return await read();}
    catch (error) {
      if (!this.left || !(error instanceof SourceFailure) || error.reason!=='retry' || !this.started && this.left()>0) throw error;
      return this.cut(part);
    }
  }

  private cut(part:'issues'|'details') {
    this.partial??=part;
    return undefined;
  }
}
