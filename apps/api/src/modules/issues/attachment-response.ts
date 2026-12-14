import {StreamableFile} from '@nestjs/common';
import type {Response} from 'express';
import type {Readable} from 'node:stream';
import {ApiError} from '../../core/errors';

export const unavailableAttachment = () => new ApiError(503, 'ATTACHMENT_UNAVAILABLE', 'Attachment bytes are unavailable');

export function attachmentRequestSignal(res: Response) {
  const stream = new AbortController();
  if (res.destroyed) stream.abort();
  else res.once('close', () => stream.abort());
  return stream.signal;
}

export function attachmentStream(input: Readable, options: ConstructorParameters<typeof StreamableFile>[1], res: Response) {
  if (res.destroyed) input.destroy();
  res.once('close', () => input.destroy());
  return new StreamableFile(input, options).setErrorLogger(() => undefined).setErrorHandler(() => {
    if (res.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    for (const header of ['Content-Length', 'Content-Disposition', 'Content-Range']) res.removeHeader(header);
    res.status(503).type('application/json').json(unavailableAttachment().getResponse());
  });
}
