import { spawn, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twiggy-recovery-test-'));
const dbPath = path.join(tmpDir, 'recovery.db');
const port = 3199;
const baseUrl = `http://127.0.0.1:${port}`;

async function waitForHealth(timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not become healthy on ${baseUrl} within ${timeoutMs}ms`);
}

function startServer(orderStageMs = 1500): ChildProcess {
  return spawn(process.execPath, ['dist/server/server/index.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_PATH: dbPath,
      ORDER_STAGE_MS: String(orderStageMs),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopServer(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.killed) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGKILL');
  });
}

async function main() {
  console.log('Running real process restart durability & lost-response recovery test...\n');

  // --- Phase 1: create token, add dish, preview order, then hard-kill server ---
  let server = startServer(1500);
  try {
    await waitForHealth();

    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 600 }),
    });
    assert.equal(tokRes.status, 200);
    const { token } = (await tokRes.json()) as { token: string };
    assert.ok(token.startsWith('twg_'));

    const restRes = await fetch(`${baseUrl}/api/restaurants?city=Bengaluru&open_only=true&limit=10`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(restRes.status, 200);
    const { restaurants } = (await restRes.json()) as { restaurants: Array<{ id: string }> };
    let dishId: string | null = null;
    for (const r of restaurants) {
      const mRes = await fetch(`${baseUrl}/api/restaurants/${r.id}/menu`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const menu = (await mRes.json()) as { dishes: Array<{ id: string; price: number }> };
      const pick = menu.dishes.find((d) => d.price >= 100 && d.price <= 800);
      if (pick) {
        dishId = pick.id;
        break;
      }
    }
    assert.ok(dishId, 'Expected at least one safe veg dish in Bengaluru');

    const addRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ dish_id: dishId, quantity: 1 }),
    });
    assert.equal(addRes.status, 200);

    const previewRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    });
    assert.equal(previewRes.status, 200);
    const preview = (await previewRes.json()) as { confirmation_id: string };
    assert.ok(preview.confirmation_id.startsWith('cfm_'));
    console.log(`✓ 1. Pre-restart state created (token + cart + ${preview.confirmation_id})`);

    // Hard-kill server to simulate crash/restart
    await stopServer(server);

    // --- Phase 2: restart server on same SQLite DB, verify session/cart/confirmation survive ---
    server = startServer(1500);
    await waitForHealth();

    const cartRes = await fetch(`${baseUrl}/api/cart`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cartRes.status, 200);
    const { cart } = (await cartRes.json()) as { cart: { items: Array<{ dish_id: string }> } };
    assert.equal(cart.items.length, 1);
    assert.equal(cart.items[0].dish_id, dishId);
    console.log('✓ 2. Token and cart survived SIGKILL + server restart');

    const placeRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(placeRes.status, 201);
    const { order } = (await placeRes.json()) as { order: { id: string; status: string } };
    assert.equal(order.status, 'PLACED');
    console.log(`✓ 3. Pre-restart confirmation_id placed order ${order.id} after restart`);

    // Simulate lost HTTP response: retry returns CONFIRMATION_ALREADY_USED with details.order_id
    const retryRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(retryRes.status, 409);
    const retryBody = (await retryRes.json()) as { code: string; details?: { order_id?: string } };
    assert.equal(retryBody.code, 'CONFIRMATION_ALREADY_USED');
    assert.equal(retryBody.details?.order_id, order.id);

    // Dedicated idempotent recovery endpoint
    const recoverRes = await fetch(
      `${baseUrl}/api/orders/by-confirmation/${encodeURIComponent(preview.confirmation_id)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(recoverRes.status, 200);
    const recovered = (await recoverRes.json()) as { order: { id: string } };
    assert.equal(recovered.order.id, order.id);

    // Cross-user recovery must be denied (404)
    const tok2Res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
    });
    const { token: token2 } = (await tok2Res.json()) as { token: string };
    const crossRecoverRes = await fetch(
      `${baseUrl}/api/orders/by-confirmation/${encodeURIComponent(preview.confirmation_id)}`,
      { headers: { Authorization: `Bearer ${token2}` } }
    );
    assert.equal(crossRecoverRes.status, 404);
    console.log('✓ 4. Lost-response recovery returns exact order_id (cross-user returns 404)');

    // --- Phase 3: hard-kill mid-flight and confirm rehydrateOrderSimulators advances order ---
    await stopServer(server);
    server = startServer(1500);
    await waitForHealth();
    await new Promise((r) => setTimeout(r, 2200));

    const trackRes = await fetch(`${baseUrl}/api/orders/${order.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(trackRes.status, 200);
    const { order: advanced } = (await trackRes.json()) as { order: { status: string } };
    assert.notEqual(advanced.status, 'PLACED', `Expected rehydrated simulator to advance order past PLACED, got ${advanced.status}`);
    console.log(`✓ 5. Rehydrated order simulator resumed after restart (${order.id} → ${advanced.status})`);
  } finally {
    await stopServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\nALL 5 RESTART DURABILITY & RECOVERY TESTS PASSED! 🎉');
}

main().catch((err) => {
  console.error('RECOVERY TEST FAILED:', err);
  process.exit(1);
});
