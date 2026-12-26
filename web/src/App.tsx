import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  LogOut,
  Mic,
  MicOff,
  Minus,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import { api, getStoredToken, setStoredToken, streamChat, streamOrderUpdates, type GroupOrder } from './api';
import type {
  CartSummary,
  ChatMessage,
  DietType,
  OrderPreview,
  OrderRecord,
  OrderStatus,
  ToolTraceEvent,
  UserProfile,
} from '../../src/shared/types';

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const ALLERGEN_OPTIONS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
const ORDER_STEPS: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

const QUICK_PROMPTS = [
  'Order something spicy under 300 in 30 minutes',
  'Get me a light Jain lunch',
  'Make it two',
  'Swap for something less spicy',
  'Kuch accha South Indian dikhao',
];

function renderMarkdownLite(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((p, i) => {
    if (p.startsWith('**') && p.endsWith('**')) {
      return (
        <strong key={i} className="font-semibold text-zinc-900">
          {p.slice(2, -2)}
        </strong>
      );
    }
    return <span key={i}>{p}</span>;
  });
}

function ToolTraceList({ calls }: { calls: ToolTraceEvent[] }) {
  const [open, setOpen] = useState(false);
  if (!calls || calls.length === 0) return null;

  return (
    <div className="mt-2 rounded-lg border border-stone-200 bg-stone-50/80 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-2.5 py-1.5 font-mono text-[11px] text-stone-600 hover:text-zinc-900"
      >
        <span className="flex items-center gap-1.5">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <span>{calls.length} MCP tool call{calls.length > 1 ? 's' : ''}</span>
          <span className="text-stone-400">·</span>
          <span className="text-emerald-700">{calls.filter((c) => c.ok).length} ok</span>
          {calls.some((c) => !c.ok) && (
            <span className="text-amber-700">{calls.filter((c) => !c.ok).length} blocked</span>
          )}
        </span>
        <span className="text-stone-400">
          {calls.reduce((s, c) => s + c.duration_ms, 0)}ms
        </span>
      </button>
      {open && (
        <div className="divide-y divide-stone-200 border-t border-stone-200 px-2.5 py-1">
          {calls.map((c) => (
            <div key={c.id} className="py-1.5">
              <div className="flex items-center justify-between font-mono text-[11px]">
                <span className={c.ok ? 'font-medium text-zinc-800' : 'font-medium text-amber-700'}>
                  {c.tool}({Object.keys(c.input).length ? JSON.stringify(c.input) : ''})
                </span>
                <span className="text-stone-400">{c.duration_ms}ms</span>
              </div>
              <div className="mt-0.5 text-[11px] text-stone-600">{c.output_summary}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authError, setAuthError] = useState<string | null>(null);

  // Auth form fields
  const [email, setEmail] = useState('demo@twiggy.app');
  const [password, setPassword] = useState('password123');
  const [name, setName] = useState('');
  const [city, setCity] = useState('Bengaluru');
  const [diet, setDiet] = useState<DietType>('veg');
  const [allergens, setAllergens] = useState<string[]>(['peanut']);
  const [budget, setBudget] = useState(500);

  // Main app state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [cart, setCart] = useState<CartSummary | null>(null);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [rightTab, setRightTab] = useState<'cart' | 'orders' | 'group'>('cart');
  const [showProfile, setShowProfile] = useState(false);
  const [showMcp, setShowMcp] = useState(false);
  const [copied, setCopied] = useState(false);
  const [listening, setListening] = useState(false);
  const [groupOrder, setGroupOrder] = useState<GroupOrder | null>(null);
  const [groupJoinCode, setGroupJoinCode] = useState('');
  const [groupParticipant, setGroupParticipant] = useState('');
  const [groupDishId, setGroupDishId] = useState('D0001');
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const eventSourcesRef = useRef<Map<string, AbortController>>(new Map());

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, activeTool]);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) {
      setAuthLoading(false);
      return;
    }
    void loadSession();
  }, []);

  useEffect(() => {
    return () => {
      eventSourcesRef.current.forEach((c) => c.abort());
      eventSourcesRef.current.clear();
    };
  }, []);

  async function loadSession(showError = false) {
    setAuthLoading(true);
    try {
      const [{ user: u, preferences }, { cart: c }, { orders: o }] = await Promise.all([
        api.getProfile(),
        api.getCart(),
        api.listOrders(),
      ]);
      setUser(u);
      setCart(c);
      setOrders(o);
      const favLine = preferences.favorite_restaurant_name
        ? ` Want your usual from ${preferences.favorite_restaurant_name}?`
        : '';
      setMessages([
        {
          id: 'welcome',
          role: 'assistant',
          content: `Hey ${u.name}! I'm **Twiggy Genie** connected to your live MCP cart in **${u.city}**. I enforce your **${u.diet}** diet${
            u.allergens.length ? ` and block **${u.allergens.join(', ')}** allergens` : ''
          } in code—and I'll always preview your order before placing it.${favLine}`,
          created_at: new Date().toISOString(),
        },
      ]);
      o.forEach((ord) => {
        if (ord.status !== 'DELIVERED' && ord.status !== 'CANCELLED') subscribeOrder(ord.id);
      });
    } catch (err) {
      setStoredToken(null);
      setUser(null);
      if (showError) {
        const msg = err instanceof Error ? err.message : 'Session could not be loaded.';
        setAuthError(
          `Sign-in succeeded, but loading your session failed (${msg}). If deployed on Vercel without a shared database, connect Turso (TURSO_DATABASE_URL & TURSO_AUTH_TOKEN) so all instances share sessions.`
        );
      }
    } finally {
      setAuthLoading(false);
    }
  }

  function subscribeOrder(orderId: string) {
    if (eventSourcesRef.current.has(orderId)) return;
    const controller = streamOrderUpdates(
      orderId,
      (updated) => {
        setOrders((prev) => {
          const exists = prev.some((o) => o.id === updated.id);
          return exists ? prev.map((o) => (o.id === updated.id ? updated : o)) : [updated, ...prev];
        });
      },
      () => {
        eventSourcesRef.current.delete(orderId);
      }
    );
    eventSourcesRef.current.set(orderId, controller);
  }

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    try {
      const res =
        authMode === 'login'
          ? await api.login(email, password)
          : await api.signup({ name, email, password, city, diet, allergens, budget });
      setStoredToken(res.token);
      await loadSession(true);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed');
    }
  }

  async function handleDemoLogin(demoEmail: string) {
    setAuthError(null);
    try {
      const res = await api.login(demoEmail, 'password123');
      setStoredToken(res.token);
      await loadSession(true);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Demo login failed');
    }
  }

  function handleLogout() {
    void api.logout().catch(() => {
      // Ignore network errors while clearing local session state
    }).finally(() => {
      setStoredToken(null);
      setUser(null);
      setCart(null);
      setOrders([]);
      setMessages([]);
      eventSourcesRef.current.forEach((c) => c.abort());
      eventSourcesRef.current.clear();
    });
  }

  async function sendMessage(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || streaming) return;
    setInput('');
    setStreaming(true);
    setActiveTool(null);

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: text,
      created_at: new Date().toISOString(),
    };
    const asstId = `a_${Date.now()}`;
    const liveTools: ToolTraceEvent[] = [];

    setMessages((prev) => [
      ...prev,
      userMsg,
      { id: asstId, role: 'assistant', content: '', tool_calls: [], created_at: new Date().toISOString() },
    ]);

    try {
      await streamChat(text, {
        onToolStart: (tool) => setActiveTool(tool),
        onToolEnd: (ev) => {
          liveTools.push(ev);
          setActiveTool(null);
          setMessages((prev) =>
            prev.map((m) => (m.id === asstId ? { ...m, tool_calls: [...liveTools] } : m))
          );
        },
        onDelta: (chunk) => {
          setMessages((prev) =>
            prev.map((m) => (m.id === asstId ? { ...m, content: (m.content ? m.content + ' ' : '') + chunk } : m))
          );
        },
        onPreview: (p) => {
          setMessages((prev) => prev.map((m) => (m.id === asstId ? { ...m, preview: p } : m)));
        },
        onOrder: (o) => {
          setOrders((prev) => (prev.some((x) => x.id === o.id) ? prev.map((x) => (x.id === o.id ? o : x)) : [o, ...prev]));
          subscribeOrder(o.id);
          setRightTab('orders');
        },
        onDone: (payload) => {
          setCart(payload.cart);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === asstId
                ? {
                    ...m,
                    content: payload.reply,
                    tool_calls: payload.tool_calls,
                    preview: payload.preview,
                    order: payload.order,
                  }
                : m
            )
          );
        },
        onError: (err) => {
          setMessages((prev) =>
            prev.map((m) => (m.id === asstId ? { ...m, content: `Error: ${err}` } : m))
          );
        },
      });
    } finally {
      setStreaming(false);
      setActiveTool(null);
    }
  }

  async function handleConfirmPreview(preview: OrderPreview) {
    try {
      if (preview.requires_high_value_confirmation) {
        await api.confirmHighValue(preview.confirmation_id, preview.cart.total);
      }
      const { order } = await api.placeOrder(
        preview.confirmation_id,
        preview.requires_high_value_confirmation ? true : undefined,
        preview.requires_high_value_confirmation ? preview.cart.total : undefined
      );
      setOrders((prev) => [order, ...prev]);
      subscribeOrder(order.id);
      const { cart: c } = await api.getCart();
      setCart(c);
      setRightTab('orders');
      setStatusBanner(`Order ${order.id} placed! Tracking live updates.`);
      setTimeout(() => setStatusBanner(null), 4000);
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : 'Could not place order');
    }
  }

  async function handleCartPreviewPlace() {
    try {
      const preview = await api.previewOrder();
      setMessages((prev) => [
        ...prev,
        {
          id: `pv_${Date.now()}`,
          role: 'assistant',
          content: preview.message,
          preview,
          created_at: new Date().toISOString(),
        },
      ]);
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : 'Preview failed');
    }
  }

  function toggleVoiceInput() {
    const SpeechRec =
      (window as unknown as Record<string, unknown>).SpeechRecognition ||
      (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
    if (!SpeechRec) {
      setStatusBanner('Voice input is not supported in this browser.');
      return;
    }
    const rec = new (SpeechRec as new () => {
      lang: string;
      interimResults: boolean;
      onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
      onend: () => void;
      start: () => void;
    })();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    setListening(true);
    rec.onresult = (e) => {
      const transcript = e.results[0]?.[0]?.transcript;
      if (transcript) {
        setInput(transcript);
        void sendMessage(transcript);
      }
    };
    rec.onend = () => setListening(false);
    rec.start();
  }

  if (authLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-stone-50 text-sm text-stone-500">
        Loading Twiggy Genie…
      </div>
    );
  }

  if (!user) {
    return (
      <div className="flex min-h-full items-center justify-center bg-gradient-to-br from-orange-50 via-stone-50 to-amber-50 p-4">
        <div className="w-full max-w-md rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
          <div className="mb-5 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-twiggy-500 text-white">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-zinc-900">Twiggy Genie</h1>
              <p className="text-xs text-stone-500">Safe AI food ordering over MCP</p>
            </div>
          </div>

          <div className="mb-4 grid grid-cols-3 gap-2">
            {[
              { label: 'Veg · BLR', email: 'demo@twiggy.app', sub: 'no peanut' },
              { label: 'Jain · MUM', email: 'jain@twiggy.app', sub: 'no gluten' },
              { label: 'Non-Veg · HYD', email: 'foodie@twiggy.app', sub: 'no shellfish' },
            ].map((d) => (
              <button
                key={d.email}
                type="button"
                onClick={() => handleDemoLogin(d.email)}
                className="rounded-lg border border-stone-200 bg-stone-50 px-2 py-2 text-center hover:border-twiggy-500 hover:bg-twiggy-50"
              >
                <div className="text-[11px] font-semibold text-zinc-800">{d.label}</div>
                <div className="text-[10px] text-stone-500">{d.sub}</div>
              </button>
            ))}
          </div>

          <div className="mb-4 flex rounded-lg bg-stone-100 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => setAuthMode('login')}
              className={`flex-1 rounded-md py-1.5 ${authMode === 'login' ? 'bg-white shadow-xs text-zinc-900' : 'text-stone-500'}`}
            >
              Log in
            </button>
            <button
              type="button"
              onClick={() => setAuthMode('signup')}
              className={`flex-1 rounded-md py-1.5 ${authMode === 'signup' ? 'bg-white shadow-xs text-zinc-900' : 'text-stone-500'}`}
            >
              Create account
            </button>
          </div>

          <form onSubmit={handleAuthSubmit} className="space-y-3 text-sm">
            {authMode === 'signup' && (
              <input
                type="text"
                placeholder="Full name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                className="w-full rounded-lg border border-stone-300 px-3 py-2 focus:border-twiggy-500 focus:outline-none"
              />
            )}
            <input
              type="email"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="w-full rounded-lg border border-stone-300 px-3 py-2 focus:border-twiggy-500 focus:outline-none"
            />
            <input
              type="password"
              placeholder="Password (min 6 chars)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="w-full rounded-lg border border-stone-300 px-3 py-2 focus:border-twiggy-500 focus:outline-none"
            />

            {authMode === 'signup' && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    className="rounded-lg border border-stone-300 px-2.5 py-2 text-xs"
                  >
                    {CITIES.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                  <select
                    value={diet}
                    onChange={(e) => setDiet(e.target.value as DietType)}
                    className="rounded-lg border border-stone-300 px-2.5 py-2 text-xs"
                  >
                    <option value="veg">Vegetarian</option>
                    <option value="jain">Jain</option>
                    <option value="eggetarian">Eggetarian</option>
                    <option value="nonveg">Non-Veg</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-600">Allergens to block</label>
                  <div className="flex flex-wrap gap-1.5">
                    {ALLERGEN_OPTIONS.map((a) => {
                      const active = allergens.includes(a);
                      return (
                        <button
                          key={a}
                          type="button"
                          onClick={() =>
                            setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]))
                          }
                          className={`rounded-full px-2.5 py-0.5 text-xs ${
                            active ? 'bg-red-100 text-red-700 border border-red-200' : 'bg-stone-100 text-stone-600'
                          }`}
                        >
                          {a}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <input
                  type="number"
                  min={100}
                  value={budget}
                  onChange={(e) => setBudget(Number(e.target.value))}
                  placeholder="Default budget (₹)"
                  className="w-full rounded-lg border border-stone-300 px-3 py-2 text-xs"
                />
              </>
            )}

            {authError && <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{authError}</div>}

            <button
              type="submit"
              className="w-full rounded-lg bg-twiggy-500 py-2.5 font-semibold text-white hover:bg-twiggy-600"
            >
              {authMode === 'login' ? 'Sign in to Twiggy Genie' : 'Sign up & start ordering'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        'twiggy-genie': {
          url: `${window.location.origin}/mcp`,
          headers: { Authorization: `Bearer ${getStoredToken() || '<TOKEN>'}` },
        },
      },
    },
    null,
    2
  );

  return (
    <div className="flex h-full flex-col bg-stone-50">
      {/* Header */}
      <header className="flex items-center justify-between border-b border-stone-200 bg-white px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-twiggy-500 text-white">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="font-bold text-zinc-900">Twiggy Genie</span>
              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 border border-emerald-200">
                MCP Ready
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-stone-500">
              <span>{user.city}</span>
              <span>·</span>
              <span className="capitalize font-medium text-zinc-700">{user.diet}</span>
              {user.allergens.length > 0 && (
                <>
                  <span>·</span>
                  <span className="text-red-600">no {user.allergens.join(', ')}</span>
                </>
              )}
              <span>·</span>
              <span>₹{user.budget}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowMcp(true)}
            className="flex items-center gap-1.5 rounded-lg border border-stone-200 px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-stone-50"
          >
            <Code2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">MCP Connect</span>
          </button>
          <button
            type="button"
            onClick={() => setShowProfile(true)}
            className="flex items-center gap-1.5 rounded-lg border border-stone-200 px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-stone-50"
          >
            <User className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Profile</span>
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="rounded-lg border border-stone-200 p-1.5 text-stone-500 hover:bg-stone-50 hover:text-zinc-900"
            title="Log out"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {statusBanner && (
        <div className="bg-zinc-900 px-4 py-1.5 text-center text-xs text-white">{statusBanner}</div>
      )}

      {/* Main Split Workspace */}
      <div className="flex flex-1 overflow-hidden">
        {/* Chat Column */}
        <main className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-5 scrollbar-thin">
            <div className="mx-auto max-w-2xl space-y-4">
              {messages.map((m) => (
                <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className={`max-w-[88%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                      m.role === 'user'
                        ? 'bg-zinc-900 text-white'
                        : 'border border-stone-200 bg-white text-zinc-800 shadow-xs'
                    }`}
                  >
                    {m.role === 'assistant' && (
                      <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-twiggy-600">
                        <Bot className="h-3.5 w-3.5" /> Genie
                      </div>
                    )}
                    <div>{m.role === 'assistant' ? renderMarkdownLite(m.content || '…') : m.content}</div>
                    {m.role === 'assistant' && m.tool_calls && <ToolTraceList calls={m.tool_calls} />}
                    {m.preview && (
                      <div className="mt-3 rounded-xl border border-orange-200 bg-orange-50/70 p-3 text-xs">
                        <div className="mb-1.5 flex items-center justify-between font-semibold text-zinc-900">
                          <span className="flex items-center gap-1.5">
                            <ShieldCheck className="h-4 w-4 text-twiggy-600" />
                            Order Preview · {m.preview.cart.restaurant_name}
                          </span>
                          <span>₹{m.preview.cart.total}</span>
                        </div>
                        <div className="space-y-0.5 text-stone-600">
                          {m.preview.cart.items.map((it) => (
                            <div key={it.dish_id} className="flex justify-between">
                              <span>
                                {it.quantity}× {it.dish_name}
                              </span>
                              <span>₹{it.line_total}</span>
                            </div>
                          ))}
                        </div>
                        {m.preview.requires_high_value_confirmation && (
                          <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-amber-100 px-2.5 py-1.5 text-amber-900 font-medium">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            Above ₹2,000 safety limit — explicit confirmation required.
                          </div>
                        )}
                        <div className="mt-2.5 flex items-center justify-between gap-2">
                          <span className="font-mono text-[10px] text-stone-500">
                            {m.preview.confirmation_id} · ~{m.preview.cart.eta_minutes}m
                          </span>
                          <button
                            type="button"
                            onClick={() => handleConfirmPreview(m.preview!)}
                            className="rounded-lg bg-twiggy-500 px-3 py-1.5 font-semibold text-white hover:bg-twiggy-600"
                          >
                            {m.preview.requires_high_value_confirmation
                              ? 'Confirm High-Value Order'
                              : 'Confirm & Place Order'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {activeTool && (
                <div className="flex items-center gap-2 text-xs font-mono text-stone-500">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-twiggy-500" />
                  calling MCP tool <span className="font-semibold text-zinc-800">{activeTool}</span>…
                </div>
              )}
              <div ref={chatEndRef} />
            </div>
          </div>

          {/* Quick prompts + Composer */}
          <div className="border-t border-stone-200 bg-white px-4 py-3">
            <div className="mx-auto max-w-2xl">
              <div className="mb-2 flex items-center gap-1.5 overflow-x-auto pb-1">
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => sendMessage(q)}
                    className="shrink-0 rounded-full border border-stone-200 bg-stone-50 px-3 py-1 text-xs text-stone-700 hover:border-twiggy-500 hover:bg-twiggy-50"
                  >
                    {q}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={async () => {
                    await api.resetChat();
                    setMessages((prev) => prev.slice(0, 1));
                  }}
                  className="shrink-0 flex items-center gap-1 rounded-full border border-stone-200 px-2.5 py-1 text-xs text-stone-500 hover:text-zinc-900"
                  title="Reset chat context"
                >
                  <RotateCcw className="h-3 w-3" /> Reset
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendMessage();
                }}
                className="flex items-center gap-2"
              >
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
                    listening
                      ? 'border-red-500 bg-red-50 text-red-600'
                      : 'border-stone-300 text-stone-600 hover:bg-stone-50'
                  }`}
                  title="Voice ordering (en-IN)"
                >
                  {listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>
                <input
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder='Try "spicy veg under 300 in 30 min" or "yes" to confirm…'
                  className="flex-1 rounded-xl border border-stone-300 px-3.5 py-2.5 text-sm focus:border-twiggy-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={streaming || !input.trim()}
                  className="flex h-10 items-center gap-1.5 rounded-xl bg-twiggy-500 px-4 text-sm font-semibold text-white hover:bg-twiggy-600 disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                </button>
              </form>
            </div>
          </div>
        </main>

        {/* Right Sidebar: Live Cart / Orders / Group */}
        <aside className="hidden w-80 flex-col border-l border-stone-200 bg-white lg:flex">
          <div className="flex border-b border-stone-200 text-xs font-medium">
            <button
              type="button"
              onClick={() => setRightTab('cart')}
              className={`flex flex-1 items-center justify-center gap-1.5 py-3 border-b-2 ${
                rightTab === 'cart' ? 'border-twiggy-500 text-twiggy-600' : 'border-transparent text-stone-500'
              }`}
            >
              <ShoppingBag className="h-3.5 w-3.5" /> Cart ({cart?.item_count ?? 0})
            </button>
            <button
              type="button"
              onClick={() => setRightTab('orders')}
              className={`flex flex-1 items-center justify-center gap-1.5 py-3 border-b-2 ${
                rightTab === 'orders' ? 'border-twiggy-500 text-twiggy-600' : 'border-transparent text-stone-500'
              }`}
            >
              <Clock className="h-3.5 w-3.5" /> Orders ({orders.length})
            </button>
            <button
              type="button"
              onClick={() => setRightTab('group')}
              className={`flex flex-1 items-center justify-center gap-1.5 py-3 border-b-2 ${
                rightTab === 'group' ? 'border-twiggy-500 text-twiggy-600' : 'border-transparent text-stone-500'
              }`}
            >
              <Users className="h-3.5 w-3.5" /> Group
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 scrollbar-thin">
            {rightTab === 'cart' && (
              <div>
                {!cart || cart.items.length === 0 ? (
                  <div className="py-12 text-center text-xs text-stone-400">
                    Your live cart is empty.
                    <br />
                    Ask Genie to add a safe dish!
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="text-xs font-semibold text-zinc-900">{cart.restaurant_name}</div>
                      <button
                        type="button"
                        onClick={async () => setCart((await api.clearCart()).cart)}
                        className="text-stone-400 hover:text-red-600"
                        title="Clear cart"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="divide-y divide-stone-100">
                      {cart.items.map((item) => (
                        <div key={item.dish_id} className="flex items-center justify-between py-2.5 text-xs">
                          <div className="pr-2">
                            <div className="font-medium text-zinc-800">{item.dish_name}</div>
                            <div className="text-[11px] text-stone-500">
                              ₹{item.unit_price} · spice {item.spice_level}/5
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={async () =>
                                setCart((await api.updateCartItem(item.dish_id, item.quantity - 1)).cart)
                              }
                              className="rounded border border-stone-200 p-1 hover:bg-stone-50"
                            >
                              <Minus className="h-3 w-3" />
                            </button>
                            <span className="w-4 text-center font-medium">{item.quantity}</span>
                            <button
                              type="button"
                              onClick={async () =>
                                setCart((await api.updateCartItem(item.dish_id, item.quantity + 1)).cart)
                              }
                              className="rounded border border-stone-200 p-1 hover:bg-stone-50"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="space-y-1 rounded-xl bg-stone-50 p-3 text-xs">
                      <div className="flex justify-between text-stone-600">
                        <span>Subtotal</span>
                        <span>₹{cart.subtotal}</span>
                      </div>
                      <div className="flex justify-between text-stone-600">
                        <span>Delivery</span>
                        <span>{cart.delivery_fee === 0 ? 'FREE' : `₹${cart.delivery_fee}`}</span>
                      </div>
                      <div className="flex justify-between text-stone-600">
                        <span>GST (5%)</span>
                        <span>₹{cart.taxes}</span>
                      </div>
                      <div className="flex justify-between border-t border-stone-200 pt-1.5 font-semibold text-zinc-900">
                        <span>Total</span>
                        <span>₹{cart.total}</span>
                      </div>
                      <div className="pt-1 text-[11px] text-stone-500">ETA ~{cart.eta_minutes} minutes</div>
                    </div>

                    {cart.requires_high_value_confirmation && (
                      <div className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-[11px] text-amber-800">
                        Order exceeds ₹2,000. Explicit confirmation required.
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={handleCartPreviewPlace}
                      className="w-full rounded-xl bg-twiggy-500 py-2.5 text-xs font-semibold text-white hover:bg-twiggy-600"
                    >
                      Preview & Confirm Order
                    </button>
                  </div>
                )}
              </div>
            )}

            {rightTab === 'orders' && (
              <div className="space-y-3">
                {orders.length === 0 ? (
                  <div className="py-12 text-center text-xs text-stone-400">No orders yet.</div>
                ) : (
                  orders.map((o) => {
                    const stepIdx = ORDER_STEPS.indexOf(o.status);
                    return (
                      <div key={o.id} className="rounded-xl border border-stone-200 p-3 text-xs">
                        <div className="flex items-center justify-between font-semibold text-zinc-900">
                          <span>{o.id}</span>
                          <span>₹{o.total}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-stone-500">{o.restaurant_name}</div>
                        <div className="mt-2 flex items-center gap-1">
                          {ORDER_STEPS.map((st, idx) => (
                            <div
                              key={st}
                              className={`h-1.5 flex-1 rounded-full ${
                                o.status === 'CANCELLED'
                                  ? 'bg-red-200'
                                  : idx <= stepIdx
                                  ? 'bg-emerald-500'
                                  : 'bg-stone-200'
                              }`}
                            />
                          ))}
                        </div>
                        <div className="mt-1.5 flex items-center justify-between text-[11px]">
                          <span className="font-mono font-medium text-emerald-700">{o.status}</span>
                          {o.status !== 'DELIVERED' &&
                            o.status !== 'CANCELLED' &&
                            o.status !== 'OUT_FOR_DELIVERY' && (
                              <button
                                type="button"
                                onClick={async () => {
                                  const { order } = await api.cancelOrder(o.id);
                                  setOrders((prev) => prev.map((x) => (x.id === order.id ? order : x)));
                                }}
                                className="text-red-600 hover:underline"
                              >
                                Cancel
                              </button>
                            )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {rightTab === 'group' && (
              <div className="space-y-3 text-xs">
                <p className="text-stone-500">
                  Start a shared group order link so friends can add dishes together.
                </p>
                <button
                  type="button"
                  onClick={async () => {
                    const { group } = await api.createGroupOrder();
                    setGroupOrder(group);
                  }}
                  className="w-full rounded-lg bg-zinc-900 py-2 font-semibold text-white hover:bg-zinc-800"
                >
                  Create Group Order Link
                </button>
                <div className="flex gap-1.5">
                  <input
                    value={groupJoinCode}
                    onChange={(e) => setGroupJoinCode(e.target.value)}
                    placeholder="Join code"
                    className="flex-1 rounded-lg border border-stone-300 px-2.5 py-1.5"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const { group } = await api.getGroupOrder(groupJoinCode);
                      setGroupOrder(group);
                    }}
                    className="rounded-lg border border-stone-300 px-3 font-medium"
                  >
                    Join
                  </button>
                </div>
                {groupOrder && (
                  <div className="space-y-2 rounded-xl border border-stone-200 bg-stone-50 p-3">
                    <div className="flex justify-between font-semibold">
                      <span>Code: {groupOrder.code}</span>
                      <span>₹{groupOrder.total}</span>
                    </div>
                    <div className="space-y-1">
                      {groupOrder.items.map((it) => (
                        <div key={it.id} className="flex justify-between text-[11px]">
                          <span>
                            {it.participant_name}: {it.quantity}× {it.dish_name}
                          </span>
                          <span>₹{it.unit_price * it.quantity}</span>
                        </div>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 pt-1">
                      <input
                        value={groupParticipant}
                        onChange={(e) => setGroupParticipant(e.target.value)}
                        placeholder="Your name"
                        className="rounded border border-stone-300 bg-white px-2 py-1"
                      />
                      <input
                        value={groupDishId}
                        onChange={(e) => setGroupDishId(e.target.value)}
                        placeholder="Dish ID (D0001)"
                        className="rounded border border-stone-300 bg-white px-2 py-1 font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const { group } = await api.addGroupItem(
                          groupOrder.code,
                          groupParticipant || user.name,
                          groupDishId,
                          1
                        );
                        setGroupOrder(group);
                      }}
                      className="w-full rounded-lg bg-twiggy-500 py-1.5 font-semibold text-white"
                    >
                      Add Item to Group
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* MCP Connect Modal */}
      {showMcp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-xl">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-bold text-zinc-900">Connect over Remote MCP</h2>
              <button type="button" onClick={() => setShowMcp(false)}>
                <X className="h-4 w-4 text-stone-500" />
              </button>
            </div>
            <p className="mb-3 text-xs text-stone-600">
              Use this Streamable HTTP endpoint in Claude Desktop, Cursor, or MCP Inspector with your personal Bearer token:
            </p>
            <pre className="overflow-x-auto rounded-xl bg-zinc-950 p-3 font-mono text-[11px] text-emerald-300">
              {mcpSnippet}
            </pre>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(mcpSnippet);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
              className="mt-3 flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white"
            >
              {copied ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied!' : 'Copy MCP config'}
            </button>
          </div>
        </div>
      )}

      {/* Profile Modal */}
      {showProfile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <ProfileModal
            user={user}
            onClose={() => setShowProfile(false)}
            onSave={(updated) => {
              setUser(updated);
              setShowProfile(false);
              setStatusBanner('Profile updated. Guardrails now enforce your new preferences.');
              setTimeout(() => setStatusBanner(null), 3000);
            }}
          />
        </div>
      )}
    </div>
  );
}

function ProfileModal({
  user,
  onClose,
  onSave,
}: {
  user: UserProfile;
  onClose: () => void;
  onSave: (u: UserProfile) => void;
}) {
  const [city, setCity] = useState(user.city);
  const [address, setAddress] = useState(user.address);
  const [diet, setDiet] = useState<DietType>(user.diet);
  const [allergens, setAllergens] = useState<string[]>(user.allergens);
  const [budget, setBudget] = useState(user.budget);

  return (
    <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl text-sm">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-bold text-zinc-900">Your Profile & Guardrails</h2>
        <button type="button" onClick={onClose}>
          <X className="h-4 w-4 text-stone-500" />
        </button>
      </div>
      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="mb-1 block font-medium text-stone-600">City</label>
            <select
              value={city}
              onChange={(e) => setCity(e.target.value)}
              className="w-full rounded-lg border border-stone-300 px-2.5 py-2"
            >
              {CITIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block font-medium text-stone-600">Diet</label>
            <select
              value={diet}
              onChange={(e) => setDiet(e.target.value as DietType)}
              className="w-full rounded-lg border border-stone-300 px-2.5 py-2"
            >
              <option value="veg">Vegetarian</option>
              <option value="jain">Jain</option>
              <option value="eggetarian">Eggetarian</option>
              <option value="nonveg">Non-Veg</option>
            </select>
          </div>
        </div>
        <div>
          <label className="mb-1 block font-medium text-stone-600">Delivery address</label>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            className="w-full rounded-lg border border-stone-300 px-3 py-2"
          />
        </div>
        <div>
          <label className="mb-1 block font-medium text-stone-600">Allergens (hard-blocked in code)</label>
          <div className="flex flex-wrap gap-1.5">
            {ALLERGEN_OPTIONS.map((a) => {
              const active = allergens.includes(a);
              return (
                <button
                  key={a}
                  type="button"
                  onClick={() =>
                    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]))
                  }
                  className={`rounded-full px-2.5 py-1 ${
                    active ? 'bg-red-100 text-red-700 border border-red-200' : 'bg-stone-100 text-stone-600'
                  }`}
                >
                  {a}
                </button>
              );
            })}
          </div>
        </div>
        <div>
          <label className="mb-1 block font-medium text-stone-600">Default budget (₹)</label>
          <input
            type="number"
            min={100}
            value={budget}
            onChange={(e) => setBudget(Number(e.target.value))}
            className="w-full rounded-lg border border-stone-300 px-3 py-2"
          />
        </div>
        <button
          type="button"
          onClick={async () => {
            const { user: updated } = await api.updateProfile({ city, address, diet, allergens, budget });
            onSave(updated);
          }}
          className="w-full rounded-xl bg-twiggy-500 py-2.5 font-semibold text-white hover:bg-twiggy-600"
        >
          Save Profile
        </button>
      </div>
    </div>
  );
}
