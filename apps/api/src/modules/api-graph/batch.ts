// GraphQL starts sibling resolvers together. Collect their keys before doing
// I/O and keep the result for repeated selections within this operation.
export class GraphBatch<Key, Value> {
  private readonly cache = new Map<string,Promise<Value>>();
  private pending:{keys:Key[];result:Promise<Value[]>}|undefined;

  constructor(private readonly read:(keys:readonly Key[])=>Promise<Value[]>) {}

  load(key:Key):Promise<Value> {
    const cacheKey = JSON.stringify(key);
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    if (!this.pending) {
      const keys:Key[] = [];
      const result = Promise.resolve().then(()=>{
        this.pending = undefined;
        return this.read(keys);
      });
      this.pending = {keys,result};
    }
    const index = this.pending.keys.push(key)-1;
    const value = this.pending.result.then(values=>values[index]!);
    this.cache.set(cacheKey,value);
    return value;
  }
}
