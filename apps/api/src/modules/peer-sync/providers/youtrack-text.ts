import type {SourceRenderContext,SourceText} from '../project-source';
import {markdownText,writtenText} from './source-markdown';

const external=/^(?:[a-z][a-z0-9+.-]*:|\/|#)/iu;

function fileName(target:string) {
  try {return decodeURIComponent(target);} catch {return target;}
}

// YouTrack Markdown embeds issue files by name and may append size attributes in braces.
export const youtrackText=(raw:string|null|undefined,context:Pick<SourceRenderContext,'attachments'|'projectKey'>):SourceText=>
  markdownText(raw,(target,picture,warnings)=>{
    if (!picture || external.test(target)) return target;
    const name=fileName(target);
    const local=context.attachments?.get(name);
    if (local) return '/api/issues/'+context.projectKey+'-1/attachments/'+local;
    warnings.add('unmapped-attachment');
    return {text:picture.alt.trim()||name};
  });

// Text written before the switch to Markdown keeps YouTrack Wiki markup, which has no reader here:
// it is kept as written rather than misread as Markdown.
export const youtrackWikiText=(raw:string|null|undefined):SourceText=>writtenText(raw??'');

export function youtrackMarkup(raw:string|null|undefined,usesMarkdown:boolean|null|undefined,context:Pick<SourceRenderContext,'attachments'|'projectKey'>) {
  return usesMarkdown===false?youtrackWikiText(raw):youtrackText(raw,context);
}
