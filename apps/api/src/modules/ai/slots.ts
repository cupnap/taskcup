// Places of the instance for work on AI jobs. A job gives its place away while it waits for something else.
export class Slots {
  private readonly waiting:(()=>void)[]=[];

  constructor(private free:number,private readonly onFree:()=>void) {}

  tryTake() {
    if (!this.free) return false;
    this.free--;
    return true;
  }

  release(wake=true) {
    const next=this.waiting.shift();
    if (next) return next();
    this.free++;
    if (wake) this.onFree();
  }

  async outside<T>(work:()=>Promise<T>) {
    this.release();
    try {
      return await work();
    } finally {
      if (!this.tryTake()) await new Promise<void>(resolve=>{ this.waiting.push(resolve); });
    }
  }
}
