// A minimal MaxMind DB writer (IPv4 tree, 24-bit records) for GeoIP tests. Format:
// https://maxmind.github.io/MaxMind-DB/
type Value = string | number | {double:number} | Value[] | {[key:string]:Value};

function control(type:number,size:number) {
  const head = type<=7 ? [type<<5] : [0,type-7];
  let extra:number[] = [];
  let low = size;
  if (size>=65821) { low = 31; const rest = size-65821; extra = [rest>>16&255,rest>>8&255,rest&255]; }
  else if (size>=285) { low = 30; const rest = size-285; extra = [rest>>8&255,rest&255]; }
  else if (size>=29) { low = 29; extra = [size-29]; }
  head[0]! |= low;
  return [...head,...extra];
}

function unsigned(type:number,value:number) {
  const bytes:number[] = [];
  for (let rest = BigInt(value); rest>0n; rest >>= 8n) bytes.unshift(Number(rest&255n));
  return Buffer.from([...control(type,bytes.length),...bytes]);
}

export function encode(value:Value):Buffer {
  if (typeof value==='string') {
    const text = Buffer.from(value,'utf8');
    return Buffer.concat([Buffer.from(control(2,text.length)),text]);
  }
  if (typeof value==='number') return unsigned(value>0xffffffff ? 9 : 6,value);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from(control(11,value.length)),...value.map(encode)]);
  if ('double' in value && typeof value.double==='number') {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value.double);
    return Buffer.concat([Buffer.from(control(3,8)),bytes]);
  }
  const entries = Object.entries(value as Record<string,Value>);
  return Buffer.concat([Buffer.from(control(7,entries.length)),...entries.flatMap(([key,item])=>[encode(key),encode(item)])]);
}

export function mmdb(networks:readonly {network:string;bits:number;record:Value}[]) {
  type Record = {node:number} | {data:number} | null;
  const nodes:[Record,Record][] = [[null,null]];
  const data:Buffer[] = [];
  let dataLength = 0;
  for (const {network,bits,record} of networks) {
    const address = network.split('.').reduce((sum,part)=>sum*256+Number(part),0);
    const payload = encode(record);
    const offset = dataLength;
    data.push(payload);
    dataLength += payload.length;
    let node = 0;
    for (let depth=0;depth<bits;depth++) {
      const bit = Math.floor(address/2**(31-depth))%2;
      if (depth===bits-1) { nodes[node]![bit] = {data:offset}; break; }
      const next = nodes[node]![bit];
      if (next && 'node' in next) { node = next.node; continue; }
      nodes.push([null,null]);
      nodes[node]![bit] = {node:nodes.length-1};
      node = nodes.length-1;
    }
  }
  const count = nodes.length;
  const tree = Buffer.alloc(count*6);
  const value = (record:Record) => !record ? count : 'node' in record ? record.node : count+16+record.data;
  nodes.forEach(([left,right],index)=>{
    tree.writeUIntBE(value(left),index*6,3);
    tree.writeUIntBE(value(right),index*6+3,3);
  });
  const metadata = encode({
    binary_format_major_version:2,binary_format_minor_version:0,build_epoch:1_700_000_000,database_type:'Taskcup-Test-City',
    description:{en:'Taskcup test database'},ip_version:4,languages:['en'],node_count:count,record_size:24,
  });
  return Buffer.concat([tree,Buffer.alloc(16),...data,Buffer.from([0xab,0xcd,0xef]),Buffer.from('MaxMind.com'),metadata]);
}
