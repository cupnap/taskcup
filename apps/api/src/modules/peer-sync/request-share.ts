import {SourceFailure} from './project-source';

// Counts the requests of one connection to a source. A source with a limit on requests refuses everything over it, and the
// start of a transfer has to fit in the same minute as the preview before it, so a preview gets a share of the limit.
export class RequestShare {
  private left=Infinity;

  limit(requests:number) {
    this.left=requests;
    return ()=>this.left;
  }

  take() {
    if (this.left<=0) throw new SourceFailure('retry');
    this.left--;
  }
}
