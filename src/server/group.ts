import crypto from 'node:crypto';
import { dbAll, dbGet, dbRun } from './db.js';
import { CommerceError } from './commerce.js';
import { sanitizeUntrustedText } from './guardrails.js';
import type { UserProfile } from '../shared/types.js';

export interface GroupOrderRecord {
  id: string;
  code: string;
  restaurant_id: string | null;
  title: string;
  created_at: string;
  items: Array<{
    id: string;
    participant_name: string;
    dish_id: string;
    dish_name: string;
    unit_price: number;
    quantity: number;
  }>;
  total: number;
}

const MAX_GROUP_ITEMS = 50;

export async function createGroupOrder(
  user: UserProfile,
  title?: string,
  restaurantId?: string
): Promise<GroupOrderRecord> {
  const id = `GRP_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const code = crypto.randomBytes(6).toString('hex').toUpperCase();
  const now = new Date().toISOString();
  const rawTitle = typeof title === 'string' && title.trim() ? title.trim() : `${user.name}'s Group Order`;
  const safeTitle = sanitizeUntrustedText(rawTitle).safe.slice(0, 100);
  const safeRestaurantId =
    typeof restaurantId === 'string' && restaurantId.trim()
      ? restaurantId.trim().toUpperCase().slice(0, 32)
      : null;
  await dbRun(
    'INSERT INTO group_orders (id, code, owner_id, restaurant_id, title, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, code, user.id, safeRestaurantId, safeTitle, now]
  );
  return getGroupOrder(code);
}

export async function getGroupOrder(code: string): Promise<GroupOrderRecord> {
  const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!cleanCode || cleanCode.length > 32 || !/^[A-Z0-9]+$/.test(cleanCode)) {
    throw new CommerceError('Group order link not found.', 'GROUP_NOT_FOUND', 404);
  }
  const g = await dbGet<Record<string, unknown>>(
    'SELECT id, code, restaurant_id, title, created_at FROM group_orders WHERE UPPER(code) = ?',
    [cleanCode]
  );
  if (!g) {
    throw new CommerceError('Group order link not found.', 'GROUP_NOT_FOUND', 404);
  }
  const items = await dbAll<Record<string, unknown>>(
    'SELECT id, participant_name, dish_id, dish_name, unit_price, quantity FROM group_order_items WHERE group_id = ? ORDER BY added_at ASC',
    [String(g.id)]
  );
  const mapped = items.map((i) => ({
    id: String(i.id),
    participant_name: sanitizeUntrustedText(String(i.participant_name)).safe.slice(0, 60),
    dish_id: String(i.dish_id),
    dish_name: sanitizeUntrustedText(String(i.dish_name)).safe,
    unit_price: Number(i.unit_price),
    quantity: Number(i.quantity),
  }));
  return {
    id: String(g.id),
    code: String(g.code),
    restaurant_id: g.restaurant_id ? String(g.restaurant_id) : null,
    title: sanitizeUntrustedText(String(g.title)).safe.slice(0, 100),
    created_at: String(g.created_at),
    items: mapped,
    total: mapped.reduce((s, i) => s + i.unit_price * i.quantity, 0),
  };
}

export async function addGroupOrderItem(
  code: string,
  participantName: string,
  dishId: string,
  quantity = 1
): Promise<GroupOrderRecord> {
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    throw new CommerceError('Quantity must be an integer between 1 and 20.', 'INVALID_QUANTITY', 400);
  }
  const g = await getGroupOrder(code);
  if (g.items.length >= MAX_GROUP_ITEMS) {
    throw new CommerceError(`Group order limit of ${MAX_GROUP_ITEMS} line items reached.`, 'GROUP_LIMIT_REACHED', 409);
  }
  const safeDishId = typeof dishId === 'string' ? dishId.trim().toUpperCase() : '';
  if (!safeDishId) {
    throw new CommerceError('Dish ID is required.', 'DISH_NOT_FOUND', 404);
  }
  const dish = await dbGet<Record<string, unknown>>('SELECT * FROM dishes WHERE id = ?', [
    safeDishId,
  ]);
  if (!dish) {
    throw new CommerceError(`Dish "${safeDishId}" not found.`, 'DISH_NOT_FOUND', 404);
  }
  if (g.restaurant_id && String(dish.restaurant_id) !== g.restaurant_id) {
    throw new CommerceError(
      'This group order is locked to a different restaurant.',
      'DIFFERENT_RESTAURANT',
      409
    );
  }
  const rawParticipant =
    typeof participantName === 'string' && participantName.trim() ? participantName.trim() : 'Guest';
  const safeParticipant = sanitizeUntrustedText(rawParticipant).safe.slice(0, 60);
  const id = `GI_${crypto.randomBytes(4).toString('hex')}`;
  await dbRun(
    'INSERT INTO group_order_items (id, group_id, participant_name, dish_id, dish_name, unit_price, quantity, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      id,
      g.id,
      safeParticipant,
      String(dish.id),
      sanitizeUntrustedText(String(dish.name)).safe,
      Number(dish.price),
      quantity,
      new Date().toISOString(),
    ]
  );
  return getGroupOrder(code);
}
