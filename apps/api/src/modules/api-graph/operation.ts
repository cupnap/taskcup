import {
  execute, getOperationAST, getVariableValues, GraphQLError, Kind, parse as parseDocument, validate, valueFromASTUntyped,
  type DocumentNode, type FragmentDefinitionNode, type SelectionSetNode,
} from 'graphql';
import type {Request} from 'express';
import {pageSchema,type Actor,type GraphRequest} from '@taskcup/shared';
import {ApiError,parse} from '../../core';
import {graphAri,graphUuid,lookupId,type GraphData} from './data';
import {schema} from './schema';

const connectionFields=new Set([
  'projects','issues','children','links','comments','development','relationships',
]);
const readFields=new Set([
  'project','projects','team','issue','issues','children','links','comments','development','relationships','node','parent','description','status',
]);
const invalid=(message:string,at?:readonly {line:number;column:number}[])=>
  new ApiError(400,'INVALID_INPUT',message,at && {locations:at});
const maxWork=4096;

export function prepareGraphOperation(request:GraphRequest) {
  let document:DocumentNode;
  try {
    document=parseDocument(request.query,{maxTokens:1200});
  } catch (error) {
    if (!(error instanceof GraphQLError)) throw error;
    throw invalid('Invalid GraphQL syntax',error.locations);
  }
  const operation=getOperationAST(document,request.operationName);
  if (!operation || operation.operation!=='query') throw invalid('Select a read-only GraphQL query');
  const errors=validate(schema,document);
  if (errors.length) throw invalid('GraphQL operation does not match the schema',errors[0]?.locations);
  const coercion=getVariableValues(schema,operation.variableDefinitions ?? [],request.variables ?? {},{maxErrors:1});
  if (!coercion.coerced) throw invalid('Invalid GraphQL variables',coercion.errors[0]?.locations);

  const fragments=new Map(document.definitions.flatMap(definition=>definition.kind===Kind.FRAGMENT_DEFINITION
    ? [[definition.name.value,definition] as const] : []));
  const work=validateWork(operation.selectionSet,fragments,coercion.coerced);
  return {request,document,work};
}

// Charge worst-case field execution before calling any domain resolver. Fragment
// expansion and list multipliers count selections repeated via aliases or spreads.
function validateWork(selectionSet:SelectionSetNode,fragments:Map<string,FragmentDefinitionNode>,variables:Record<string,unknown>) {
  let work=0;
  function walk(set:SelectionSetNode,depth:number,rows:number,listSize=1,introspection=false) {
    // GraphQL's own MaxIntrospectionDepthRule bounds nested introspection lists.
    if (depth>(introspection ? 32 : 15)) throw invalid('GraphQL query is nested too deeply');
    for (const selection of set.selections) {
      if (++work>maxWork) throw invalid('GraphQL query selects too much data');
      switch (selection.kind) {
        case Kind.FRAGMENT_SPREAD:
          walk(fragments.get(selection.name.value)!.selectionSet,depth,rows,listSize,introspection);
          break;
        case Kind.INLINE_FRAGMENT:
          walk(selection.selectionSet,depth,rows,listSize,introspection);
          break;
        case Kind.FIELD: {
          const name=selection.name.value;
          const args=Object.fromEntries((selection.arguments ?? []).map(({name,value})=>[name.value,valueFromASTUntyped(value,variables) as unknown]));
          let first=1;
          if (connectionFields.has(name) && (name!=='development' || 'kind' in args)) {
            const page=parse(pageSchema,{limit:args.first ?? 20,cursor:args.after ?? undefined});
            if (page.limit>50) throw invalid('GraphQL pages can contain up to 50 items');
            first=page.limit;
          }
          if (('id' in args || 'key' in args) && (name==='issue' || name==='project'))
            lookupId(args as {id?:string;key?:string},name);
          if (name==='team' && 'id' in args) graphUuid(args.id as string);
          if (name==='relationships' || name==='node') graphAri(args.id as string);
          if (typeof args.q==='string' && (args.q.length>8192 || args.q.includes('\0'))) throw invalid('Invalid TQL expression');
          const instances=name==='nodes' ? rows*listSize : rows;
          work+=instances*(readFields.has(name) ? 8 : 1);
          if (work>maxWork) throw invalid('GraphQL query selects too much data');
          const schemaField=introspection || name==='__schema' || name==='__type';
          if (selection.selectionSet) walk(selection.selectionSet,depth+1,instances,first,schemaField);
          break;
        }
      }
    }
  }
  walk(selectionSet,0,1);
  return work;
}

const operations=new WeakMap<Request,ReturnType<typeof prepareGraphOperation>>();
export function graphOperation(req:Request,request:()=>GraphRequest) {
  const existing=operations.get(req);
  if (existing) return existing;
  const operation=prepareGraphOperation(request());
  operations.set(req,operation);
  return operation;
}

export async function runGraphOperation(graph:GraphData,actor:Actor,
  {request,document}:ReturnType<typeof prepareGraphOperation>,signal:AbortSignal) {
  const result=await execute({
    schema,document,operationName:request.operationName,variableValues:request.variables,
    rootValue:graph.root(actor,signal),
  });
  // Keep the Taskcup API's status, error contract and allowlisted diagnostics.
  const error=result.errors?.[0];
  if (error) {
    if (error.originalError) throw error.originalError;
    throw invalid('GraphQL operation could not be executed',error.locations);
  }
  return {data:result.data ?? null};
}
