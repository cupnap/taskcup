import {DOMImplementation,DOMParser, type Element, type Node} from '@xmldom/xmldom';
import type {DocumentBatch} from '../parser-documents';
import {dateOnly,invalidProvider,present,reference,seconds,split,text,timestamp,url,values,type Row} from './fields';
import {bugLinks,redmineLinks} from './json';
import {providerAddress} from './file-json';
import {xmlRecords} from './xml-stream';

type XmlProvider = 'bugzilla'|'mantis'|'redmine'|'fogbugz';

function children(parent: Element | undefined, tag: string): Element[] {
  const result: Element[] = [];
  for (let node = parent?.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as Element).localName === tag) result.push(node as Element);
  }
  return result;
}

function child(parent: Element | undefined, tag: string) {
  return children(parent,tag)[0];
}

function plain(parent: Element | undefined) {
  if (!parent) return undefined;
  const parts: string[] = [];
  const work: Node[] = [parent];
  while (work.length) {
    const node = work.pop()!;
    if (node.nodeType === 3 || node.nodeType === 4) parts.push(node.nodeValue ?? '');
    for (let next = node.lastChild; next; next = next.previousSibling) work.push(next);
  }
  return text(parts.join(''));
}

function get(parent: Element | undefined, tag: string) {
  return plain(child(parent,tag));
}

function attr(node: Element | undefined, name: string) {
  return text(node?.getAttribute(name));
}

function publicComment(body: string | undefined, author?: string, createdAt?: string) {
  return body ? [present({body,author,createdAt})] : [];
}

function privateFlag(value: string | undefined) {
  return value === '1' || value?.toLowerCase() === 'true';
}

function bugzilla(root: Element) {
  const base = attr(root,'urlbase');
  return children(root,'bug').map(issue => {
    const notes = children(issue,'long_desc').filter(note => !privateFlag(attr(note,'isprivate')));
    const description = notes.find(note => get(note,'comment_count') === '0') ??
      (notes.some(note => get(note,'comment_count') !== undefined) ? undefined : notes[0]);
    const files = children(issue,'attachment').filter(file => !privateFlag(attr(file,'isprivate')));
    const links = bugLinks(children(issue,'dependson').map(plain),children(issue,'blocked').map(plain));
    const duplicate = reference(get(issue,'dup_id'));
    if (duplicate) links.push({target:duplicate,type:'duplicates'});
    const attachments = values(files,file => {
      const id = get(file as Element,'attachid');
      return id && base ? url('attachment.cgi?id='+encodeURIComponent(id),base) : undefined;
    });
    return present({
      sourceId:reference(get(issue,'bug_id')),title:get(issue,'short_desc'),description:get(description,'thetext'),
      status:get(issue,'bug_status'),priority:get(issue,'priority'),reporter:get(issue,'reporter'),assignee:get(issue,'assigned_to'),
      components:values([get(issue,'component')],text),versions:values([get(issue,'version')],text),
      dueDate:dateOnly(get(issue,'deadline')),originalEstimate:seconds(get(issue,'estimated_time'),'hours'),
      remainingEstimate:seconds(get(issue,'remaining_time'),'hours'),
      labels:[...new Set(children(issue,'keywords').flatMap(keyword => split(plain(keyword))))],links,attachments,
      comments:notes.filter(note => note !== description).flatMap(note =>
        publicComment(get(note,'thetext'),get(note,'who'),timestamp(get(note,'bug_when')))),
      worklogs:notes.flatMap(note => {
        const duration = seconds(get(note,'work_time'),'hours');
        const startedAt = timestamp(get(note,'bug_when'));
        return duration && startedAt ? [present({startedAt,seconds:duration,author:get(note,'who')})] : [];
      }),
    });
  });
}

function mantis(root: Element) {
  return children(root,'issue').map(issue => {
    const notes = children(child(issue,'bugnotes'),'bugnote').filter(note => {
      const view = child(note,'view_state');
      return attr(view,'id') !== '50' && plain(view)?.toLowerCase() !== 'private';
    });
    return present({
      sourceId:reference(get(issue,'id')),title:get(issue,'summary'),description:get(issue,'description'),
      status:get(issue,'status'),priority:get(issue,'priority'),reporter:get(issue,'reporter'),assignee:get(issue,'handler'),
      components:values([get(issue,'category')],text),versions:values([get(issue,'fixed_in_version') ?? get(issue,'version')],text),
      comments:notes.flatMap(note => publicComment(get(note,'note'),get(note,'reporter'),timestamp(get(note,'date_submitted'),'seconds'))),
      worklogs:notes.flatMap(note => {
        const duration = seconds(get(note,'time_tracking'),'minutes');
        const startedAt = timestamp(get(note,'date_submitted'),'seconds');
        return duration && startedAt ? [present({startedAt,seconds:duration,author:get(note,'reporter')})] : [];
      }),
    });
  });
}

function redmine(root: Element) {
  return (root.localName === 'issue' ? [root] : children(root,'issue')).map(issue => {
    const sourceId = reference(get(issue,'id'));
    const name = (tag: string) => attr(child(issue,tag),'name');
    const links = children(child(issue,'relations'),'relation').map(entry => ({
      issue_id:get(entry,'issue_id'),issue_to_id:get(entry,'issue_to_id'),relation_type:get(entry,'relation_type'),
    }));
    return present({
      sourceId,title:get(issue,'subject'),description:get(issue,'description'),type:name('tracker'),
      status:name('status'),priority:name('priority'),reporter:name('author'),assignee:name('assigned_to'),
      parent:reference(attr(child(issue,'parent'),'id')),dueDate:dateOnly(get(issue,'due_date')),
      originalEstimate:seconds(get(issue,'estimated_hours'),'hours'),versions:values([name('fixed_version')],text),
      components:values([name('category')],text),links:redmineLinks(sourceId,links),
      comments:children(child(issue,'journals'),'journal').filter(entry => !privateFlag(get(entry,'private_notes'))).flatMap(entry =>
        publicComment(get(entry,'notes'),attr(child(entry,'user'),'name'),timestamp(get(entry,'created_on'))),
      ),
      attachments:values(children(child(issue,'attachments'),'attachment'),entry => url(get(entry as Element,'content_url'))),
    });
  });
}

function fogbugz(root: Element) {
  return children(child(root,'cases'),'case').map(issue => present({
    sourceId:reference(attr(issue,'ixBug') ?? get(issue,'ixBug')),title:get(issue,'sTitle'),status:get(issue,'sStatus'),
    assignee:get(issue,'sPersonAssignedTo'),reporter:get(issue,'sPersonOpenedBy'),priority:get(issue,'sPriority'),
    parent:get(issue,'ixBugParent') === '0' ? undefined : reference(get(issue,'ixBugParent')),dueDate:dateOnly(get(issue,'dtDue')),
    labels:children(child(issue,'tags'),'tag').flatMap(tag => plain(tag) ?? []),components:values([get(issue,'sArea')],text),
    comments:children(child(issue,'events'),'event').flatMap(entry => publicComment(get(entry,'s'),get(entry,'sPerson'),timestamp(get(entry,'dt')))),
  }));
}

const converters: Record<XmlProvider, {roots: string[]; convert: (root: Element) => Row[]}> = {
  bugzilla:{roots:['bugzilla'],convert:bugzilla},
  mantis:{roots:['mantis'],convert:mantis},
  redmine:{roots:['issues','issue'],convert:redmine},
  fogbugz:{roots:['response'],convert:fogbugz},
};

export function convertXml(format: XmlProvider, input: string) {
  const xml = format === 'bugzilla' ? withoutBugzillaDtd(input) : input;
  // Ignore literals in CDATA and comments during the declaration check.
  const declarations = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/gu,'');
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(declarations)) throw invalidProvider();
  let document: ReturnType<DOMParser['parseFromString']>;
  try {
    document = new DOMParser({onError:() => { throw invalidProvider(); }}).parseFromString(xml,'application/xml');
  } catch {
    throw invalidProvider();
  }
  const root = document.documentElement;
  const {roots,convert} = converters[format];
  if (!root?.localName || !roots.includes(root.localName) || (format === 'fogbugz' && !child(root,'cases'))) throw invalidProvider();
  return convert(root);
}

export async function* streamProviderXml(format:XmlProvider,source:AsyncIterable<string>):AsyncGenerator<DocumentBatch> {
  const {roots,convert} = converters[format];
  let root = '';
  let base:string|undefined;
  let hasCases = false;
  const records = xmlRecords(source,(path,tag) => {
    if (path.length===1) {
      root = path[0]!;
      if (!roots.includes(root)) throw invalidProvider();
      base = tag.attributes.urlbase;
    }
    const leaf = path.at(-1);
    if (format==='fogbugz') {
      if (path.length===2 && leaf==='cases') hasCases = true;
      return path.length===3 && path[1]==='cases' && leaf==='case';
    }
    if (format==='redmine' && root==='issue') return path.length===1;
    return path.length===2 && leaf===(format==='bugzilla' ? 'bug' : 'issue');
  },format==='bugzilla' ? declaration => {
    if (withoutBugzillaDtd('<!DOCTYPE '+declaration.trim()+'>') !== '') throw invalidProvider();
  } : undefined);
  let issues:Row[] = [];
  let bytes = 0;
  for await (const issue of records) {
    const wrapper = new DOMImplementation().createDocument(null,root,null).documentElement!;
    if (base) wrapper.setAttribute('urlbase',base);
    let rows:Row[];
    if (format==='redmine' && root==='issue') rows = convert(issue);
    else {
      if (format==='fogbugz') wrapper.appendChild(wrapper.ownerDocument!.createElement('cases')).appendChild(issue);
      else wrapper.appendChild(issue);
      rows = convert(wrapper);
    }
    for (const row of rows) {
      const size = JSON.stringify(row).length;
      if (issues.length>=512 || bytes+size>512*1024) { yield {issues}; issues = []; bytes = 0; }
      issues.push(row);
      bytes += size;
    }
  }
  if (!root || format==='fogbugz' && !hasCases) throw invalidProvider();
  const sourceNamespace = providerAddress(base);
  if (sourceNamespace) yield {sourceNamespace};
  if (issues.length) yield {issues};
}

function withoutBugzillaDtd(input: string) {
  // Bugzilla can embed the same ELEMENT and ATTLIST declarations it serves
  // separately. Remove either representation before parsing the export.
  const dtd = /^(\s*(?:<\?xml\s[^?]*\?>\s*)?)<!DOCTYPE\s+bugzilla\s+(?:SYSTEM\s+(?:"[^"<>\[\]]*"|'[^'<>\[\]]*')|\[([^\[\]]*)\])\s*>/u;
  return input.replace(dtd,(_match:string,prefix:string,subset?:string) => {
    if (subset?.replace(/<!\s*(?:ELEMENT|ATTLIST)\s+[^<>]*>/gu,'').trim()) throw invalidProvider();
    return prefix;
  });
}
