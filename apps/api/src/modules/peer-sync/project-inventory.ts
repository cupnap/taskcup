import type {Database} from '../../core';
import {SourceFailure,type InventoryPage,type InventoryProgress,type SourceCheckpoint,type SourceIssuePage} from './project-source';

// A part of an inventory stays usable this long.
const inventoryLife='1 hour';
// Saved in place of a listing cursor once the listing has ended.
const changesMark='changes:';
type Changes=SourceCheckpoint & {watermark:string;gone:string[]};
type Saved={ids:Set<string>;pages:InventoryPage[];changes?:Changes};

// The inventory of a source that limits requests is read over several attempts to disconnect, and every page is kept until the
// last of them. The project moves on between two attempts, so unless the source renews the list itself, the changes since its
// start are read as well, until one reading of them ends without another interruption.
export class ProjectInventory {
  private saved=0;
  private watermark:string|null=null;
  constructor(private readonly db:Database,private readonly siteId:string) {}

  clear() {
    return this.drop(0);
  }

  private drop(keep:number) {
    return this.db.pool.query(`DELETE FROM peer_project_cutover_pages WHERE site_id=$1
      AND page NOT IN (SELECT page FROM peer_project_cutover_pages WHERE site_id=$1 ORDER BY page LIMIT $2)`,[this.siteId,keep]);
  }

  advanced() {
    return this.saved>0;
  }

  async complete(list:(progress:InventoryProgress)=>Promise<Set<string>>,changes:(cursor:SourceCheckpoint)=>Promise<SourceIssuePage>) {
    const saved=await this.read();
    if (saved.changes) return this.finish(saved.ids,saved.changes,changes);
    let pages=saved.pages,resumed=pages.length>0;
    const ids=await list({read:async()=>pages,save:(found,next,watermark)=>this.save(found,next,watermark),
      restart:async(keep=0)=>{
        await this.drop(keep);
        pages=pages.slice(0,keep);
        resumed=pages.length>0;
      },renewed:()=>{resumed=false;}});
    if (!resumed) return ids;
    // Only a listing that tells its own start can be completed with what changed since.
    if (this.watermark===null) throw new SourceFailure('incomplete-search');
    const start={page:null,watermark:this.watermark,gone:[]};
    await this.write([...ids],start);
    return this.finish(ids,start,changes);
  }

  private async finish(ids:Set<string>,from:Changes,read:(cursor:SourceCheckpoint)=>Promise<SourceIssuePage>) {
    let cursor=from,whole=cursor.page===null;
    for (;;) {
      const result=await read({page:cursor.page,watermark:cursor.watermark});
      if (result.problems?.length) throw new SourceFailure('incomplete-search');
      const found=result.items.filter(issue=>issue.availability==='available').map(issue=>issue.id);
      const gone=result.items.filter(issue=>issue.availability!=='available').map(issue=>issue.id);
      for (const id of found) ids.add(id);
      for (const id of gone) ids.delete(id);
      if (result.next===null && whole) return ids;
      if (result.next!==null && result.next===cursor.page) throw new SourceFailure('invalid-cursor');
      if (result.next===null) whole=true;
      cursor={page:result.next,watermark:(result.next===null?result.watermark:null)??cursor.watermark,gone};
      await this.write(found,cursor);
    }
  }

  private async read():Promise<Saved> {
    const {rows}=await this.db.pool.query<{ids:string[];next:string;age:number;expired:boolean}>(`SELECT ids,next,
      extract(epoch FROM clock_timestamp()-read_at)*1000 AS age,
      min(read_at) OVER ()<clock_timestamp()-$2::interval AS expired FROM peer_project_cutover_pages WHERE site_id=$1 ORDER BY page`,[this.siteId,inventoryLife]);
    const ids=new Set<string>();
    if (rows[0]?.expired) {
      await this.clear();
      return {ids,pages:[]};
    }
    let changes:Changes|undefined;
    for (const row of rows) {
      const mark=row.next.startsWith(changesMark);
      // The first record of the changes holds the whole list: pages a source replaced by listing the tasks again do not count.
      if (mark && !changes) ids.clear();
      for (const id of row.ids) ids.add(id);
      changes=mark?JSON.parse(row.next.slice(changesMark.length)) as Changes:undefined;
      for (const id of changes?.gone??[]) ids.delete(id);
    }
    return {ids,pages:rows.map(({ids,next,age})=>({ids,next,age:Number(age)})),...changes&&{changes}};
  }

  private async save(ids:string[],next:string|null,watermark:string|null) {
    this.watermark=watermark;
    if (next!==null) await this.insert(ids,next);
  }

  private write(ids:string[],changes:Changes) {
    return this.insert(ids,changesMark+JSON.stringify(changes));
  }

  private async insert(ids:string[],next:string) {
    await this.db.pool.query(`INSERT INTO peer_project_cutover_pages(site_id,page,ids,next)
      SELECT $1,coalesce(max(page),0)+1,$2,$3 FROM peer_project_cutover_pages WHERE site_id=$1 ON CONFLICT DO NOTHING`,[this.siteId,ids,next]);
    this.saved++;
  }
}
