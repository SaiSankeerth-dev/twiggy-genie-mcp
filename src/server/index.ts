import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { initDb, isRemoteDb, PROJECT_ROOT, CITY_COORDS } from './db.js';
import {
  type AuthenticatedRequest,
  clearApprovalCookie,
  createEvalUserAndToken,
  extractBearerToken,
  hasValidHumanApproval,
  loginUser,
  requireAuth,
  requireHumanApproval,
  revokeSession,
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
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security response headers (API + MCP + static SPA served by Express)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'"
  );
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (req.secure || proto === 'https' || process.env.VERCEL) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(
  cors({
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'Mcp-Session-Id'],
    exposedHeaders: ['Mcp-Session-Id'],
    credentials: false,
  })
);
app.use(express.json({ limit: '256kb' }));

// Lightweight bounded in-memory sliding-window rate limiter (best-effort per warm instance on serverless).
function createRateLimiter(options: { windowMs: number; max: number; maxKeys?: number }): express.RequestHandler {
  const buckets = new Map<string, number[]>();
  const maxKeys = options.maxKeys ?? 5000;
  let lastSweep = Date.now();

  return (req, res, next) => {
    const now = Date.now();
    const cutoff = now - options.windowMs;
    if (now - lastSweep > options.windowMs || buckets.size > maxKeys) {
      for (const [k, ts] of buckets) {
        const fresh = ts.filter((t) => t > cutoff);
        if (fresh.length === 0) buckets.delete(k);
        else buckets.set(k, fresh);
      }
      lastSweep = now;
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${ip}`;
    const existing = (buckets.get(key) || []).filter((t) => t > cutoff);
    if (existing.length >= options.max) {
      res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      res.status(429).json({ error: 'Too many requests. Please slow down and try again.', code: 'RATE_LIMITED' });
      return;
    }
    existing.push(now);
    if (buckets.size < maxKeys || buckets.has(key)) {
      buckets.set(key, existing);
    }
    next();
  };
}

const authLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const evalTokenLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
const chatLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
const groupWriteLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const groupReadLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });

function parseOptionalFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// Ensure DB schema + seed data are initialized before handling API/MCP requests (idempotent)
app.use((req, res, next) => {
  if (!req.path.startsWith('/api') && !req.path.startsWith('/mcp')) {
    next();
    return;
  }
  void initDb()
    .then(() => next())
    .catch((err) => {
      console.error('Database initialization failed:', err);
      res.status(500).json({ error: 'Database initialization failed' });
    });
});

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'twiggy-genie',
    mcp_endpoint: '/mcp',
    storage: isRemoteDb() ? 'turso' : process.env.VERCEL ? 'ephemeral-tmp' : 'sqlite-local',
    cities: Object.keys(CITY_COORDS),
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// REQUIRED AUTOMATED EVAL CONTRACT
// POST /api/eval/token
// ==========================================
app.post('/api/eval/token', evalTokenLimiter, async (req, res) => {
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
app.post('/api/auth/signup', authLimiter, async (req, res) => {
  try {
    const { approvalToken, ...result } = await signupUser(req.body || {});
    setApprovalCookie(req, res, approvalToken);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Signup failed' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const { approvalToken, ...result } = await loginUser(
      typeof email === 'string' ? email : '',
      typeof password === 'string' ? password : ''
    );
    setApprovalCookie(req, res, approvalToken);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Login failed' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const token = extractBearerToken(req);
    await revokeSession(token);
  } catch (err) {
    console.error('Logout revocation error:', err);
  }
  clearApprovalCookie(req, res);
  res.json({ ok: true });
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
      query: typeof q.query === 'string' ? q.query.slice(0, 100) : undefined,
      city: typeof q.city === 'string' ? q.city.slice(0, 50) : req.user!.city,
      cuisine: typeof q.cuisine === 'string' ? q.cuisine.slice(0, 50) : undefined,
      veg_only: q.veg_only === 'true',
      max_price: parseOptionalFiniteNumber(q.max_price),
      min_rating: parseOptionalFiniteNumber(q.min_rating),
      max_eta_minutes: parseOptionalFiniteNumber(q.max_eta_minutes),
      open_only: q.open_only === 'true',
      limit: parseOptionalFiniteNumber(q.limit) ?? 20,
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
    if (typeof confirmation_id !== 'string' || typeof confirmed_total !== 'number' || !Number.isFinite(confirmed_total)) {
      res.status(400).json({ error: 'Valid confirmation_id and numeric confirmed_total are required.', code: 'INVALID_REQUEST' });
      return;
    }
    const approval = await approveHighValueConfirmation(
      req.user!,
      confirmation_id,
      confirmed_total
    );
    res.json(approval);
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/orders', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { confirmation_id, high_value_confirmed, confirmed_total } = req.body || {};
    const parsedTotal = typeof confirmed_total === 'number' && Number.isFinite(confirmed_total) ? confirmed_total : undefined;
    const order = await placeOrder(req.user!, typeof confirmation_id === 'string' ? confirmation_id : '', {
      high_value_confirmed: Boolean(high_value_confirmed),
      confirmed_total: parsedTotal,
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
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    res.write(`event: order\ndata: ${JSON.stringify(initial)}\n\n`);

    const onUpdate = (updated: unknown) => {
      res.write(`event: order\ndata: ${JSON.stringify(updated)}\n\n`);
    };

    const cleanup = () => {
      orderEvents.off(`order:${orderId}`, onUpdate);
    };
    orderEvents.on(`order:${orderId}`, onUpdate);
    req.on('close', cleanup);
    res.on('close', cleanup);
  } catch (err) {
    handleApiError(res, err);
  }
});

// ==========================================
// GENIE AGENT CHAT (M4 + G1 SSE Trace)
// ==========================================
app.post('/api/chat', chatLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message) {
    res.status(400).json({ error: 'message is required' });
    return;
  }
  if (message.length > 2000) {
    res.status(400).json({ error: 'message must be 2000 characters or fewer' });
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
  res.setHeader('X-Accel-Buffering', 'no');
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
app.post('/api/group-orders', groupWriteLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const group = await createGroupOrder(req.user!, req.body?.title, req.body?.restaurant_id);
    res.status(201).json({ group });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.get('/api/group-orders/:code', groupReadLimiter, async (req, res) => {
  try {
    res.json({ group: await getGroupOrder(String(req.params.code)) });
  } catch (err) {
    handleApiError(res, err);
  }
});

app.post('/api/group-orders/:code/items', groupWriteLimiter, async (req, res) => {
  try {
    const { participant_name, dish_id, quantity } = req.body || {};
    const qty = quantity === undefined ? 1 : quantity;
    if (typeof qty !== 'number') {
      res.status(400).json({ error: 'Quantity must be an integer between 1 and 20.', code: 'INVALID_QUANTITY' });
      return;
    }
    const group = await addGroupOrderItem(
      String(req.params.code),
      typeof participant_name === 'string' ? participant_name : 'Guest',
      typeof dish_id === 'string' ? dish_id : '',
      qty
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
  console.error('Unhandled API error:', err);
  res.status(500).json({ error: 'Internal server error' });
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
