import crypto from 'node:crypto';
import { getDb } from './db.js';
import { CommerceError } from './commerce.js';
import { sanitizeUntrustedText } from './guardrails.js';
import type { UserProfile } from '../shared/types.js';

export interface GroupOrderRecord {
  id: string;
  code: string;
  owner_id: string;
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

export function createGroupOrder(user: UserProfile, title?: string, restaurantId?: string): GroupOrderRecord {
  const db = getDb();
  const id = `GRP_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO group_orders (id, code, owner_id, restaurant_id, title, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, code, user.id, restaurantId || null, (title || `${user.name}'s Group Order`).trim(), now);
  return getGroupOrder(code);
}

export function getGroupOrder(code: string): GroupOrderRecord {
  const db = getDb();
  const g = db.prepare('SELECT * FROM group_orders WHERE UPPER(code) = UPPER(?)').get(code.trim()) as
    | Record<string, unknown>
    | undefined;
  if (!g) {
    throw new CommerceError('Group order link not found.', 'GROUP_NOT_FOUND', 404);
  }
  const items = db
    .prepare('SELECT * FROM group_order_items WHERE group_id = ? ORDER BY added_at ASC')
    .all(String(g.id)) as Array<Record<string, unknown>>;
  const mapped = items.map((i) => ({
    id: String(i.id),
    participant_name: String(i.participant_name),
    dish_id: String(i.dish_id),
    dish_name: sanitizeUntrustedText(String(i.dish_name)).safe,
    unit_price: Number(i.unit_price),
    quantity: Number(i.quantity),
  }));
  return {
    id: String(g.id),
    code: String(g.code),
    owner_id: String(g.owner_id),
    restaurant_id: g.restaurant_id ? String(g.restaurant_id) : null,
    title: String(g.title),
    created_at: String(g.created_at),
    items: mapped,
    total: mapped.reduce((s, i) => s + i.unit_price * i.quantity, 0),
  };
}

export function addGroupOrderItem(
  code: string,
  participantName: string,
  dishId: string,
  quantity = 1
): GroupOrderRecord {
  const db = getDb();
  const g = getGroupOrder(code);
  const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId.trim().toUpperCase()) as
    | Record<string, unknown>
    | undefined;
  if (!dish) {
    throw new CommerceError(`Dish "${dishId}" not found.`, 'DISH_NOT_FOUND', 404);
  }
  const id = `GI_${crypto.randomBytes(4).toString('hex')}`;
  db.prepare(
    'INSERT INTO group_order_items (id, group_id, participant_name, dish_id, dish_name, unit_price, quantity, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    id,
    g.id,
    (participantName || 'Guest').trim(),
    String(dish.id),
    sanitizeUntrustedText(String(dish.name)).safe,
    Number(dish.price),
    Math.max(1, Math.min(20, Math.floor(quantity))),
    new Date().toISOString()
  );
  return getGroupOrder(code);
}
