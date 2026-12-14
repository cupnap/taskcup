import {documentToText,readLegacyMarkdown,type RichDocument} from '@taskcup/shared';
import type {AiConnection} from './settings';

export type EmbeddingDescription={description:string;descriptionDoc:RichDocument|null;descriptionPlain:boolean};

export function embeddingExcerpt({description,descriptionDoc,descriptionPlain}:EmbeddingDescription) {
  const text=descriptionPlain ? description : documentToText(descriptionDoc??readLegacyMarkdown(description));
  const excerpt=text.slice(0,800);
  return /[\uD800-\uDBFF]$/.test(excerpt)?excerpt.slice(0,-1):excerpt;
}

export async function rankEmbeddings(client:AiConnection,query:number[],candidates:number[][],keys:string[],
  minimum:number,limit:number) {
  const {rows}=await client.query<{position:number;similarity:number}>(`
    SELECT (ordinal-1)::integer AS position,score.similarity
    FROM unnest($1::text[],$2::text[]) WITH ORDINALITY AS item(embedding,key,ordinal)
    CROSS JOIN LATERAL (SELECT least(1.0,1.0-(item.embedding::vector <=> $3::vector)) AS similarity) score
    WHERE score.similarity >= $4 ORDER BY score.similarity DESC,item.key,ordinal LIMIT $5`,
  [candidates.map(vector=>JSON.stringify(vector)),keys,JSON.stringify(query),minimum,limit]);
  return rows;
}
