import {invalid,schemas,type Resource} from './scim-schemas';

type Scalar = string|number|boolean|null;
type Attribute = {sql:string;type:'text'|'boolean'|'time';caseExact?:boolean;relation?:string};
type Operation = 'eq'|'ne'|'co'|'sw'|'ew'|'gt'|'ge'|'lt'|'le'|'pr';
const operators = new Set<Operation>(['eq','ne','co','sw','ew','gt','ge','lt','le','pr']);
const text = (sql:string,caseExact=false):Attribute => ({sql,type:'text',caseExact});
const scalar:Record<string,Attribute> = {
  id:text('r.id::text',true),externalid:text('d.external_id',true),displayname:text('r.name'),
  'meta.created':{sql:'d.created_at',type:'time'},'meta.lastmodified':{sql:'d.changed_at',type:'time'},
};
const profiles = ['nickname','title','preferredLanguage','locale','timezone','userType'];
const names = ['formatted','givenName','familyName','middleName','honorificPrefix','honorificSuffix'];
const groupRelation = `SELECT m.user_id AS id,'User' AS type FROM permission_group_members m
  JOIN directory_sync_users su USING(user_id) WHERE m.group_id=r.id AND su.removed_at IS NULL
  UNION ALL SELECT child_id,'Group' FROM directory_sync_group_edges WHERE parent_id=r.id`;
const userRelation = `SELECT g.group_id AS id,CASE WHEN direct.group_id IS NULL THEN 'indirect' ELSE 'direct' END AS type
  FROM permission_effective_groups(r.id) g JOIN directory_sync_groups dg USING(group_id)
  LEFT JOIN permission_group_members direct ON direct.group_id=g.group_id AND direct.user_id=r.id WHERE dg.source_id=d.source_id`;
const emailRelation = `SELECT value->>'value' AS value,value->>'type' AS type,value->>'primary' AS primary
  FROM jsonb_array_elements(coalesce(nullif(d.profile->'emails','null'::jsonb),jsonb_build_array(jsonb_build_object('value',r.email)))) entries(value)`;
const phoneRelation = `SELECT value->>'value' AS value,value->>'type' AS type,value->>'primary' AS primary
  FROM jsonb_array_elements(coalesce(nullif(d.profile->'phoneNumbers','null'::jsonb),'[]'::jsonb)) entries(value)`;
const userAttributes:Record<string,Attribute> = {
  ...scalar,username:text("coalesce(d.profile->>'userName',r.email)"),
  active:{sql:'r.active',type:'boolean'},
  ...Object.fromEntries(profiles.map(name=>[name.toLowerCase(),text("d.profile->>'"+name+"'")])),
  ...Object.fromEntries(names.map(name=>['name.'+name.toLowerCase(),text("d.profile->'name'->>'"+name+"'")])),
};
const relations = {
  User: {groups:{sql:userRelation,attributes:{value:text('v.id',true),type:text('v.type')}},
    emails:{sql:emailRelation,attributes:{value:text('v.value'),type:text('v.type'),primary:{sql:'v.primary::boolean',type:'boolean'}}},
    phonenumbers:{sql:phoneRelation,attributes:{value:text('v.value'),type:text('v.type'),primary:{sql:'v.primary::boolean',type:'boolean'}}}},
  Group: {members:{sql:groupRelation,attributes:{value:text('v.id',true),type:text('v.type')}}},
} satisfies Record<Resource,Record<string,{sql:string;attributes:Record<string,Attribute>}>>;

function error() {return invalid('invalidFilter','The SCIM filter is invalid or uses an unsupported attribute')}
function identifier(value:string,resource:Resource) {
  const lower = value.toLowerCase();
  const prefix = (resource==='User'?schemas.user:schemas.group).toLowerCase()+':';
  return lower.startsWith(prefix)?lower.slice(prefix.length):lower;
}
function attributeMap(resource:Resource) {
  return resource==='User'?userAttributes:scalar;
}
export function orderBy(resource:Resource,attribute?:string) {
  if (!attribute) return 'r.id';
  const key = identifier(attribute,resource);
  const found = attributeMap(resource)[key];
  if (!Object.hasOwn(attributeMap(resource),key) || !found) throw invalid('invalidValue','Unsupported SCIM sort attribute');
  return found.sql==='r.id::text'?'r.id':found.type==='text'&&!found.caseExact?`lower(${found.sql})`:found.sql;
}

type Leaf = {type:'leaf';attribute:string;op:Operation;value?:Scalar};
type Expr = Leaf|{type:'and';left:Expr;right:Expr}|{type:'or';left:Expr;right:Expr}|{type:'not';expr:Expr}|{type:'path';attribute:string;filter:Expr};

function lex(filter:string) {
  const tokens = filter.match(/"(?:[^"\\\r\n]|\\.)*"|[()\[\]]|[^\s()\[\]"]+|"/g) ?? [];
  if (!tokens.length || tokens.length>160) throw error();
  return tokens;
}

function expression(filter:string):Expr {
  const tokens = lex(filter);
  let at = 0;
  const accept = (token:string) => {
    if (tokens[at]?.toLowerCase()!==token) return false;
    at++;
    return true;
  };
  const requireToken = (token:string) => {if (!accept(token)) throw error()};
  const parseOr = (depth:number):Expr => {
    let expr = parseAnd(depth);
    while (accept('or')) expr = {type:'or',left:expr,right:parseAnd(depth)};
    return expr;
  };
  const parseAnd = (depth:number):Expr => {
    let expr = parseTerm(depth);
    while (accept('and')) expr = {type:'and',left:expr,right:parseTerm(depth)};
    return expr;
  };
  const parseTerm = (depth:number):Expr => {
    if (depth>12) throw error();
    if (accept('not')) {
      requireToken('(');
      const expr = parseOr(depth+1);
      requireToken(')');
      return {type:'not',expr};
    }
    if (accept('(')) {
      const expr = parseOr(depth+1);
      requireToken(')');
      return expr;
    }
    const attribute = tokens[at++];
    if (!attribute || !/^[a-z][a-z0-9_.:-]*$/i.test(attribute)) throw error();
    if (accept('[')) {
      const filter = parseOr(depth+1);
      requireToken(']');
      return {type:'path',attribute,filter};
    }
    const op = tokens[at++]?.toLowerCase() as Operation;
    if (!operators.has(op)) throw error();
    if (op==='pr') return {type:'leaf',attribute,op};
    const raw = tokens[at++];
    if (!raw) throw error();
    let value:unknown;
    try {value = JSON.parse(raw)} catch {throw error()}
    if ((value!==null && !['string','number','boolean'].includes(typeof value)) ||
      (typeof value==='string' && value.includes('\0'))) throw error();
    return {type:'leaf',attribute,op,value:value as Scalar};
  };
  const result = parseOr(0);
  if (at!==tokens.length) throw error();
  return result;
}

const comparisons = {eq:'=',ne:'<>',gt:'>',ge:'>=',lt:'<',le:'<='};
function compare(attribute:Attribute,op:Operation,value:Scalar|undefined,values:unknown[]) {
  const column = attribute.sql==='v.id'?'v.id::text':attribute.sql;
  if (op==='pr') return attribute.type==='text'?`nullif(${column},'') IS NOT NULL`:`${column} IS NOT NULL`;
  if (value===null) {
    if (op!=='eq' && op!=='ne') throw error();
    return `${column} IS ${op==='ne'?'NOT ':''}NULL`;
  }
  if (attribute.type==='time' && (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT/i.test(value) || !Number.isFinite(Date.parse(value))))
    throw error();
  if (typeof value!==(attribute.type==='boolean'?'boolean':'string')) throw error();
  const type = attribute.type==='text'?'text':attribute.type==='time'?'timestamptz':'boolean';
  if (type==='boolean' && op!=='eq' && op!=='ne') throw error();
  const bind = '$'+values.push(type==='timestamptz'?new Date(String(value)).toISOString():value)+'::'+type;
  const fold = attribute.type==='text'&&!attribute.caseExact;
  const left = fold?`lower(${column})`:column;
  const right = fold?`lower(${bind})`:bind;
  if (op==='co' || op==='sw' || op==='ew') {
    if (type!=='text') throw error();
    const sql = op==='co'?`strpos(${left},${right})>0`:op==='sw'?`starts_with(${left},${right})`:
      `right(${left},length(${right}))=${right}`;
    return `coalesce(${sql},false)`;
  }
  return `coalesce((${left})${comparisons[op]}(${right}),false)`;
}

type Relation = {sql:string;attributes:Record<string,Attribute>};
export function scimFilter(resource:Resource,input:string|undefined,values:unknown[]) {
  if (input===undefined) return 'true';
  const base = attributeMap(resource);
  const mappings:Readonly<Record<string,Relation>> = relations[resource];
  const render = (expr:Expr,scope?:Relation):string => {
    if (expr.type==='and' || expr.type==='or') return `(${render(expr.left,scope)} ${expr.type} ${render(expr.right,scope)})`;
    if (expr.type==='not') return `NOT (${render(expr.expr,scope)})`;
    const attr = identifier(expr.attribute,resource);
    const relation = Object.hasOwn(mappings,attr)?mappings[attr]:undefined;
    if (expr.type==='path') {
      if (!relation || scope) throw error();
      return `EXISTS(SELECT FROM (${relation.sql}) v WHERE ${render(expr.filter,relation)})`;
    }
    if (expr.type!=='leaf') throw error();
    const attributes = scope?.attributes ?? base;
    const found = Object.hasOwn(attributes,attr)?attributes[attr]:undefined;
    if (found) return compare(found,expr.op,expr.value,values);
    if (scope) throw error();
    if (attr==='meta.resourcetype') return compare(text(resource==='User'?"'User'":"'Group'"),expr.op,expr.value,values);
    if (relation && expr.op==='pr') return `EXISTS(SELECT FROM (${relation.sql}) v)`;
    const [parent,field,extra] = attr.split('.');
    const related = parent && Object.hasOwn(mappings,parent)?mappings[parent]:undefined;
    if (!related || !field || extra || !Object.hasOwn(related.attributes,field)) throw error();
    return `EXISTS(SELECT FROM (${related.sql}) v WHERE ${compare(related.attributes[field]!,expr.op,expr.value,values)})`;
  };
  return render(expression(input));
}


export function patchMemberPredicate(filter:string,fields:string[]) {
  const normalize = (value:unknown) => typeof value==='string'?value.toLowerCase():value;
  const render = (expr:Expr):(row:Record<string,unknown>)=>boolean => {
    if (expr.type==='path') throw error();
    if (expr.type==='not') {
      const matches = render(expr.expr);
      return row=>!matches(row);
    }
    if (expr.type==='and' || expr.type==='or') {
      const left = render(expr.left);
      const right = render(expr.right);
      return expr.type==='and'?row=>left(row)&&right(row):row=>left(row)||right(row);
    }
    const field = fields.find(field=>field.toLowerCase()===expr.attribute.toLowerCase());
    if (!field || expr.value!==null && expr.value!==undefined &&
      typeof expr.value!==(field==='primary'?'boolean':'string')) throw error();
    const right = normalize(expr.value);
    switch (expr.op) {
      case 'eq': return row=>normalize(row[field])===right;
      case 'ne': return row=>normalize(row[field])!==right;
      case 'pr': return row=>row[field]!==undefined && row[field]!==null && row[field]!=='';
      case 'co': return row=>typeof row[field]==='string' && String(normalize(row[field])).includes(String(right));
      case 'sw': return row=>typeof row[field]==='string' && String(normalize(row[field])).startsWith(String(right));
      case 'ew': return row=>typeof row[field]==='string' && String(normalize(row[field])).endsWith(String(right));
      case 'gt': return row=>typeof row[field]==='string' && String(normalize(row[field]))>String(right);
      case 'ge': return row=>typeof row[field]==='string' && String(normalize(row[field]))>=String(right);
      case 'lt': return row=>typeof row[field]==='string' && String(normalize(row[field]))<String(right);
      case 'le': return row=>typeof row[field]==='string' && String(normalize(row[field]))<=String(right);
    }
  };
  return render(expression(filter));
}
