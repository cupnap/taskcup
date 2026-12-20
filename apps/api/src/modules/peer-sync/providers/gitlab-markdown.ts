import {checkDocument,clipCharacters,documentLimits,documentToText,parseMarkup,plainTextDocument,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

export type UploadReference={secret:string;filename:string};
export type MarkdownContext={projectId:string;baseUrl:string;webUrl:string;issueKey:string;files?:ReadonlyMap<string,string>};

const forbiddenText=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/gu;
// https://docs.gitlab.com/api/project_markdown_uploads/ links files as /uploads/<secret>/<filename>
// relative to the project; newer instances also write /-/project/<id>/uploads/.
const uploadLink=/(?<=^|[\s(<"'=\[])((?:https?:\/\/[^\s()<>"'\[\]]*?)?(?:\/-\/project\/\d{1,19})?)\/uploads\/([0-9a-f]{10,64})\/([^\s()<>"'\[\]?#]{1,512})/giu;
type UploadScope=Pick<MarkdownContext,'projectId'|'baseUrl'|'webUrl'>;

function ownUpload(prefix:string,scope:UploadScope) {
  const project='/-/project/'+scope.projectId;
  return prefix==='' || prefix===project || prefix===scope.webUrl || prefix===scope.baseUrl+project;
}

const uploadAddress=({webUrl}:Pick<UploadScope,'webUrl'>,secret:string,file:string)=>webUrl+'/uploads/'+secret.toLowerCase()+'/'+file;

function decoded(value:string) {
  try {return decodeURIComponent(value);} catch {return value;}
}

export function uploadReferences(markdown:string|null,scope:UploadScope):UploadReference[] {
  const found=new Map<string,UploadReference>();
  for (const [,prefix,secret,file] of (markdown??'').matchAll(uploadLink)) {
    const filename=decoded(file!),key=secret!.toLowerCase();
    if (ownUpload(prefix!,scope) && !found.has(key) && filename && !/[/\\\0]/u.test(filename)) found.set(key,{secret:key,filename});
  }
  return [...found.values()];
}

// The full address of a link of the text; a file of the project has several short ones.
export const gitlabAddress=(scope:UploadScope)=>(href:string)=>new URL(href.replace(uploadLink,(whole:string,prefix:string,secret:string,file:string)=>
  ownUpload(prefix,scope)?uploadAddress(scope,secret,file):whole),scope.webUrl+'/').href;

export function uploadPath(projectId:string,file:UploadReference) {
  return '/projects/'+projectId+'/uploads/'+file.secret+'/'+encodeURIComponent(file.filename);
}

export function convertMarkdown(markdown:string|null,context:MarkdownContext):SourceText {
  if (!markdown) return {text:'',document:plainTextDocument(''),warnings:[]};
  const warnings=new Set<string>(),names=new Map<string,string>();
  const source=markdown.replace(forbiddenText,'�').replace(uploadLink,(whole:string,prefix:string,secret:string,file:string)=>{
    if (!ownUpload(prefix,context)) return whole;
    const local=context.files?.get(secret.toLowerCase());
    if (local) {
      names.set(local,decoded(file));
      return '/api/issues/'+context.issueKey+'/attachments/'+local;
    }
    warnings.add('unmapped-attachment');
    return uploadAddress(context,secret,file);
  });
  const checked=parseMarkup(source,'markdown');
  const render={media:(id:string)=>({name:names.get(id)??''})};
  if (checked.ok) return {text:documentToText(checked.document,render),document:checked.document,warnings:[...warnings]};
  warnings.add('document-limit');
  const text=clipCharacters(source,documentLimits.maxText);
  const plain=plainTextDocument(text);
  const fallback:RichDocument=checkDocument(plain).ok?plain:{type:'doc',version:1,content:[{type:'codeBlock',content:[{type:'text',text}]}]};
  return {text,document:fallback,warnings:[...warnings]};
}
