import { crc32 } from 'node:zlib';

type SupportEntry = 'health.json' | 'jobs.json' | 'profile.json' | 'logs.json' | 'log-analysis.json';

export function supportZip(entries: Readonly<Record<SupportEntry,unknown>>) {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const [filename,payload] of Object.entries(entries)) {
    const name = Buffer.from(filename);
    const data = Buffer.from(JSON.stringify(payload,null,2)+'\n');
    const checksum = crc32(data);

    // ZIP's stored-file format keeps these small diagnostic files dependency-free.
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(0x21,12);
    local.writeUInt32LE(checksum,14);
    local.writeUInt32LE(data.length,18);
    local.writeUInt32LE(data.length,22);
    local.writeUInt16LE(name.length,26);
    files.push(local,name,data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50,0);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt16LE(0x21,14);
    central.writeUInt32LE(checksum,16);
    central.writeUInt32LE(data.length,20);
    central.writeUInt32LE(data.length,24);
    central.writeUInt16LE(name.length,28);
    central.writeUInt32LE(offset,42);
    directory.push(central,name);
    offset += local.length+name.length+data.length;
    directorySize += central.length+name.length;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(directory.length/2,8);
  end.writeUInt16LE(directory.length/2,10);
  end.writeUInt32LE(directorySize,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...files,...directory,end],offset+directorySize+end.length);
}
