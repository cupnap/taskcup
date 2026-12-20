import type {SourceIssue} from '../project-source';
import {cleanLine,fitLine} from '../source-line';

type Labels=Pick<Extract<SourceIssue,{availability:'available'}>,'labels'|'lostLabels'>;

// The limits of a Taskcup issue. An issue that exceeds them is refused whole.
const maxLabels=30,maxLength=64;

// The only place where a provider may shorten labels: whatever does not fit is named in the transfer report.
export function sourceLabels(names:readonly (string|null|undefined)[]):Labels {
  const full=[...new Set(names.map(name=>cleanLine(name??'')).filter(Boolean))];
  const stored=[...new Set(full.map(name=>fitLine(name,maxLength)))].slice(0,maxLabels);
  const kept=new Set(stored);
  const lostLabels=full.filter(name=>!kept.has(name));
  return {labels:stored,...lostLabels.length&&{lostLabels}};
}
