import type {
  CartSummary,
  DietType,
  OrderPreview,
  OrderRecord,
  ToolTraceEvent,
  UserProfile,
} from '../../src/shared/types';

const TOKEN_KEY = 'twiggy_token';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) || {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  login: (email: string, password: string) =>
    request<{ user: UserProfile; token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () =>
    request<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),
  signup: (payload: {
    name: string;
    email: string;
    password: string;
    city: string;
    address?: string;
    diet: DietType;
    allergens: string[];
    budget: number;
  }) =>
    request<{ user: UserProfile; token: string }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getProfile: () =>
    request<{
      user: UserProfile;
      preferences: { favorite_restaurant_name: string | null; total_orders: number };
    }>('/api/profile'),
  updateProfile: (patch: Partial<UserProfile>) =>
    request<{ user: UserProfile }>('/api/profile', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getCart: () => request<{ cart: CartSummary }>('/api/cart'),
  updateCartItem: (dishId: string, quantity: number) =>
    request<{ cart: CartSummary }>(`/api/cart/items/${dishId}`, {
      method: 'PATCH',
      body: JSON.stringify({ quantity }),
    }),
  clearCart: () => request<{ cart: CartSummary }>('/api/cart', { method: 'DELETE' }),
  previewOrder: () => request<OrderPreview>('/api/orders/preview', { method: 'POST', body: '{}' }),
  confirmHighValue: (confirmation_id: string, confirmed_total: number) =>
    request<{ ok: true; confirmation_id: string; approved_total: number; approved_at: string }>(
      '/api/orders/confirm-high-value',
      {
        method: 'POST',
        body: JSON.stringify({ confirmation_id, confirmed_total }),
      }
    ),
  placeOrder: (confirmation_id: string, high_value_confirmed?: boolean, confirmed_total?: number) =>
    request<{ order: OrderRecord }>('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ confirmation_id, high_value_confirmed, confirmed_total }),
    }),
  listOrders: () => request<{ orders: OrderRecord[] }>('/api/orders'),
  cancelOrder: (orderId: string) =>
    request<{ order: OrderRecord }>(`/api/orders/${orderId}/cancel`, { method: 'POST' }),
  resetChat: () => request<{ ok: boolean }>('/api/chat/reset', { method: 'POST' }),
  createGroupOrder: (title?: string) =>
    request<{ group: GroupOrder }>('/api/group-orders', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  getGroupOrder: (code: string) => request<{ group: GroupOrder }>(`/api/group-orders/${code}`),
  addGroupItem: (code: string, participant_name: string, dish_id: string, quantity = 1) =>
    request<{ group: GroupOrder }>(`/api/group-orders/${code}/items`, {
      method: 'POST',
      body: JSON.stringify({ participant_name, dish_id, quantity }),
    }),
};

export interface GroupOrder {
  id: string;
  code: string;
  title: string;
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

export async function streamChat(
  message: string,
  handlers: {
    onToolStart?: (tool: string, input: Record<string, unknown>) => void;
    onToolEnd?: (ev: ToolTraceEvent) => void;
    onDelta?: (text: string) => void;
    onPreview?: (p: OrderPreview) => void;
    onOrder?: (o: OrderRecord) => void;
    onDone?: (payload: {
      reply: string;
      tool_calls: ToolTraceEvent[];
      preview: OrderPreview | null;
      order: OrderRecord | null;
      cart: CartSummary;
    }) => void;
    onError?: (err: string) => void;
  }
): Promise<void> {
  const token = getStoredToken();
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ message, stream: true }),
  });

  if (!res.ok || !res.body) {
    handlers.onError?.(`Chat request failed (${res.status})`);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';

    for (const part of parts) {
      let event = 'message';
      let dataStr = '';
      for (const line of part.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      try {
        const data = JSON.parse(dataStr);
        if (event === 'tool_start') handlers.onToolStart?.(data.tool, data.input);
        else if (event === 'tool_end') handlers.onToolEnd?.(data);
        else if (event === 'delta') handlers.onDelta?.(data.text);
        else if (event === 'preview') handlers.onPreview?.(data);
        else if (event === 'order') handlers.onOrder?.(data);
        else if (event === 'done') handlers.onDone?.(data);
        else if (event === 'error') handlers.onError?.(data.error);
      } catch {
        // ignore malformed chunk
      }
    }
  }
}

export function streamOrderUpdates(
  orderId: string,
  onOrder: (order: OrderRecord) => void,
  onDone?: () => void
): AbortController {
  const controller = new AbortController();
  const token = getStoredToken();
  if (!token) {
    onDone?.();
    return controller;
  }

  (async () => {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`, {
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) return;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const part of parts) {
          const dataLine = part
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('');
          if (!dataLine) continue;
          try {
            const updated = JSON.parse(dataLine) as OrderRecord;
            onOrder(updated);
            if (updated.status === 'DELIVERED' || updated.status === 'CANCELLED') {
              controller.abort();
              return;
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // aborted or network closed
    } finally {
      onDone?.();
    }
  })();

  return controller;
}
