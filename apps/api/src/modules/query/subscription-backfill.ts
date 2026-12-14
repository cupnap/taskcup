import {registerBackfill} from '../../core';

const subscriptionBackfill='query.filter_subscriptions';

registerBackfill({
  name:subscriptionBackfill,
  touches:['query_filter_subscriptions','query_filter_subscription_turns'],
  portion:100,
  async fill(client,after,size,afterUser) {
    // Both subscription endpoints take the filter lock before updating the
    // legacy preference. Read the preference after these locks are acquired.
    const {rows}=await client.query<{filter_id:string;user_id:string}>(`
      SELECT pref.filter_id,pref.user_id FROM query_filter_preferences pref
      JOIN query_saved_filters f ON f.id=pref.filter_id
      WHERE (pref.filter_id,pref.user_id)>
        (coalesce($1::uuid,'00000000-0000-0000-0000-000000000000'),coalesce($2::uuid,'00000000-0000-0000-0000-000000000000'))
      ORDER BY pref.filter_id,pref.user_id LIMIT $3 FOR UPDATE OF f
    `,[after,afterUser,size]);
    if (!rows.length) return {lastId:null,count:0};
    // During a clean install the site settings function is added later.
    const {rows:[site]}=await client.query<{exists:boolean}>("SELECT to_regprocedure('admin_site_setting_text(text)') IS NOT NULL AS exists");
    const siteZone=site!.exists ? "admin_site_setting_text('timeZone')" : 'NULL';
    await client.query(`
      WITH legacy AS (
        SELECT pref.filter_id,pref.user_id,coalesce(u.time_zone,${siteZone},'UTC') AS zone
        FROM unnest($1::uuid[],$2::uuid[]) page(filter_id,user_id)
        JOIN query_filter_preferences pref USING (filter_id,user_id) JOIN users u ON u.id=pref.user_id
        WHERE pref.subscribed AND NOT u.service_account AND NOT u.anonymous_author
          AND NOT EXISTS (SELECT FROM query_filter_subscriptions s
            WHERE s.filter_id=pref.filter_id AND s.owner_id=pref.user_id AND s.group_id IS NULL)
      ), inserted AS (
        INSERT INTO query_filter_subscriptions(filter_id,owner_id,schedule,only_when_results,next_run_at)
        SELECT filter_id,user_id,jsonb_build_object('kind','daily','time','08:00','timeZone',zone),true,
          (((statement_timestamp() AT TIME ZONE zone - interval '8 hours')::date + 1)+time '08:00') AT TIME ZONE zone
        FROM legacy RETURNING owner_id
      )
      INSERT INTO query_filter_subscription_turns(lane,owner_id)
      SELECT lanes.lane,owners.owner_id FROM (SELECT DISTINCT owner_id FROM inserted) owners
      CROSS JOIN (VALUES ('schedule'),('fanout')) lanes(lane) ORDER BY 1,2 ON CONFLICT DO NOTHING
    `,[rows.map(row=>row.filter_id),rows.map(row=>row.user_id)]);
    const last=rows.at(-1)!;
    return {lastId:last.filter_id,lastSubId:last.user_id,count:rows.length};
  },
});

registerBackfill({
  name:'query.subscription_opt_outs',
  requires:subscriptionBackfill,
  touches:['query_filter_subscriptions','query_filter_subscription_runs'],
  async fill(client,after,size) {
    const {rows:[result]}=await client.query<{lastId:string|null;count:number}>(`
      WITH portion AS MATERIALIZED (
        SELECT id,owner_id,group_id FROM query_filter_subscriptions
        WHERE id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
        ORDER BY id LIMIT $2 FOR UPDATE
      ), paused AS (
        UPDATE query_filter_subscriptions s SET pause_reason='unsubscribed',next_run_at=NULL,version=s.version+1
        FROM portion p JOIN query_filter_subscription_opt_outs o ON o.subscription_id=p.id AND o.user_id=p.owner_id
        WHERE s.id=p.id AND p.group_id IS NULL AND s.pause_reason IS DISTINCT FROM 'unsubscribed'
        RETURNING s.id
      ), stopped AS (
        UPDATE query_filter_subscription_runs r SET fanout_complete=true
        FROM paused WHERE r.subscription_id=paused.id AND NOT r.fanout_complete
      )
      SELECT (SELECT id FROM portion ORDER BY id DESC LIMIT 1) AS "lastId",count(*)::int AS count FROM portion
    `,[after,size]);
    return result!;
  },
});
