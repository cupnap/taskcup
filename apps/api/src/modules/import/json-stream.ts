import {ApiError} from '../../core/errors';

const invalid = () => new ApiError(400,'IMPORT_INVALID_JSON','Invalid JSON file');
const nesting = () => new ApiError(400,'IMPORT_INVALID_JSON','Import JSON is nested too deeply');
const tooLarge = () => new ApiError(413,'IMPORT_PARSE_LIMIT','A JSON row exceeds the parser size limit');
const rowLimit = 8*1024*1024;
const whitespace = (char:string|undefined) => char === ' ' || char === '\t' || char === '\r' || char === '\n';

export type JsonPath = readonly (string|number)[];
export type JsonEvent = {path:JsonPath;kind:'value';value:unknown} | {path:JsonPath;kind:'open'|'close';type:'object'|'array'};
type Select = (path:JsonPath) => 'walk'|'capture'|'ignore';

class JsonCursor {
  private chunk = '';
  private index = 0;
  private ended = false;

  constructor(private readonly source:AsyncIterator<string>) {}

  private async fill() {
    while (this.index === this.chunk.length && !this.ended) {
      const next = await this.source.next();
      this.ended = Boolean(next.done);
      this.chunk = next.done ? '' : next.value;
      this.index = 0;
    }
  }

  async next() {
    for (;;) {
      if (this.index === this.chunk.length) await this.fill();
      const char = this.chunk[this.index];
      if (!whitespace(char)) return char;
      this.index++;
    }
  }

  advance() { this.index++; }

  // Scan a single value without allocating tokens for its fields. JSON.parse
  // validates the bounded slice, including escape sequences and delimiters.
  async value(depth:number,key = false):Promise<unknown> {
    const first = await this.next();
    if (!first || (key && first !== '"')) throw invalid();
    const composite = first === '[' || first === '{';
    const string = first === '"';
    let nested = 0;
    let quoted = false;
    let escaped = false;
    let size = 0;
    let done = false;
    const parts:string[] = [];
    while (!done && !this.ended) {
      const start = this.index;
      for (;this.index<this.chunk.length;this.index++) {
        const char = this.chunk[this.index]!;
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') {
            quoted = false;
            if (string) { this.index++; done = true; break; }
          }
        } else if (char === '"') quoted = true;
        else if (composite && (char === '[' || char === '{')) {
          if (++nested+depth > 32) throw nesting();
        } else if (composite && (char === ']' || char === '}')) {
          if (--nested === 0) { this.index++; done = true; break; }
        } else if (!composite && !string && (whitespace(char) || char === ',' || char === ']' || char === '}')) {
          done = true;
          break;
        }
      }
      size += this.index-start;
      if (size > (key ? 8192 : rowLimit)) throw tooLarge();
      if (this.index > start) parts.push(this.chunk.slice(start,this.index));
      if (!done) await this.fill();
    }
    try { return JSON.parse(parts.join('')) as unknown; }
    catch { throw invalid(); }
  }
}

async function *walk(cursor:JsonCursor,path:JsonPath,select:Select,ignored = false):AsyncGenerator<JsonEvent> {
  if (path.length >= 32) throw nesting();
  const mode = ignored ? 'ignore' : select(path);
  const start = await cursor.next();
  if (mode === 'capture' || (start !== '{' && start !== '[')) {
    const value = await cursor.value(path.length);
    if (mode !== 'ignore') yield {path,kind:'value',value};
    return;
  }
  const type = start === '{' ? 'object' : 'array';
  const end = type === 'object' ? '}' : ']';
  cursor.advance();
  if (mode === 'walk') yield {path,kind:'open',type};
  let index = 0;
  const keys = new Set<string>();
  if (await cursor.next() !== end) for (;;) {
    let key:string|number = index++;
    if (type === 'object') {
      key = await cursor.value(path.length+1,true) as string;
      if (mode === 'walk' && select([...path,key]) !== 'ignore') {
        if (keys.has(key)) throw invalid();
        keys.add(key);
      }
      if (await cursor.next() !== ':') throw invalid();
      cursor.advance();
    }
    yield* walk(cursor,[...path,key],select,mode === 'ignore');
    const next = await cursor.next();
    if (next === end) break;
    if (next !== ',') throw invalid();
    cursor.advance();
  }
  cursor.advance();
  if (mode === 'walk') yield {path,kind:'close',type};
}

export async function *streamJson(chunks:AsyncIterable<string>,select:Select):AsyncGenerator<JsonEvent> {
  const iterator = chunks[Symbol.asyncIterator]();
  try {
    const cursor = new JsonCursor(iterator);
    yield* walk(cursor,[],select);
    if (await cursor.next() !== undefined) throw invalid();
  } finally { await iterator.return?.(); }
}
