import {createHash,timingSafeEqual} from 'node:crypto';
import {DOMParser,type Element} from '@xmldom/xmldom';
import type {CrmFeedback} from '@taskcup/shared';
import {ApiError} from '../../core';

const soap='http://schemas.xmlsoap.org/soap/envelope/';
const outbound='http://soap.sforce.com/2005/09/outbound';
const object='urn:sobject.enterprise.soap.sforce.com';
const malformed=()=>new ApiError(400,'INVALID_INPUT','Unsupported Salesforce Outbound Messaging payload');

export const salesforceAck=`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="${soap}"><soapenv:Body>
<notificationsResponse xmlns="${outbound}"><Ack>true</Ack></notificationsResponse>
</soapenv:Body></soapenv:Envelope>`;

export function salesforceEndpointKey(expected:string,received:string) {
  const hash=(value:string)=>createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(expected),hash(received));
}

const children=(element:Element,namespace:string,name:string)=>Array.from(element.children)
  .filter(child=>child.namespaceURI===namespace && child.localName===name);
function element(parent:Element,namespace:string,name:string) {
  const nodes=children(parent,namespace,name);
  if (nodes.length!==1) throw malformed();
  return nodes[0]!;
}
function field(parent:Element,namespace:string,name:string) {
  const node=element(parent,namespace,name);
  if (node.children.length) throw malformed();
  return (node.textContent??'').trim();
}

// https://developer.salesforce.com/docs/platform/api/guide/sforce-api-om-outboundmessaging-wsdl.html
export function salesforceOutbound(raw:Buffer):CrmFeedback[] {
  let envelope:Element|null;
  try {
    const xml=new TextDecoder('utf-8',{fatal:true}).decode(raw);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw malformed();
    envelope=new DOMParser({onError:()=>{throw malformed();}}).parseFromString(xml,'application/xml').documentElement;
  } catch {
    throw malformed();
  }
  if (!envelope || envelope.namespaceURI!==soap || envelope.localName!=='Envelope') throw malformed();
  const body=element(envelope,soap,'Body');
  const message=element(body,outbound,'notifications');
  const notifications=children(message,outbound,'Notification');
  if (!notifications.length || notifications.length>100) throw malformed();
  return notifications.map(notification=>{
    const id=field(notification,outbound,'Id');
    if (!/^[a-z0-9]{15}(?:[a-z0-9]{3})?$/i.test(id)) throw malformed();
    const record=element(notification,outbound,'sObject');
    return {eventId:'salesforce:'+id,recordId:field(record,object,'Id'),occurredAt:field(record,object,'LastModifiedDate'),
      status:field(record,object,'Status')};
  });
}
