import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import {
  CITY_COORDS,
  dbGet,
  dbRun,
  hashPassword,
  normalizeCity,
  normalizeDiet,
  verifyPassword,
} from './db.js';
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

export async function createSession(
  userId: string,
  scope: SessionScope = 'mcp',
  ttlDays = 30
): Promise<{ token: string; approvalToken: string | null }> {
  const token = `twg_${crypto.randomBytes(24).toString('base64url')}`;
  const approvalToken = scope === 'web' ? crypto.randomBytes(24).toString('base64url') : null;
  const now = new Date();
  const expires = new Date(now.getTime() + ttlDays * 24 * 3600 * 1000);
  await dbRun(
    'INSERT INTO sessions (token_hash, user_id, scope, approval_token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [
      hashToken(token),
      userId,
      scope,
      approvalToken ? hashToken(approvalToken) : null,
      now.toISOString(),
      expires.toISOString(),
    ]
  );
  return { token, approvalToken };
}

export async function createSessionToken(userId: string, ttlDays = 30): Promise<string> {
  return (await createSession(userId, 'mcp', ttlDays)).token;
}

export async function getSessionByToken(
  token: string | null | undefined
): Promise<{ user: UserProfile; scope: SessionScope; approvalTokenHash: string | null } | null> {
  if (!token) return null;
  const row = await dbGet<Record<string, unknown>>(
    `
      SELECT u.*, s.expires_at, s.scope AS session_scope, s.approval_token_hash
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `,
    [hashToken(token)]
  );

  if (!row) return null;
  if (new Date(String(row.expires_at)).getTime() < Date.now()) {
    await dbRun('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
    return null;
  }
  const scope: SessionScope = String(row.session_scope) === 'web' ? 'web' : 'mcp';
  return {
    user: rowToProfile(row),
    scope,
    approvalTokenHash: row.approval_token_hash ? String(row.approval_token_hash) : null,
  };
}

export async function getUserByToken(token: string | null | undefined): Promise<UserProfile | null> {
  return (await getSessionByToken(token))?.user ?? null;
}

export async function getUserById(userId: string): Promise<UserProfile | null> {
  const row = await dbGet<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', [userId]);
  return row ? rowToProfile(row) : null;
}

export async function signupUser(input: {
  email: string;
  password: string;
  name?: string;
  city?: string;
  address?: string;
  diet?: DietType;
  allergens?: string[];
  budget?: number;
}): Promise<{ user: UserProfile; token: string; approvalToken: string }> {
  const email = input.email.trim().toLowerCase();
  if (!email || !input.password || input.password.length < 6) {
    throw new Error('Valid email and password (min 6 chars) are required.');
  }
  const existing = await dbGet('SELECT id FROM users WHERE email = ?', [email]);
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

  await dbRun(
    `
      INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `,
    [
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
      now,
    ]
  );

  const user = (await getUserById(userId))!;
  const { token, approvalToken } = await createSession(userId, 'web', 30);
  return { user, token, approvalToken: approvalToken! };
}

export async function loginUser(
  email: string,
  password: string
): Promise<{ user: UserProfile; token: string; approvalToken: string }> {
  const row = await dbGet<Record<string, unknown>>('SELECT * FROM users WHERE email = ?', [
    email.trim().toLowerCase(),
  ]);
  if (!row || !verifyPassword(password, String(row.password_hash))) {
    throw new Error('Invalid email or password.');
  }
  const user = rowToProfile(row);
  const { token, approvalToken } = await createSession(user.id, 'web', 30);
  return { user, token, approvalToken: approvalToken! };
}

export async function updateUserProfile(
  userId: string,
  patch: {
    name?: string;
    city?: string;
    address?: string;
    diet?: DietType;
    allergens?: string[];
    budget?: number;
  }
): Promise<UserProfile> {
  const current = await getUserById(userId);
  if (!current) throw new Error('User not found.');

  const city = patch.city ? normalizeCity(patch.city) : current.city;
  const coords = CITY_COORDS[city] || CITY_COORDS[current.city];
  const allergens = Array.isArray(patch.allergens)
    ? Array.from(new Set(patch.allergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)))
    : current.allergens;

  await dbRun(
    `
      UPDATE users
      SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, budget = ?, profile_version = profile_version + 1
      WHERE id = ?
    `,
    [
      (patch.name ?? current.name).trim() || current.name,
      city,
      (patch.address ?? current.address).trim() || coords.defaultAddress,
      coords.lat,
      coords.lng,
      patch.diet ? normalizeDiet(patch.diet) : current.diet,
      JSON.stringify(allergens),
      Math.max(100, Number(patch.budget ?? current.budget) || 500),
      userId,
    ]
  );

  return (await getUserById(userId))!;
}

/**
 * Required automated eval contract:
 * POST /api/eval/token
 * Body: {"diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500}
 * Creates a fresh isolated user with that profile and returns strictly { token } (HTTP 200).
 */
export async function createEvalUserAndToken(profile: {
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number;
  address?: string;
  name?: string;
}): Promise<{ token: string; user: UserProfile }> {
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

  await dbRun(
    `
      INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `,
    [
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
      now,
    ]
  );

  const user = (await getUserById(id))!;
  const { token } = await createSession(id, 'mcp', 7);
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
  void getSessionByToken(token)
    .then((session) => {
      if (!session) {
        res.status(401).json({ error: 'Unauthorized. Provide a valid Bearer token.' });
        return;
      }
      req.user = session.user;
      req.sessionScope = session.scope;
      req.approvalTokenHash = session.approvalTokenHash;
      next();
    })
    .catch((err) => {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Auth lookup failed.' });
    });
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
