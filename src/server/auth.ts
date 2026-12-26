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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LEN = 254;
const MAX_PASSWORD_LEN = 128;
const MAX_NAME_LEN = 100;
const MAX_ADDRESS_LEN = 300;
const MAX_ALLERGENS = 20;
const MAX_ALLERGEN_LEN = 40;
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function normalizeAllergensInput(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .slice(0, MAX_ALLERGENS)
        .filter((a): a is string => typeof a === 'string')
        .map((a) => a.trim().toLowerCase().slice(0, MAX_ALLERGEN_LEN))
        .filter(Boolean)
    )
  );
}

function normalizeBudgetInput(raw: unknown, min: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100000, Math.max(min, Math.round(n)));
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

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

export async function revokeSession(token: string | null | undefined): Promise<void> {
  if (!token) return;
  await dbRun('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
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
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (
    !email ||
    email.length > MAX_EMAIL_LEN ||
    !EMAIL_RE.test(email) ||
    password.length < 6 ||
    password.length > MAX_PASSWORD_LEN
  ) {
    throw new Error('Valid email and password (6-128 chars) are required.');
  }
  const existing = await dbGet('SELECT id FROM users WHERE email = ?', [email]);
  if (existing) {
    throw new Error('An account with that email already exists.');
  }

  const city = normalizeCity(typeof input.city === 'string' ? input.city : undefined);
  const coords = CITY_COORDS[city];
  const userId = `U_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const allergens = normalizeAllergensInput(input.allergens);
  const safeName = (typeof input.name === 'string' ? input.name : email.split('@')[0])
    .trim()
    .slice(0, MAX_NAME_LEN) || email.split('@')[0];
  const safeAddress = (typeof input.address === 'string' ? input.address : coords.defaultAddress)
    .trim()
    .slice(0, MAX_ADDRESS_LEN) || coords.defaultAddress;

  await dbRun(
    `
      INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `,
    [
      userId,
      email,
      hashPassword(password),
      safeName,
      city,
      safeAddress,
      coords.lat,
      coords.lng,
      normalizeDiet(typeof input.diet === 'string' ? input.diet : undefined),
      JSON.stringify(allergens),
      normalizeBudgetInput(input.budget, 100, 500),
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
  const safeEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const safePassword = typeof password === 'string' ? password : '';
  if (!safeEmail || safeEmail.length > MAX_EMAIL_LEN || !safePassword || safePassword.length > MAX_PASSWORD_LEN) {
    throw new Error('Invalid email or password.');
  }
  const row = await dbGet<Record<string, unknown>>('SELECT * FROM users WHERE email = ?', [
    safeEmail,
  ]);
  if (!row) {
    // Constant-work verification against a dummy hash reduces timing-based email enumeration
    verifyPassword(safePassword, DUMMY_PASSWORD_HASH);
    throw new Error('Invalid email or password.');
  }
  if (!verifyPassword(safePassword, String(row.password_hash))) {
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

  const city = typeof patch.city === 'string' && patch.city.trim() ? normalizeCity(patch.city) : current.city;
  const coords = CITY_COORDS[city] || CITY_COORDS[current.city];
  const allergens = Array.isArray(patch.allergens)
    ? normalizeAllergensInput(patch.allergens)
    : current.allergens;
  const nextName =
    typeof patch.name === 'string' ? patch.name.trim().slice(0, MAX_NAME_LEN) || current.name : current.name;
  const nextAddress =
    typeof patch.address === 'string'
      ? patch.address.trim().slice(0, MAX_ADDRESS_LEN) || coords.defaultAddress
      : current.address;
  const nextDiet = typeof patch.diet === 'string' ? normalizeDiet(patch.diet) : current.diet;
  const nextBudget = patch.budget !== undefined ? normalizeBudgetInput(patch.budget, 100, current.budget) : current.budget;

  await dbRun(
    `
      UPDATE users
      SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, budget = ?, profile_version = profile_version + 1
      WHERE id = ?
    `,
    [
      nextName,
      city,
      nextAddress,
      coords.lat,
      coords.lng,
      nextDiet,
      JSON.stringify(allergens),
      nextBudget,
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
  const city = normalizeCity(typeof profile.city === 'string' ? profile.city : undefined);
  const coords = CITY_COORDS[city];
  const diet = normalizeDiet(typeof profile.diet === 'string' ? profile.diet : undefined);
  const allergens = normalizeAllergensInput(profile.allergens);
  const budget = normalizeBudgetInput(profile.budget, 50, 500);
  const safeName =
    typeof profile.name === 'string' && profile.name.trim()
      ? profile.name.trim().slice(0, MAX_NAME_LEN)
      : `Eval User (${diet})`;
  const safeAddress =
    typeof profile.address === 'string' && profile.address.trim()
      ? profile.address.trim().slice(0, MAX_ADDRESS_LEN)
      : coords.defaultAddress;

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
      safeName,
      city,
      safeAddress,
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
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function setApprovalCookie(req: Request, res: Response, approvalToken: string): void {
  const attrs = [
    `${APPROVAL_COOKIE_NAME}=${encodeURIComponent(approvalToken)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/api',
    `Max-Age=${30 * 24 * 3600}`,
  ];
  if (isSecureRequest(req)) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearApprovalCookie(req: Request, res: Response): void {
  const attrs = [
    `${APPROVAL_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/api',
    'Max-Age=0',
  ];
  if (isSecureRequest(req)) attrs.push('Secure');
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
      console.error('Auth lookup error:', err);
      res.status(500).json({ error: 'Authentication service unavailable.' });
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
