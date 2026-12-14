import type {PoolClient} from 'pg';
import type {MailLanguage} from './messages';

export type Person = MailLanguage & {id: string; sysadmin: boolean; email: string; zone: string;
  emailFormat: 'html'|'text'};

export async function mailRecipient(client: Pick<PoolClient,'query'>, id: string, render = false) {
  const {rows: [person]} = await client.query<Person>(
    `SELECT u.id,u.sysadmin,u.email,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,coalesce(u.time_zone,admin_site_setting_text('timeZone')) AS zone,
      admin_site_setting('defaults')->>'emailFormat' AS "emailFormat",
      coalesce(u.regional_formats,admin_site_setting('regionalFormats')) AS "regionalFormats",
      CASE WHEN $2 THEN localization_mail_pack(localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited)) END AS overlay
     FROM users u
     WHERE u.id=$1 AND u.active AND NOT u.service_account`, [id, render],
  );
  return person;
}
