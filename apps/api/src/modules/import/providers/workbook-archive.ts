import {once} from 'node:events';
import type {FileHandle} from 'node:fs/promises';
import {posix as path} from 'node:path';
import {Readable} from 'node:stream';
import {crc32} from 'node:zlib';
import {type Element,type Node} from '@xmldom/xmldom';
import {fromBuffer,fromRandomAccessReader,RandomAccessReader,type Entry,type ZipFile} from 'yauzl';
import {ApiError} from '../../../core/errors';
import {invalidProvider} from './fields';
import {xmlRecords} from './xml-stream';

const workbookDirectoryLimit = 8 * 1024 * 1024;
export type WorkbookLimits = {unpackedBytes:number; sheetRows:number};
export const defaultWorkbookLimits:WorkbookLimits = {unpackedBytes:256 * 1024 * 1024,sheetRows:1_048_576};

export function elements(parent: Element | undefined, tag: string) {
  const output: Element[] = [];
  for (let node = parent?.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as Element).localName === tag) output.push(node as Element);
  }
  return output;
}

export function contents(parent: Element | undefined) {
  if (!parent) return '';
  const parts: string[] = [];
  const queue: Node[] = [parent];
  while (queue.length) {
    const node = queue.pop()!;
    if (node.nodeType === 3 || node.nodeType === 4) parts.push(node.nodeValue ?? '');
    for (let child = node.lastChild; child; child = child.previousSibling) queue.push(child);
  }
  return parts.join('');
}

export function richString(parent: Element | undefined) {
  return elements(parent,'t').map(contents).join('') +
    elements(parent,'r').flatMap(run => elements(run,'t').map(contents)).join('');
}

type Relationship = {id: string; target: string; type: string};

export function relationships(root: Element, from: string): Relationship[] {
  const prefix = path.dirname(from);
  return elements(root,'Relationship').flatMap(edge => {
    const id = edge.getAttribute('Id');
    const type = edge.getAttribute('Type')?.split('/').at(-1);
    const href = edge.getAttribute('Target');
    if (!id || !type || !href || edge.getAttribute('TargetMode') === 'External') return [];
    const target = path.normalize(href.startsWith('/') ? href.slice(1) : path.join(prefix,href));
    if (target.startsWith('../') || /[:\\?#]/u.test(target)) throw invalidProvider();
    return [{id,type,target}];
  });
}

export class WorkbookArchive {
  private inflated = 0;

  constructor(private readonly zip: ZipFile, private readonly entries: Map<string,Entry>, readonly limits: WorkbookLimits) {}

  private async *stream(name: string) {
    const entry = this.entries.get(name);
    if (!entry || entry.isEncrypted()) throw invalidProvider();
    if (entry.uncompressedSize>this.limits.unpackedBytes-this.inflated)
      throw new ApiError(413,'IMPORT_WORKBOOK_UNPACKED_LIMIT','The workbook exceeds the configured unpacked Excel size limit');
    this.inflated += entry.uncompressedSize;
    try {
      const stream = await new Promise<Readable>((resolve,reject) =>
        this.zip.openReadStream(entry,(error,stream) => error ? reject(error) : resolve(stream)));
      let size = 0;
      let checksum = 0;
      const decoder = new TextDecoder('utf-8',{fatal:true});
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > entry.uncompressedSize) throw invalidProvider();
        checksum = crc32(chunk,checksum);
        yield decoder.decode(chunk,{stream:true});
      }
      if (size !== entry.uncompressedSize || checksum !== entry.crc32) throw invalidProvider();
      yield decoder.decode();
    } catch { throw invalidProvider(); }
  }

  async *records(name:string,root:string,recordPath:string[]) {
    let opened = false;
    for await (const node of xmlRecords(this.stream(name),path => {
      if (path.length===1) {
        if (path[0]!==root) throw invalidProvider();
        opened = true;
      }
      return path.length===recordPath.length+1 && recordPath.every((part,index) => part===path[index+1]);
    })) yield node;
    if (!opened) throw invalidProvider();
  }

  async part(name:string,expectedRoot:string) {
    let root:Element|undefined;
    for await (const node of this.records(name,expectedRoot,[])) root = node;
    if (!root) throw invalidProvider();
    return root;
  }
}

class WorkbookFileReader extends RandomAccessReader {
  constructor(private readonly file:FileHandle) { super(); }
  override _readStreamForRange(start:number,end:number) {
    return Readable.from(this.range(start,end),{objectMode:false,highWaterMark:64*1024});
  }

  private async *range(start:number,end:number) {
    for (let position=start;position<end;) {
      const buffer = Buffer.allocUnsafe(Math.min(64*1024,end-position));
      const {bytesRead} = await this.file.read(buffer,0,buffer.length,position);
      if (!bytesRead) return;
      position += bytesRead;
      yield buffer.subarray(0,bytesRead);
    }
  }
}

export async function withWorkbook<T>(source: Buffer|FileHandle, operation: (book: WorkbookArchive) => Promise<T>,
  limits = defaultWorkbookLimits): Promise<T> {
  let zip: ZipFile | undefined;
  const entries = new Map<string,Entry>();
  try {
    const size = Buffer.isBuffer(source) ? source.length : (await source.stat()).size;
    zip = await new Promise<ZipFile>((resolve,reject) => {
      const options = {lazyEntries:true,strictFileNames:true,validateEntrySizes:true,autoClose:false};
      const callback = (error:Error|null,archive:ZipFile) => error ? reject(error) : resolve(archive);
      if (Buffer.isBuffer(source)) fromBuffer(source,options,callback);
      else fromRandomAccessReader(new WorkbookFileReader(source),size,options,callback);
    });
    if (zip.entryCount>8192) throw invalidProvider();
    let directoryBytes = 0;
    for (let index = 0; index < zip.entryCount; index++) {
      const next = once(zip,'entry');
      zip.readEntry();
      const [entry] = await next as [Entry];
      directoryBytes += entry.fileNameLength+entry.extraFieldLength+entry.fileCommentLength;
      if (directoryBytes>workbookDirectoryLimit)
        throw new ApiError(413,'IMPORT_PARSE_LIMIT','The workbook directory exceeds the parser size limit');
      if (entry.fileName.length>4096 || entries.has(entry.fileName)) throw invalidProvider();
      entries.set(entry.fileName,entry);
    }
  } catch (error) {
    zip?.close();
    if (error instanceof ApiError) throw error;
    throw invalidProvider();
  }
  try { return await operation(new WorkbookArchive(zip,entries,limits)); }
  finally { zip.close(); }
}
