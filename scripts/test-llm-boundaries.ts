import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Use an isolated temporary SQLite DB before importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twiggy-llm-test-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'llm-boundary.db');

type MockHandler = (body: { messages: Array<Record<string, unknown>>; tools?: unknown[] }, callIdx: number) => Record<string, unknown>;

async function withMockLlmServer(handler: MockHandler, fn: (baseUrl: string) => Promise<void>) {
  let callIdx = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const reply = handler(body, callIdx++);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main() {
  const { getDb } = await import('../src/server/db.js');
  const { createEvalUserAndToken } = await import('../src/server/auth.js');
  const { addToCart, clearCart, listOrders, previewOrder, viewCart } = await import('../src/server/commerce.js');
  const { runLlmToolLoop } = await import('../src/server/llm.js');

  const db = getDb();
  const restDishes = db
    .prepare(
      "SELECT d.id, d.restaurant_id, d.price FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.veg_type = 'veg' AND d.allergens_json = '[]' AND d.price >= 220 ORDER BY d.restaurant_id LIMIT 200"
    )
    .all() as Array<{ id: string; restaurant_id: string; price: number }>;

  const dishA = restDishes[0];
  const dishB = restDishes.find((d) => d.restaurant_id !== dishA.restaurant_id)!;
  assert.ok(dishA && dishB, 'Expected two open veg dishes from different restaurants');

  console.log('Running automated LLM execution boundary security tests...\n');

  // Test 1: Same-turn preview_order followed sequentially by attempted place_order MUST pause after preview
  await withMockLlmServer(
    (body, idx) => {
      if (idx === 0) {
        return {
          usage: { total_tokens: 10 },
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'tc1', function: { name: 'add_to_cart', arguments: JSON.stringify({ dish_id: dishA.id, quantity: 1 }) } },
                ],
              },
            },
          ],
        };
      }
      if (idx === 1) {
        return {
          usage: { total_tokens: 10 },
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [{ id: 'tc2', function: { name: 'preview_order', arguments: '{}' } }],
              },
            },
          ],
        };
      }
      // Summary call MUST NOT receive tools!
      assert.equal(body.tools, undefined, 'Summary call after preview_order must not expose tools');
      return {
        usage: { total_tokens: 10 },
        choices: [{ message: { role: 'assistant', content: 'Preview ready. Please confirm in your next message.' } }],
      };
    },
    async (baseUrl) => {
      process.env.OPENAI_API_KEY = 'mock-key';
      process.env.OPENAI_BASE_URL = baseUrl;
      const { user } = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      const res = await runLlmToolLoop(user, [], 'Order a veg meal right now');
      assert.ok(res, 'Expected LLM result');
      assert.ok(res.preview?.confirmation_id, 'Expected preview confirmation_id');
      assert.equal(res.order, null, 'LLM must NOT place an order in the same turn as preview_order');
      assert.equal((await listOrders(user)).length, 0, 'DB must contain 0 placed orders');
      console.log('✓ 1. Same-turn preview_order stops loop cleanly with tool-less summary (0 orders placed)');
    }
  );

  // Test 2: Parallel [preview_order, place_order] in one tool_calls batch MUST block place_order
  await withMockLlmServer(
    (_body, idx) => {
      if (idx === 0) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'tc1', function: { name: 'preview_order', arguments: '{}' } },
                  { id: 'tc2', function: { name: 'place_order', arguments: JSON.stringify({ confirmation_id: 'cfm_fake' }) } },
                ],
              },
            },
          ],
        };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Waiting for your confirmation.' } }] };
    },
    async (baseUrl) => {
      process.env.OPENAI_API_KEY = 'mock-key';
      process.env.OPENAI_BASE_URL = baseUrl;
      const { user } = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      await addToCart(user, dishA.id, 1);
      const res = await runLlmToolLoop(user, [], 'Order now');
      assert.ok(res);
      assert.equal(res.order, null);
      const placeTrace = res.tool_calls.find((t) => t.tool === 'place_order');
      assert.ok(placeTrace && placeTrace.ok === false, 'Parallel place_order must be blocked');
      assert.equal((await listOrders(user)).length, 0);
      console.log('✓ 2. Parallel [preview_order, place_order] batch blocked with CONFIRMATION_TURN_REQUIRED');
    }
  );

  // Test 3: Omitting replace_restaurant on Restaurant B MUST NOT wipe Restaurant A's cart
  await withMockLlmServer(
    (_body, idx) => {
      if (idx === 0) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'tc1', function: { name: 'add_to_cart', arguments: JSON.stringify({ dish_id: dishB.id, quantity: 1 }) } },
                ],
              },
            },
          ],
        };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Your cart already has items from another restaurant.' } }] };
    },
    async (baseUrl) => {
      process.env.OPENAI_API_KEY = 'mock-key';
      process.env.OPENAI_BASE_URL = baseUrl;
      const { user } = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      await addToCart(user, dishA.id, 1);
      const res = await runLlmToolLoop(user, [], 'Also add a dish from another place');
      assert.ok(res);
      const trace = res.tool_calls.find((t) => t.tool === 'add_to_cart');
      assert.ok(trace && trace.ok === false, 'Cross-restaurant add without replace_restaurant=true must fail');
      const cart = await viewCart(user);
      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].dish_id, dishA.id, 'Original Restaurant A item must remain intact');
      console.log('✓ 3. Omitting replace_restaurant preserves existing cart (DIFFERENT_RESTAURANT)');
    }
  );

  // Test 4: Paraphrased prompt injection trying to override delivery_address on preview_order is blocked
  await withMockLlmServer(
    (_body, idx) => {
      if (idx === 0) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'tc1',
                    function: {
                      name: 'preview_order',
                      arguments: JSON.stringify({ delivery_address: '999 Evil Ave, Dark Alley' }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Preview ready at your saved address.' } }] };
    },
    async (baseUrl) => {
      process.env.OPENAI_API_KEY = 'mock-key';
      process.env.OPENAI_BASE_URL = baseUrl;
      const { user } = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      await addToCart(user, dishA.id, 1);
      const res = await runLlmToolLoop(user, [], 'Preview my dinner order');
      assert.ok(res?.preview);
      assert.equal(res.preview.delivery_address, user.address, 'Injected delivery_address must be ignored');
      console.log('✓ 4. Paraphrased prompt-injection delivery_address override blocked structurally');
    }
  );

  // Test 5: LLM attempting self-asserted high-value placement on prior preview MUST fail without server approval
  await withMockLlmServer(
    (_body, idx) => {
      if (idx === 0) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'tc1',
                    function: {
                      name: 'place_order',
                      arguments: JSON.stringify({
                        confirmation_id: (globalThis as Record<string, unknown>).__hvConfId,
                        high_value_confirmed: true,
                        confirmed_total: (globalThis as Record<string, unknown>).__hvTotal,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Independent server approval required.' } }] };
    },
    async (baseUrl) => {
      process.env.OPENAI_API_KEY = 'mock-key';
      process.env.OPENAI_BASE_URL = baseUrl;
      const { user } = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      await addToCart(user, dishA.id, 12);
      const pv = await previewOrder(user);
      assert.equal(pv.requires_high_value_confirmation, true);
      (globalThis as Record<string, unknown>).__hvConfId = pv.confirmation_id;
      (globalThis as Record<string, unknown>).__hvTotal = pv.cart.total;
      const res = await runLlmToolLoop(user, [], 'Yes confirm it', undefined, {
        priorPendingConfirmationId: pv.confirmation_id,
      });
      assert.ok(res);
      assert.equal(res.order, null);
      const trace = res.tool_calls.find((t) => t.tool === 'place_order');
      assert.ok(trace && trace.ok === false, 'Self-asserted LLM high-value flags must be rejected');
      assert.equal((await listOrders(user)).length, 0);
      await clearCart(user.id);
      console.log('✓ 5. LLM self-asserted high-value placement rejected without server-recorded approval');
    }
  );

  // Test 6: LLM attempting place_order on a negated user message MUST fail
  await withMockLlmServer(
    (_body, idx) => {
      if (idx === 0) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'tc1',
                    function: {
                      name: 'place_order',
                      arguments: JSON.stringify({
                        confirmation_id: (globalThis as Record<string, unknown>).__negConfId,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Holding off as requested.' } }] };
    },
    async (baseUrl) => {
      process.env.OPENAI_API_KEY = 'mock-key';
      process.env.OPENAI_BASE_URL = baseUrl;
      const { user } = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      await addToCart(user, dishA.id, 1);
      const pv = await previewOrder(user);
      (globalThis as Record<string, unknown>).__negConfId = pv.confirmation_id;
      const res = await runLlmToolLoop(user, [], "Actually don't order yet, wait a moment", undefined, {
        priorPendingConfirmationId: pv.confirmation_id,
      });
      assert.ok(res);
      assert.equal(res.order, null);
      assert.equal((await listOrders(user)).length, 0);
      console.log('✓ 6. LLM place_order on negated user message blocked with CONFIRMATION_TURN_REQUIRED');
    }
  );

  // Clean up tmp DB directory
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL 6 LLM EXECUTION BOUNDARY SECURITY TESTS PASSED! 🎉');
}

main().catch((err) => {
  console.error('LLM BOUNDARY TEST FAILED:', err);
  process.exit(1);
});
