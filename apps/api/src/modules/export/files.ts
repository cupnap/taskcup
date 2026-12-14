import {randomUUID} from 'node:crypto';
import {open, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Writable, type Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {ZipFile} from 'yazl';
import {ApiError} from '../../core';

export const maxExportBytes = 256 * 1024 * 1024;
export const exportFileLimit = () => new ApiError(422, 'EXPORT_FILE_LIMIT', 'The export is too large. Export a smaller set of issues.');

export async function temporaryExport() {
  const path = join(tmpdir(), 'taskcup-export-' + randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function exportWriter(file: Awaited<ReturnType<typeof temporaryExport>>) {
  let bytes = 0;
  return async (data: string | Buffer) => {
    bytes += Buffer.byteLength(data);
    if (bytes > maxExportBytes) throw exportFileLimit();
    await file.writeFile(data);
  };
}

export async function packageExport(
  source: Readable,
  document: string,
  parts: Readonly<Record<string, string>>,
  signal: AbortSignal,
) {
  const output = await temporaryExport();
  try {
    const zip = new ZipFile();
    for (const [name, data] of Object.entries(parts)) zip.addBuffer(Buffer.from(data), name);
    zip.addReadStream(source, document);
    zip.end();
    const write = exportWriter(output);
    const target = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        void write(chunk).then(() => callback(), callback);
      },
    });
    const failed = (error: Error) => target.destroy(error);
    zip.on('error', failed);
    await pipeline(zip.outputStream, target, {signal});
    zip.off('error', failed);
    return output;
  } catch (error) {
    source.destroy();
    await output.close();
    throw error;
  }
}
