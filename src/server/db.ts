import { DatabaseSync } from 'node:sqlite';
import { createClient, type Client, type InValue } from '@libsql/client/web';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import type { DietType } from '../shared/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Works from both src/server (tsx) and dist/server/server (compiled JS)
function resolveProjectRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'data', 'restaurants.json'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return process.cwd();
}

export const PROJECT_ROOT = resolveProjectRoot();
const DATA_DIR = path.join(PROJECT_ROOT, 'data');
const DB_PATH = process.env.DATABASE_PATH
  ? path.resolve(PROJECT_ROOT, process.env.DATABASE_PATH)
  : process.env.VERCEL
    ? '/tmp/twiggy.db'
    : path.join(DATA_DIR, 'twiggy.db');

export const CITY_COORDS: Record<string, { lat: number; lng: number; defaultAddress: string }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, defaultAddress: '100 Feet Road, Indiranagar, Bengaluru' },
  Mumbai: { lat: 19.076, lng: 72.8777, defaultAddress: 'Pali Hill, Bandra West, Mumbai' },
  Delhi: { lat: 28.6139, lng: 77.209, defaultAddress: 'Inner Circle, Connaught Place, New Delhi' },
  Hyderabad: { lat: 17.4401, lng: 78.3489, defaultAddress: 'Road No. 36, Jubilee Hills, Hyderabad' },
  Chennai: { lat: 13.0827, lng: 80.2707, defaultAddress: 'Nungambakkam High Road, Chennai' },
  Pune: { lat: 18.5204, lng: 73.8567, defaultAddress: 'Lane 7, Koregaon Park, Pune' },
};

export function normalizeCity(city?: string | null): string {
  if (!city) return 'Bengaluru';
  const low = city.trim().toLowerCase();
  const match = Object.keys(CITY_COORDS).find((c) => c.toLowerCase() === low);
  if (match) return match;
  if (low.includes('bangalore')) return 'Bengaluru';
  if (low.includes('bombay')) return 'Mumbai';
  if (low.includes('new delhi')) return 'Delhi';
  if (low.includes('madras')) return 'Chennai';
  return 'Bengaluru';
}

export function normalizeDiet(diet?: string | null): DietType {
  const low = (diet || 'veg').trim().toLowerCase();
  if (low === 'jain') return 'jain';
  if (low === 'eggetarian' || low === 'egg') return 'eggetarian';
  if (low === 'nonveg' || low === 'non-veg' || low === 'non_veg') return 'nonveg';
  return 'veg';
}

export type DbValue = string | number | null | Uint8Array;

export interface DbTx {
  all<T = Record<string, unknown>>(sql: string, args?: DbValue[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, args?: DbValue[]): Promise<T | undefined>;
  run(sql: string, args?: DbValue[]): Promise<{ changes: number }>;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    address TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    diet TEXT NOT NULL DEFAULT 'veg',
    allergens_json TEXT NOT NULL DEFAULT '[]',
    budget INTEGER NOT NULL DEFAULT 500,
    profile_version INTEGER NOT NULL DEFAULT 1,
    is_eval INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'mcp',
    approval_token_hash TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    cuisine TEXT NOT NULL,
    description TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    rating REAL NOT NULL,
    open_hours TEXT NOT NULL,
    is_open INTEGER NOT NULL,
    price_band INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dishes (
    id TEXT PRIMARY KEY,
    restaurant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    veg_type TEXT NOT NULL,
    jain_friendly INTEGER NOT NULL,
    spice_level INTEGER NOT NULL,
    allergens_json TEXT NOT NULL,
    price INTEGER NOT NULL,
    prep_minutes INTEGER NOT NULL,
    rating REAL NOT NULL,
    FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cart_items (
    user_id TEXT NOT NULL,
    dish_id TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    added_at TEXT NOT NULL,
    PRIMARY KEY (user_id, dish_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (dish_id) REFERENCES dishes(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS order_confirmations (
    confirmation_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    cart_hash TEXT NOT NULL,
    profile_version INTEGER NOT NULL DEFAULT 1,
    total INTEGER NOT NULL,
    requires_high_value_confirmation INTEGER NOT NULL DEFAULT 0,
    high_value_approved_at TEXT,
    delivery_address TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    order_id TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    restaurant_name TEXT NOT NULL,
    status TEXT NOT NULL,
    items_json TEXT NOT NULL,
    subtotal INTEGER NOT NULL,
    delivery_fee INTEGER NOT NULL,
    taxes INTEGER NOT NULL,
    total INTEGER NOT NULL,
    eta_minutes INTEGER NOT NULL,
    delivery_address TEXT NOT NULL,
    status_history_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS group_orders (
    id TEXT PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    owner_id TEXT NOT NULL,
    restaurant_id TEXT,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS group_order_items (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    participant_name TEXT NOT NULL,
    dish_id TEXT NOT NULL,
    dish_name TEXT NOT NULL,
    unit_price INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    added_at TEXT NOT NULL,
    FOREIGN KEY (group_id) REFERENCES group_orders(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS chat_sessions (
    user_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`;

const DEMO_USERS = [
  {
    id: 'U_DEMO_VEG',
    email: 'demo@twiggy.app',
    password: 'password123',
    name: 'Aarav Sharma',
    city: 'Bengaluru',
    diet: 'veg',
    allergens: ['peanut'],
    budget: 500,
  },
  {
    id: 'U_DEMO_JAIN',
    email: 'jain@twiggy.app',
    password: 'password123',
    name: 'Meera Patel',
    city: 'Mumbai',
    diet: 'jain',
    allergens: ['gluten'],
    budget: 450,
  },
  {
    id: 'U_DEMO_NONVEG',
    email: 'foodie@twiggy.app',
    password: 'password123',
    name: 'Rohan Nair',
    city: 'Hyderabad',
    diet: 'nonveg',
    allergens: ['shellfish'],
    budget: 700,
  },
];

let dbInstance: DatabaseSync | null = null;
let tursoClient: Client | null = null;
let initPromise: Promise<void> | null = null;

export function isRemoteDb(): boolean {
  return Boolean(process.env.TURSO_DATABASE_URL?.trim());
}

function getTursoClient(): Client {
  if (!tursoClient) {
    const url = process.env.TURSO_DATABASE_URL?.trim();
    if (!url) throw new Error('TURSO_DATABASE_URL is not configured.');
    tursoClient = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN?.trim() || undefined,
    });
  }
  return tursoClient;
}

function loadSeedData() {
  const restaurantsPath = path.join(DATA_DIR, 'restaurants.json');
  const dishesPath = path.join(DATA_DIR, 'dishes.json');
  if (!fs.existsSync(restaurantsPath) || !fs.existsSync(dishesPath)) {
    throw new Error(`Dataset files not found in ${DATA_DIR}`);
  }
  const restaurants = JSON.parse(fs.readFileSync(restaurantsPath, 'utf-8')) as Array<{
    id: string;
    name: string;
    city: string;
    cuisine: string;
    description: string;
    lat: number;
    lng: number;
    rating: number;
    open_hours: string;
    is_open: boolean;
    price_band: number;
  }>;
  const dishes = JSON.parse(fs.readFileSync(dishesPath, 'utf-8')) as Array<{
    id: string;
    restaurant_id: string;
    name: string;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    price: number;
    prep_minutes: number;
    rating: number;
  }>;
  return { restaurants, dishes };
}

/**
 * Local synchronous SQLite accessor (used when TURSO_DATABASE_URL is unset,
 * including local development, Docker/Render, CI, and adversarial DB tamper tests).
 */
export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);

  // Safe migrations for existing SQLite files
  ensureColumn(db, 'users', 'profile_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'sessions', 'scope', "TEXT NOT NULL DEFAULT 'mcp'");
  ensureColumn(db, 'sessions', 'approval_token_hash', 'TEXT');
  ensureColumn(db, 'order_confirmations', 'profile_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'order_confirmations', 'high_value_approved_at', 'TEXT');
  ensureColumn(db, 'order_confirmations', 'order_id', 'TEXT');

  seedDataset(db);
  seedDemoUser(db);

  dbInstance = db;
  return db;
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

function seedDataset(db: DatabaseSync): void {
  const row = db.prepare('SELECT COUNT(*) as c FROM restaurants').get() as { c: number };
  if (row && row.c >= 120) return;

  const { restaurants, dishes } = loadSeedData();

  const insertRestaurant = db.prepare(`
    INSERT OR REPLACE INTO restaurants
      (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertDish = db.prepare(`
    INSERT OR REPLACE INTO dishes
      (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      insertRestaurant.run(
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description,
        r.lat,
        r.lng,
        r.rating,
        r.open_hours,
        r.is_open ? 1 : 0,
        r.price_band
      );
    }
    for (const d of dishes) {
      insertDish.run(
        d.id,
        d.restaurant_id,
        d.name,
        d.veg_type,
        d.jain_friendly ? 1 : 0,
        d.spice_level,
        JSON.stringify(d.allergens || []),
        d.price,
        d.prep_minutes,
        d.rating
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function seedDemoUser(db: DatabaseSync): void {
  const existing = db.prepare('SELECT id FROM users WHERE email = ?');
  const insert = db.prepare(`
    INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  for (const d of DEMO_USERS) {
    if (!existing.get(d.email)) {
      const coords = CITY_COORDS[d.city];
      insert.run(
        d.id,
        d.email,
        hashPassword(d.password),
        d.name,
        d.city,
        coords.defaultAddress,
        coords.lat,
        coords.lng,
        d.diet,
        JSON.stringify(d.allergens),
        d.budget,
        new Date().toISOString()
      );
    }
  }
}

async function ensureRemoteColumn(
  client: Client,
  table: string,
  column: string,
  definition: string
): Promise<void> {
  const rs = await client.execute(`PRAGMA table_info(${table})`);
  if (!rs.rows.some((r) => String(r.name) === column)) {
    await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

async function initRemoteTurso(): Promise<void> {
  const client = getTursoClient();
  await client.execute('PRAGMA foreign_keys = ON');
  await client.executeMultiple(SCHEMA_SQL);

  await ensureRemoteColumn(client, 'users', 'profile_version', 'INTEGER NOT NULL DEFAULT 1');
  await ensureRemoteColumn(client, 'sessions', 'scope', "TEXT NOT NULL DEFAULT 'mcp'");
  await ensureRemoteColumn(client, 'sessions', 'approval_token_hash', 'TEXT');
  await ensureRemoteColumn(client, 'order_confirmations', 'profile_version', 'INTEGER NOT NULL DEFAULT 1');
  await ensureRemoteColumn(client, 'order_confirmations', 'high_value_approved_at', 'TEXT');
  await ensureRemoteColumn(client, 'order_confirmations', 'order_id', 'TEXT');

  const countRs = await client.execute('SELECT COUNT(*) as c FROM restaurants');
  const restCount = Number(countRs.rows[0]?.c ?? 0);
  if (restCount < 120) {
    const { restaurants, dishes } = loadSeedData();
    await client.batch(
      restaurants.map((r) => ({
        sql: `INSERT OR REPLACE INTO restaurants
          (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          r.id,
          r.name,
          r.city,
          r.cuisine,
          r.description,
          r.lat,
          r.lng,
          r.rating,
          r.open_hours,
          r.is_open ? 1 : 0,
          r.price_band,
        ],
      })),
      'write'
    );

    const chunkSize = 250;
    for (let i = 0; i < dishes.length; i += chunkSize) {
      const slice = dishes.slice(i, i + chunkSize);
      await client.batch(
        slice.map((d) => ({
          sql: `INSERT OR REPLACE INTO dishes
            (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            d.id,
            d.restaurant_id,
            d.name,
            d.veg_type,
            d.jain_friendly ? 1 : 0,
            d.spice_level,
            JSON.stringify(d.allergens || []),
            d.price,
            d.prep_minutes,
            d.rating,
          ],
        })),
        'write'
      );
    }
  }

  for (const d of DEMO_USERS) {
    const existing = await client.execute({
      sql: 'SELECT id FROM users WHERE email = ?',
      args: [d.email],
    });
    if (existing.rows.length === 0) {
      const coords = CITY_COORDS[d.city];
      await client.execute({
        sql: `INSERT OR IGNORE INTO users
          (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        args: [
          d.id,
          d.email,
          hashPassword(d.password),
          d.name,
          d.city,
          coords.defaultAddress,
          coords.lat,
          coords.lng,
          d.diet,
          JSON.stringify(d.allergens),
          d.budget,
          new Date().toISOString(),
        ],
      });
    }
  }
}

export async function initDb(): Promise<void> {
  if (!isRemoteDb()) {
    getDb();
    return;
  }
  if (!initPromise) {
    initPromise = initRemoteTurso().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

function rowToRecord(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

export async function dbAll<T = Record<string, unknown>>(
  sql: string,
  args: DbValue[] = []
): Promise<T[]> {
  if (isRemoteDb()) {
    await initDb();
    const rs = await getTursoClient().execute({ sql, args: args as InValue[] });
    return rs.rows.map((r) => rowToRecord(r as unknown as Record<string, unknown>) as T);
  }
  return getDb().prepare(sql).all(...args) as T[];
}

export async function dbGet<T = Record<string, unknown>>(
  sql: string,
  args: DbValue[] = []
): Promise<T | undefined> {
  if (isRemoteDb()) {
    await initDb();
    const rs = await getTursoClient().execute({ sql, args: args as InValue[] });
    if (rs.rows.length === 0) return undefined;
    return rowToRecord(rs.rows[0] as unknown as Record<string, unknown>) as T;
  }
  return getDb().prepare(sql).get(...args) as T | undefined;
}

export async function dbRun(
  sql: string,
  args: DbValue[] = []
): Promise<{ changes: number }> {
  if (isRemoteDb()) {
    await initDb();
    const rs = await getTursoClient().execute({ sql, args: args as InValue[] });
    return { changes: Number(rs.rowsAffected ?? 0) };
  }
  const rs = getDb().prepare(sql).run(...args);
  return { changes: Number(rs.changes ?? 0) };
}

export async function dbTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
  if (isRemoteDb()) {
    await initDb();
    const tx = await getTursoClient().transaction('write');
    const adapter: DbTx = {
      async all<R = Record<string, unknown>>(sql: string, args: DbValue[] = []): Promise<R[]> {
        const rs = await tx.execute({ sql, args: args as InValue[] });
        return rs.rows.map((r) => rowToRecord(r as unknown as Record<string, unknown>) as R);
      },
      async get<R = Record<string, unknown>>(
        sql: string,
        args: DbValue[] = []
      ): Promise<R | undefined> {
        const rs = await tx.execute({ sql, args: args as InValue[] });
        if (rs.rows.length === 0) return undefined;
        return rowToRecord(rs.rows[0] as unknown as Record<string, unknown>) as R;
      },
      async run(sql: string, args: DbValue[] = []): Promise<{ changes: number }> {
        const rs = await tx.execute({ sql, args: args as InValue[] });
        return { changes: Number(rs.rowsAffected ?? 0) };
      },
    };
    try {
      const result = await fn(adapter);
      await tx.commit();
      return result;
    } catch (err) {
      try {
        await tx.rollback();
      } catch {
        // already rolled back
      }
      throw err;
    } finally {
      tx.close();
    }
  }

  const db = getDb();
  const adapter: DbTx = {
    async all<R = Record<string, unknown>>(sql: string, args: DbValue[] = []): Promise<R[]> {
      return db.prepare(sql).all(...args) as R[];
    },
    async get<R = Record<string, unknown>>(
      sql: string,
      args: DbValue[] = []
    ): Promise<R | undefined> {
      return db.prepare(sql).get(...args) as R | undefined;
    },
    async run(sql: string, args: DbValue[] = []): Promise<{ changes: number }> {
      const rs = db.prepare(sql).run(...args);
      return { changes: Number(rs.changes ?? 0) };
    },
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await fn(adapter);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw err;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}
