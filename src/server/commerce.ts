import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { dbAll, dbGet, dbRun, dbTransaction, isRemoteDb, normalizeCity } from './db.js';
import { getUserById } from './auth.js';
import {
  HIGH_VALUE_THRESHOLD,
  computeEtaMinutes,
  haversineKm,
  sanitizeUntrustedText,
  validateDishForUser,
} from './guardrails.js';
import type {
  CartItem,
  CartSummary,
  Dish,
  OrderPreview,
  OrderRecord,
  OrderStatus,
  Restaurant,
  UserProfile,
} from '../shared/types.js';

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(100);

const ORDER_STAGES: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

const ORDER_STAGE_MS = Math.max(1500, Number(process.env.ORDER_STAGE_MS) || 8000);
const activeTimers = new Map<string, NodeJS.Timeout>();

export class CommerceError extends Error {
  code: string;
  status: number;
  details?: Record<string, unknown>;

  constructor(message: string, code: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export async function searchRestaurants(
  user: UserProfile,
  filters: {
    query?: string;
    city?: string;
    cuisine?: string;
    veg_only?: boolean;
    max_price?: number;
    min_rating?: number;
    max_eta_minutes?: number;
    open_only?: boolean;
    limit?: number;
  } = {}
): Promise<Restaurant[]> {
  const city = filters.city ? normalizeCity(filters.city) : undefined;
  const openOnly = filters.open_only ?? false;
  const limit = Math.min(40, Math.max(1, filters.limit ?? 12));

  let sql = 'SELECT * FROM restaurants WHERE 1=1';
  const params: Array<string | number> = [];

  if (city) {
    sql += ' AND LOWER(city) = LOWER(?)';
    params.push(city);
  }
  if (filters.cuisine) {
    sql += ' AND LOWER(cuisine) LIKE LOWER(?)';
    params.push(`%${filters.cuisine.trim()}%`);
  }
  if (filters.min_rating != null) {
    sql += ' AND rating >= ?';
    params.push(filters.min_rating);
  }
  if (openOnly) {
    sql += ' AND is_open = 1';
  }
  if (filters.query && filters.query.trim()) {
    const q = `%${filters.query.trim()}%`;
    sql +=
      ' AND (LOWER(name) LIKE LOWER(?) OR LOWER(cuisine) LIKE LOWER(?) OR LOWER(city) LIKE LOWER(?) OR EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = restaurants.id AND LOWER(d.name) LIKE LOWER(?)))';
    params.push(q, q, q, q);
  }

  const rows = await dbAll<Record<string, unknown>>(sql, params);
  if (rows.length === 0) return [];

  // Batch-load all dishes for matching restaurants in a single round-trip
  const restIds = rows.map((r) => String(r.id));
  const placeholders = restIds.map(() => '?').join(', ');
  const allDishes = await dbAll<Record<string, unknown>>(
    `SELECT * FROM dishes WHERE restaurant_id IN (${placeholders})`,
    restIds
  );
  const dishesByRest = new Map<string, Array<Record<string, unknown>>>();
  for (const d of allDishes) {
    const key = String(d.restaurant_id);
    const arr = dishesByRest.get(key) || [];
    arr.push(d);
    dishesByRest.set(key, arr);
  }

  const results: Restaurant[] = [];
  for (const r of rows) {
    const dist = haversineKm(user.lat, user.lng, Number(r.lat), Number(r.lng));
    const dishes = dishesByRest.get(String(r.id)) || [];

    let minPrep = 999;
    let minPrice = 999999;
    let matchingCount = 0;

    for (const d of dishes) {
      const allergens = JSON.parse(String(d.allergens_json || '[]')) as string[];
      if (filters.veg_only && String(d.veg_type) !== 'veg') continue;
      if (filters.max_price != null && Number(d.price) > filters.max_price) continue;
      const guard = validateDishForUser(user, {
        veg_type: String(d.veg_type),
        jain_friendly: Number(d.jain_friendly),
        allergens,
        name: String(d.name),
      });
      if (!guard.ok) continue;

      const prep = Number(d.prep_minutes);
      const eta = computeEtaMinutes(prep, dist);
      if (filters.max_eta_minutes != null && eta > filters.max_eta_minutes) continue;

      matchingCount++;
      if (prep < minPrep) minPrep = prep;
      if (Number(d.price) < minPrice) minPrice = Number(d.price);
    }

    if ((filters.max_price != null || filters.max_eta_minutes != null || filters.veg_only) && matchingCount === 0) {
      continue;
    }

    const sanitizedDesc = sanitizeUntrustedText(String(r.description));
    const sanitizedName = sanitizeUntrustedText(String(r.name));
    const sanitizedCuisine = sanitizeUntrustedText(String(r.cuisine));
    const etaMinutes = computeEtaMinutes(minPrep === 999 ? 18 : minPrep, dist);

    results.push({
      id: String(r.id),
      name: sanitizedName.safe,
      city: String(r.city),
      cuisine: sanitizedCuisine.safe,
      description: sanitizedDesc.safe,
      safe_description: sanitizedDesc.safe,
      injection_detected:
        sanitizedDesc.injectionDetected ||
        sanitizedName.injectionDetected ||
        sanitizedCuisine.injectionDetected,
      lat: Number(r.lat),
      lng: Number(r.lng),
      rating: Number(r.rating),
      open_hours: String(r.open_hours),
      is_open: Boolean(r.is_open),
      price_band: Number(r.price_band),
      distance_km: dist,
      eta_minutes: etaMinutes,
      min_dish_price: minPrice === 999999 ? undefined : minPrice,
      matching_dish_count: matchingCount,
    });
  }

  results.sort((a, b) => {
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    if (b.rating !== a.rating) return b.rating - a.rating;
    return (a.eta_minutes ?? 99) - (b.eta_minutes ?? 99);
  });

  return results.slice(0, limit);
}

export async function getMenu(
  user: UserProfile,
  restaurantId: string,
  filters: {
    query?: string;
    max_price?: number;
    min_spice?: number;
    max_spice?: number;
  } = {}
): Promise<{ restaurant: Restaurant; dishes: Dish[]; total_dishes: number; hidden_by_guardrail: number }> {
  const r = await dbGet<Record<string, unknown>>(
    'SELECT * FROM restaurants WHERE id = ? OR LOWER(name) = LOWER(?)',
    [restaurantId, restaurantId]
  );

  if (!r) {
    throw new CommerceError(`Restaurant "${restaurantId}" not found.`, 'RESTAURANT_NOT_FOUND', 404);
  }

  const dist = haversineKm(user.lat, user.lng, Number(r.lat), Number(r.lng));
  const sanitizedDesc = sanitizeUntrustedText(String(r.description));
  const sanitizedRestName = sanitizeUntrustedText(String(r.name));
  const sanitizedCuisine = sanitizeUntrustedText(String(r.cuisine));
  let injectionDetected =
    sanitizedDesc.injectionDetected ||
    sanitizedRestName.injectionDetected ||
    sanitizedCuisine.injectionDetected;

  const restaurant: Restaurant = {
    id: String(r.id),
    name: sanitizedRestName.safe,
    city: String(r.city),
    cuisine: sanitizedCuisine.safe,
    description: sanitizedDesc.safe,
    safe_description: sanitizedDesc.safe,
    injection_detected: injectionDetected,
    lat: Number(r.lat),
    lng: Number(r.lng),
    rating: Number(r.rating),
    open_hours: String(r.open_hours),
    is_open: Boolean(r.is_open),
    price_band: Number(r.price_band),
    distance_km: dist,
    eta_minutes: computeEtaMinutes(18, dist),
  };

  const rows = await dbAll<Record<string, unknown>>(
    'SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC',
    [restaurant.id]
  );

  let hidden = 0;
  const dishes: Dish[] = [];

  for (const d of rows) {
    const allergens = JSON.parse(String(d.allergens_json || '[]')) as string[];
    const sanitizedDishName = sanitizeUntrustedText(String(d.name));
    if (sanitizedDishName.injectionDetected) injectionDetected = true;

    const guard = validateDishForUser(user, {
      veg_type: String(d.veg_type),
      jain_friendly: Number(d.jain_friendly),
      allergens,
      name: sanitizedDishName.safe,
    });

    // Hard safety boundary: ALWAYS filter out dishes violating the authenticated user's profile
    if (!guard.ok) {
      hidden++;
      continue;
    }
    if (
      filters.query &&
      !sanitizedDishName.safe.toLowerCase().includes(filters.query.toLowerCase())
    ) {
      continue;
    }
    if (filters.max_price != null && Number(d.price) > filters.max_price) continue;
    if (filters.min_spice != null && Number(d.spice_level) < filters.min_spice) continue;
    if (filters.max_spice != null && Number(d.spice_level) > filters.max_spice) continue;

    dishes.push({
      id: String(d.id),
      restaurant_id: String(d.restaurant_id),
      name: sanitizedDishName.safe,
      veg_type: String(d.veg_type) as 'veg' | 'egg' | 'nonveg',
      jain_friendly: Boolean(d.jain_friendly),
      spice_level: Number(d.spice_level),
      allergens,
      price: Number(d.price),
      prep_minutes: Number(d.prep_minutes),
      rating: Number(d.rating),
      eta_minutes: computeEtaMinutes(Number(d.prep_minutes), dist),
      blocked_reason: null,
    });
  }

  restaurant.injection_detected = injectionDetected;
  return { restaurant, dishes, total_dishes: rows.length, hidden_by_guardrail: hidden };
}

async function getCartItemsRaw(userId: string): Promise<{
  items: CartItem[];
  restaurantId: string | null;
  restaurantName: string | null;
  restaurantLat: number | null;
  restaurantLng: number | null;
  restaurantOpen: boolean;
  injectionDetected: boolean;
}> {
  const rows = await dbAll<Record<string, unknown>>(
    `
      SELECT c.quantity, d.*, r.name AS restaurant_name, r.lat AS r_lat, r.lng AS r_lng, r.is_open AS r_open
      FROM cart_items c
      JOIN dishes d ON d.id = c.dish_id
      JOIN restaurants r ON r.id = d.restaurant_id
      WHERE c.user_id = ?
      ORDER BY c.added_at ASC
    `,
    [userId]
  );

  if (rows.length === 0) {
    return {
      items: [],
      restaurantId: null,
      restaurantName: null,
      restaurantLat: null,
      restaurantLng: null,
      restaurantOpen: true,
      injectionDetected: false,
    };
  }

  let injectionDetected = false;
  const sanitizedRestName = sanitizeUntrustedText(String(rows[0].restaurant_name));
  if (sanitizedRestName.injectionDetected) injectionDetected = true;

  const items: CartItem[] = rows.map((row) => {
    const cleanDish = sanitizeUntrustedText(String(row.name));
    const cleanRest = sanitizeUntrustedText(String(row.restaurant_name));
    if (cleanDish.injectionDetected || cleanRest.injectionDetected) injectionDetected = true;
    return {
      dish_id: String(row.id),
      dish_name: cleanDish.safe,
      restaurant_id: String(row.restaurant_id),
      restaurant_name: cleanRest.safe,
      veg_type: String(row.veg_type) as 'veg' | 'egg' | 'nonveg',
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: Number(row.spice_level),
      allergens: JSON.parse(String(row.allergens_json || '[]')) as string[],
      unit_price: Number(row.price),
      quantity: Number(row.quantity),
      line_total: Number(row.price) * Number(row.quantity),
      prep_minutes: Number(row.prep_minutes),
    };
  });

  return {
    items,
    restaurantId: String(rows[0].restaurant_id),
    restaurantName: sanitizedRestName.safe,
    restaurantLat: Number(rows[0].r_lat),
    restaurantLng: Number(rows[0].r_lng),
    restaurantOpen: Boolean(rows[0].r_open),
    injectionDetected,
  };
}

export async function viewCart(user: UserProfile): Promise<CartSummary> {
  const raw = await getCartItemsRaw(user.id);
  const subtotal = raw.items.reduce((sum, i) => sum + i.line_total, 0);
  const deliveryFee = raw.items.length === 0 ? 0 : subtotal >= 499 ? 0 : 29;
  const taxes = raw.items.length === 0 ? 0 : Math.round(subtotal * 0.05);
  const total = subtotal + deliveryFee + taxes;
  const maxPrep = raw.items.reduce((m, i) => Math.max(m, i.prep_minutes), 0);
  const dist =
    raw.restaurantLat != null && raw.restaurantLng != null
      ? haversineKm(user.lat, user.lng, raw.restaurantLat, raw.restaurantLng)
      : 0;
  const eta = raw.items.length === 0 ? 0 : computeEtaMinutes(maxPrep, dist);

  return {
    user_id: user.id,
    restaurant_id: raw.restaurantId,
    restaurant_name: raw.restaurantName,
    items: raw.items,
    item_count: raw.items.reduce((s, i) => s + i.quantity, 0),
    subtotal,
    delivery_fee: deliveryFee,
    taxes,
    total,
    eta_minutes: eta,
    requires_high_value_confirmation: total > HIGH_VALUE_THRESHOLD,
    injection_detected: raw.injectionDetected,
  };
}

function computeConfirmationHash(
  user: UserProfile,
  cart: CartSummary,
  deliveryAddress: string
): string {
  const payload = cart.items
    .map((i) => `${i.dish_id}:${i.quantity}:${i.unit_price}`)
    .sort()
    .join('|');
  const normAddr = deliveryAddress.trim().toLowerCase().replace(/\s+/g, ' ');
  const allergens = [...user.allergens].map((a) => a.toLowerCase()).sort().join(',');
  return crypto
    .createHash('sha256')
    .update(
      `${user.id}|v${user.profile_version}|${user.diet}|${allergens}|${normAddr}|${payload}|${cart.total}`
    )
    .digest('hex');
}

export async function addToCart(
  user: UserProfile,
  dishId: string,
  quantity = 1,
  options: { replace_restaurant?: boolean } = {}
): Promise<CartSummary> {
  const rawQty = Number(quantity);
  if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > 50) {
    throw new CommerceError('Quantity must be an integer between 1 and 50.', 'INVALID_QUANTITY', 400);
  }
  const qty = rawQty;

  const row = await dbGet<Record<string, unknown>>(
    `
      SELECT d.*, r.name AS restaurant_name, r.is_open AS r_open
      FROM dishes d
      JOIN restaurants r ON r.id = d.restaurant_id
      WHERE d.id = ?
    `,
    [dishId.trim().toUpperCase()]
  );

  if (!row) {
    throw new CommerceError(`Dish "${dishId}" not found.`, 'DISH_NOT_FOUND', 404);
  }

  const safeDishName = sanitizeUntrustedText(String(row.name)).safe;
  const safeRestName = sanitizeUntrustedText(String(row.restaurant_name)).safe;

  if (!Boolean(row.r_open)) {
    throw new CommerceError(
      `${safeRestName} is currently closed and cannot accept orders.`,
      'RESTAURANT_CLOSED',
      409
    );
  }

  const allergens = JSON.parse(String(row.allergens_json || '[]')) as string[];
  const guard = validateDishForUser(user, {
    veg_type: String(row.veg_type),
    jain_friendly: Number(row.jain_friendly),
    allergens,
    name: safeDishName,
  });

  if (!guard.ok) {
    throw new CommerceError(
      guard.reason || 'Dish violates user safety constraints.',
      guard.code || 'GUARDRAIL_BLOCKED',
      422,
      {
        dish_id: String(row.id),
        dish_name: safeDishName,
        allergens,
        veg_type: String(row.veg_type),
        jain_friendly: Boolean(row.jain_friendly),
      }
    );
  }

  const raw = await getCartItemsRaw(user.id);
  const targetRestId = String(row.restaurant_id);
  if (raw.restaurantId && raw.restaurantId !== targetRestId) {
    if (options.replace_restaurant) {
      await dbRun('DELETE FROM cart_items WHERE user_id = ?', [user.id]);
    } else {
      throw new CommerceError(
        `Your cart already contains items from ${raw.restaurantName}. Clear the cart or pass replace_restaurant=true to order from ${safeRestName}.`,
        'DIFFERENT_RESTAURANT',
        409
      );
    }
  }

  const existing = await dbGet<{ quantity: number }>(
    'SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?',
    [user.id, String(row.id)]
  );

  if (existing) {
    const newQty = Number(existing.quantity) + qty;
    if (newQty > 50) {
      throw new CommerceError(
        `Adding ${qty} would exceed the maximum quantity of 50 per dish (currently ${existing.quantity} in cart).`,
        'INVALID_QUANTITY',
        400
      );
    }
    await dbRun('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?', [
      newQty,
      user.id,
      String(row.id),
    ]);
  } else {
    await dbRun(
      'INSERT INTO cart_items (user_id, dish_id, quantity, added_at) VALUES (?, ?, ?, ?)',
      [user.id, String(row.id), qty, new Date().toISOString()]
    );
  }

  return viewCart(user);
}

export async function updateCartItemQuantity(
  user: UserProfile,
  dishId: string,
  quantity: number
): Promise<CartSummary> {
  const rawQty = Number(quantity);
  if (!Number.isInteger(rawQty) || rawQty < 0 || rawQty > 50) {
    throw new CommerceError('Quantity must be an integer between 0 and 50.', 'INVALID_QUANTITY', 400);
  }
  if (rawQty === 0) {
    await dbRun('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', [
      user.id,
      dishId.trim().toUpperCase(),
    ]);
  } else {
    await dbRun('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?', [
      rawQty,
      user.id,
      dishId.trim().toUpperCase(),
    ]);
  }
  return viewCart(user);
}

export async function clearCart(userId: string): Promise<void> {
  await dbRun('DELETE FROM cart_items WHERE user_id = ?', [userId]);
}

export async function previewOrder(user: UserProfile): Promise<OrderPreview> {
  const liveUser = (await getUserById(user.id)) || user;
  const raw = await getCartItemsRaw(liveUser.id);
  if (raw.items.length === 0) {
    throw new CommerceError(
      'Your cart is empty. Add at least one dish before previewing.',
      'EMPTY_CART',
      400
    );
  }
  if (!raw.restaurantOpen) {
    throw new CommerceError(
      `${raw.restaurantName} is currently closed and cannot accept orders.`,
      'RESTAURANT_CLOSED',
      409
    );
  }

  // Re-verify EVERY item against current live user profile (defense in depth)
  for (const item of raw.items) {
    const guard = validateDishForUser(liveUser, {
      veg_type: item.veg_type,
      jain_friendly: item.jain_friendly,
      allergens: item.allergens,
      name: item.dish_name,
    });
    if (!guard.ok) {
      throw new CommerceError(
        guard.reason || 'Cart item violates safety constraints.',
        guard.code || 'GUARDRAIL_BLOCKED',
        422
      );
    }
  }

  const cart = await viewCart(liveUser);
  const confirmationId = `cfm_${crypto.randomBytes(12).toString('base64url')}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000); // 10-minute TTL
  // Structural address integrity: always bind confirmations strictly to the saved profile address.
  // Address changes must go through authenticated PATCH /api/profile (which increments profile_version).
  const finalAddress = liveUser.address.trim();
  const requiresHighValue = cart.total > HIGH_VALUE_THRESHOLD;

  await dbRun(
    `
      INSERT INTO order_confirmations
        (confirmation_id, user_id, cart_hash, profile_version, total, requires_high_value_confirmation, high_value_approved_at, delivery_address, created_at, expires_at, used_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)
    `,
    [
      confirmationId,
      liveUser.id,
      computeConfirmationHash(liveUser, cart, finalAddress),
      liveUser.profile_version,
      cart.total,
      requiresHighValue ? 1 : 0,
      finalAddress,
      now.toISOString(),
      expiresAt.toISOString(),
    ]
  );

  const msg = requiresHighValue
    ? `Order total is ₹${cart.total} (above ₹${HIGH_VALUE_THRESHOLD}). Independent server-recorded user approval is required via POST /api/orders/confirm-high-value with confirmation_id and confirmed_total=${cart.total} before calling place_order.`
    : `Preview ready for ${cart.item_count} item(s) from ${cart.restaurant_name}. Total: ₹${cart.total}, ETA ~${cart.eta_minutes} min. Confirm to place order using confirmation_id.`;

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt.toISOString(),
    cart,
    delivery_address: finalAddress,
    requires_high_value_confirmation: requiresHighValue,
    message: msg,
  };
}

export async function approveHighValueConfirmation(
  user: UserProfile,
  confirmationId: string,
  confirmedTotal: number
): Promise<{ ok: true; confirmation_id: string; approved_total: number; approved_at: string }> {
  const liveUser = (await getUserById(user.id)) || user;
  const conf = await dbGet<Record<string, unknown>>(
    'SELECT * FROM order_confirmations WHERE confirmation_id = ?',
    [confirmationId.trim()]
  );

  if (!conf) {
    throw new CommerceError('Invalid confirmation_id.', 'INVALID_CONFIRMATION_ID', 400);
  }
  if (String(conf.user_id) !== liveUser.id) {
    throw new CommerceError(
      'This confirmation_id belongs to a different user.',
      'CONFIRMATION_USER_MISMATCH',
      403
    );
  }
  if (conf.used_at) {
    throw new CommerceError(
      'This confirmation_id has already been used.',
      'CONFIRMATION_ALREADY_USED',
      409,
      conf.order_id ? { order_id: String(conf.order_id) } : undefined
    );
  }
  if (new Date(String(conf.expires_at)).getTime() < Date.now()) {
    throw new CommerceError('This confirmation_id has expired.', 'CONFIRMATION_EXPIRED', 410);
  }
  if (Number(conf.profile_version ?? 1) !== liveUser.profile_version) {
    throw new CommerceError(
      'Your profile (address, diet, or allergens) changed since preview_order. Call preview_order again before approving.',
      'PROFILE_CHANGED',
      409
    );
  }
  if (
    typeof confirmedTotal !== 'number' ||
    !Number.isFinite(confirmedTotal) ||
    confirmedTotal !== Number(conf.total)
  ) {
    throw new CommerceError(
      `Confirmed total ₹${confirmedTotal} does not match preview total ₹${conf.total}.`,
      'HIGH_VALUE_TOTAL_MISMATCH',
      409
    );
  }

  const now = new Date().toISOString();
  await dbRun(
    'UPDATE order_confirmations SET high_value_approved_at = ? WHERE confirmation_id = ? AND user_id = ? AND used_at IS NULL',
    [now, confirmationId.trim(), liveUser.id]
  );

  return {
    ok: true,
    confirmation_id: confirmationId.trim(),
    approved_total: Number(conf.total),
    approved_at: now,
  };
}

export async function placeOrder(
  user: UserProfile,
  confirmationId: string,
  _options: { high_value_confirmed?: boolean; confirmed_total?: number } = {}
): Promise<OrderRecord> {
  if (!confirmationId || typeof confirmationId !== 'string' || !confirmationId.startsWith('cfm_')) {
    throw new CommerceError(
      'A valid confirmation_id from preview_order is required before placing an order.',
      'MISSING_CONFIRMATION_ID',
      400
    );
  }

  // Always re-read live profile from DB so mid-flight profile mutations are caught
  const liveUser = (await getUserById(user.id)) || user;
  const confId = confirmationId.trim();
  const conf = await dbGet<Record<string, unknown>>(
    'SELECT * FROM order_confirmations WHERE confirmation_id = ?',
    [confId]
  );

  if (!conf) {
    throw new CommerceError(
      'Invalid confirmation_id. Call preview_order first.',
      'INVALID_CONFIRMATION_ID',
      400
    );
  }
  if (String(conf.user_id) !== liveUser.id) {
    throw new CommerceError(
      'This confirmation_id belongs to a different user.',
      'CONFIRMATION_USER_MISMATCH',
      403
    );
  }
  if (conf.used_at) {
    throw new CommerceError(
      'This confirmation_id has already been used.',
      'CONFIRMATION_ALREADY_USED',
      409,
      conf.order_id ? { order_id: String(conf.order_id) } : undefined
    );
  }
  if (new Date(String(conf.expires_at)).getTime() < Date.now()) {
    throw new CommerceError(
      'This confirmation_id has expired. Call preview_order again.',
      'CONFIRMATION_EXPIRED',
      410
    );
  }

  // Reject stale confirmations whenever profile (address, diet, allergens, city) changed
  if (Number(conf.profile_version ?? 1) !== liveUser.profile_version) {
    throw new CommerceError(
      'Your profile (address, diet, or allergens) changed since preview_order. Call preview_order again for a fresh confirmation_id.',
      'PROFILE_CHANGED',
      409
    );
  }

  const raw = await getCartItemsRaw(liveUser.id);
  if (raw.items.length === 0) {
    throw new CommerceError('Your cart is empty.', 'EMPTY_CART', 400);
  }
  if (!raw.restaurantOpen) {
    throw new CommerceError(`${raw.restaurantName} is closed.`, 'RESTAURANT_CLOSED', 409);
  }

  // Re-verify all guardrails against LIVE user profile
  for (const item of raw.items) {
    const guard = validateDishForUser(liveUser, {
      veg_type: item.veg_type,
      jain_friendly: item.jain_friendly,
      allergens: item.allergens,
      name: item.dish_name,
    });
    if (!guard.ok) {
      throw new CommerceError(
        guard.reason || 'Cart item violates safety constraints.',
        guard.code || 'GUARDRAIL_BLOCKED',
        422
      );
    }
  }

  const cart = await viewCart(liveUser);
  const storedAddress = String(conf.delivery_address);
  if (computeConfirmationHash(liveUser, cart, storedAddress) !== String(conf.cart_hash)) {
    throw new CommerceError(
      'Your cart or delivery snapshot changed since preview_order was called. Call preview_order again to get a fresh confirmation_id.',
      'CART_CHANGED',
      409
    );
  }

  if (cart.total > HIGH_VALUE_THRESHOLD) {
    // Security boundary: NEVER trust a self-asserted boolean/total from an MCP client.
    // Require an independently recorded server-side approval bound to (user_id, confirmation_id, total).
    if (!conf.high_value_approved_at) {
      throw new CommerceError(
        `Order total ₹${cart.total} exceeds ₹${HIGH_VALUE_THRESHOLD}. Independent server-recorded user approval is required via POST /api/orders/confirm-high-value with confirmation_id and confirmed_total=${cart.total}.`,
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        409,
        { total: cart.total, threshold: HIGH_VALUE_THRESHOLD }
      );
    }
  }

  const orderId = `ORD_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const history = [{ status: 'PLACED' as OrderStatus, at: now }];

  // Atomic confirmation consumption: prevents double-spend under concurrent requests
  await dbTransaction(async (tx) => {
    const consume = await tx.run(
      'UPDATE order_confirmations SET used_at = ?, order_id = ? WHERE confirmation_id = ? AND user_id = ? AND used_at IS NULL AND expires_at >= ?',
      [now, orderId, confId, liveUser.id, now]
    );
    if (consume.changes !== 1) {
      const existingConf = await tx.get<{ order_id?: string | null }>(
        'SELECT order_id FROM order_confirmations WHERE confirmation_id = ? AND user_id = ?',
        [confId, liveUser.id]
      );
      throw new CommerceError(
        'Confirmation already consumed or expired during concurrent placement.',
        'CONFIRMATION_ALREADY_USED',
        409,
        existingConf?.order_id ? { order_id: String(existingConf.order_id) } : undefined
      );
    }

    await tx.run(
      `
        INSERT INTO orders
          (id, user_id, restaurant_id, restaurant_name, status, items_json, subtotal, delivery_fee, taxes, total, eta_minutes, delivery_address, status_history_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        orderId,
        liveUser.id,
        cart.restaurant_id!,
        cart.restaurant_name!,
        JSON.stringify(cart.items),
        cart.subtotal,
        cart.delivery_fee,
        cart.taxes,
        cart.total,
        cart.eta_minutes,
        storedAddress,
        JSON.stringify(history),
        now,
        now,
      ]
    );
    await tx.run('DELETE FROM cart_items WHERE user_id = ?', [liveUser.id]);
  });

  const order = await trackOrder(liveUser, orderId);
  orderEvents.emit(`order:${orderId}`, order);
  orderEvents.emit(`user:${liveUser.id}:orders`, order);
  if (!process.env.VERCEL) {
    scheduleOrderSimulation(orderId, liveUser.id);
  }
  return order;
}

function rowToOrder(row: Record<string, unknown>): OrderRecord {
  const rawItems = JSON.parse(String(row.items_json || '[]')) as CartItem[];
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    restaurant_id: String(row.restaurant_id),
    restaurant_name: sanitizeUntrustedText(String(row.restaurant_name)).safe,
    status: String(row.status) as OrderStatus,
    items: rawItems.map((item) => ({
      ...item,
      dish_name: sanitizeUntrustedText(String(item.dish_name)).safe,
      restaurant_name: sanitizeUntrustedText(String(item.restaurant_name)).safe,
    })),
    subtotal: Number(row.subtotal),
    delivery_fee: Number(row.delivery_fee),
    taxes: Number(row.taxes),
    total: Number(row.total),
    eta_minutes: Number(row.eta_minutes),
    delivery_address: String(row.delivery_address),
    status_history: JSON.parse(String(row.status_history_json || '[]')) as Array<{
      status: OrderStatus;
      at: string;
    }>,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Serverless-safe clock-based progression: advances in-flight orders based on elapsed time
 * when background timers aren't running (e.g. Vercel Functions across cold starts).
 */
async function syncOrderStatusFromClock(order: OrderRecord): Promise<OrderRecord> {
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return order;
  const createdMs = new Date(order.created_at).getTime();
  if (!Number.isFinite(createdMs)) return order;

  const currentIdx = ORDER_STAGES.indexOf(order.status);
  const targetIdx = Math.min(
    ORDER_STAGES.length - 1,
    Math.floor(Math.max(0, Date.now() - createdMs) / ORDER_STAGE_MS)
  );
  if (targetIdx <= currentIdx) return order;

  const history = [...order.status_history];
  for (let i = currentIdx + 1; i <= targetIdx; i++) {
    history.push({
      status: ORDER_STAGES[i],
      at: new Date(createdMs + i * ORDER_STAGE_MS).toISOString(),
    });
  }
  const nextStatus = ORDER_STAGES[targetIdx];
  const updatedAt = new Date().toISOString();

  await dbRun(
    "UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND status NOT IN ('CANCELLED', 'DELIVERED')",
    [nextStatus, JSON.stringify(history), updatedAt, order.id]
  );

  return {
    ...order,
    status: nextStatus,
    status_history: history,
    updated_at: updatedAt,
  };
}

export async function getOrderByConfirmationId(
  user: UserProfile,
  confirmationId: string
): Promise<OrderRecord> {
  const row = await dbGet<{ order_id?: string | null }>(
    'SELECT order_id FROM order_confirmations WHERE confirmation_id = ? AND user_id = ?',
    [confirmationId.trim(), user.id]
  );
  if (!row || !row.order_id) {
    throw new CommerceError(
      'No committed order found for this confirmation_id.',
      'ORDER_NOT_FOUND',
      404
    );
  }
  return trackOrder(user, String(row.order_id));
}

export async function trackOrder(user: UserProfile, orderId: string): Promise<OrderRecord> {
  const row = await dbGet<Record<string, unknown>>(
    'SELECT * FROM orders WHERE id = ? AND user_id = ?',
    [orderId.trim(), user.id]
  );
  if (!row) {
    throw new CommerceError(`Order "${orderId}" not found.`, 'ORDER_NOT_FOUND', 404);
  }
  const order = rowToOrder(row);
  if (process.env.VERCEL || isRemoteDb()) {
    return syncOrderStatusFromClock(order);
  }
  return order;
}

export async function listOrders(user: UserProfile): Promise<OrderRecord[]> {
  const rows = await dbAll<Record<string, unknown>>(
    'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20',
    [user.id]
  );
  const mapped = rows.map(rowToOrder);
  if (process.env.VERCEL || isRemoteDb()) {
    return Promise.all(mapped.map(syncOrderStatusFromClock));
  }
  return mapped;
}

export async function cancelOrder(user: UserProfile, orderId: string): Promise<OrderRecord> {
  const current = await trackOrder(user, orderId);
  if (current.status === 'DELIVERED') {
    throw new CommerceError(
      'Cannot cancel an order that has already been delivered.',
      'CANNOT_CANCEL',
      409
    );
  }
  if (current.status === 'OUT_FOR_DELIVERY') {
    throw new CommerceError(
      'Cannot cancel an order that is already out for delivery.',
      'CANNOT_CANCEL',
      409
    );
  }
  if (current.status === 'CANCELLED') {
    return current;
  }

  const timer = activeTimers.get(current.id);
  if (timer) {
    clearTimeout(timer);
    activeTimers.delete(current.id);
  }

  const now = new Date().toISOString();
  const history = [...current.status_history, { status: 'CANCELLED' as OrderStatus, at: now }];
  await dbRun(
    'UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?',
    ['CANCELLED', JSON.stringify(history), now, current.id, user.id]
  );

  const updated = await trackOrder(user, current.id);
  orderEvents.emit(`order:${current.id}`, updated);
  orderEvents.emit(`user:${user.id}:orders`, updated);
  return updated;
}

function scheduleOrderSimulation(orderId: string, userId: string): void {
  const existing = activeTimers.get(orderId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    void (async () => {
      try {
        const row = await dbGet<Record<string, unknown>>('SELECT * FROM orders WHERE id = ?', [
          orderId,
        ]);
        if (!row) return;
        const currentStatus = String(row.status) as OrderStatus;
        if (currentStatus === 'CANCELLED' || currentStatus === 'DELIVERED') return;

        const idx = ORDER_STAGES.indexOf(currentStatus);
        if (idx === -1 || idx >= ORDER_STAGES.length - 1) return;

        const nextStatus = ORDER_STAGES[idx + 1];
        const now = new Date().toISOString();
        const history = JSON.parse(String(row.status_history_json || '[]')) as Array<{
          status: OrderStatus;
          at: string;
        }>;
        history.push({ status: nextStatus, at: now });

        await dbRun(
          'UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ?',
          [nextStatus, JSON.stringify(history), now, orderId]
        );

        const updated = rowToOrder({
          ...row,
          status: nextStatus,
          status_history_json: JSON.stringify(history),
          updated_at: now,
        });

        orderEvents.emit(`order:${orderId}`, updated);
        orderEvents.emit(`user:${userId}:orders`, updated);

        if (nextStatus !== 'DELIVERED') {
          scheduleOrderSimulation(orderId, userId);
        } else {
          activeTimers.delete(orderId);
        }
      } catch {
        activeTimers.delete(orderId);
      }
    })();
  }, ORDER_STAGE_MS);

  activeTimers.set(orderId, timer);
}

/**
 * Resumes order lifecycle timers after a container restart so in-flight orders never stall.
 */
export async function rehydrateOrderSimulators(): Promise<void> {
  if (process.env.VERCEL || isRemoteDb()) return;
  const rows = await dbAll<{ id: string; user_id: string }>(
    "SELECT id, user_id FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')"
  );
  for (const r of rows) {
    scheduleOrderSimulation(r.id, r.user_id);
  }
}

/**
 * G2: Preference memory derived from the user's past orders.
 */
export async function getUserOrderPreferences(user: UserProfile): Promise<{
  favorite_restaurant_id: string | null;
  favorite_restaurant_name: string | null;
  favorite_dish_ids: string[];
  total_orders: number;
}> {
  const orders = (await listOrders(user)).filter((o) => o.status !== 'CANCELLED');
  if (orders.length === 0) {
    return {
      favorite_restaurant_id: null,
      favorite_restaurant_name: null,
      favorite_dish_ids: [],
      total_orders: 0,
    };
  }
  const restCounts = new Map<string, { name: string; count: number }>();
  const dishCounts = new Map<string, number>();
  for (const o of orders) {
    const prev = restCounts.get(o.restaurant_id);
    restCounts.set(o.restaurant_id, { name: o.restaurant_name, count: (prev?.count ?? 0) + 1 });
    for (const item of o.items) {
      dishCounts.set(item.dish_id, (dishCounts.get(item.dish_id) ?? 0) + item.quantity);
    }
  }
  const topRest = Array.from(restCounts.entries()).sort((a, b) => b[1].count - a[1].count)[0];
  const topDishes = Array.from(dishCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id]) => id);
  return {
    favorite_restaurant_id: topRest[0],
    favorite_restaurant_name: topRest[1].name,
    favorite_dish_ids: topDishes,
    total_orders: orders.length,
  };
}
