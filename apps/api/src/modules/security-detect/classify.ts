import type {DetectionEvidence,DetectionSeverity} from '@taskcup/shared';
import type {Database} from '../../core';
import {withRegexStatementDeadline} from '../../core/safe-regex';
import type {Connection} from './settings';

export type Labels = DetectionEvidence['classifications'];
export type Rule = {id:string;pattern:string|null;keywords:string[];severity:DetectionSeverity;action:'alert'|'notify'};
export type Classified = {labels:Labels;ruleIds:string[]};
export const timedOut = Symbol('timeout');

const invisible = /[­͏᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const caseless = (pattern:string) => /^\(\?[a-z]+\)/.test(pattern) ? pattern.replace(/^\(\?/,'(?i') : '(?i)'+pattern;
const folded = (text:string) => text.replace(invisible,'').normalize('NFKC').toLowerCase();

export async function activeRules(client:Connection):Promise<Rule[]> {
  const {rows} = await client.query<Rule>(`SELECT id,pattern,keywords,severity,action FROM security_detect_rules
    WHERE enabled ORDER BY id`);
  return rows.map(rule=>({...rule,keywords:rule.keywords.map(folded)}));
}

// Built-in patterns and administrator rules share one statement deadline. Administrator
// expressions run only here, in their own read-only transaction outside any write.
export async function classifyText(db:Database,text:string,options:{builtin:boolean;rules:readonly Rule[];budgetMs:number})
  :Promise<Classified|typeof timedOut> {
  const value = text.replaceAll('\0','');
  const lowered = options.rules.some(rule=>rule.keywords.length) ? folded(value) : '';
  const keywordHits = new Set(options.rules.filter(rule=>rule.keywords.some(keyword=>lowered.includes(keyword))).map(rule=>rule.id));
  const expressions = options.rules.filter(rule=>rule.pattern!==null && !keywordHits.has(rule.id));
  if (!options.builtin && !expressions.length) return {labels:[],ruleIds:[...keywordHits]};
  if (options.budgetMs<1) return timedOut;
  const client = await db.pool.connect();
  let reusable = true;
  try {
    await client.query('BEGIN READ ONLY');
    const result = await withRegexStatementDeadline(client,async predicate=>(await client.query<{labels:Labels;rules:string[]}>(`
      SELECT CASE WHEN $2 THEN taskcup_dlp_classify($1) ELSE '{}'::text[] END AS labels,
        ARRAY(SELECT r.id::text FROM unnest($3::uuid[],$4::text[]) r(id,pattern)
          WHERE ${predicate('taskcup_dlp_normalize($1)','r.pattern')} ORDER BY r.id) AS rules`,
    [value,options.builtin,expressions.map(rule=>rule.id),expressions.map(rule=>caseless(rule.pattern!))])).rows[0],
    Math.ceil(options.budgetMs));
    await client.query('COMMIT');
    return {labels:result?.labels ?? [],ruleIds:[...keywordHits,...result?.rules ?? []].sort()};
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{ reusable = false; });
    if (error && typeof error==='object' && 'code' in error && error.code==='57014') return timedOut;
    throw error;
  } finally {
    client.release(!reusable);
  }
}
