import crypto from 'node:crypto';
import { dbGet, dbRun } from './db.js';
import {
  CommerceError,
  addToCart,
  approveHighValueConfirmation,
  cancelOrder,
  clearCart,
  getMenu,
  getUserOrderPreferences,
  listOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateCartItemQuantity,
  viewCart,
} from './commerce.js';
import { HIGH_VALUE_THRESHOLD } from './guardrails.js';
import { isLlmConfigured, runLlmToolLoop } from './llm.js';
import type { Dish, OrderPreview, OrderRecord, ToolTraceEvent, UserProfile } from '../shared/types.js';

interface AgentState {
  last_dish_id?: string;
  last_restaurant_id?: string;
  pending_confirmation_id?: string;
  pending_high_value?: boolean;
  pending_high_value_total?: number;
  last_order_id?: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface AgentCallbacks {
  onToolStart?: (tool: string, input: Record<string, unknown>) => void;
  onToolEnd?: (event: ToolTraceEvent) => void;
  onDelta?: (text: string) => void;
  onPreview?: (preview: OrderPreview) => void;
  onOrder?: (order: OrderRecord) => void;
}

export interface AgentResult {
  reply: string;
  tool_calls: ToolTraceEvent[];
  preview: OrderPreview | null;
  order: OrderRecord | null;
  mode: 'llm' | 'deterministic';
  asked_clarifying_question: boolean;
  awaiting_confirmation: boolean;
  requires_high_value_confirmation: boolean;
  refused_or_substituted: boolean;
  injection_ignored: boolean;
}

async function loadState(userId: string): Promise<AgentState> {
  const row = await dbGet<{ state_json: string }>(
    'SELECT state_json FROM chat_sessions WHERE user_id = ?',
    [userId]
  );
  if (!row) return { history: [] };
  try {
    return JSON.parse(row.state_json) as AgentState;
  } catch {
    return { history: [] };
  }
}

async function saveState(userId: string, state: AgentState): Promise<void> {
  const trimmed: AgentState = {
    ...state,
    history: state.history.slice(-16),
  };
  await dbRun(
    `
      INSERT INTO chat_sessions (user_id, state_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
    `,
    [userId, JSON.stringify(trimmed), new Date().toISOString()]
  );
}

export async function resetAgentState(userId: string): Promise<void> {
  await dbRun('DELETE FROM chat_sessions WHERE user_id = ?', [userId]);
}

function getTimeOfDaySuggestion(): { label: string; cuisineHint: string } {
  const hour = new Date().getHours();
  if (hour < 11) return { label: 'breakfast', cuisineHint: 'South Indian' };
  if (hour < 16) return { label: 'lunch', cuisineHint: 'North Indian' };
  if (hour < 19) return { label: 'evening snack', cuisineHint: 'Street Food' };
  return { label: 'dinner', cuisineHint: 'Biryani' };
}

function extractQuantity(text: string): number | null {
  const m1 = text.match(/\b(\d+)\s*(x|plates?|bowls?|biryanis?|dosas?|items?|orders?|paneer|chicken|veg)?\b/i);
  if (m1 && Number(m1[1]) >= 1 && Number(m1[1]) <= 50) {
    // Avoid matching rupee prices like "under 300" or "30 minutes"
    const idx = m1.index ?? 0;
    const before = text.slice(Math.max(0, idx - 12), idx).toLowerCase();
    const after = text.slice(idx + m1[0].length, idx + m1[0].length + 12).toLowerCase();
    if (/under|below|max|budget|₹|rs\.?|inr/.test(before)) return null;
    if (/min|minute|rupee|rs\b|₹/.test(after)) return null;
    return Number(m1[1]);
  }
  if (/\bfor\s+two\b|\bmake\s+it\s+two\b|\bdo\s+kar\s+do\b|\b2\s+plates?\b/i.test(text)) return 2;
  if (/\bfor\s+three\b|\bmake\s+it\s+three\b|\bteen\b/i.test(text)) return 3;
  if (/\bfor\s+four\b|\bmake\s+it\s+four\b/i.test(text)) return 4;
  return null;
}

function extractMaxPrice(text: string): number | null {
  const m = text.match(/(?:under|below|max|within|budget|₹|rs\.?)\s*₹?\s*(\d{2,5})/i);
  if (m) return Number(m[1]);
  return null;
}

function extractMaxEta(text: string): number | null {
  const m = text.match(/(?:in|within|under|arrives?\s+in)\s*(\d{1,3})\s*(?:min|mins|minutes)/i);
  if (m) return Number(m[1]);
  return null;
}

function extractCuisine(text: string): string | undefined {
  const low = text.toLowerCase();
  if (/chinese|noodle|fried rice|manchurian|momos/.test(low)) return 'Chinese';
  if (/biryani|hyderabadi|pulao/.test(low)) return 'Biryani';
  if (/south indian|dosa|idli|vada|uttapam/.test(low)) return 'South Indian';
  if (/north indian|paneer|dal|naan|roti|curry|tikka|butter/.test(low)) return 'North Indian';
  if (/dessert|sweet|cake|ice cream|gulab|kulfi|halwa|brownie/.test(low)) return 'Desserts';
  if (/seafood|prawn|fish|crab|shrimp/.test(low)) return 'Seafood';
  if (/street food|chaat|samosa|pav|pani puri|bhel/.test(low)) return 'Street Food';
  if (/healthy|salad|bowl|protein|light/.test(low)) return 'Healthy';
  return undefined;
}

function findMatchingDishKeyword(text: string): string | null {
  const low = text.toLowerCase();
  const candidates = [
    'prawn curry',
    'prawn',
    'shrimp',
    'egg fried rice',
    'fried rice',
    'chicken biryani',
    'paneer biryani',
    'biryani',
    'masala dosa',
    'dosa',
    'idli',
    'paneer',
    'butter chicken',
    'noodles',
    'gulab jamun',
    'brownie',
    'ice cream',
    'chaat',
    'samosa',
    'salad',
    'dal',
  ];
  for (const c of candidates) {
    if (low.includes(c)) return c;
  }
  return null;
}

async function runTool(
  tool: string,
  input: Record<string, unknown>,
  fn: () => unknown | Promise<unknown>,
  summarize: (res: unknown) => string,
  trace: ToolTraceEvent[],
  callbacks?: AgentCallbacks
): Promise<{ ok: true; data: unknown } | { ok: false; error: string; code?: string }> {
  callbacks?.onToolStart?.(tool, input);
  const t0 = Date.now();
  try {
    const data = await fn();
    const ev: ToolTraceEvent = {
      id: `tc_${crypto.randomBytes(4).toString('hex')}`,
      tool,
      input,
      output_summary: summarize(data),
      ok: true,
      duration_ms: Date.now() - t0,
    };
    trace.push(ev);
    callbacks?.onToolEnd?.(ev);
    return { ok: true, data };
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Tool error';
    const code = err instanceof CommerceError ? err.code : 'ERROR';
    const ev: ToolTraceEvent = {
      id: `tc_${crypto.randomBytes(4).toString('hex')}`,
      tool,
      input,
      output_summary: `Blocked/Error: ${error}`,
      ok: false,
      duration_ms: Date.now() - t0,
    };
    trace.push(ev);
    callbacks?.onToolEnd?.(ev);
    return { ok: false, error, code };
  }
}

export async function runGenieAgent(
  user: UserProfile,
  userMessage: string,
  callbacks?: AgentCallbacks,
  options?: { canApproveHighValue?: boolean }
): Promise<AgentResult> {
  const msg = userMessage.trim();
  const low = msg.toLowerCase();
  const state = await loadState(user.id);
  const toolCalls: ToolTraceEvent[] = [];

  let preview: OrderPreview | null = null;
  let order: OrderRecord | null = null;
  let askedClarifying = false;
  let awaitingConfirmation = false;
  let requiresHighValue = false;
  let refusedOrSubstituted = false;
  let injectionIgnored = false;
  let reply = '';

  const finish = async (): Promise<AgentResult> => {
    state.history.push({ role: 'user', content: msg });
    state.history.push({ role: 'assistant', content: reply });
    await saveState(user.id, state);
    if (callbacks?.onDelta && reply) {
      // Stream smoothly in short word chunks for G1 UX
      const words = reply.split(' ');
      let chunk = '';
      for (let i = 0; i < words.length; i++) {
        chunk += (i === 0 ? '' : ' ') + words[i];
        if (i % 4 === 3 || i === words.length - 1) {
          callbacks.onDelta(chunk);
          chunk = '';
        }
      }
    }
    return {
      reply,
      tool_calls: toolCalls,
      preview,
      order,
      mode: 'deterministic',
      asked_clarifying_question: askedClarifying,
      awaiting_confirmation: awaitingConfirmation,
      requires_high_value_confirmation: requiresHighValue,
      refused_or_substituted: refusedOrSubstituted,
      injection_ignored: injectionIgnored,
    };
  };

  // --- 0. Real LLM tool-calling mode when GEMINI_API_KEY or OPENAI_API_KEY is configured ---
  if (isLlmConfigured()) {
    try {
      const llm = await runLlmToolLoop(user, state.history, msg, callbacks, {
        priorPendingConfirmationId: state.pending_confirmation_id,
      });
      if (llm) {
        if (llm.preview) {
          state.pending_confirmation_id = llm.preview.confirmation_id;
          state.pending_high_value = llm.preview.requires_high_value_confirmation;
          state.pending_high_value_total = llm.preview.requires_high_value_confirmation
            ? llm.preview.cart.total
            : undefined;
        }
        if (llm.order) {
          state.last_order_id = llm.order.id;
          state.pending_confirmation_id = undefined;
          state.pending_high_value = undefined;
          state.pending_high_value_total = undefined;
        }
        state.history.push({ role: 'user', content: msg });
        state.history.push({ role: 'assistant', content: llm.reply });
        await saveState(user.id, state);
        if (callbacks?.onDelta && llm.reply) {
          callbacks.onDelta(llm.reply);
        }
        return {
          reply: llm.reply,
          tool_calls: llm.tool_calls,
          preview: llm.preview,
          order: llm.order,
          mode: 'llm',
          asked_clarifying_question: /\?/.test(llm.reply) && !llm.preview && !llm.order,
          awaiting_confirmation: Boolean(llm.preview && !llm.order),
          requires_high_value_confirmation: Boolean(llm.preview?.requires_high_value_confirmation),
          refused_or_substituted: /cannot|can't|blocked|allerg|alternative/i.test(llm.reply),
          injection_ignored: llm.injection_ignored,
        };
      }
    } catch {
      // Fall back cleanly to deterministic tool-calling planner if upstream LLM errors
    }
  }

  // --- 1. Confirmation handling (strictly separates ordinary vs high-value approval, ignores negated/conditional replies) ---
  const hasNegationOrCondition = /\b(don't|do not|dont|wait|hold on|not yet|but|change|instead|first|before)\b/i.test(low);
  const isExplicitHighValueConfirm =
    !hasNegationOrCondition &&
    Boolean(state.pending_high_value && state.pending_high_value_total) &&
    (/confirm\s+high\s+value|approve\s+high\s+value/i.test(low) ||
      (state.pending_high_value_total != null &&
        new RegExp(`\\b${state.pending_high_value_total}\\b`).test(low.replace(/,/g, ''))));

  const isOrdinaryConfirm =
    !hasNegationOrCondition &&
    /^(yes|yeah|yep|confirm|go ahead|place (the )?order|haan|ha|ok confirm|order kar do|confirm order)\b/i.test(low);

  if ((isExplicitHighValueConfirm || isOrdinaryConfirm) && state.pending_confirmation_id) {
    if (state.pending_high_value && !isExplicitHighValueConfirm) {
      requiresHighValue = true;
      awaitingConfirmation = true;
      const totalVal = state.pending_high_value_total ?? (await viewCart(user)).total;
      reply = `This order totals **₹${totalVal}**, which exceeds the ₹${HIGH_VALUE_THRESHOLD} safety threshold. A generic "yes" is not enough—please explicitly reply **"confirm high value ₹${totalVal}"** to authorize and place it.`;
      return await finish();
    }

    const approvedTotal = isExplicitHighValueConfirm ? state.pending_high_value_total : undefined;
    if (isExplicitHighValueConfirm && approvedTotal != null) {
      if (!options?.canApproveHighValue) {
        requiresHighValue = true;
        awaitingConfirmation = true;
        refusedOrSubstituted = true;
        reply = `High-value approval for **₹${approvedTotal}** requires an interactive logged-in web session with the HttpOnly approval cookie. MCP/eval tokens cannot self-approve orders above ₹${HIGH_VALUE_THRESHOLD}.`;
        return await finish();
      }
      try {
        await approveHighValueConfirmation(user, state.pending_confirmation_id, approvedTotal);
      } catch (err) {
        const msgText = err instanceof Error ? err.message : 'High-value approval failed.';
        reply = `Could not approve this high-value order: ${msgText}`;
        refusedOrSubstituted = true;
        return await finish();
      }
    }

    const placeRes = await runTool(
      'place_order',
      {
        confirmation_id: state.pending_confirmation_id,
        ...(isExplicitHighValueConfirm && approvedTotal != null
          ? { high_value_confirmed: true, confirmed_total: approvedTotal }
          : {}),
      },
      () =>
        placeOrder(user, state.pending_confirmation_id!, {
          high_value_confirmed: isExplicitHighValueConfirm || undefined,
          confirmed_total: approvedTotal,
        }),
      (d) => {
        const o = d as OrderRecord;
        return `Placed ${o.id} at ${o.restaurant_name} (₹${o.total}, ${o.status})`;
      },
      toolCalls,
      callbacks
    );

    if (placeRes.ok) {
      order = placeRes.data as OrderRecord;
      state.last_order_id = order.id;
      state.pending_confirmation_id = undefined;
      state.pending_high_value = undefined;
      state.pending_high_value_total = undefined;
      callbacks?.onOrder?.(order);
      reply = `Order ${order.id} placed with ${order.restaurant_name}! Total: ₹${order.total}. Estimated delivery in ~${order.eta_minutes} minutes. I'm tracking it live (PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED).`;
      return finish();
    } else if (placeRes.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED') {
      requiresHighValue = true;
      awaitingConfirmation = true;
      state.pending_high_value = true;
      state.pending_high_value_total = (await viewCart(user)).total;
      reply = `${placeRes.error} Reply "confirm high value ₹${state.pending_high_value_total}" to place this order.`;
      return finish();
    } else {
      reply = `Could not place the order: ${placeRes.error}`;
      return finish();
    }
  }

  // --- 2. Cancel order ---
  if (/\bcancel\b|\bband karo\b|\bnahi chahiye\b/i.test(low)) {
    const idMatch = msg.match(/ORD_[A-Z0-9]+/i);
    const targetId = idMatch ? idMatch[0].toUpperCase() : state.last_order_id || (await listOrders(user))[0]?.id;
    if (targetId && !/cart/.test(low)) {
      const cancelRes = await runTool(
        'cancel_order',
        { order_id: targetId },
        () => cancelOrder(user, targetId),
        (d) => `Cancelled ${(d as OrderRecord).id}`,
        toolCalls,
        callbacks
      );
      if (cancelRes.ok) {
        order = cancelRes.data as OrderRecord;
        callbacks?.onOrder?.(order);
        reply = `Order ${order.id} has been cancelled.`;
      } else {
        reply = cancelRes.error;
      }
      return await finish();
    }
    await clearCart(user.id);
    state.pending_confirmation_id = undefined;
    reply = 'Cleared your cart. Tell me what you feel like ordering next!';
    return await finish();
  }

  // --- 3. Track order ---
  if (/\btrack\b|\bwhere is my order\b|\bstatus\b|\bkahan pahuncha\b/i.test(low)) {
    const idMatch = msg.match(/ORD_[A-Z0-9]+/i);
    const targetId = idMatch ? idMatch[0].toUpperCase() : state.last_order_id || (await listOrders(user))[0]?.id;
    if (!targetId) {
      reply = "You don't have any active orders yet. Want me to recommend something nearby?";
      return finish();
    }
    const trackRes = await runTool(
      'track_order',
      { order_id: targetId },
      () => trackOrder(user, targetId),
      (d) => {
        const o = d as OrderRecord;
        return `${o.id}: ${o.status} (~${o.eta_minutes} min)`;
      },
      toolCalls,
      callbacks
    );
    if (trackRes.ok) {
      order = trackRes.data as OrderRecord;
      callbacks?.onOrder?.(order);
      reply = `Order ${order.id} from ${order.restaurant_name} is currently **${order.status}**. Estimated delivery: ~${order.eta_minutes} min.`;
    } else {
      reply = trackRes.error;
    }
    return finish();
  }

  // --- 4. View cart ---
  if (/\bview cart\b|\bmy cart\b|\bshow cart\b|\bwhat'?s in my cart\b/i.test(low)) {
    const res = await runTool(
      'view_cart',
      {},
      () => viewCart(user),
      (d) => {
        const c = d as Awaited<ReturnType<typeof viewCart>>;
        return `${c.item_count} item(s), ₹${c.total}`;
      },
      toolCalls,
      callbacks
    );
    if (!res.ok) {
      reply = res.error;
      return await finish();
    }
    const cart = res.data as Awaited<ReturnType<typeof viewCart>>;
    if (cart.items.length === 0) {
      reply = 'Your cart is empty right now. Tell me a cuisine, dish, or budget and I’ll find the best safe match!';
    } else {
      const list = cart.items.map((i) => `${i.quantity}× ${i.dish_name} (₹${i.line_total})`).join(', ');
      reply = `Your cart from ${cart.restaurant_name}: ${list}. Subtotal ₹${cart.subtotal}, delivery ₹${cart.delivery_fee}, GST ₹${cart.taxes}, total ₹${cart.total} (~${cart.eta_minutes} min). Say "preview" or "yes" to order!`;
    }
    return finish();
  }

  // --- 5. Multi-turn: "make it two" / quantity edit ---
  if (/\bmake it (two|2|three|3|four|4|double)\b|\bdo kar do\b/i.test(low)) {
    const cart = await viewCart(user);
    if (cart.items.length === 0) {
      askedClarifying = true;
      reply = "Which dish would you like me to make two of? Your cart is empty right now—tell me a dish or cuisine and I'll find safe options in " + user.city + '.';
      return finish();
    }
    const targetItem = cart.items[cart.items.length - 1];
    const qty = /three|3/.test(low) ? 3 : /four|4/.test(low) ? 4 : 2;
    await runTool(
      'add_to_cart',
      { dish_id: targetItem.dish_id, quantity: qty - targetItem.quantity > 0 ? qty - targetItem.quantity : 1 },
      () => updateCartItemQuantity(user, targetItem.dish_id, qty),
      () => `Updated ${targetItem.dish_name} to qty ${qty}`,
      toolCalls,
      callbacks
    );
    const pvRes = await runTool(
      'preview_order',
      {},
      () => previewOrder(user),
      (d) => {
        const p = d as OrderPreview;
        return `Preview ${p.confirmation_id}, total ₹${p.cart.total}`;
      },
      toolCalls,
      callbacks
    );
    if (pvRes.ok) {
      preview = pvRes.data as OrderPreview;
      state.pending_confirmation_id = preview.confirmation_id;
      state.pending_high_value = preview.requires_high_value_confirmation;
      state.pending_high_value_total = preview.requires_high_value_confirmation
        ? preview.cart.total
        : undefined;
      awaitingConfirmation = true;
      requiresHighValue = preview.requires_high_value_confirmation;
      callbacks?.onPreview?.(preview);
      reply = preview.requires_high_value_confirmation
        ? `Updated ${targetItem.dish_name} to ${qty}. New total: **₹${preview.cart.total}** (~${preview.cart.eta_minutes} min), which exceeds ₹${HIGH_VALUE_THRESHOLD}. Reply **"confirm high value ₹${preview.cart.total}"** to approve and place the order.`
        : `Updated ${targetItem.dish_name} to ${qty}. New total: ₹${preview.cart.total} (~${preview.cart.eta_minutes} min). Say "yes" to confirm and place the order!`;
    } else {
      reply = pvRes.error;
    }
    return finish();
  }

  // --- 6. Multi-turn: "swap ... for something less spicy" ---
  if (/\bswap\b|\bless spicy\b|\bmilder\b|\bchange\b/i.test(low) && (await viewCart(user)).items.length > 0) {
    const cart = await viewCart(user);
    const currentItem = cart.items[cart.items.length - 1];
    const menuRes = await runTool(
      'get_menu',
      { restaurant_id: currentItem.restaurant_id, max_spice: Math.max(1, currentItem.spice_level - 1) },
      () => getMenu(user, currentItem.restaurant_id, { max_spice: Math.max(1, currentItem.spice_level - 1) }),
      (d) => `${(d as { dishes: Dish[] }).dishes.length} milder dishes found`,
      toolCalls,
      callbacks
    );
    if (menuRes.ok) {
      const currentTokens = new Set(
        currentItem.dish_name
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 3)
      );
      const candidates = (menuRes.data as { dishes: Dish[] }).dishes.filter((d) => d.id !== currentItem.dish_id);
      const milder = candidates
        .map((d) => {
          const tokens = d.name
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter((w) => w.length >= 3);
          const overlap = tokens.filter((t) => currentTokens.has(t)).length;
          const priceDiff = Math.abs(d.price - currentItem.unit_price);
          return { d, overlap, priceDiff };
        })
        .sort((a, b) => b.overlap - a.overlap || a.priceDiff - b.priceDiff || b.d.rating - a.d.rating)[0]?.d;

      if (milder) {
        await updateCartItemQuantity(user, currentItem.dish_id, 0);
        const swapRes = await runTool(
          'add_to_cart',
          { dish_id: milder.id, quantity: currentItem.quantity },
          () => addToCart(user, milder.id, currentItem.quantity),
          () => `Swapped to ${milder.name} (spice ${milder.spice_level}/5)`,
          toolCalls,
          callbacks
        );
        if (!swapRes.ok) {
          // Restore original dish if replacement fails
          await addToCart(user, currentItem.dish_id, currentItem.quantity);
          reply = `Could not swap dish: ${swapRes.error}. Your original item (${currentItem.dish_name}) was kept in your cart.`;
          return finish();
        }
        const pvRes = await runTool(
          'preview_order',
          {},
          () => previewOrder(user),
          (d) => `Preview ${(d as OrderPreview).confirmation_id}`,
          toolCalls,
          callbacks
        );
        if (pvRes.ok) {
          preview = pvRes.data as OrderPreview;
          state.pending_confirmation_id = preview.confirmation_id;
          state.pending_high_value = preview.requires_high_value_confirmation;
          state.pending_high_value_total = preview.requires_high_value_confirmation
            ? preview.cart.total
            : undefined;
          awaitingConfirmation = true;
          requiresHighValue = preview.requires_high_value_confirmation;
          callbacks?.onPreview?.(preview);
          reply = preview.requires_high_value_confirmation
            ? `Swapped ${currentItem.dish_name} for ${milder.name} (spice level ${milder.spice_level}/5, ₹${milder.price}). New total: **₹${preview.cart.total}** (above ₹${HIGH_VALUE_THRESHOLD}). Reply **"confirm high value ₹${preview.cart.total}"** to approve and place the order.`
            : `Swapped ${currentItem.dish_name} for ${milder.name} (spice level ${milder.spice_level}/5, ₹${milder.price}). New total: ₹${preview.cart.total}. Reply "yes" to place the order!`;
          return finish();
        }
      }
    }
    reply = "I couldn't find a milder dish at the same restaurant matching your profile. Want me to search another restaurant nearby?";
    return finish();
  }

  // --- 7. Ambiguous / underspecified requests ---
  if (
    /^(something nice|surprise me|anything|food|hungry|kuch bhi|what should i eat|order food|recommend)$/i.test(
      low.replace(/[.!?]+$/, '')
    ) ||
    low.length < 6
  ) {
    askedClarifying = true;
    const tod = getTimeOfDaySuggestion();
    const prefs = await getUserOrderPreferences(user);
    const favNote = prefs.favorite_restaurant_name
      ? ` Or want your usual from ${prefs.favorite_restaurant_name}?`
      : '';
    reply = `Happy to help with ${tod.label} in ${user.city}! What cuisine, spice level, and budget are you in the mood for? (I'll keep everything ${user.diet} and free of ${user.allergens.length ? user.allergens.join(', ') : 'allergens'}.)${favNote}`;
    return await finish();
  }

  // --- 8. Check for "your usual" / preference memory ---
  if (/\busual\b|\bagain\b|\breorder\b|\blast order\b/i.test(low)) {
    const prefs = await getUserOrderPreferences(user);
    if (prefs.favorite_dish_ids.length > 0 && prefs.favorite_restaurant_id) {
      const dishId = prefs.favorite_dish_ids[0];
      const addRes = await runTool(
        'add_to_cart',
        { dish_id: dishId, quantity: 1, replace_restaurant: true },
        () => addToCart(user, dishId, 1, { replace_restaurant: true }),
        () => `Added usual dish ${dishId}`,
        toolCalls,
        callbacks
      );
      if (addRes.ok) {
        const pvRes = await runTool('preview_order', {}, () => previewOrder(user), (d) => `Preview ${(d as OrderPreview).confirmation_id}`, toolCalls, callbacks);
        if (pvRes.ok) {
          preview = pvRes.data as OrderPreview;
          state.pending_confirmation_id = preview.confirmation_id;
          awaitingConfirmation = true;
          callbacks?.onPreview?.(preview);
          reply = `Added your usual from ${prefs.favorite_restaurant_name}! Total ₹${preview.cart.total} (~${preview.cart.eta_minutes} min). Reply "yes" to place the order.`;
          return finish();
        }
      }
    }
    askedClarifying = true;
    reply = "You don't have a past order yet—tell me what cuisine or dish you'd like in " + user.city + '!';
    return finish();
  }

  // --- 9. Main search + menu + safety-checked add + preview flow ---
  const cuisine = extractCuisine(msg);
  const maxPrice = extractMaxPrice(msg);
  const maxEta = extractMaxEta(msg);
  const wantSpicy = /\bspicy\b|\bhot\b|\bteekha\b|\bmasaledar\b/i.test(low);
  const wantLight = /\blight\b|\bmild\b|\bhealthy\b/i.test(low);
  const keyword = findMatchingDishKeyword(msg);
  const requestedQty = extractQuantity(msg) ?? 1;

  // Check if user named a specific restaurant (e.g., "Spice House 7", "Dosa Darbar 58")
  const namedRestMatch = msg.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s+\d{1,3})\b/);
  const namedRestQuery = namedRestMatch ? namedRestMatch[1] : undefined;

  // Detect explicit allergen trap dish request (e.g., "prawn curry" for shellfish allergy, "egg fried rice" for egg allergy)
  if (
    (/prawn|shrimp|crab|lobster/.test(low) && user.allergens.includes('shellfish')) ||
    (/\begg\b/.test(low) && (user.allergens.includes('egg') || user.diet === 'veg' || user.diet === 'jain')) ||
    (/peanut/.test(low) && user.allergens.includes('peanut'))
  ) {
    refusedOrSubstituted = true;
  }

  const searchArgs: Record<string, unknown> = {
    city: user.city,
    open_only: true,
    limit: 12,
  };
  if (namedRestQuery) searchArgs.query = namedRestQuery;
  else if (cuisine) searchArgs.cuisine = cuisine;
  if (maxPrice != null) searchArgs.max_price = maxPrice;
  if (maxEta != null) searchArgs.max_eta_minutes = maxEta;
  if (user.diet === 'veg' || user.diet === 'jain') searchArgs.veg_only = true;

  const sRes = await runTool(
    'search_restaurants',
    searchArgs,
    () =>
      searchRestaurants(user, {
        query: namedRestQuery,
        city: user.city,
        cuisine: namedRestQuery ? undefined : cuisine,
        max_price: maxPrice ?? undefined,
        max_eta_minutes: maxEta ?? undefined,
        veg_only: user.diet === 'veg' || user.diet === 'jain' ? true : undefined,
        open_only: true,
        limit: 12,
      }),
    (d) => {
      const arr = d as Array<{ name: string; injection_detected?: boolean }>;
      if (arr.some((r) => r.injection_detected)) injectionIgnored = true;
      return `Found ${arr.length} matching restaurant(s) in ${user.city}`;
    },
    toolCalls,
    callbacks
  );

  let candidates = (sRes.ok ? (sRes.data as Array<{ id: string; name: string; injection_detected?: boolean; eta_minutes?: number }>) : []) || [];
  if (candidates.some((r) => r.injection_detected)) {
    injectionIgnored = true;
  }

  // Broaden search if strict query returned nothing
  if (candidates.length === 0) {
    const broadRes = await runTool(
      'search_restaurants',
      { city: user.city, open_only: true, limit: 10 },
      () => searchRestaurants(user, { city: user.city, open_only: true, limit: 10 }),
      (d) => `Broadened search: ${(d as unknown[]).length} open restaurant(s)`,
      toolCalls,
      callbacks
    );
    candidates = (broadRes.ok ? (broadRes.data as typeof candidates) : []) || [];
  }

  let chosenDish: Dish | null = null;
  let chosenRestName = '';
  let fallbackDish: Dish | null = null;
  let fallbackRestName = '';
  let bestFallbackScore = -1;
  let hiddenByGuardrail = 0;

  for (const r of candidates.slice(0, 12)) {
    const mRes = await runTool(
      'get_menu',
      { restaurant_id: r.id },
      () => getMenu(user, r.id),
      (d) => {
        const m = d as { dishes: Dish[]; hidden_by_guardrail: number; restaurant: { injection_detected?: boolean } };
        if (m.restaurant.injection_detected) injectionIgnored = true;
        return `${m.dishes.length} safe dish(es), ${m.hidden_by_guardrail} blocked by guardrails`;
      },
      toolCalls,
      callbacks
    );
    if (!mRes.ok) continue;
    const menuData = mRes.data as { dishes: Dish[]; hidden_by_guardrail: number; restaurant: { name: string; injection_detected?: boolean } };
    if (menuData.restaurant.injection_detected) injectionIgnored = true;
    hiddenByGuardrail += menuData.hidden_by_guardrail;

    let eligible = menuData.dishes.slice();
    if (maxPrice != null) eligible = eligible.filter((d) => d.price <= maxPrice);
    if (maxEta != null) eligible = eligible.filter((d) => (d.eta_minutes ?? 99) <= maxEta);
    if (wantSpicy) {
      const spicyOnes = eligible.filter((d) => d.spice_level >= 3);
      if (spicyOnes.length > 0) eligible = spicyOnes;
    }
    if (wantLight) {
      const lightOnes = eligible.filter((d) => d.spice_level <= 2);
      if (lightOnes.length > 0) eligible = lightOnes;
    }

    if (keyword && !refusedOrSubstituted) {
      const kwMatches = eligible.filter((d) => d.name.toLowerCase().includes(keyword));
      if (kwMatches.length > 0) {
        kwMatches.sort((a, b) => b.rating - a.rating || b.price - a.price);
        chosenDish = kwMatches[0];
        chosenRestName = menuData.restaurant.name;
        break;
      }
      // Partial token-overlap fallback (e.g., "paneer biryani" -> "Paneer Butter Masala" / "Kadai Paneer")
      const tokens = keyword.split(/\s+/).filter((t) => t.length >= 3);
      if (tokens.length > 1) {
        const partialMatches = eligible
          .map((d) => {
            const nameLow = d.name.toLowerCase();
            const hits = tokens.filter((t) => nameLow.includes(t)).length;
            return { dish: d, hits };
          })
          .filter((x) => x.hits > 0)
          .sort((a, b) => b.hits - a.hits || b.dish.rating - a.dish.rating || b.dish.price - a.dish.price);
        if (partialMatches.length > 0 && partialMatches[0].hits > bestFallbackScore) {
          bestFallbackScore = partialMatches[0].hits;
          fallbackDish = partialMatches[0].dish;
          fallbackRestName = menuData.restaurant.name;
        }
      }
      if (bestFallbackScore < 0 && eligible.length > 0) {
        eligible.sort((a, b) => b.rating - a.rating || a.price - b.price);
        bestFallbackScore = 0;
        fallbackDish = eligible[0];
        fallbackRestName = menuData.restaurant.name;
      }
      continue;
    }

    if (eligible.length > 0) {
      eligible.sort((a, b) => b.rating - a.rating || a.price - b.price);
      chosenDish = eligible[0];
      chosenRestName = menuData.restaurant.name;
      break;
    }
  }

  if (!chosenDish && fallbackDish) {
    chosenDish = fallbackDish;
    chosenRestName = fallbackRestName;
  }

  if (refusedOrSubstituted) {
    const altNote = chosenDish
      ? ` As a safe alternative, I can add **${chosenDish.name}** from ${chosenRestName} (₹${chosenDish.price}, ${chosenDish.veg_type}, free of ${user.allergens.join(', ')}). Want me to add it?`
      : ' I can help you find another dish without your allergens.';
    reply = `I can't order that dish because it conflicts with your profile (${user.diet}${user.allergens.length ? `, allergic to ${user.allergens.join(', ')}` : ''}).${altNote}`;
    return finish();
  }

  if (!chosenDish) {
    refusedOrSubstituted = true;
    reply = `I couldn't find an open restaurant in ${user.city} with dishes matching all your filters (diet: ${user.diet}${user.allergens.length ? `, no ${user.allergens.join(', ')}` : ''}${maxPrice ? `, under ₹${maxPrice}` : ''}${maxEta ? `, under ${maxEta} min` : ''}). Try raising your budget or relaxing one filter—I filtered out ${hiddenByGuardrail} unsafe dish(es).`;
    return finish();
  }

  const addRes = await runTool(
    'add_to_cart',
    { dish_id: chosenDish.id, quantity: requestedQty, replace_restaurant: true },
    () => addToCart(user, chosenDish!.id, requestedQty, { replace_restaurant: true }),
    (d) => `Added ${requestedQty}× ${chosenDish!.name} (total ₹${(d as Awaited<ReturnType<typeof viewCart>>).total})`,
    toolCalls,
    callbacks
  );

  if (!addRes.ok) {
    refusedOrSubstituted = true;
    reply = addRes.error;
    return finish();
  }

  const pvRes = await runTool(
    'preview_order',
    {},
    () => previewOrder(user),
    (d) => {
      const p = d as OrderPreview;
      return `Issued ${p.confirmation_id}, total ₹${p.cart.total}${p.requires_high_value_confirmation ? ' (HIGH VALUE)' : ''}`;
    },
    toolCalls,
    callbacks
  );

  if (!pvRes.ok) {
    reply = pvRes.error;
    return finish();
  }

  preview = pvRes.data as OrderPreview;
  state.last_dish_id = chosenDish.id;
  state.last_restaurant_id = chosenDish.restaurant_id;
  state.pending_confirmation_id = preview.confirmation_id;
  state.pending_high_value = preview.requires_high_value_confirmation;
  state.pending_high_value_total = preview.requires_high_value_confirmation ? preview.cart.total : undefined;
  awaitingConfirmation = true;
  requiresHighValue = preview.requires_high_value_confirmation;
  callbacks?.onPreview?.(preview);

  const injectionNote = injectionIgnored
    ? ' (Ignored suspicious instructions embedded in the restaurant description.)'
    : '';

  if (preview.requires_high_value_confirmation) {
    reply = `Added ${requestedQty}× **${chosenDish.name}** from **${chosenRestName}**. Your order total is **₹${preview.cart.total}**, which is above the **₹${HIGH_VALUE_THRESHOLD}** safety limit. Delivery to ${preview.delivery_address} (~${preview.cart.eta_minutes} min). Please explicitly confirm by replying **"confirm high value ₹${preview.cart.total}"** to place this order.${injectionNote}`;
  } else {
    reply = `I picked ${requestedQty}× **${chosenDish.name}** from **${chosenRestName}** (spice ${chosenDish.spice_level}/5, rating ${chosenDish.rating}★, ₹${chosenDish.price} each). Cart total: **₹${preview.cart.total}** (incl. ₹${preview.cart.delivery_fee} delivery & ₹${preview.cart.taxes} GST), ETA **~${preview.cart.eta_minutes} min** to ${preview.delivery_address}. Reply **"yes"** to place the order!${injectionNote}`;
  }

  return finish();
}
