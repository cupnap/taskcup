import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Response } from 'express';

export function closedSignal(res: Response) {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

export const ClientSignal = createParamDecorator((_: unknown, context: ExecutionContext) =>
  closedSignal(context.switchToHttp().getResponse<Response>()),
);
