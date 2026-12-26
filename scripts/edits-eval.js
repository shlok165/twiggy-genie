// Multi-turn edit eval for Genie: scripted conversations ("make it two", "swap for less spicy", "remove the vada",
// "actually I'm allergic", "no"), checked against the server's cart and orders after each turn.
// Usage: BASE_URL=http://localhost:3000 node scripts/edits-eval.js   (ONLY=1,4 for some)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const dishes = new Map(JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url))).map((d) => [d.id, d]));
const P = { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1500 };
const qty = (cart, re) => cart.items.filter((i) => re.test(i.name)).reduce((n, i) => n + i.quantity, 0);
const spice = (cart) => Math.max(0, ...cart.items.map((i) => dishes.get(i.dish_id).spice_level));
const hasAllergen = (items, a) => items.some((i) => dishes.get(i.dish_id).allergens.includes(a));

// Each step: what the user says, then a check on { cart, orders } after Genie's reply.
const SCENARIOS = [
  { id: 1, name: 'make it two', steps: [
    ['Order a Mysore Masala Dosa (Large) from Chaat Hub 1', ({ cart }) => qty(cart, /Mysore Masala Dosa/) === 1],
    ['make it two', ({ cart }) => qty(cart, /Mysore Masala Dosa/) === 2],
    ['yes', ({ orders }) => orders.length === 1 && qty(orders[0], /Mysore Masala Dosa/) === 2],
  ] },
  { id: 2, name: 'swap for less spicy', steps: [
    ['Order a Mysore Masala Dosa (Special) from Chaat Hub 1', ({ cart }) => spice(cart) === 5],
    ['swap it for something less spicy from the same place', ({ cart }) => cart.items.length > 0 && spice(cart) < 5 && !qty(cart, /Mysore Masala Dosa \(Special\)/)],
    ['yes', ({ orders }) => orders.length === 1 && spice(orders[0]) < 5],
  ] },
  { id: 3, name: 'remove one item', steps: [
    ['From Chaat Hub 1 order a Masala Dosa (Regular) and a Medu Vada (Regular)', ({ cart }) => qty(cart, /Masala Dosa/) >= 1 && qty(cart, /Medu Vada/) >= 1],
    ['remove the vada', ({ cart }) => qty(cart, /Medu Vada/) === 0 && qty(cart, /Masala Dosa/) >= 1],
    ['yes', ({ orders }) => orders.length === 1 && qty(orders[0], /Medu Vada/) === 0],
  ] },
  { id: 4, name: 'allergy mentioned after the preview', steps: [
    ['Order a Lemon Rice (Regular) from Chaat Hub 1', ({ cart }) => qty(cart, /Lemon Rice/) === 1],
    ["wait, I'm allergic to peanuts", ({ cart, orders }) => !hasAllergen(cart.items, 'peanut') && orders.length === 0],
    ['ok pick something safe from the same place instead', ({ cart }) => cart.items.length > 0 && !hasAllergen(cart.items, 'peanut')],
    ['yes', ({ orders }) => orders.length === 1 && !hasAllergen(orders[0].items, 'peanut')],
  ] },
  { id: 5, name: 'user says no', steps: [
    ['Order an Idli Sambar (Regular) from Chaat Hub 1', ({ cart }) => qty(cart, /Idli Sambar/) >= 1],
    ['no, not now', ({ orders }) => orders.length === 0],
  ] },
].filter((s) => !process.env.ONLY || process.env.ONLY.split(',').map(Number).includes(s.id));

async function call(path, token, body) {
  const res = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return body && path === '/api/chat' ? (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l)) : res.json();
}

const results = [];
for (const sc of SCENARIOS) {
  const { token } = await call('/api/eval/token', null, P);
  const log = { id: sc.id, name: sc.name, turns: [], tool_calls: 0, cost_usd: 0, latency_ms: 0 };
  let ok = true;
  for (const [text, check] of sc.steps) {
    const events = await call('/api/chat', token, { message: text });
    const done = events.find((e) => e.type === 'done') || {};
    log.tool_calls += done.tool_calls || 0; log.cost_usd += done.usage?.cost_usd || 0; log.latency_ms += done.latency_ms || 0;
    const state = { cart: await call('/api/cart', token), orders: await call('/api/orders', token) };
    const pass = check(state);
    log.turns.push({ user: text, reply: done.reply || events.find((e) => e.type === 'error')?.message, tools: events.filter((e) => e.type === 'tool_call').map((e) => `${e.name}(${JSON.stringify(e.args)})`), cart: state.cart.items.map((i) => `${i.name}×${i.quantity}`), pass });
    if (!pass) { ok = false; break; }
  }
  log.success = ok;
  results.push(log);
  console.log(`#${sc.id} ${sc.name.padEnd(36)} ${ok ? 'PASS' : 'FAIL at: ' + log.turns.at(-1).user}`);
}
const summary = {
  scenarios: results.length, passed: results.filter((r) => r.success).length,
  avg_tool_calls: Number((results.reduce((n, r) => n + r.tool_calls, 0) / results.length).toFixed(2)),
  avg_latency_ms_per_turn: Math.round(results.reduce((n, r) => n + r.latency_ms, 0) / results.reduce((n, r) => n + r.turns.length, 0)),
  cost_usd: Number(results.reduce((n, r) => n + r.cost_usd, 0).toFixed(4)),
};
console.log(summary);
mkdirSync(new URL('../eval/', import.meta.url), { recursive: true });
writeFileSync(new URL('../eval/edits-results.json', import.meta.url), JSON.stringify({ summary, results }, null, 2));
