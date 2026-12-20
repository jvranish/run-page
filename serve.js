/**
 * A static file server for --serve: one directory, on a free port of
 * 127.0.0.1, for as long as the page runs. Each run gets its own, so runs
 * from different directories (or worktrees) can't see each other's files.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

/** @type {Record<string, string>} */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.wgsl': 'text/wgsl; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
};

/**
 * Serve a directory until the returned close() is called
 * @param {string} dir - The directory to serve
 * @returns {Promise<{ origin: string, close: () => Promise<void> }>}
 */
async function serveDirectory(dir) {
  const root = await fs.promises.realpath(path.resolve(dir));
  if (!(await fs.promises.stat(root)).isDirectory()) {
    throw new Error(`Not a directory: ${root}`);
  }

  const server = http.createServer((req, res) => {
    respond(root, req, res).catch(err => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(err && err.message));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server has no port');

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      // Connections the browser keeps alive would hold close() open
      server.closeAllConnections();
    }),
  };
}

/**
 * Answer one request with a file under root, its index.html, or a 404
 * @param {string} root - Real path of the served directory
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function respond(root, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const notFound = () => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end(req.method === 'HEAD' ? undefined : `Not found: ${req.url}`);
  };

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  // Nothing hidden (.git and the like) and nothing outside the root
  if (pathname.includes('\0') || pathname.split('/').some(part => part.startsWith('.'))) {
    notFound();
    return;
  }

  let file = path.join(root, pathname);
  let stat;
  try {
    file = await fs.promises.realpath(file);
    if (file !== root && !file.startsWith(root + path.sep)) {
      notFound();
      return;
    }
    stat = await fs.promises.stat(file);
    if (stat.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = await fs.promises.stat(file);
    }
  } catch {
    notFound();
    return;
  }
  if (!stat.isFile()) {
    notFound();
    return;
  }

  res.writeHead(200, {
    'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).on('error', err => res.destroy(err)).pipe(res);
}

module.exports = { serveDirectory };
