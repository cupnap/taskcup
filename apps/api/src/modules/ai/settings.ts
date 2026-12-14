import {Inject,Injectable} from '@nestjs/common';
import {isIP} from 'node:net';
import {aiGenerationFeatureSchema,type AiGenerationFeature,type AiSettings,type AiSettingsInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,Database} from '../../core';
import {destinationHost,outboundConfig,outboundUrl} from '../../core/outbound-policy';
import {siteOutbound} from '../../core/outbound';
import {SecretStore} from '../secrets';

const keyRef={namespace:'ai.provider',reference:'default'};
const embeddingRef={namespace:'ai.provider',reference:'embedding'};
const columns='version,enabled,features,monthly_user_credits AS "monthlyUserCredits",monthly_site_credits AS "monthlySiteCredits",'+
  'provider,endpoint,model,embedding_model AS "embeddingModel",embedding_provider AS "embeddingProvider",embedding_endpoint AS "embeddingEndpoint"';
export type AiConnection=Pick<PoolClient,'query'>;
export const isEmbeddingJob=(feature:AiGenerationFeature)=>feature==='similar' || feature==='semanticSearch';
type Config=Omit<AiSettings,'keyConfigured'|'embeddingKeyConfigured'>;
type Endpoint<P>={provider:P;endpoint:string;apiKey:string|null};
export type AiProviderSettings=Endpoint<NonNullable<AiSettings['provider']>> & {
  model:string;embeddingModel:string|null;
};
const invalid=()=>new ApiError(400,'AI_SETTINGS_INVALID','Invalid AI provider settings');
export const aiDisabled=()=>new ApiError(409,'AI_DISABLED','This AI feature is unavailable');

function providerUrl(endpoint:string) {
  const url=outboundUrl(endpoint);
  const host=destinationHost(url);
  if (url.search || url.hash || url.pathname.includes('%')) throw invalid();
  if (url.protocol==='http:') {
    const optIn=outboundConfig();
    const family=host.includes(':')?'ipv6':'ipv4';
    if (!optIn.hosts.has(host) && !(isIP(host) && optIn.networks.check(host,family))) throw invalid();
  }
  return url.href.replace(/\/+$/,'');
}

@Injectable()
export class AiConfiguration {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  async config(client:AiConnection=this.db.pool,lock=false) {
    const {rows:[row]}=await client.query<Config>('SELECT '+columns+' FROM ai_settings WHERE singleton'+(lock?' FOR SHARE':''));
    return row!;
  }

  async read() {
    const {rows:[row]}=await this.db.pool.query<AiSettings>('SELECT '+columns+`,
      EXISTS (SELECT FROM integration_secrets WHERE namespace=$1 AND reference=$2) AS "keyConfigured",
      EXISTS (SELECT FROM integration_secrets WHERE namespace=$1 AND reference=$3) AS "embeddingKeyConfigured"
      FROM ai_settings WHERE singleton`,[keyRef.namespace,keyRef.reference,embeddingRef.reference]);
    return row!;
  }

  async availability() {
    const {enabled,features}=await this.config();
    return {enabled,features:enabled?features:[]};
  }

  allows(settings:Pick<Config,'enabled'|'features'>,feature:Config['features'][number]) {
    return settings.enabled && settings.features.includes(feature);
  }

  async provider(settings:Config,useEmbedding:boolean,client:AiConnection=this.db.pool):Promise<AiProviderSettings> {
    if (useEmbedding && settings.embeddingProvider && settings.embeddingEndpoint && settings.embeddingModel) {
      const endpoint=providerUrl(settings.embeddingEndpoint);
      return {provider:settings.embeddingProvider,endpoint,model:settings.embeddingModel,embeddingModel:settings.embeddingModel,
        apiKey:await this.secrets.read(client,embeddingRef)};
    }
    if (!settings.provider || !settings.endpoint || !settings.model) throw aiDisabled();
    return {provider:settings.provider,endpoint:providerUrl(settings.endpoint),model:settings.model,embeddingModel:settings.embeddingModel,
      apiKey:await this.secrets.read(client,keyRef)};
  }

  jobConfiguration(settings:Config,feature:AiGenerationFeature) {
    if (isEmbeddingJob(feature)) {
      return JSON.stringify([settings.embeddingProvider??settings.provider,settings.embeddingEndpoint??settings.endpoint,
        settings.embeddingModel]);
    }
    return JSON.stringify([settings.provider,settings.endpoint,settings.model]);
  }

  private async saveKey(client:AiConnection,ref:typeof keyRef,apiKey:string|null|undefined,sameDestination:boolean) {
    if (apiKey) {
      await this.secrets.put(client,ref,apiKey);
      return true;
    }
    if (apiKey===undefined && sameDestination) return (await this.secrets.metadata(client,ref)).configured;
    await this.secrets.remove(client,ref);
    return false;
  }

  async save(input:AiSettingsInput) {
    const {version,apiKey,embeddingApiKey,enabled,features,monthlyUserCredits,monthlySiteCredits,provider,model,embeddingModel}=input;
    const embeddingProvider=input.embeddingProvider??null;
    const endpoint=input.endpoint ? providerUrl(input.endpoint) : null;
    const embeddingEndpoint=input.embeddingEndpoint ? providerUrl(input.embeddingEndpoint) : null;
    if ((apiKey && endpoint?.includes(apiKey)) || (embeddingApiKey && embeddingEndpoint?.includes(embeddingApiKey))) throw invalid();
    if ((provider || endpoint || model || apiKey) && !(provider && endpoint && model)) throw invalid();
    if ((embeddingProvider || embeddingEndpoint || embeddingApiKey) && !(embeddingProvider && embeddingEndpoint && embeddingModel)) throw invalid();
    const generation=features.map(feature=>aiGenerationFeatureSchema.safeParse(feature));
    const usesGeneration=enabled && generation.some(feature=>feature.success && !isEmbeddingJob(feature.data));
    if (usesGeneration && !provider) throw invalid();
    const usesEmbeddings=enabled && generation.some(feature=>feature.success && isEmbeddingJob(feature.data));
    if (usesEmbeddings && (!embeddingModel || (!embeddingProvider && (!provider || provider==='anthropic')))) throw invalid();
    const outbound=siteOutbound(this.db.pool);
    if (endpoint) await outbound.check(endpoint);
    if (embeddingEndpoint && embeddingEndpoint!==endpoint) await outbound.check(embeddingEndpoint);
    return this.db.transaction(async ({client,publish})=>{
      const {rows:[previous]}=await client.query<Pick<Config,'provider'|'endpoint'|'embeddingProvider'|'embeddingEndpoint'>>(`
        SELECT provider,endpoint,embedding_provider AS "embeddingProvider",embedding_endpoint AS "embeddingEndpoint"
        FROM ai_settings WHERE singleton AND version=$1 FOR UPDATE`,[version]);
      if (!previous) throw new ApiError(409,'CONFLICT','AI settings have changed');
      const keyConfigured=await this.saveKey(client,keyRef,apiKey,provider===previous.provider && endpoint===previous.endpoint);
      if (usesGeneration && provider==='anthropic' && !keyConfigured) throw invalid();
      const embeddingKeyConfigured=await this.saveKey(client,embeddingRef,embeddingApiKey,
        embeddingProvider===previous.embeddingProvider && embeddingEndpoint===previous.embeddingEndpoint);
      const {rows:[row]}=await client.query<Config>(`UPDATE ai_settings SET version=version+1,enabled=$1,features=$2,
        monthly_user_credits=$3,monthly_site_credits=$4,provider=$5,endpoint=$6,model=$7,embedding_model=$8,
        embedding_provider=$9,embedding_endpoint=$10 WHERE singleton RETURNING `+columns,
      [enabled,features,monthlyUserCredits,monthlySiteCredits,provider,endpoint,model,embeddingModel,embeddingProvider,embeddingEndpoint]);
      publish({type:'ai.settings.changed',payload:{version:row!.version}});
      return {...row!,keyConfigured,embeddingKeyConfigured};
    });
  }
}
