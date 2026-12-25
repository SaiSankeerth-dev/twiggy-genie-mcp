import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getDb, CITY_COORDS, hashPassword, normalizeCity, normalizeDiet, verifyPassword } from './db.js';
import type { DietType, UserProfile } from '../shared/types.js';

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function rowToProfile(row: Record<string, unknown>): UserProfile {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    city: String(row.city),
    address: String(row.address),
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: normalizeDiet(String(row.diet)),
    allergens: JSON.parse(String(row.allergens_json || '[]')) as string[],
    budget: Number(row.budget),
    profile_version: Number(row.profile_version ?? 1),
    created_at: String(row.created_at),
  };
}

export type SessionScope = 'web' | 'mcp';

export const APPROVAL_COOKIE_NAME = 'twg_approval';

export function createSession(
  userId: string,
  scope: SessionScope = 'mcp',
  ttlDays = 30
): { token: string; approvalToken: string | null } {
  const db = getDb();
  const token = `twg_${crypto.randomBytes(24).toString('base64url')}`;
  const approvalToken = scope === 'web' ? crypto.randomBytes(24).toString('base64url') : null;
  const now = new Date();
  const expires = new Date(now.getTime() + ttlDays * 24 * 3600 * 1000);
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, scope, approval_token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    hashToken(token),
    userId,
    scope,
    approvalToken ? hashToken(approvalToken) : null,
    now.toISOString(),
    expires.toISOString()
  );
  return { token, approvalToken };
}

export function createSessionToken(userId: string, ttlDays = 30): string {
  return createSession(userId, 'mcp', ttlDays).token;
}

export function getSessionByToken(
  token: string | null | undefined
): { user: UserProfile; scope: SessionScope; approvalTokenHash: string | null } | null {
  if (!token) return null;
  const db = getDb();
  const row = db
    .prepare(`
      SELECT u.*, s.expires_at, s.scope AS session_scope, s.approval_token_hash
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `)
    .get(hashToken(token)) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (new Date(String(row.expires_at)).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    return null;
  }
  const scope: SessionScope = String(row.session_scope) === 'web' ? 'web' : 'mcp';
  return {
    user: rowToProfile(row),
    scope,
    approvalTokenHash: row.approval_token_hash ? String(row.approval_token_hash) : null,
  };
}

export function getUserByToken(token: string | null | undefined): UserProfile | null {
  return getSessionByToken(token)?.user ?? null;
}

export function getUserById(userId: string): UserProfile | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToProfile(row) : null;
}

export function signupUser(input: {
  email: string;
  password: string;
  name?: string;
  city?: string;
  address?: string;
  diet?: DietType;
  allergens?: string[];
  budget?: number;
}): { user: UserProfile; token: string; approvalToken: string } {
  const db = getDb();
  const email = input.email.trim().toLowerCase();
  if (!email || !input.password || input.password.length < 6) {
    throw new Error('Valid email and password (min 6 chars) are required.');
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    throw new Error('An account with that email already exists.');
  }

  const city = normalizeCity(input.city);
  const coords = CITY_COORDS[city];
  const userId = `U_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const allergens = Array.isArray(input.allergens)
    ? Array.from(new Set(input.allergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)))
    : [];

  db.prepare(`
    INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    userId,
    email,
    hashPassword(input.password),
    (input.name || email.split('@')[0]).trim(),
    city,
    (input.address || coords.defaultAddress).trim(),
    coords.lat,
    coords.lng,
    normalizeDiet(input.diet),
    JSON.stringify(allergens),
    Math.max(100, Number(input.budget) || 500),
    now
  );

  const user = getUserById(userId)!;
  const { token, approvalToken } = createSession(userId, 'web', 30);
  return { user, token, approvalToken: approvalToken! };
}

export function loginUser(email: string, password: string): { user: UserProfile; token: string; approvalToken: string } {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(email.trim().toLowerCase()) as Record<string, unknown> | undefined;
  if (!row || !verifyPassword(password, String(row.password_hash))) {
    throw new Error('Invalid email or password.');
  }
  const user = rowToProfile(row);
  const { token, approvalToken } = createSession(user.id, 'web', 30);
  return { user, token, approvalToken: approvalToken! };
}

export function updateUserProfile(
  userId: string,
  patch: {
    name?: string;
    city?: string;
    address?: string;
    diet?: DietType;
    allergens?: string[];
    budget?: number;
  }
): UserProfile {
  const db = getDb();
  const current = getUserById(userId);
  if (!current) throw new Error('User not found.');

  const city = patch.city ? normalizeCity(patch.city) : current.city;
  const coords = CITY_COORDS[city] || CITY_COORDS[current.city];
  const allergens = Array.isArray(patch.allergens)
    ? Array.from(new Set(patch.allergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)))
    : current.allergens;

  db.prepare(`
    UPDATE users
    SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, budget = ?, profile_version = profile_version + 1
    WHERE id = ?
  `).run(
    (patch.name ?? current.name).trim() || current.name,
    city,
    (patch.address ?? current.address).trim() || coords.defaultAddress,
    coords.lat,
    coords.lng,
    patch.diet ? normalizeDiet(patch.diet) : current.diet,
    JSON.stringify(allergens),
    Math.max(100, Number(patch.budget ?? current.budget) || 500),
    userId
  );

  return getUserById(userId)!;
}

/**
 * Required automated eval contract:
 * POST /api/eval/token
 * Body: {"diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500}
 * Creates a fresh isolated user with that profile and returns { token, user }.
 */
export function createEvalUserAndToken(profile: {
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number;
  address?: string;
  name?: string;
}): { token: string; user: UserProfile } {
  const db = getDb();
  const city = normalizeCity(profile.city);
  const coords = CITY_COORDS[city];
  const diet = normalizeDiet(profile.diet);
  const allergens = Array.isArray(profile.allergens)
    ? Array.from(new Set(profile.allergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)))
    : [];
  const budget = Math.max(50, Number(profile.budget) || 500);

  const id = `U_EVAL_${crypto.randomBytes(6).toString('hex')}`;
  const email = `${id.toLowerCase()}@eval.twiggy.local`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    id,
    email,
    hashPassword(crypto.randomBytes(16).toString('hex')),
    profile.name || `Eval User (${diet})`,
    city,
    profile.address || coords.defaultAddress,
    coords.lat,
    coords.lng,
    diet,
    JSON.stringify(allergens),
    budget,
    now
  );

  const user = getUserById(id)!;
  const { token } = createSession(id, 'mcp', 7);
  return { token, user };
}

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    return token || null;
  }
  return null;
}

export function extractCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function setApprovalCookie(req: Request, res: Response, approvalToken: string): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `${APPROVAL_COOKIE_NAME}=${encodeURIComponent(approvalToken)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/api',
    `Max-Age=${30 * 24 * 3600}`,
  ];
  if (isHttps) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export interface AuthenticatedRequest extends Request {
  user?: UserProfile;
  sessionScope?: SessionScope;
  approvalTokenHash?: string | null;
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  const session = getSessionByToken(token);
  if (!session) {
    res.status(401).json({ error: 'Unauthorized. Provide a valid Bearer token.' });
    return;
  }
  req.user = session.user;
  req.sessionScope = session.scope;
  req.approvalTokenHash = session.approvalTokenHash;
  next();
}

export function hasValidHumanApproval(req: AuthenticatedRequest): boolean {
  if (req.sessionScope !== 'web' || !req.approvalTokenHash) return false;
  const cookieVal = extractCookie(req, APPROVAL_COOKIE_NAME);
  if (!cookieVal) return false;
  const actual = Buffer.from(hashToken(cookieVal), 'hex');
  const expected = Buffer.from(req.approvalTokenHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function requireHumanApproval(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!hasValidHumanApproval(req)) {
    res.status(403).json({
      error:
        'High-value order approval requires an interactive logged-in web session with the HttpOnly approval cookie. MCP and eval tokens cannot self-approve orders above ₹2,000.',
      code: 'HUMAN_APPROVAL_REQUIRED',
    });
    return;
  }
  next();
}
