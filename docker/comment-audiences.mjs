import {commentReadExceptions,commentReferenceExceptions} from './comment-audience-exceptions.mjs';
import {commentReads} from './comment-audience-sql.mjs';

const visibilityCall = /\b([a-z_][a-z0-9_]*_visible|comment_subjects|comment_restrictions)"?\s*\(/gi;
const audienceHelper = '/apps/api/src/core/comment-audience.ts';
const audienceCall = /\$\{\s*commentAudienceSql\(\s*['"]([a-z_][\w]*)['"]\s*,/gi;
const publicWhere = /\b(?:where|and|on)\s+(?:(?:"(\w+)"|(\w+))\s*\.\s*)?"?visibility_kind"?\s*=\s*'public'(?!\s+or\b)/gi;
const clean = value => value.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g,' ');
const normalized = value => value.trim().replace(/\s+/g,' ').toLowerCase();

function isAudienced(source, sql, end, alias) {
  const guarded = [...source.matchAll(audienceCall)].some(([,name])=>name.toLowerCase()===alias);
  if (guarded) return true;
  return [...sql.slice(end).matchAll(publicWhere)].some(([,quoted,bare])=>!(quoted??bare) || (quoted??bare).toLowerCase()===alias);
}

export const commentAudiences = {
  meta:{type:'problem',schema:[],messages:{
    row:'Filter comment rows by project audience keys from core/comment-audience. Do not call visibility functions per row.',
    read:'Filter {{table}} by comment audience. Use commentAudienceSql or a public-only predicate, or document indirect authorization.',
  }},
  create(context) {
    const [,file] = context.filename.replaceAll('\\','/').split('/apps/api/src/');
    const exceptions = commentReadExceptions.filter(([path])=>path===file).sort((a,b)=>b[1].length-a[1].length);
    const used = new Set();
    function exempt(fragment) {
      const start=normalized(fragment);
      const entry=exceptions.find(item=>!used.has(item) && (item[1].includes(' ') ? start.startsWith(item[1]) : start===item[1]));
      if (entry) used.add(entry);
      return !!entry;
    }
    function inspectCommentRead(node, value) {
      const sql=clean(value);
      const source=context.sourceCode.getText(node);
      for (const {table,alias,start,end,fragment} of commentReads(sql)) {
        if (table==='issue_comments' && normalized(sql)===table && Object.hasOwn(commentReferenceExceptions,file)) continue;
        if ((!fragment && isAudienced(source,sql,end,alias)) || exempt(sql.slice(start))) continue;
        context.report({node,messageId:'read',data:{table}});
        return;
      }
    }

    function inspect(node,value) {
      if (typeof value !== 'string') return;
      for (const [,name] of value.matchAll(visibilityCall)) {
        const fn = name.toLowerCase();
        // Existing custom field visibility checks implement a distinct schema contract.
        if (fn === 'customfield_visible') continue;
        if ((fn === 'comment_subjects' || fn === 'comment_restrictions') && context.filename.endsWith(audienceHelper)) continue;
        context.report({node,messageId:'row'});
      }
      inspectCommentRead(node,value);
    }
    return {
      Literal(node) { inspect(node,node.value); },
      TemplateLiteral(node) { inspect(node,node.quasis.map(part=>part.value.cooked).join(' ')); },
    };
  },
};
