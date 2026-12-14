import {z} from 'zod';
import {taskcupNumber,offsetDateTimeCheck,urlCheck} from '@taskcup/shared';
import type {OutboundClient,OutboundResponse} from '../../core/outbound';

const oauthResult=z.object({access_token:z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/)});
const userGrant=oauthResult.extend({
  refresh_token:z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/),expires_in:taskcupNumber().int().positive().max(31_536_000),
});
const meetingResult=z.object({
  id:taskcupNumber().int().positive().max(Number.MAX_SAFE_INTEGER),join_url:z.string().check(urlCheck).max(2048),
  start_time:z.string().check(offsetDateTimeCheck),
});
const meetingList=z.object({
  next_page_token:z.string().max(2048).nullish(),
  meetings:z.array(z.object({agenda:z.string().nullish()}).passthrough()).max(300),
});

function decode<T>(schema:z.ZodType<T>,result:OutboundResponse) {
  return schema.parse(JSON.parse(result.body.toString('utf-8')));
}

const oauth='https://zoom.us/oauth/token';
const api='https://api.zoom.us/v2';

function result(value:z.infer<typeof meetingResult>) {
  const url=new URL(value.join_url);
  if (url.protocol!=='https:' || url.username || url.password || url.port ||
      !['zoom.us','zoomgov.com'].some(domain=>url.hostname===domain || url.hostname.endsWith('.'+domain)) ||
      !/^\/(?:j|my)\/[A-Za-z0-9._-]+\/?$/.test(url.pathname)) throw new Error('Invalid Zoom meeting URL');
  return {remoteId:String(value.id),joinUrl:url.origin+url.pathname,startsAt:value.start_time};
}

export const zoomMarker=(id:string)=>'Taskcup meeting '+id;
export class ZoomRejected extends Error {}
export class ZoomCredentialRejected extends ZoomRejected {}
export class ZoomRateLimited extends Error {}

export class ZoomProvider {
  constructor(readonly outbound:OutboundClient) {}

  async authorize(settings:{accountId:string;clientId:string;clientSecret:string},signal:AbortSignal) {
    const body={grant_type:'account_credentials',account_id:settings.accountId};
    return decode(oauthResult,await this.token(settings,body,signal)).access_token;
  }

  async authorizeUser(settings:{clientId:string;clientSecret:string},code:string,redirect:string,signal:AbortSignal) {
    return this.session(settings,{grant_type:'authorization_code',code,redirect_uri:redirect},signal);
  }

  async refreshUser(settings:{clientId:string;clientSecret:string},refreshToken:string,signal:AbortSignal) {
    return this.session(settings,{grant_type:'refresh_token',refresh_token:refreshToken},signal);
  }

  private async session(settings:{clientId:string;clientSecret:string},body:Record<string,string>,signal:AbortSignal) {
    const {access_token:access,refresh_token:refresh,expires_in:expires}=decode(userGrant,await this.token(settings,body,signal));
    return {access,refresh,expiresAt:Date.now()+expires*1000};
  }

  private async token(settings:{clientId:string;clientSecret:string},body:Record<string,string>,signal:AbortSignal) {
    const credentials=Buffer.from(settings.clientId+':'+settings.clientSecret).toString('base64');
    const response=await this.outbound.request(oauth,{
      method:'POST',headers:{authorization:'Basic '+credentials,'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams(body).toString(),signal,
    });
    if (response.status>=400 && response.status<500 && response.status!==429) throw new ZoomRejected();
    if (response.status!==200) throw new Error('Zoom OAuth failed');
    return response;
  }

  async create(token:string,host:string,meeting:{id:string;topic:string;startsAt:string;duration:number},signal:AbortSignal) {
    const response=await this.outbound.request(this.hostMeetings(host),{
      method:'POST',signal,headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({type:2,topic:meeting.topic,start_time:meeting.startsAt,duration:meeting.duration,timezone:'UTC',
        agenda:zoomMarker(meeting.id),settings:{use_pmi:false,waiting_room:true}}),
    });
    if (response.status===401) throw new ZoomCredentialRejected();
    if (response.status===429) throw new ZoomRateLimited();
    if (response.status>=400 && response.status<500) throw new ZoomRejected();
    if (response.status!==201) throw new Error('Zoom creation outcome is unknown');
    return result(decode(meetingResult,response));
  }

  async recover(token:string,host:string,meeting:{id:string;startsAt:string},signal:AbortSignal) {
    const url=new URL(this.hostMeetings(host));
    url.searchParams.set('type','scheduled');
    url.searchParams.set('page_size','100');
    const day=meeting.startsAt.slice(0,10);
    url.searchParams.set('from',day);
    url.searchParams.set('to',day);
    url.searchParams.set('timezone','UTC');
    for (let page=0;page<30;page++) {
      const response=await this.outbound.request(url.href,{headers:{authorization:'Bearer '+token},signal});
      if (response.status===401) throw new ZoomCredentialRejected();
      if (response.status!==200) throw new Error('Zoom recovery unavailable');
      const list=decode(meetingList,response);
      const found=list.meetings.find(item=>item.agenda===zoomMarker(meeting.id));
      if (found) return result(meetingResult.parse(found));
      if (!list.next_page_token || list.next_page_token===url.searchParams.get('next_page_token')) break;
      url.searchParams.set('next_page_token',list.next_page_token);
    }
    throw new Error('Zoom creation outcome is unknown');
  }

  async cancel(token:string,remoteId:string,signal:AbortSignal) {
    const response=await this.outbound.request(api+'/meetings/'+encodeURIComponent(remoteId),{
      method:'DELETE',signal,headers:{authorization:'Bearer '+token},
    });
    if (response.status===401) throw new ZoomCredentialRejected();
    if (response.status===204 || response.status===404) return;
    if (response.status>=400 && response.status<500 && response.status!==429) throw new ZoomRejected();
    throw new Error('Zoom cancellation failed');
  }

  async reschedule(token:string,remoteId:string,startsAt:string,signal:AbortSignal) {
    const endpoint=api+'/meetings/'+encodeURIComponent(remoteId);
    const headers={authorization:'Bearer '+token,'content-type':'application/json'};
    const changed=await this.outbound.request(endpoint,{
      method:'PATCH',signal,headers,body:JSON.stringify({start_time:startsAt,timezone:'UTC'}),
    });
    if (changed.status===401) throw new ZoomCredentialRejected();
    if (changed.status>=400 && changed.status<500 && changed.status!==429) throw new ZoomRejected();
    if (changed.status!==204) throw new Error('Zoom reschedule failed');
    const current=await this.outbound.request(endpoint,{headers,signal});
    if (current.status===401) throw new ZoomCredentialRejected();
    if (current.status!==200) throw new Error('Zoom reschedule could not be confirmed');
    return result(decode(meetingResult,current));
  }

  async recording(token:string,remoteId:string,signal:AbortSignal) {
    // Double-encoding leading slashes is required for Zoom UUIDs, but these meetings use numeric IDs.
    const response=await this.outbound.request(api+'/meetings/'+encodeURIComponent(remoteId)+'/recordings',{
      signal,headers:{authorization:'Bearer '+token},
    });
    if (response.status===401) throw new ZoomCredentialRejected();
    if (response.status===404) return null;
    if (response.status>=400 && response.status<500 && response.status!==429) throw new ZoomRejected();
    if (response.status!==200) throw new Error('Zoom recording unavailable');
    const {share_url}=decode(z.object({share_url:z.string().check(urlCheck).max(2048).nullish()}),response);
    if (!share_url) return null;
    const url=new URL(share_url);
    if (url.protocol!=='https:' || url.username || url.password || url.port ||
        !['zoom.us','zoomgov.com'].some(domain=>url.hostname===domain || url.hostname.endsWith('.'+domain)) ||
        !/^\/rec\/(?:share|play)\/[A-Za-z0-9._-]+\/?$/.test(url.pathname)) throw new Error('Invalid Zoom recording URL');
    return url.origin+url.pathname;
  }

  private hostMeetings(host:string) {return api+'/users/'+encodeURIComponent(host)+'/meetings';}
}
