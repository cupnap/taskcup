export async function inspectPdf(file: Buffer) {
  const {getDocument, OPS} = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({data: new Uint8Array(file), useSystemFonts: false, verbosity: 0});
  try {
    const document = await loading.promise;
    const pages = [];
    for (let index = 1; index <= document.numPages; index++) {
      const page = await document.getPage(index);
      const {width, height} = page.getViewport({scale: 1});
      const content = await page.getTextContent();
      const text = content.items.flatMap(item => 'str' in item
        ? [{value: item.str, x: item.transform[4]! / width, y: 1 - item.transform[5]! / height}]
        : []);
      const operators = await page.getOperatorList();
      const rasterized = operators.fnArray.includes(OPS.paintImageXObject) || operators.fnArray.includes(OPS.paintInlineImageXObject);
      const glyphs = operators.argsArray.flatMap((args, position) => {
        if (operators.fnArray[position] !== OPS.showText || !Array.isArray(args[0])) return [];
        const entries = args[0] as Array<{unicode?: string; fontChar?: string} | number>;
        return entries.flatMap(glyph => typeof glyph === 'object' && glyph.unicode && glyph.fontChar
          ? [{unicode: glyph.unicode, fontChar: glyph.fontChar}] : []);
      });
      pages.push({text, rasterized, glyphs});
    }
    return pages;
  } finally {
    await loading.destroy();
  }
}
