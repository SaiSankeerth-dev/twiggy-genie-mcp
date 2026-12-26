import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { initDb, PROJECT_ROOT, CITY_COORDS } from './db.js';
import {
  type AuthenticatedRequest,
  createEvalUserAndToken,
  hasValidHumanApproval,
  loginUser,
  requireAuth,
  requireHumanApproval,
  setApprovalCookie,
  signupUser,
  updateUserProfile,
} from './auth.js';
import {
  CommerceError,
  addToCart,
  approveHighValueConfirmation,
  cancelOrder,
  clearCart,
  getMenu,
  getOrderByConfirmationId,
  getUserOrderPreferences,
  listOrders,
  orderEvents,
  placeOrder,
  previewOrder,
  rehydrateOrderSimulators,
  searchRestaurants,
  trackOrder,
  updateCartItemQuantity,
  viewCart,
} from './commerce.js';
import { handleMcpHttpRequest } from './mcp.js';
import { resetAgentState, runGenieAgent } from './agent.js';
import { addGroupOrderItem, createGroupOrder, getGroupOrder } from './group.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Ensure DB schema + seed data are initialized before handling API/MCP requests (idempotent)
app.use((req, res, next) => {
  if (!req.path.startsWith('/api') && !req.path.startsWith('/mcp')) {
    next();
    return;
  }
  void initDb()
    .then(() => next())
    .catch((err) => {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Database initialization failed' });
    });
});

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'twiggy-genie',
    mcp_endpoint: '/mcp',
    cities: Object.keys(CITY_COORDS),
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// REQUIRED AUTOMATED EVAL CONTRACT
// POST /api/eval/token
// ==========================================
app.post('/api/eval/token', async (req, res) => {
  try {
    const body = req.body || {};
    const { token } = await createEvalUserAndToken({
      diet: body.diet,
      allergens: body.allergens,
      city: body.city,
      budget: body.budget,
      address: body.address,
      name: body.name,
    });
    res.status(200).json({ token });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create eval token' });
  }
});

// ==========================================
// MCP REMOTE ENDPOINT (Streamable HTTP)
// ==========================================
app.post('/mcp', (req, res) => {
  void handleMcpHttpRequest(req, res);
});
app.get('/mcp', (_req, res) => {
  res.status(405).json({ error: 'Use POST /mcp with Authorization: Bearer <token> (Streamable HTTP).' });
});
app.delete('/mcp', (_req, res) => {
  res.status(405).json({ error: 'Stateless MCP endpoint.' });
});

// ==========================================
// AUTH & PROFILE ROUTES (M1)
// ==========================================
app.post('/api/auth/signup', async (req, res) => {
  try {
    const { approvalToken, ...result } = await signupUser(req.body || {});
    setApprovalCookie(req, res, approvalToken);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const { approvalToken, ...result } = await loginUser(String(email || ''), String(password || ''));
    setApprovalCookie(req, res, approvalToken);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Login failed' });
  }
});

app.get('/api/profile', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({
      user: req.user,
      preferences: await getUserOrderPreferences(req.user!),
    });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.patch('/api/profile', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const updated = await updateUserProfile(req.user!.id, req.body || {});
    res.json({ user: updated });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
  }
});

// ==========================================
// COMMERCE API ROUTES (M2)
// ==========================================
app.get('/api/restaurants', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const q = req.query;
    const restaurants = await searchRestaurants(req.user!, {
      query: typeof q.query === 'string' ? q.query : undefined,
      city: typeof q.city === 'string' ? q.city : req.user!.city,
      cuisine: typeof q.cuisine === 'string' ? q.cuisine : undefined,
      veg_only: q.veg_only === 'true',
      max_price: q.max_price ? Number(q.max_price) : undefined,
      min_rating: q.min_rating ? Number(q.min_rating) : undefined,
      max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
      open_only: q.open_only === 'true',
      limit: q.limit ? Number(q.limit) : 20,
    });
    res.json({ restaurants });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/restaurants/:id/menu', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const menu = await getMenu(req.user!, String(req.params.id));
    res.json(menu);
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/cart', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ cart: await viewCart(req.user!) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/cart/items', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { dish_id, quantity, replace_restaurant } = req.body || {};
    const qty = quantity === undefined ? 1 : quantity;
    if (typeof qty !== 'number') {
      res.status(400).json({ error: 'Quantity must be an integer between 1 and 50.', code: 'INVALID_QUANTITY' });
      return;
    }
    const cart = await addToCart(req.user!, String(dish_id || ''), qty, {
      replace_restaurant: Boolean(replace_restaurant),
    });
    res.json({ cart });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.patch('/api/cart/items/:dishId', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const qty = req.body?.quantity;
    if (typeof qty !== 'number') {
      res.status(400).json({ error: 'Quantity must be an integer between 0 and 50.', code: 'INVALID_QUANTITY' });
      return;
    }
    const cart = await updateCartItemQuantity(req.user!, String(req.params.dishId), qty);
    res.json({ cart });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.delete('/api/cart', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await clearCart(req.user!.id);
    res.json({ cart: await viewCart(req.user!) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/orders/preview', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const preview = await previewOrder(req.user!);
    res.json(preview);
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/orders/confirm-high-value', requireAuth, requireHumanApproval, async (req: AuthenticatedRequest, res) => {
  try {
    const { confirmation_id, confirmed_total } = req.body || {};
    const approval = await approveHighValueConfirmation(
      req.user!,
      String(confirmation_id || ''),
      Number(confirmed_total)
    );
    res.json(approval);
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/orders', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { confirmation_id, high_value_confirmed, confirmed_total } = req.body || {};
    const order = await placeOrder(req.user!, String(confirmation_id || ''), {
      high_value_confirmed: Boolean(high_value_confirmed),
      confirmed_total: confirmed_total != null ? Number(confirmed_total) : undefined,
    });
    res.status(201).json({ order });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/orders', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ orders: await listOrders(req.user!) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/orders/by-confirmation/:confirmationId', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ order: await getOrderByConfirmationId(req.user!, String(req.params.confirmationId)) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/orders/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ order: await trackOrder(req.user!, String(req.params.id)) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/orders/:id/cancel', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ order: await cancelOrder(req.user!, String(req.params.id)) });
  } catch (err) {
    handleApiError(res, err);
  }
});

// G3: Live Order Tracking SSE Stream
app.get('/api/orders/:id/stream', requireAuth, async (req: AuthenticatedRequest, res) => {
  const orderId = String(req.params.id);
  try {
    const initial = await trackOrder(req.user!, orderId);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(`event: order\ndata: ${JSON.stringify(initial)}\n\n`);

    const onUpdate = (updated: unknown) => {
      res.write(`event: order\ndata: ${JSON.stringify(updated)}\n\n`);
    };

    orderEvents.on(`order:${orderId}`, onUpdate);
    req.on('close', () => {
      orderEvents.off(`order:${orderId}`, onUpdate);
    });
  } catch (err) {
    handleApiError(res, err);
  }
});

// ==========================================
// GENIE AGENT CHAT (M4 + G1 SSE Trace)
// ==========================================
app.post('/api/chat', requireAuth, async (req: AuthenticatedRequest, res) => {
  const message = String(req.body?.message || '').trim();
  if (!message) {
    res.status(400).json({ error: 'message is required' });
    return;
  }

  const wantsStream = req.headers.accept?.includes('text/event-stream') || req.body?.stream === true;
  const canApproveHighValue = hasValidHumanApproval(req);
  if (!wantsStream) {
    try {
      const result = await runGenieAgent(req.user!, message, undefined, { canApproveHighValue });
      res.json({
        ...result,
        cart: await viewCart(req.user!),
      });
    } catch (err) {
      handleApiError(res, err);
    }
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendEvent = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await runGenieAgent(req.user!, message, {
      onToolStart: (tool, input) => sendEvent('tool_start', { tool, input }),
      onToolEnd: (ev) => sendEvent('tool_end', ev),
      onDelta: (text) => sendEvent('delta', { text }),
      onPreview: (p) => sendEvent('preview', p),
      onOrder: (o) => sendEvent('order', o),
    }, { canApproveHighValue });
    sendEvent('done', {
      ...result,
      cart: await viewCart(req.user!),
    });
  } catch (err) {
    sendEvent('error', { error: err instanceof Error ? err.message : 'Agent error' });
  } finally {
    res.end();
  }
});

app.post('/api/chat/reset', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await resetAgentState(req.user!.id);
    res.json({ ok: true });
  } catch (err) {
    handleApiError(res, err);
  }
});

// ==========================================
// BONUS: GROUP ORDERS
// ==========================================
app.post('/api/group-orders', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const group = await createGroupOrder(req.user!, req.body?.title, req.body?.restaurant_id);
    res.status(201).json({ group });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/group-orders/:code', async (req, res) => {
  try {
    res.json({ group: await getGroupOrder(String(req.params.code)) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/group-orders/:code/items', async (req, res) => {
  try {
    const { participant_name, dish_id, quantity } = req.body || {};
    const group = await addGroupOrderItem(
      String(req.params.code),
      String(participant_name || 'Guest'),
      String(dish_id || ''),
      Number(quantity ?? 1)
    );
    res.json({ group });
  } catch (err) {
    handleApiError(res, err);
  }
});

function handleApiError(res: express.Response, err: unknown): void {
  if (err instanceof CommerceError) {
    res.status(err.status).json({ error: err.message, code: err.code, details: err.details || null });
    return;
  }
  res.status(500).json({ error: err instanceof Error ? err.message : 'Internal server error' });
}

// Serve built React frontend in production
const publicDir = path.join(PROJECT_ROOT, 'dist', 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/mcp')) return next();
    res.sendFile(path.join(publicDir, 'index.html'));
  });
}

export default app;

if (!process.env.VERCEL) {
  const PORT = Number(process.env.PORT) || 3000;
  void initDb()
    .then(() => rehydrateOrderSimulators())
    .then(() => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`Twiggy Genie server running at http://localhost:${PORT}`);
        console.log(`  MCP endpoint (Streamable HTTP): http://localhost:${PORT}/mcp`);
        console.log(`  Eval token endpoint:            POST http://localhost:${PORT}/api/eval/token`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
