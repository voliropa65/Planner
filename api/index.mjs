// Entry point for Vercel: every path is rewritten here (see vercel.json) and handled by the shared app.
let handler, initError;
const ready = Promise.all([import('../app.mjs'), import('../page.gen.mjs')])
  .then(([app, page]) => { handler = app.makeHandler(page.default); })
  .catch(e => { initError = e; console.error('init failed', e); });

async function route(req) {
  await ready;
  if (!handler) return new Response('Сервер не запустился: ' + (initError?.message || 'unknown'), { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const u = new URL(req.url);
  // vercel.json passes the original path as ?__p=…; restore it and the public host before routing.
  const p = u.searchParams.get('__p');
  if (p !== null) { u.searchParams.delete('__p'); u.pathname = p.startsWith('/') ? p : '/' + p; }
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host') || u.host;
  const proto = (req.headers.get('x-forwarded-proto') || u.protocol.replace(':', '')).split(',')[0].trim();
  const url = new URL(u.pathname + u.search, `${proto}://${host}`);
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  return handler.fetch(new Request(url, {
    method: req.method,
    headers: req.headers,
    body: hasBody ? await req.arrayBuffer() : undefined,
  }));
}

export const GET = route, POST = route, PUT = route, DELETE = route, HEAD = route;
