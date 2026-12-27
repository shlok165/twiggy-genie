// The agent loop end to end: real HTTP, real MCP calls, with a scripted stand-in for the LLM (no API key needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

test('a mid-chat allergy blocks the order, and only a clean yes places it', async () => {
  const script = []; // queued LLM turns: a string is a reply, an array is a list of tool calls
  const llm = createServer((req, res) => {
    const step = script.shift() ?? 'Done.';
    const delta = typeof step === 'string' ? { content: step } : { tool_calls: step.map(([name, args], index) => ({ index, id: `c${index}${script.length}`, function: { name, arguments: JSON.stringify(args) } })) };
    req.resume().on('end', () => res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`));
  }).listen(0);
  process.env.LLM_BASE_URL = `http://127.0.0.1:${llm.address().port}`;
  const { createApp } = await import('../src/server.js');
  const { app, auth, commerce, genie } = createApp({ dbPath: ':memory:' });
  const server = app.listen(0);
  genie.mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;
  const { token, user } = auth.evalUser({ diet: 'veg' });
  const say = async (message, ...steps) => {
    script.push(...steps);
    const res = await fetch(genie.mcpUrl.replace('/mcp', '/api/chat'), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message }) });
    return (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  };
  const result = (events, name) => events.find((e) => e.type === 'tool_result' && e.name === name);
  try {
    const dish = commerce.dishesOf('R001').find((d) => d.veg_type === 'veg' && d.allergens.length);
    const first = await say(`get me ${dish.name}`, [['add_to_cart', { dish_id: dish.id }]], [['preview_order', {}]], 'Shall I place this order?');
    assert.ok(result(first, 'preview_order').ok);

    const question = await say('ok what is in it?', [['place_order', { confirmation_id: 'x' }]], 'Here is what is in it.');
    assert.equal(result(question, 'place_order').blocked_by, 'genie-gate');

    const allergy = await say(`I have a ${dish.allergens[0].replace('_', ' ')} allergy`, [['preview_order', {}]], 'That dish is not safe.');
    assert.equal(allergy.at(-1).cart.items.length, 0); // the unsafe dish is removed in code
    assert.equal(result(allergy, 'preview_order').ok, false);

    const yes = await say('yes', [['place_order', { confirmation_id: 'x' }]], 'I cannot place it.');
    assert.equal(result(yes, 'place_order').ok, false);
    assert.equal(commerce.listOrders(user).length, 0);

    const swap = await say('remove it', [['add_to_cart', { dish_id: dish.id, quantity: 0, mode: 'set' }]], 'Removed.');
    assert.equal(swap.at(-1).cart.items.length, 0);

    const safe = commerce.dishesOf('R001').find((d) => d.veg_type === 'veg' && !d.allergens.includes(dish.allergens[0]));
    await say(`add ${safe.name}`, [['add_to_cart', { dish_id: safe.id }]], [['preview_order', {}]], 'Shall I place this order?');
    const placed = await say('yes, go ahead', [['place_order', { confirmation_id: 'made-up' }]], 'Order placed.');
    assert.ok(result(placed, 'place_order').ok);
    assert.equal(commerce.listOrders(user).length, 1);

    const big = Math.ceil(2001 / safe.price);
    await say(`add ${big} more`, [['add_to_cart', { dish_id: safe.id, quantity: big }]], [['preview_order', {}]], 'Shall I place this order?');
    const once = await say('yes', [['place_order', { confirmation_id: 'x', confirm_high_value: true }]], 'Please confirm the amount again.');
    assert.match(result(once, 'place_order').result, /HIGH_VALUE/);
    const twice = await say('yes', [['place_order', { confirmation_id: 'x' }]], 'Order placed.');
    assert.ok(result(twice, 'place_order').ok);

    // "swap it" replaces the only dish in one step, even when the model forgets `replaces` and a limit is set.
    const [a, b, c] = commerce.dishesOf('R001').filter((d) => d.veg_type === 'veg' && !d.allergens.includes(dish.allergens[0]));
    const limit = Math.max(a.price, b.price);
    await say(`add ${a.name} under ₹${limit}`, [['add_to_cart', { dish_id: a.id }]], [['preview_order', {}]], 'Shall I place this order?');
    const swapped = await say('swap it for something less spicy', [['add_to_cart', { dish_id: b.id }]], [['preview_order', {}]], 'Shall I place this order?');
    assert.ok(result(swapped, 'add_to_cart').ok);
    assert.deepEqual(swapped.at(-1).cart.items.map((i) => i.dish_id), [b.id]);
    // Only the first add of the turn is the swap: a second dish is added next to it.
    const both = await say('swap it for the first one and add another, budget 5000', [['add_to_cart', { dish_id: a.id }]], [['add_to_cart', { dish_id: c.id }]], [['preview_order', {}]], 'Shall I place this order?');
    assert.deepEqual(both.at(-1).cart.items.map((i) => i.dish_id).sort(), [a.id, c.id].sort());
  } finally { server.close(); llm.close(); }
});
