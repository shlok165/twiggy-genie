import express from 'express';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ZodError } from 'zod';
import { openDb } from './db.js';
import { Commerce, GuardrailError } from './commerce.js';
import { Auth } from './auth.js';
import { mcpHandler } from './mcp.js';
import { Genie } from './genie.js';

const STATUS = { NOT_FOUND: 404, BAD_CONFIRMATION: 409, USED_CONFIRMATION: 409, EXPIRED_CONFIRMATION: 409, CART_CHANGED: 409, OTHER_RESTAURANT: 409 };

// Weather for suggestions: Open-Meteo (free, no key). Only the city centroid is sent. Cached 30 min per city; any failure = no weather.
const weatherCache = new Map();
async function weather(city, loc) {
  const hit = weatherCache.get(city);
  if (hit && Date.now() - hit.at < 30 * 60e3) return hit.w;
  let w = null;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.lat.toFixed(2)}&longitude=${loc.lng.toFixed(2)}&current=temperature_2m,precipitation,weather_code`, { signal: AbortSignal.timeout(3000) });
    const c = (await r.json()).current;
    const rain = c.precipitation > 0 || (c.weather_code >= 51 && c.weather_code <= 99);
    w = { temp_c: Math.round(c.temperature_2m), condition: rain ? 'rain' : c.temperature_2m >= 32 ? 'hot' : c.temperature_2m <= 18 ? 'cool' : 'pleasant' };
  } catch {}
  weatherCache.set(city, { at: Date.now(), w });
  return w;
}

/** Chips for the chat box: time of day (IST) plus the weather, using dishes that exist in the dataset. */
export function suggestionsFor(hourIST, w) {
  const time = hourIST < 11 ? ['Medu Vada for breakfast', 'a quick dosa'] : hourIST < 16 ? ['a light lunch under ₹300', 'biryani for two'] : hourIST < 22 ? ['something spicy for dinner', 'a dessert under ₹150'] : ['late night snacks', 'something quick in 30 minutes'];
  const byWeather = { rain: ['hot Vada Pav, it is raining', 'Pav Bhaji for the rain'], hot: ['Rasmalai to cool down', 'a light salad'], cool: ['warm Millet Khichdi', 'something spicy to warm up'] }[w?.condition] || [];
  return [...byWeather.slice(0, 1), ...time, 'my usual', 'what did I order last time?'];
}

export function createApp({ dbPath, port = 3000, commerceOptions } = {}) {
  const db = openDb(dbPath);
  const commerce = new Commerce(db, {
    simSecondsPerMinute: Number(process.env.SIM_SECONDS_PER_MINUTE || 2),
    enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === 'true',
    ...commerceOptions,
  });
  const auth = new Auth(db);
  const genie = new Genie({ commerce, mcpUrl: process.env.MCP_SELF_URL || `http://127.0.0.1:${port}/mcp` });
  const events = new EventEmitter().setMaxListeners(0);

  const app = express();
  app.set('trust proxy', 1); // Render terminates TLS: share links must say https
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => { req.body ??= {}; next(); });
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  // Wrap a handler: JSON result, typed errors.
  const h = (fn) => async (req, res) => {
    try { res.json(await fn(req, res)); } catch (e) {
      if (e instanceof GuardrailError) return res.status(STATUS[e.code] || 400).json({ error: e.code, message: e.message });
      if (e instanceof ZodError) return res.status(400).json({ error: 'INVALID_INPUT', message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      if (/invalid email or password/.test(e.message)) return res.status(401).json({ error: 'AUTH', message: e.message });
      if (/already registered|invalid email|password must/.test(e.message)) return res.status(400).json({ error: 'AUTH', message: e.message });
      console.error(e);
      res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong' });
    }
  };
  // Query-string tokens end up in logs, so only EventSource (which cannot send headers) may use one.
  const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || (req.path === '/api/events' ? req.query.token : '');
  const authed = (req, res, next) => {
    req.user = auth.byToken(tokenOf(req));
    if (!req.user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' });
    req.token = tokenOf(req);
    next();
  };

  app.get('/health', (req, res) => res.json({ ok: true, commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || undefined }));
  app.post('/api/signup', h((req) => auth.signup(req.body)));
  app.post('/api/login', h((req) => auth.login(req.body)));
  app.post('/api/eval/token', h((req) => ({ token: auth.evalUser(req.body || {}).token })));

  app.get('/api/suggestions', authed, h(async (req) => {
    const w = await weather(req.user.city, commerce.userLocation(req.user));
    const hour = (new Date().getUTCHours() + 5.5) % 24;
    return { city: req.user.city, weather: w, ideas: suggestionsFor(hour, w) };
  }));
  app.post('/api/logout', authed, h((req) => { auth.revoke(req.token); return { ok: true }; }));
  app.get('/api/profile', authed, h((req) => req.user));
  app.put('/api/profile', authed, h((req) => { genie.reset(req.user); return auth.updateProfile(req.user, req.body); }));

  // Commerce REST API (same service layer as the MCP tools).
  const num = (v) => (v === undefined || v === '' ? undefined : Number(v));
  app.get('/api/restaurants', authed, h((req) => {
    const q = req.query;
    return commerce.searchRestaurants(req.user, {
      query: q.query, cuisine: q.cuisine, city: q.city, max_price: num(q.max_price), min_rating: num(q.min_rating),
      max_eta_minutes: num(q.max_eta_minutes), veg_only: q.veg_only === 'true', min_spice: num(q.min_spice), max_spice: num(q.max_spice),
      open_only: q.open_only !== 'false', limit: num(q.limit),
    });
  }));
  app.get('/api/restaurants/:id/menu', authed, h((req) => commerce.getMenu(req.user, req.params.id)));
  app.get('/api/cart', authed, h((req) => commerce.viewCart(req.user)));
  app.post('/api/cart/items', authed, h((req) => commerce.addToCart(req.user, { dish_id: req.body.dish_id, quantity: req.body.quantity ?? 1, mode: req.body.mode, replace_cart: req.body.replace_cart })));
  app.post('/api/orders/preview', authed, h((req) => commerce.previewOrder(req.user)));
  app.post('/api/orders', authed, h((req) => commerce.placeOrder(req.user, req.body)));
  app.get('/api/orders', authed, h((req) => commerce.listOrders(req.user)));
  app.get('/api/orders/:id', authed, h((req) => commerce.trackOrder(req.user, req.params.id)));
  app.post('/api/orders/:id/cancel', authed, h((req) => commerce.cancelOrder(req.user, req.params.id)));

  // Group orders: the host shares /g/<code>; friends add dishes without an account. Each add runs the host's
  // guardrails (addToCart with the host as user), and only the host can preview and place the order.
  // ponytail: no per-guest rate limit; the code is a 72-bit capability and qty is capped at 10 per add.
  app.post('/api/groups', authed, h((req) => { const { code } = commerce.createGroup(req.user); return { code, url: `${req.protocol}://${req.get('host')}/g/${code}` }; }));
  app.get('/api/groups/mine', authed, h((req) => ({ adds: commerce.groupAdds(req.user) })));
  app.delete('/api/groups', authed, h((req) => { commerce.endGroup(req.user); return { ok: true }; }));
  const host = (req) => { const g = commerce.group(req.params.code); return auth.byId(g.owner_id); };
  app.get('/g/:code', (req, res) => res.sendFile(fileURLToPath(new URL('../public/group.html', import.meta.url))));
  app.get('/api/groups/:code', h((req) => {
    const u = host(req);
    return { host: (u.name || 'Your friend').split(' ')[0], city: u.city, diet: u.diet, cart: commerce.viewCart(u), adds: commerce.groupAdds(u) };
  }));
  app.get('/api/groups/:code/restaurants', h((req) => commerce.searchRestaurants(host(req), { query: String(req.query.query || '').slice(0, 100), open_only: true, limit: 8 })));
  app.get('/api/groups/:code/menu/:rid', h((req) => commerce.getMenu(host(req), req.params.rid)));
  app.post('/api/groups/:code/items', h((req) => {
    const u = host(req);
    const cart = commerce.groupAdd(u, req.params.code, req.body || {});
    events.emit('cart', { user_id: u.id, cart, note: `${String(req.body.guest).trim().slice(0, 40)} added ${commerce.dish(req.body.dish_id).name} to the group order` });
    return cart;
  }));

  // Genie chat: newline-delimited JSON events (text deltas, tool calls, tool results, cart, done).
  app.post('/api/chat', authed, async (req, res) => {
    const message = String(req.body?.message || '').slice(0, 2000).trim();
    if (!message) return res.status(400).json({ error: 'INVALID_INPUT', message: 'message is required' });
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-cache');
    const emit = (e) => res.write(JSON.stringify(e) + '\n');
    try { await genie.chat(req.user, req.token, message, emit); } catch (e) {
      console.error(e);
      emit({ type: 'error', message: e.message });
    }
    res.end();
  });
  app.post('/api/chat/reset', authed, h((req) => { genie.reset(req.user); return { ok: true }; }));

  // Live order status, pushed by the simulator (SSE).
  app.get('/api/events', authed, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const send = (e) => { if (e.user_id === req.user.id) res.write(`event: order\ndata: ${JSON.stringify(e.order)}\n\n`); };
    const sendCart = (e) => { if (e.user_id === req.user.id) res.write(`event: cart\ndata: ${JSON.stringify(e)}\n\n`); };
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    events.on('order', send);
    events.on('cart', sendCart);
    req.on('close', () => { clearInterval(ping); events.off('order', send); events.off('cart', sendCart); });
  });

  app.all('/mcp', mcpHandler(commerce, auth));

  const sim = setInterval(() => { for (const e of commerce.tick()) events.emit('order', e); }, 1000);
  sim.unref();
  return { app, commerce, auth, genie, db };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const { app } = createApp({ port });
  app.listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP: /mcp)`));
}
