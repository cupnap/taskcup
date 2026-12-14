import {Inject,Injectable} from '@nestjs/common';
import {ApiError,Database} from '../../core';
import {AiConfiguration,type AiConnection} from './settings';
import type {AiMeter} from './provider';

export const aiUtcMonth="date_trunc('month',statement_timestamp() AT TIME ZONE 'UTC')::date";
const counters='credits,input_tokens::float8 AS "inputTokens",output_tokens::float8 AS "outputTokens"';
const empty={credits:0,inputTokens:0,outputTokens:0};
const overLimit=()=>new ApiError(429,'AI_QUOTA_EXHAUSTED','The monthly AI credit allowance has been used');

@Injectable()
export class AiUsage {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AiConfiguration) private readonly settings:AiConfiguration) {}

  async read(user:string,admin:boolean) {
    const {monthlyUserCredits,monthlySiteCredits}=await this.settings.config();
    const {rows:[row]}=await this.db.pool.query<{month:string;user:typeof empty|null;site:typeof empty|null}>(`
      SELECT to_char(${aiUtcMonth},'YYYY-MM') AS month,
        (SELECT row_to_json(u) FROM (SELECT ${counters} FROM ai_monthly_user_usage WHERE user_id=$1 AND month=${aiUtcMonth}) u) AS "user",
        (SELECT row_to_json(s) FROM (SELECT ${counters} FROM ai_monthly_site_usage WHERE $2 AND month=${aiUtcMonth}) s) AS site`,[user,admin]);
    return {month:row!.month,user:{...(row!.user??empty),limit:monthlyUserCredits},
      ...(admin && {site:{...(row!.site??empty),limit:monthlySiteCredits}})};
  }

  async reserve(client:AiConnection,user:string,settings:{monthlySiteCredits:number;monthlyUserCredits:number},reservedMonth?:string) {
    const site=await client.query<{month:string}>(`INSERT INTO ai_monthly_site_usage(month,credits) VALUES(coalesce($2::date,${aiUtcMonth}),1)
      ON CONFLICT(month) DO UPDATE SET credits=ai_monthly_site_usage.credits+1 WHERE ai_monthly_site_usage.credits<$1
      RETURNING month::text`,[settings.monthlySiteCredits,reservedMonth??null]);
    const month=site.rows[0]?.month;
    if (!month) throw overLimit();
    const reserved=await client.query(`INSERT INTO ai_monthly_user_usage(month,user_id,credits) VALUES($1,$2,1)
      ON CONFLICT(user_id,month) DO UPDATE SET credits=ai_monthly_user_usage.credits+1 WHERE ai_monthly_user_usage.credits<$3`,
    [month,user,settings.monthlyUserCredits]);
    if (!reserved.rowCount) throw overLimit();
    return month;
  }

  async record(client:AiConnection,month:string,user:string|null,credits:number,meter:AiMeter) {
    if (credits===0 && meter.inputTokens===0 && meter.outputTokens===0) return;
    await client.query(`UPDATE ai_monthly_site_usage SET credits=credits+$2,input_tokens=input_tokens+$3,output_tokens=output_tokens+$4
      WHERE month=$1`,[month,credits,meter.inputTokens,meter.outputTokens]);
    if (user) await client.query(`UPDATE ai_monthly_user_usage SET credits=credits+$3,input_tokens=input_tokens+$4,output_tokens=output_tokens+$5
      WHERE month=$1 AND user_id=$2`,[month,user,credits,meter.inputTokens,meter.outputTokens]);
  }
}
