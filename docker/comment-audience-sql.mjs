const commentTables = new Set(['issue_comments','query_comment_activity','query_documents','issue_comment_reactions','issue_history']);
const possibleRead = /\b(?:issue_comments|query_comment_activity|query_documents|issue_comment_reactions|issue_history)\b/i;
const sqlToken = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|(\$[a-z_]*\$)[\s\S]*?\1|[\w$]+|\S/gi;
const fromEnd = new Set(['select','where','group','having','window','order','limit','offset','fetch','for',
  'union','intersect','except','returning','set','values',';']);
const statementEnd = new Set([';','union','intersect','except']);
const aliasEnd = new Set([...fromEnd,'join','cross','left','right','inner','full','natural','on','using','tablesample']);
const tableCommand = new Set([undefined,'(',')',';','union','all','distinct','except','intersect']);

function tokensOf(sql) {
  const tokens = [];
  let depth = 0;
  for (const match of sql.matchAll(sqlToken)) {
    const raw = match[0];
    if (raw.startsWith('--') || raw.startsWith('/*')) continue;
    if (raw === ')') depth--;
    const word = raw.toLowerCase();
    const identifier = word.startsWith('"') ? word.slice(1,-1) : /^[a-z_][\w$]*$/.test(word) ? word : null;
    tokens.push({word,identifier,depth,start:match.index,end:match.index+raw.length});
    if (raw === '(') depth++;
  }
  return tokens;
}

// Trace a comma back to its FROM/USING list at the same nesting level.
function inFromList(tokens,index) {
  const depth = tokens[index].depth;
  for (let i=index-1; i>=0 && tokens[i].depth>=depth; i--) {
    const token=tokens[i];
    if (token.depth!==depth) continue;
    if (fromEnd.has(token.word)) return false;
    if (token.word==='from') return tokens[i-1]?.word!=='delete';
    if (token.word==='using' && tokens[i+1]?.word!=='(') return true;
  }
  return false;
}

function relationStart(tokens,index) {
  let before=index-1;
  if (tokens[before]?.word==='.') before-=2;
  while (tokens[before]?.word==='(' || tokens[before]?.word==='only' || tokens[before]?.word==='lateral') before--;
  return before;
}

function relationKind(tokens,before) {
  const keyword=tokens[before]?.word;
  const previous=tokens[before-1]?.word;
  if (keyword==='from' && previous==='delete') return {mode:'write',start:before-1};
  if (keyword==='update') return {mode:'write',start:before};
  if (keyword==='into' && (previous==='insert' || previous==='merge')) return {mode:'write',start:before-1};
  if (keyword==='from' || keyword==='join' || keyword==='using' && tokens[before+1]?.word!=='(' ||
      keyword==='table' && tableCommand.has(previous) ||
      keyword===',' && inFromList(tokens,before)) return {mode:'read',start:before};
  if (before===-1) return {mode:'fragment',start:0};
}

function statementTail(tokens,index,start) {
  const depth = tokens[start].depth;
  let end=index+1;
  for (; end<tokens.length; end++) {
    const token=tokens[end];
    if (token.depth<depth || token.depth===depth && statementEnd.has(token.word)) break;
  }
  return tokens.slice(index+1,end);
}

// History also stores ordinary issue changes. Match positive selectors for comment revisions.
function commentHistory(tail) {
  let selector=false;
  let listDepth;
  for (const [index,token] of tail.entries()) {
    if (listDepth!==undefined && token.word===')' && token.depth<=listDepth) listDepth=undefined;
    if (/^'comment(?:body|visibility|pin)\./.test(token.word) && (selector || listDepth!==undefined)) return true;
    selector=tail[index-1]?.identifier==='field' && ['=','like','ilike','~','~*'].includes(token.word);
    if (token.word==='in' && tail[index-1]?.identifier==='field' && tail[index+1]?.word==='(')
      listDepth=token.depth;
  }
  return false;
}

export function* commentReads(sql) {
  if (!possibleRead.test(sql)) return;
  const tokens=tokensOf(sql);
  for (const [index,token] of tokens.entries()) {
    if (!commentTables.has(token.identifier)) continue;
    const before=relationStart(tokens,index);
    const relation=relationKind(tokens,before);
    if (!relation) continue;
    const tail=statementTail(tokens,index,relation.start);
    if (relation.mode==='write' && !tail.some(t=>t.depth===tokens[relation.start].depth && t.word==='returning')) continue;
    if (token.identifier==='issue_history' && !commentHistory(tail)) continue;
    // ONLY can put parentheses around the table name before the alias.
    const aliasIndex=tail[0]?.word===')' && tokens[before+1]?.word==='only' ? 1 : 0;
    const next=tail[aliasIndex]?.word==='as' ? tail[aliasIndex+1] : tail[aliasIndex];
    const alias=next?.identifier && !aliasEnd.has(next.word) ? next.identifier : token.identifier;
    yield {table:token.identifier,alias,start:tokens[relation.start].start,end:token.end,fragment:relation.mode==='fragment'};
  }
}
