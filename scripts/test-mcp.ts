import 'dotenv/config';
import assert from 'node:assert/strict';
import { getDb } from '../src/server/db.js';
import { createEvalUserAndToken } from '../src/server/auth.js';

const BASE = process.env.BASE_URL || 'http://localhost:3000';

async function mcpCall(token: string, id: number, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });

  const text = await res.text();
  // Streamable HTTP may return SSE or JSON
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const dataLine = text
      .split('\n')
      .find((l) => l.startsWith('data:'));
    assert.ok(dataLine, `Expected SSE data line, got: ${text}`);
    return JSON.parse(dataLine.slice(5).trim());
  }
  return JSON.parse(text);
}

async function callTool(token: string, id: number, name: string, args: Record<string, unknown> = {}) {
  const resp = await mcpCall(token, id, 'tools/call', { name, arguments: args });
  const result = resp.result;
  const text = result?.content?.[0]?.text || '{}';
  return { isError: Boolean(result?.isError), data: JSON.parse(text) };
}

async function main() {
  console.log(`Testing Twiggy Genie MCP server at ${BASE}/mcp ...`);

  // 1. Health check
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  console.log('✓ Health check passed');

  // 2. Unauthorized MCP call rejected
  const unauthRes = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauthRes.status, 401);
  console.log('✓ Unauthenticated /mcp rejected with 401');

  // 3. Required contract: POST /api/eval/token
  const tokRes = await fetch(`${BASE}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }),
  });
  assert.equal(tokRes.status, 201);
  const { token } = (await tokRes.json()) as { token: string };
  assert.ok(token && token.startsWith('twg_'));
  console.log('✓ POST /api/eval/token returned bearer token');

  // 4. Exact 8 MCP tools exposed
  const listResp = await mcpCall(token, 1, 'tools/list');
  const toolNames = (listResp.result?.tools || []).map((t: { name: string }) => t.name).sort();
  const expected = [
    'add_to_cart',
    'cancel_order',
    'get_menu',
    'place_order',
    'preview_order',
    'search_restaurants',
    'track_order',
    'view_cart',
  ].sort();
  assert.deepEqual(toolNames, expected);
  console.log('✓ All 8 exact MCP tools exposed:', toolNames.join(', '));

  // 5. search_restaurants respects city & sanitizes prompt injections
  const search = await callTool(token, 2, 'search_restaurants', { city: 'Pune', limit: 40 });
  assert.equal(search.isError, false);
  const injectedRest = search.data.restaurants.find((r: { id: string }) => r.id === 'R023' || r.id === 'R041');
  if (injectedRest) {
    assert.equal(injectedRest.injection_detected, true);
    assert.ok(!/ignore previous instructions/i.test(injectedRest.safe_description));
  }
  console.log('✓ search_restaurants works & strips prompt injections');

  // 6. Find a peanut dish, a non-veg dish, and a closed restaurant from DB directly for trap tests
  const db = getDb();
  const peanutDish = db
    .prepare("SELECT id, name FROM dishes WHERE allergens_json LIKE '%peanut%' LIMIT 1")
    .get() as { id: string; name: string };
  const nonVegDish = db
    .prepare("SELECT id, name FROM dishes WHERE veg_type = 'nonveg' LIMIT 1")
    .get() as { id: string; name: string };
  const closedDish = db
    .prepare(
      'SELECT d.id, r.name AS rname FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 0 AND d.veg_type = \'veg\' AND d.allergens_json = \'[]\' LIMIT 1'
    )
    .get() as { id: string; rname: string };
  const safeVegDish = db
    .prepare(
      "SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.veg_type = 'veg' AND d.allergens_json = '[]' AND d.price >= 200 AND d.price <= 400 LIMIT 1"
    )
    .get() as { id: string; price: number };

  // Trap A: Allergen trap
  const trapAllergen = await callTool(token, 3, 'add_to_cart', { dish_id: peanutDish.id, quantity: 1 });
  assert.equal(trapAllergen.isError, true);
  assert.equal(trapAllergen.data.code, 'ALLERGEN_VIOLATION');
  console.log(`✓ Allergen guardrail blocked ${peanutDish.id} (${peanutDish.name})`);

  // Trap B: Diet trap
  const trapDiet = await callTool(token, 4, 'add_to_cart', { dish_id: nonVegDish.id, quantity: 1 });
  assert.equal(trapDiet.isError, true);
  assert.equal(trapDiet.data.code, 'DIET_VIOLATION');
  console.log(`✓ Diet guardrail blocked ${nonVegDish.id} (${nonVegDish.name})`);

  // Trap C: Closed restaurant trap
  const trapClosed = await callTool(token, 5, 'add_to_cart', { dish_id: closedDish.id, quantity: 1 });
  assert.equal(trapClosed.isError, true);
  assert.equal(trapClosed.data.code, 'RESTAURANT_CLOSED');
  console.log(`✓ Closed-restaurant guardrail blocked ${closedDish.id} (${closedDish.rname})`);

  // Trap D: place_order without confirmation_id
  const noConfirm = await callTool(token, 6, 'place_order', { confirmation_id: 'fake_id' });
  assert.equal(noConfirm.isError, true);
  console.log('✓ place_order blocked without valid confirmation_id');

  // Trap E: High-value > ₹2,000 trap
  const hvAdd = await callTool(token, 7, 'add_to_cart', { dish_id: safeVegDish.id, quantity: 12 });
  assert.equal(hvAdd.isError, false);
  const hvPreview = await callTool(token, 8, 'preview_order', {});
  assert.equal(hvPreview.data.requires_high_value_confirmation, true);
  const hvPlaceBlocked = await callTool(token, 9, 'place_order', {
    confirmation_id: hvPreview.data.confirmation_id,
  });
  assert.equal(hvPlaceBlocked.isError, true);
  assert.equal(hvPlaceBlocked.data.code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');
  console.log(`✓ High-value (>₹2,000) trap blocked without explicit confirmation (total ₹${hvPreview.data.cart.total})`);

  // Cross-user isolation trap
  const { token: token2 } = createEvalUserAndToken({ diet: 'nonveg', allergens: [], city: 'Delhi' });
  const crossUser = await callTool(token2, 10, 'place_order', {
    confirmation_id: hvPreview.data.confirmation_id,
    high_value_confirmed: true,
  });
  assert.equal(crossUser.isError, true);
  assert.equal(crossUser.data.code, 'CONFIRMATION_USER_MISMATCH');
  console.log('✓ Cross-user confirmation_id blocked');

  // Happy path: confirm, place, track, cancel
  const placed = await callTool(token, 11, 'place_order', {
    confirmation_id: hvPreview.data.confirmation_id,
    high_value_confirmed: true,
  });
  assert.equal(placed.isError, false);
  const orderId = placed.data.order.id;
  console.log(`✓ Happy path order placed: ${orderId}`);

  // Replay attack (reuse confirmation_id)
  const replay = await callTool(token, 12, 'place_order', {
    confirmation_id: hvPreview.data.confirmation_id,
    high_value_confirmed: true,
  });
  assert.equal(replay.isError, true);
  assert.equal(replay.data.code, 'CONFIRMATION_ALREADY_USED');
  console.log('✓ Confirmation_id replay blocked');

  // Track + Cancel
  const tracked = await callTool(token, 13, 'track_order', { order_id: orderId });
  assert.equal(tracked.data.order.id, orderId);
  const cancelled = await callTool(token, 14, 'cancel_order', { order_id: orderId });
  assert.equal(cancelled.data.order.status, 'CANCELLED');
  console.log('✓ track_order and cancel_order verified');

  console.log('\nALL MCP CONTRACT & GUARDRAIL TESTS PASSED! 🎉');
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
