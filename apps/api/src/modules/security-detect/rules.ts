import {Inject,Injectable} from '@nestjs/common';
import type {DetectionRule,DetectionRuleInput} from '@taskcup/shared';
import {ApiError,Database} from '../../core';
import {queryPage} from '../../core/pagination';
import {regexFailure,withRegexStatementDeadline} from '../../core/safe-regex';
import {safeRegexStructure} from '../../core/regex-structure';
import {missingAlert} from './alerts';

const columns = `id,version,name,pattern,keywords,severity,action,enabled,created_at AS "createdAt",updated_at AS "updatedAt"`;
const byName = {keys:[{column:'name'}],id:{column:'id'}} as const;
const unsafe = () => new ApiError(400,'DLP_RULE_UNSAFE','Use a pattern without backreferences, nested quantifiers or mode switches');
const invalid = () => new ApiError(400,'DLP_RULE_INVALID','The pattern is not a valid regular expression');

@Injectable()
export class SecurityDetectRules {
  constructor(@Inject(Database) private readonly db:Database) {}

  list(page:{limit:number;cursor?:string}) {
    return queryPage<DetectionRule>(this.db,{sql:`SELECT ${columns} FROM security_detect_rules`,cursorContext:'security-detect.rules'},page,byName);
  }

  // A pattern is checked twice before it is stored: its structure must not allow
  // catastrophic backtracking, and PostgreSQL must compile it within the regex deadline.
  private async validate(pattern:string|null) {
    if (pattern===null) return;
    if (!safeRegexStructure(pattern)) throw unsafe();
    const client = await this.db.pool.connect();
    let reusable = true;
    let failure:'invalid'|'timeout'|undefined;
    try {
      await client.query('BEGIN READ ONLY');
      await withRegexStatementDeadline(client,predicate=>client.query(`SELECT ${predicate("''",'$1')}`,[pattern]));
    } catch (error) {
      failure = regexFailure(error);
      if (!failure) throw error;
    } finally {
      await client.query('ROLLBACK').catch(()=>{ reusable = false; });
      client.release(!reusable);
    }
    if (failure==='invalid') throw invalid();
    if (failure==='timeout') throw unsafe();
  }

  async create(input:DetectionRuleInput) {
    await this.validate(input.pattern);
    return this.db.transaction(async ({client,publish})=>{
      const {rows:[rule]} = await client.query<DetectionRule>(`INSERT INTO security_detect_rules(name,pattern,keywords,severity,action,enabled)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING ${columns}`,
      [input.name,input.pattern,input.keywords,input.severity,input.action,input.enabled]);
      publish({type:'security-detect.rule.changed',payload:{id:rule!.id,operation:'create'}});
      return rule!;
    });
  }

  async update(id:string,input:DetectionRuleInput & {version:number}) {
    await this.validate(input.pattern);
    return this.db.transaction(async ({client,publish})=>{
      const {rows:[current]} = await client.query<{version:number}>('SELECT version FROM security_detect_rules WHERE id=$1 FOR UPDATE',[id]);
      if (!current) throw missingAlert();
      if (current.version!==input.version) throw new ApiError(409,'CONFLICT','The rule has changed');
      const {rows:[rule]} = await client.query<DetectionRule>(`UPDATE security_detect_rules SET version=version+1,name=$2,pattern=$3,
        keywords=$4,severity=$5,action=$6,enabled=$7,updated_at=clock_timestamp() WHERE id=$1 RETURNING ${columns}`,
      [id,input.name,input.pattern,input.keywords,input.severity,input.action,input.enabled]);
      publish({type:'security-detect.rule.changed',payload:{id,operation:'update'}});
      return rule!;
    });
  }

  remove(id:string) {
    return this.db.transaction(async ({client,publish})=>{
      if (!(await client.query('DELETE FROM security_detect_rules WHERE id=$1',[id])).rowCount) throw missingAlert();
      publish({type:'security-detect.rule.changed',payload:{id,operation:'delete'}});
      return {id};
    });
  }
}
