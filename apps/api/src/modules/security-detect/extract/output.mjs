const gaps = ['encrypted','embeddedDocument'];

export class ExtractedText {
  parts = [];
  length = 0;
  truncated = false;
  marks = new Set();
  images = false;
  besideBytes = 0;
  besideCut = false;

  constructor(maxText) {
    this.maxText = maxText;
    this.maxBeside = maxText*4;
  }

  append(text) {
    if (!text) return !this.truncated;
    const remaining = this.maxText-this.length;
    if (text.length>remaining) this.truncated = true;
    const accepted = text.slice(0,remaining);
    if (accepted) this.parts.push(accepted);
    this.length += accepted.length;
    return !this.truncated;
  }

  // Every source starts on its own line, so text of different parts never forms one token.
  section(text) {
    if (!text || !/\S/.test(text)) return !this.truncated;
    return this.append((this.parts.length ? '\n' : '')+text);
  }

  // The same text in another form, as the views of a Word document beside its printable runs, has a limit of
  // its own: it neither takes the room of the parts that follow nor stops their reading.
  beside(texts,cut) {
    for (const text of texts) {
      if (!text || !/\S/.test(text)) continue;
      const room = this.maxBeside-this.besideBytes;
      const size = Buffer.byteLength(text);
      if (size>room) cut = true;
      if (room>0) this.parts.push((this.parts.length ? '\n' : '')+(size>room ? Buffer.from(text).subarray(0,room).toString() : text));
      this.besideBytes += Math.min(size,room);
    }
    if (cut) this.besideCut = true;
  }

  // A part that could not be read leaves a mark; encryption outweighs any other gap.
  mark(reason) { this.marks.add(reason); }

  gap() { return gaps.find(reason=>this.marks.has(reason)); }

  text() { return this.parts.join(''); }
}
