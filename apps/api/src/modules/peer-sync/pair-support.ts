import {supportsPeerPairs,supportsProjectWriteback} from '@taskcup/shared';
import {ApiError} from '../../core';

export function requirePeerPairs(provider:string) {
  if (!supportsPeerPairs(provider)) throw new ApiError(409,'PEER_SYNC_PAIRS_UNSUPPORTED','This connection supports project transfers only');
}

export const writebackUnsupported=()=>new ApiError(409,'PROJECT_WRITEBACK_UNSUPPORTED','This source does not accept changes from Taskcup');

export function requireProjectWriteback(provider:string) {
  if (!supportsProjectWriteback(provider)) throw writebackUnsupported();
}
