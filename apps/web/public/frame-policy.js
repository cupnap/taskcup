const framePolicy = document.createElement('meta');
framePolicy.httpEquiv = 'Content-Security-Policy';
framePolicy.content = 'frame-src ' + [
  '/api/plugins/frames/', '/attachment-frame', '/api/links/embed-frame', '/project-archive-download/',
].map(path => location.origin + path).join(' ');
document.head.append(framePolicy);
