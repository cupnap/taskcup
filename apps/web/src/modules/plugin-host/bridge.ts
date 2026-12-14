import {pluginMessageSchema} from '@taskcup/shared';
export function readPluginMessage(expected:MessageEventSource|null,event:Pick<MessageEvent,'source'|'data'>) {
  if (!expected || event.source!==expected) return null;
  const message=pluginMessageSchema.safeParse(event.data);
  return message.success ? message.data : null;
}
