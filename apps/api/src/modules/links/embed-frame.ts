import {Controller, Get, Header, Res} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import {externalEmbedFrameSources} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {parse, Require} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiMediaType, ApiQuery, ApiResponse} from '../../core/api-schema';

const empty = z.object({}).strict();
const sources = JSON.stringify(externalEmbedFrameSources);
const setEmbed = `(() => {
  if (window === parent) return;
  const allowed = ${sources}.map(value => new URL(value));
  function render(event) {
    const request = event.data;
    if (event.source !== parent || event.origin !== location.origin || request?.type !== 'taskcup-external-embed' ||
        typeof request.url !== 'string' || request.url.length > 4096 || typeof request.title !== 'string') return;
    let url;
    try { url = new URL(request.url); } catch { return; }
    if (url.origin === location.origin || url.username || url.password ||
        !allowed.some(target => target.origin === url.origin && url.pathname.startsWith(target.pathname))) return;
    removeEventListener('message', render);
    const embed = document.createElement('iframe');
    embed.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    embed.referrerPolicy = 'no-referrer';
    embed.allow = 'fullscreen';
    embed.title = request.title.slice(0, 255);
    embed.src = url.href;
    document.body.appendChild(embed);
  }
  addEventListener('message', render);
})()`;

@Controller('links')
@Require('query.search')
export class LinkEmbedFrameController {
  @Get('embed-frame')
  @FixedReadQuota('Static HTML frame')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiMediaType('text/html')
  @ApiResponse(z.string())
  read(@ApiQuery(empty) query: unknown, @Res() res: Response) {
    parse(empty, query);
    const nonce = randomBytes(18).toString('base64');
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'", 'frame-src ' + externalEmbedFrameSources.join(' '),
      "script-src 'nonce-" + nonce + "'", "style-src 'nonce-" + nonce + "'",
      "frame-ancestors 'self'", "form-action 'none'", "base-uri 'none'",
    ].join('; '));
    res.type('html').send('<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
      '<style nonce="' + nonce + '">html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0}</style>' +
      '</head><body><script nonce="' + nonce + '">' + setEmbed + '</script></body></html>');
  }
}
