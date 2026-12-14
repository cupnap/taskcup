// Every entry of an Office, ODF or plain ZIP container is read: XML parts as text, other files
// by their bytes. A container is not trusted to list its own parts — the main document of an
// OOXML package can have any name, and extra files ride along unnoticed by Office.
import {createRequire} from 'node:module';
import {Refused,limitsExceeded} from './limits.mjs';
import {classify,decodeText,isMedia,printableRuns} from './bytes.mjs';
import {compound} from './compound.mjs';
import {Relationships,StyleSheet} from './styles.mjs';
import {sections} from './views.mjs';
import {decodeXml,xmlViews} from './xml-text.mjs';

const require = createRequire(import.meta.url);

async function open(yauzlPath,buffer) {
  const yauzl = require(yauzlPath);
  try {
    return await yauzl.fromBufferPromise(buffer,{validateEntrySizes:true,strictFileNames:false,decodeStrings:true});
  } catch {
    throw new Refused('parseError');
  }
}

const peekBytes = 4096;

// Reads one entry within the remaining budget. Media is recognised from its first bytes and not
// inflated further: pictures and fonts carry no text and would only spend the budget.
async function read(zip,entry,budget) {
  const allowance = budget.allowance();
  if (entry.uncompressedSize>allowance) throw limitsExceeded();
  const chunks = [];
  let size = 0;
  let media = false;
  let stream;
  try {
    stream = await zip.openReadStreamPromise(entry);
    for await (const chunk of stream) {
      const peeked = size<peekBytes;
      size += chunk.length;
      if (size>allowance) throw limitsExceeded();
      chunks.push(chunk);
      if (peeked && (size>=peekBytes || size===entry.uncompressedSize) && classify(Buffer.concat(chunks,size).subarray(0,peekBytes))==='media') {
        media = true;
        break;
      }
    }
  } catch (error) {
    throw error instanceof Refused ? error : new Refused('parseError');
  } finally {
    stream?.destroy();
  }
  budget.inflate(size,media ? Math.min(size,entry.compressedSize) : entry.compressedSize);
  return media ? null : Buffer.concat(chunks,size);
}

const xmlName = /\.(?:xml|rels|vml|xhtml|html?|svg|opf|ncx)$/i;
const looksXml = bytes => /^\s*<[?!a-zA-Z]/.test(decodeXml(bytes.subarray(0,512)).replace(/^\uFEFF/,''));
// The preview a package carries of its first page is not a picture inside the document, unless the
// document itself shows it.
const thumbnail = /^(?:Thumbnails\/thumbnail\.png|docProps\/thumbnail\.(?:jpe?g|png|gif|bmp|tiff?|emf|wmf))$/i;
const thumbnailReference = /Thumbnails\/thumbnail\.png|docProps\/thumbnail\./i;
const packageListings = new Set(['_rels/.rels','[Content_Types].xml','META-INF/manifest.xml']);
// ODF encrypts the parts of a package saved with a password and describes that in its manifest; the
// ZIP entries themselves are not encrypted.
const encryptionData = /<(?:[^\s<>/:!?]+:)?encryption-data\b/;
const manifestName = /(?:^|\/)META-INF\/manifest\.xml$/i;

const relationshipsName = /(?:^|\/)_rels\/[^/]*\.rels$/;

// Entries in the order they are read: relationships, the style parts they name, then the rest as stored.
// Styles known before the text decide what it hides in one pass, so the order inside the file costs nothing.
function* inReadingOrder(entries,styles) {
  const pending = [];
  for (const entry of entries) if (relationshipsName.test(entry.fileName)) yield entry; else pending.push(entry);
  const preferred = new Set(styles.preferred);
  yield* pending.filter(entry=>preferred.has(entry.fileName));
  yield* pending.filter(entry=>!preferred.has(entry.fileName));
}

// A listing cut short still gives the entries before the damage; they are read before the archive is refused.
async function listing(zip,budget) {
  const entries = [];
  try {
    for await (const entry of zip.eachEntry()) {
      budget.part();
      if (!entry.fileName.endsWith('/')) entries.push(entry);
    }
    return {entries};
  } catch (error) {
    if (error instanceof Refused) throw error;
    return {entries,damaged:true};
  }
}

export async function archive(context,buffer,depth) {
  const {budget,output,limits,nested} = context;
  const zip = await open(limits.yauzl,buffer);
  const styles = new StyleSheet();
  const relationships = new Relationships();
  let thumbnailSeen = false;
  let thumbnailShown = false;
  try {
    const {entries,damaged} = await listing(zip,budget);
    for (const entry of inReadingOrder(entries,styles)) {
      // Past the text limit only the manifest is still read: encryption outweighs a partial check.
      if (output.truncated && !manifestName.test(entry.fileName)) continue;
      if (entry.isEncrypted()) { output.mark('encrypted'); continue; }
      const bytes = await read(zip,entry,budget);
      if (thumbnail.test(entry.fileName)) thumbnailSeen = true;
      else if (!bytes || isMedia(bytes)) output.images = true;
      if (!bytes) continue;
      if (xmlName.test(entry.fileName) || looksXml(bytes)) {
        const xml = decodeXml(bytes);
        if (encryptionData.test(xml)) output.mark('encrypted');
        if (relationships.read(entry.fileName,xml)) {
          const named = relationships.styleParts();
          if (named) styles.prefer(named);
        }
        if (!packageListings.has(entry.fileName) && thumbnailReference.test(xml)) thumbnailShown = true;
        const views = xmlViews(xml,output.maxText-output.length,styles,entry.fileName);
        sections(output,views);
        output.section(views.attributes);
        continue;
      }
      const kind = classify(bytes);
      if (kind==='text') output.section(decodeText(bytes));
      else if (kind==='zip' || kind==='pdf') await nested(bytes,depth+1);
      else if (kind==='cfb') await compound(context,bytes,part=>nested(part,depth+1));
      else output.section(printableRuns(bytes));
    }
    if (thumbnailSeen && thumbnailShown) output.images = true;
    if (damaged) throw new Refused('parseError');
  } catch (error) {
    throw error instanceof Refused ? error : new Refused('parseError');
  } finally {
    zip.close();
  }
}
