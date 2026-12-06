// Entry point for Vercel: every path is rewritten here (see vercel.json) and handled by the shared app.
// Classic Node (req, res) handler: the most widely supported Vercel function shape.
let handler, initError;
const ready = Promise.all([import('../lib/core.mjs'), import('../lib/page.gen.mjs')])
  .then(([app, page]) => { handler = app.makeHandler(page.default); })
  .catch(e => { initError = e; console.error('init failed', e); });

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  if (req.body !== undefined && req.body !== null) { // Vercel may have parsed it already
    if (Buffer.isBuffer(req.body) || typeof req.body === 'string') return req.body;
    return JSON.stringify(req.body);
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

export default async function vercelHandler(req, res) {
  await ready;
  if (!handler) {
    res.statusCode = 500;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('Сервер не запустился: ' + (initError?.message || 'unknown'));
    return;
  }
  const u = new URL(req.url || '/', 'http://localhost');
  // vercel.json passes the original path as ?__p=…; restore it and the public host before routing.
  const p = u.searchParams.get('__p');
  if (p !== null) { u.searchParams.delete('__p'); u.pathname = p.startsWith('/') ? p : '/' + p; }
  const h = req.headers;
  const host = h['x-forwarded-host'] || h.host || 'localhost';
  const proto = String(h['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const url = new URL(u.pathname + u.search, `${proto}://${host}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) headers.append(k, String(one));
  }
  const response = await handler.fetch(new Request(url, { method: req.method, headers, body: await readBody(req) }));
  res.statusCode = response.status;
  for (const [k, v] of response.headers) res.setHeader(k, v);
  res.end(Buffer.from(await response.arrayBuffer()));
}
