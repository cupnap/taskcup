import {createHash} from 'node:crypto';
import {Inject,Injectable} from '@nestjs/common';
import type {AiSearchItem} from '@taskcup/shared';
import {Database} from '../../core';
import {Retention} from '../../core/retention';
import type {AiConnection,AiProviderSettings} from './settings';

export type SourceRef=Pick<AiSearchItem,'id'|'source'>;
export const sourceRef=({source,id}:SourceRef)=>source+':'+id;
export const hashText=(text:string)=>createHash('sha256').update(text).digest('hex');
export const modelKey=({provider,endpoint,embeddingModel}:AiProviderSettings)=>
  hashText(JSON.stringify([provider,endpoint,embeddingModel]));

type CachedRecord=SourceRef & {fingerprint:string;embedding:string};
export type CachedEmbedding=SourceRef & {fingerprint:string;vector:number[]};
const convert=({embedding,...row}:CachedRecord):CachedEmbedding=>({...row,vector:JSON.parse(embedding) as number[]});
const nearestLimit=32;

function probe(vector:readonly number[]) {
  const prefix=Array.from({length:256},(_,index)=>vector[index]??0);
  // Keep the index independent of provider dimension. The shortlist is
  // rescored with the complete vectors.
  if (prefix.every(component=>Math.abs(component)<1e-12)) {
    const nonzero=vector.findIndex(component=>Math.abs(component)>=1e-12);
    prefix[nonzero%prefix.length]=vector[nonzero]!;
  }
  return JSON.stringify(prefix);
}

export async function readEmbeddings(client:AiConnection,model:string,refs:readonly SourceRef[]) {
  const {rows}=await client.query<CachedRecord>(`SELECT e.source,e.source_id AS id,e.fingerprint,e.embedding::text
    FROM unnest($2::text[],$3::uuid[]) AS ref(source,id)
    JOIN ai_source_embeddings e ON e.source=ref.source AND e.source_id=ref.id
    WHERE e.model_key=$1 AND e.expires_at>statement_timestamp()`,
  [model,refs.map(item=>item.source),refs.map(item=>item.id)]);
  return new Map(rows.map(row=>[sourceRef(row),convert(row)]));
}

export async function storeEmbeddings(client:AiConnection,model:string,documents:readonly CachedEmbedding[]) {
  if (!documents.length) return;
  await client.query(`INSERT INTO ai_source_embeddings(source,source_id,fingerprint,model_key,embedding,probe)
    SELECT source,id,fingerprint,$1,embedding::vector,probe::vector FROM
    unnest($2::text[],$3::uuid[],$4::text[],$5::text[],$6::text[]) AS item(source,id,fingerprint,embedding,probe)
    ON CONFLICT (source,source_id,model_key) DO UPDATE SET fingerprint=excluded.fingerprint,embedding=excluded.embedding,
      probe=excluded.probe,expires_at=excluded.expires_at
    WHERE ai_source_embeddings.fingerprint<>excluded.fingerprint OR
      ai_source_embeddings.expires_at<=statement_timestamp() OR
      vector_dims(ai_source_embeddings.embedding)<>vector_dims(excluded.embedding)`,[
    model,documents.map(item=>item.source),documents.map(item=>item.id),documents.map(item=>item.fingerprint),
    documents.map(item=>JSON.stringify(item.vector)),documents.map(item=>probe(item.vector)),
  ]);
}

export async function nearestEmbeddings(client:AiConnection,model:string,vector:number[],source?:string) {
  const {rows}=await client.query<CachedRecord>(`SELECT source,source_id AS id,fingerprint,embedding::text
    FROM ai_source_embeddings WHERE model_key=$1 AND expires_at>statement_timestamp()
      AND ($4::text IS NULL OR source=$4) AND vector_dims(embedding)=$3
    ORDER BY probe <=> $2::vector LIMIT ${nearestLimit}`,[model,probe(vector),vector.length,source??null]);
  return rows.map(convert);
}

export async function cachedSeeds(client:AiConnection,source?:string) {
  const {rows}=await client.query<SourceRef>(`SELECT source,source_id AS id FROM ai_source_embeddings
    WHERE expires_at>statement_timestamp() AND ($1::text IS NULL OR source=$1)
    ORDER BY expires_at DESC,source DESC,source_id DESC,model_key DESC LIMIT ${nearestLimit}`,[source??null]);
  return rows;
}

@Injectable()
export class AiSemanticRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    const deleted=await this.db.pool.query(`WITH expired AS MATERIALIZED (
      SELECT source,source_id,model_key FROM ai_source_embeddings WHERE expires_at<=statement_timestamp()
      ORDER BY expires_at,source,source_id,model_key LIMIT 100 FOR UPDATE SKIP LOCKED
    ) DELETE FROM ai_source_embeddings e USING expired
    WHERE e.source=expired.source AND e.source_id=expired.source_id AND e.model_key=expired.model_key`);
    return deleted.rowCount===100 ? 1000 : deleted.rowCount??0;
  }
}
