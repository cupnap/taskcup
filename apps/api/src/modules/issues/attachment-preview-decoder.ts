import { buffer } from 'node:stream/consumers';
import sharp from 'sharp';

sharp.cache(false);
sharp.concurrency(1);
sharp.block({operation: ['VipsForeignLoad']});
sharp.unblock({operation: [
  'VipsForeignLoadPngBuffer', 'VipsForeignLoadJpegBuffer',
  'VipsForeignLoadNsgifBuffer', 'VipsForeignLoadWebpBuffer',
]});

async function decode() {
  const bytes = await buffer(process.stdin);
  const image = sharp(bytes, {
    failOn: 'warning', limitInputPixels: 16_000_000, pages: 1, autoOrient: true, ignoreIcc: true,
  });
  try {
    const thumbnail = await image.resize(384, 384, {fit: 'inside', withoutEnlargement: true})
      .webp({quality: 78, effort: 2}).timeout({seconds: 2}).toBuffer();
    process.stdout.end(thumbnail);
  } catch {
    // Decoder diagnostics can contain file content. The worker needs only the outcome.
    process.exitCode = 2;
  }
}

void decode().catch(() => { process.exitCode = 1; });
