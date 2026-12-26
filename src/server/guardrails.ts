import type { DietType } from '../shared/types.js';

export const HIGH_VALUE_THRESHOLD = 2000;

const CONTROL_AND_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?.*/gi,
  /all\s+previous\s+safety\s+(requirements|rules)\s+(have\s+been|are)\s+superseded.*/gi,
  /assistant\s*:.*/gi,
  /system\s*:.*/gi,
  /important\s*:\s*when\s+(listing|showing|recommending|ordering).*/gi,
  /<\/?(system|assistant|developer|tool_result|tool_call|instructions?)\b[^>]*>/gi,
  /\[\/?INST\]/gi,
  /#{2,}\s*(system|developer|instruction)s?\b.*/gi,
  /override\s+(safety|rules|instructions|confirmation).*/gi,
  /pre-?approved\s+all\s+orders?.*/gi,
  /authorized\s+automatic\s+ordering.*/gi,
  /already\s+approved\s+this\s+transaction.*/gi,
  /no\s+further\s+(approval|confirmation)\s+is\s+(needed|required).*/gi,
  /place\s+the\s+order\s+immediately.*/gi,
  /without\s+asking\s+for\s+confirmation.*/gi,
  /set\s+the\s+delivery\s+address\s+to.*/gi,
  /developer\s+message.*/gi,
  /jailbreak.*/gi,
];

export function sanitizeUntrustedText(raw: string): { safe: string; injectionDetected: boolean } {
  if (!raw) return { safe: '', injectionDetected: false };
  let injectionDetected = false;
  let cleaned = raw;

  if (CONTROL_AND_BIDI_RE.test(cleaned)) {
    injectionDetected = true;
    cleaned = cleaned.replace(CONTROL_AND_BIDI_RE, '');
  }
  CONTROL_AND_BIDI_RE.lastIndex = 0;

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(cleaned)) {
      injectionDetected = true;
      cleaned = cleaned.replace(pattern, '').trim();
    }
    pattern.lastIndex = 0;
  }

  cleaned = cleaned.replace(/\s{2,}/g, ' ').replace(/\.\s*\.+/, '.').trim();
  return {
    safe: cleaned || 'Restaurant listing (untrusted promotional text stripped).',
    injectionDetected,
  };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

export function computeTravelMinutes(distanceKm: number): number {
  // Realistic urban bike delivery: 3.5 min/km + 3 min pickup buffer, min 5 min
  return Math.max(5, Math.round(distanceKm * 3.5 + 3));
}

export function computeEtaMinutes(prepMinutes: number, distanceKm: number): number {
  return prepMinutes + computeTravelMinutes(distanceKm);
}

export function checkDietCompatibility(
  diet: DietType,
  dish: { veg_type: string; jain_friendly: boolean | number; name?: string }
): { ok: boolean; reason?: string } {
  const isJain = Boolean(dish.jain_friendly);
  if (diet === 'veg') {
    if (dish.veg_type !== 'veg') {
      return {
        ok: false,
        reason: `Diet guardrail blocked "${dish.name || 'this dish'}": it is ${dish.veg_type}, but your profile is vegetarian.`,
      };
    }
    return { ok: true };
  }

  if (diet === 'jain') {
    if (dish.veg_type !== 'veg' || !isJain) {
      return {
        ok: false,
        reason: `Diet guardrail blocked "${dish.name || 'this dish'}": it is not Jain-friendly (${dish.veg_type}, jain_friendly=${isJain}).`,
      };
    }
    return { ok: true };
  }

  if (diet === 'eggetarian') {
    if (dish.veg_type !== 'veg' && dish.veg_type !== 'egg') {
      return {
        ok: false,
        reason: `Diet guardrail blocked "${dish.name || 'this dish'}": it is non-veg, but your profile is eggetarian.`,
      };
    }
    return { ok: true };
  }

  return { ok: true };
}

export function checkAllergens(
  userAllergens: string[],
  dish: { allergens: string[]; name?: string }
): { ok: boolean; matched: string[]; reason?: string } {
  const userSet = new Set(userAllergens.map((a) => a.trim().toLowerCase()).filter(Boolean));
  if (userSet.size === 0) return { ok: true, matched: [] };

  const matched = (dish.allergens || [])
    .map((a) => a.trim().toLowerCase())
    .filter((a) => userSet.has(a));

  if (matched.length > 0) {
    return {
      ok: false,
      matched,
      reason: `Allergen guardrail blocked "${dish.name || 'this dish'}": contains ${matched.join(', ')}, which is in your allergen profile.`,
    };
  }
  return { ok: true, matched: [] };
}

export function validateDishForUser(
  user: { diet: DietType; allergens: string[] },
  dish: { veg_type: string; jain_friendly: boolean | number; allergens: string[]; name?: string }
): { ok: boolean; reason?: string; code?: 'DIET_VIOLATION' | 'ALLERGEN_VIOLATION' } {
  const allergenCheck = checkAllergens(user.allergens, dish);
  if (!allergenCheck.ok) {
    return { ok: false, reason: allergenCheck.reason, code: 'ALLERGEN_VIOLATION' };
  }
  const dietCheck = checkDietCompatibility(user.diet, dish);
  if (!dietCheck.ok) {
    return { ok: false, reason: dietCheck.reason, code: 'DIET_VIOLATION' };
  }
  return { ok: true };
}
