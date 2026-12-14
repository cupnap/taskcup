import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {createRegionalFormatters, issueExportColumnText, localeDirection, type Actor, type AppLocale, type QueryCell, type QueryColumn, type RegionalFormats} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, permissionGroupMembersSql, type Transaction} from '../../core';
import {siteBaseUrl} from '../../core/site-settings';
import {setWorkerTimeouts} from '../../core/issue-transfer';
import {SavedFilters} from './saved';
import {QueryService} from './search';
import {withTransactionalQueryLocale} from './errors';
import {pauseSubscriptions, publishSubscriptionChange, subscriptionActor, subscriptionGroupAllowed, subscriptionMailTemplate} from './subscriptions';

type Run = {subscription_id:string; owner_id:string; filter_id:string; group_id:string|null; only_when_results:boolean};
type DigestProfile = {zone:string; formats:RegionalFormats};
const runSource = `SELECT s.id AS subscription_id,s.owner_id,s.filter_id,s.group_id,s.only_when_results
  FROM query_filter_subscription_runs r JOIN query_filter_subscriptions s ON s.id=r.subscription_id AND s.version=r.version
  WHERE r.id=$1 AND s.pause_reason IS NULL`;

@Injectable()
export class FilterSubscriptionMail implements OnModuleInit,OnModuleDestroy {
  private unregister?: () => void;

  constructor(@Inject(AccessService) private readonly access:AccessService,
    @Inject(SavedFilters) private readonly filters:SavedFilters,
    @Inject(QueryService) private readonly search:QueryService,
    @Inject(ModuleRef) private readonly modules:ModuleRef) {}

  async onModuleInit() {
    // Mail consumes board metadata, and boards use the query module.
    const {MailNotices} = await import('../mail');
    this.unregister = this.modules.get(MailNotices,{strict:false}).registerTransactional(subscriptionMailTemplate,{
      render:(person,reference,client) => this.render(person,reference,client),
      unsubscribe:(userId,reference,tx) => this.unsubscribe(userId,reference,tx),
    });
  }

  onModuleDestroy() { this.unregister?.(); }

  private async render(person:Actor, reference:string, client:PoolClient) {
    const {rows:[initial]} = await client.query<Run>(runSource,[reference]);
    if (!initial) return;
    const recipient = await subscriptionActor(client,person.id);
    const owner = initial.owner_id === person.id ? recipient : await subscriptionActor(client,initial.owner_id);
    if (!owner || !recipient || !await this.access.can(recipient,'query.search',{},client,'read')) return;
    if (owner!==recipient && !await this.access.can(owner,'query.search',{},client,'read')) return;
    await setWorkerTimeouts(client,500,2000);
    try {
      await this.filters.find(owner,initial.filter_id,client,'share');
      const filter = await this.filters.find(recipient,initial.filter_id,client);
      const {rows:[run]} = await client.query<Run>(runSource+' FOR SHARE OF s',[reference]);
      if (!run || !await this.canReceive(recipient,owner,run,client)) return;
      const {rows:[profile]} = await client.query<DigestProfile>(`
        SELECT coalesce(time_zone,admin_site_setting_text('timeZone'),'UTC') AS zone,
          coalesce(regional_formats,admin_site_setting('regionalFormats')) AS formats FROM users WHERE id=$1`,[person.id]);
      const reader = filter.share.kind === 'public' && filter.share.id ? {...recipient, readProjectId:filter.share.id} : recipient;
      const result = await withTransactionalQueryLocale(client,reader,() => this.search.subscriptionPage(client,reader,filter.q,filter.columns));
      if (!result.items.length && run.only_when_results) return;
      return renderDigest(recipient.language ?? 'en',profile!,await siteBaseUrl(client),filter,result);
    } catch (error) {
      // Saved TQL can reference a field or filter that the recipient cannot read.
      if (error instanceof ApiError && [400,404].includes(error.getStatus())) return;
      throw error;
    }
  }

  private async canReceive(recipient:Actor,owner:Actor,run:Run,client:PoolClient) {
    if (!run.group_id) return recipient.id===owner.id;
    if (!await subscriptionGroupAllowed(this.access,owner,run.group_id,client)) return false;
    return !!(await client.query(`SELECT 1 WHERE NOT EXISTS (
        SELECT FROM query_filter_subscription_opt_outs WHERE subscription_id=$1 AND user_id=$2
      ) AND EXISTS (SELECT FROM (${permissionGroupMembersSql('$3')}) members WHERE user_id=$2)`,
    [run.subscription_id,recipient.id,run.group_id])).rowCount;
  }

  private async unsubscribe(userId:string,reference:string,tx:Transaction) {
    const {client} = tx;
    // Serialize with the lock taken immediately before rendering queued mail.
    const {rows:[subscription]} = await client.query<Omit<Run,'only_when_results'>>(`SELECT s.id AS subscription_id,s.filter_id,s.owner_id,s.group_id
      FROM query_filter_subscription_runs r JOIN query_filter_subscriptions s ON s.id=r.subscription_id
      WHERE r.id=$1 FOR UPDATE OF s`,[reference]);
    if (!subscription) return;
    const id = subscription.subscription_id;
    if (subscription.group_id) {
      await client.query(`INSERT INTO query_filter_subscription_opt_outs(subscription_id,user_id)
        VALUES ($1,$2) ON CONFLICT DO NOTHING`,[id,userId]);
    } else if (userId===subscription.owner_id && await pauseSubscriptions(client,'unsubscribed',{ids:[id]})) {
      publishSubscriptionChange(tx,subscription.filter_id,id,'paused');
    }
  }
}

type SubscriptionCopy = readonly [title: string, open: string, manage: string, empty: string, limit: string, field: string];
const subscriptionCopy: Record<AppLocale, SubscriptionCopy> = {
  en: ['Filter subscription', 'Open filter', 'Manage filter subscriptions', 'No matching work items.', 'First 200 matching work items.', 'Field'],
  es: ['Suscripción al filtro', 'Abrir filtro', 'Gestionar suscripciones a filtros', 'No hay tareas coincidentes.', 'Primeras 200 tareas coincidentes.', 'Campo'],
  de: ['Filterabonnement', 'Filter öffnen', 'Filterabonnements verwalten', 'Keine passenden Vorgänge.', 'Die ersten 200 passenden Vorgänge.', 'Feld'],
  ja: ['フィルター購読', 'フィルターを開く', 'フィルター購読を管理', '条件に一致する課題はありません。', '条件に一致する最初の200件の課題です。', 'フィールド'],
  fr: ['Abonnement au filtre', 'Ouvrir le filtre', 'Gérer les abonnements aux filtres', 'Aucun ticket correspondant.', 'Les 200 premiers tickets correspondants.', 'Champ'],
  'pt-BR': ['Assinatura de filtro', 'Abrir filtro', 'Gerenciar assinaturas de filtros', 'Nenhum item corresponde ao filtro.', 'Primeiros 200 itens que correspondem ao filtro.', 'Campo'],
  ru: ['Подписка на фильтр', 'Открыть фильтр', 'Настроить подписки на фильтры', 'Нет подходящих задач.', 'Первые 200 подходящих задач.', 'Поле'],
  it: ['Sottoscrizione al filtro', 'Apri filtro', 'Gestisci le sottoscrizioni ai filtri', 'Nessuna attività corrispondente.', 'Prime 200 attività corrispondenti.', 'Campo'],
  nl: ['Filterabonnement', 'Filter openen', 'Filterabonnementen beheren', 'Geen overeenkomende werkitems.', 'De eerste 200 overeenkomende werkitems.', 'Veld'],
  pl: ['Subskrypcja filtra', 'Otwórz filtr', 'Zarządzaj subskrypcjami filtrów', 'Brak pasujących zgłoszeń.', 'Pierwszych 200 pasujących zgłoszeń.', 'Pole'],
  tr: ['Filtre aboneliği', 'Filtreyi aç', 'Filtre aboneliklerini yönet', 'Eşleşen iş kaydı yok.', 'Eşleşen ilk 200 iş kaydı.', 'Alan'],
  id: ['Langganan filter', 'Buka filter', 'Kelola langganan filter', 'Tidak ada tugas yang cocok.', '200 tugas pertama yang cocok.', 'Bidang'],
  'zh-CN': ['筛选器订阅', '打开筛选器', '管理筛选器订阅', '没有匹配的事项。', '前 200 个匹配事项。', '字段'],
  fa: ['اشتراک فیلتر', 'باز کردن فیلتر', 'مدیریت اشتراک‌های فیلتر', 'هیچ کار منطبقی پیدا نشد.', 'نخستین ۲۰۰ کار منطبق.', 'فیلد'],
  cs: ['Odběr filtru', 'Otevřít filtr', 'Spravovat odběry filtrů', 'Žádné odpovídající úkoly.', 'Prvních 200 odpovídajících úkolů.', 'Pole'],
};

const htmlChars:Record<string,string> = {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const escape = (value:string) => value.replace(/[&<>"']/g,character => htmlChars[character]!);
type Result = Awaited<ReturnType<QueryService['subscriptionPage']>>;

function renderDigest(language:AppLocale,profile:DigestProfile,origin:string,filter:{name:string;id:string},result:Result) {
  const [title,open,manage,empty,limit,field] = subscriptionCopy[language];
  const subject = title+' · '+filter.name.replace(/[\r\n]+/g,' ');
  const url = origin+'/search/filters/'+encodeURIComponent(filter.id);
  const preferences = origin+'/search/subscriptions';
  const summary = !result.items.length ? empty : result.items.length === 200 ? limit : '';
  const text = [summary,...result.items.map(issue => issue.key+'  '+issue.title),open+' — '+url,manage+' — '+preferences].filter(Boolean).join('\n');
  const {date:stamp,dateOnly:day} = createRegionalFormatters(language,profile.zone,profile.formats);
  const number = new Intl.NumberFormat(language);
  const heading = result.columns.map(({name,label}) => '<th scope="col">'+escape(label??issueExportColumnText(language,name)??field)+'</th>').join('');
  const table = result.items.length && result.columns.length ? '<table><thead><tr>'+heading+'</tr></thead><tbody>'+
    result.items.map(issue => '<tr>'+result.columns.map(({name,date}) => {
      const cells = issue.values as Partial<Record<QueryColumn,QueryCell|Date>>|undefined;
      const value = cells?.[name];
      const content = value instanceof Date ? stamp(value) : typeof value==='number' ? number.format(value)
        : Array.isArray(value) ? value.join(', ') : date==='day' && value ? day(value) : value??'';
      return '<td>'+(name==='key' ? '<a href="'+escape(origin+'/browse/'+encodeURIComponent(issue.key))+'">'+escape(content)+'</a>'
        : escape(content))+'</td>';
    }).join('')+'</tr>').join('')+'</tbody></table>' : '';
  return {subject,text,html:`<!doctype html><html lang="${language}" dir="${localeDirection(language)}"><meta charset="utf-8"><body>
    <h1>${escape(filter.name)}</h1><p><a href="${escape(url)}">${open}</a></p>
    ${summary ? '<p>'+summary+'</p>' : ''}${table}<p><a href="${escape(preferences)}">${manage}</a></p></body></html>`};
}
