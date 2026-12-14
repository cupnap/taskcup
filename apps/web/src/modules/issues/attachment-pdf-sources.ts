// Keep the renderer and worker on matching builds with the browser polyfills.
export { default as renderer } from 'pdfjs-dist/legacy/build/pdf.min.mjs?raw';
export { default as worker } from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw';
