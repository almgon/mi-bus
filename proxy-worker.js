// OPCIONAL: proxy en Cloudflare Workers (gratis) por si la API de la EMT
// bloquea las llamadas desde el navegador (CORS).
// 1. dash.cloudflare.com → Workers & Pages → Create → "Hello World" → pega este código → Deploy.
// 2. En la app: Ajustes › Avanzado › URL base = https://TU-WORKER.workers.dev
// 3. Cambia ALLOWED_ORIGIN por la dirección donde publiques la app.

const ALLOWED_ORIGIN = 'https://TU-USUARIO.github.io';
const TARGET = 'https://openapi.emtmadrid.es';
const PASS_HEADERS = ['accesstoken', 'email', 'password', 'x-clientid', 'passkey', 'content-type'];

export default {
  async fetch(req) {
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': PASS_HEADERS.join(', '),
      'Access-Control-Max-Age': '86400'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    const url = new URL(req.url);
    // solo reenvía rutas de la API de transporte y login
    if (!/^\/v[12]\/(transport|mobilitylabs)\//.test(url.pathname)) return new Response('Not found', { status: 404, headers: cors });

    const headers = new Headers();
    for (const h of PASS_HEADERS) { const v = req.headers.get(h); if (v) headers.set(h, v); }
    const r = await fetch(TARGET + url.pathname + url.search, {
      method: req.method, headers, body: req.method === 'POST' ? await req.text() : undefined
    });
    const out = new Response(r.body, r);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
};
