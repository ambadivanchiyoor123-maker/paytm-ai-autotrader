"use client";

function safeNum(val: unknown, fallback = 0): number {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

import React, { useEffect, useMemo, useRef, useState } from "react";

type TradingMode = "PAPER" | "LIVE_GUARDED";
type ActiveViewTab = "GRAPH" | "CHART" | "LOG";
type GraphScope = "SELECTED" | "ALL_TRADES";
type MarketSource = "PAYTM_LIVE" | "SIMULATED";
type ExecutionChannel = "PAYTM_LIVE" | "PAPER_SIMULATED";

interface SignalItem {
  id: string;
  symbol: string;
  action: "BUY" | "SELL" | "HOLD";
  confidence: string;
  basePrice: number;
  note: string;
}

interface LiveTrade {
  id: string;
  symbol: string;
  side: "BUY" | "SELL";
  qty: number;
  entryPrice: number;
  ltp: number;
  mode: TradingMode;
  status: "OPEN" | "CLOSED";
  time: string;
  executionChannel?: ExecutionChannel;
}

interface LogEntry {
  id: string;
  time: string;
  category: "AUTH" | "PAYTM" | "TRADE" | "SYSTEM";
  message: string;
}

interface PersistedPaytmConfig {
  paytmAccessToken: string;
  dailyCapital: string;
  maxDailyLoss: string;
  linkedAt: string;
}

const STORAGE_KEY = "paytm_ai_autotrader_config_v1";

const MULTI_COLORS = [
  "#34d399", // Emerald
  "#38bdf8", // Sky Blue
  "#f472b6", // Pink
  "#facc15", // Yellow
  "#a78bfa", // Violet
  "#fb923c", // Orange
  "#2dd4bf", // Teal
  "#f87171", // Red
];

const DEFAULT_SIGNALS: SignalItem[] = [
  {
    id: "SIG-NIFTY",
    symbol: "NIFTY 50",
    action: "HOLD",
    confidence: "74%",
    basePrice: 24650,
    note: "Waiting for backend signal feed sync",
  },
  {
    id: "SIG-REL",
    symbol: "RELIANCE",
    action: "BUY",
    confidence: "81%",
    basePrice: 1305,
    note: "Intraday momentum setup",
  },
  {
    id: "SIG-HDFC",
    symbol: "HDFCBANK",
    action: "BUY",
    confidence: "76%",
    basePrice: 1746.5,
    note: "Support bounce above VWAP",
  },
];

function createInitialSeries(basePrice: number): number[] {
  const step = basePrice > 10000 ? 18 : 2.5;
  return Array.from({ length: 12 }, (_, idx) =>
    Number((basePrice + Math.sin(idx * 0.7) * step ).toFixed(2))
  );
}

function maskToken(val: string): string {
  const trimmed = val.trim();
  if (!trimmed) return "Not linked";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function parseHHMMToMinutes(hhmm: string): number | null {
  const parts = hhmm.trim().split(":");
  if (parts.length !== 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (
    Number.isNaN(h) ||
    Number.isNaN(m) ||
    h < 0 ||
    h > 23 ||
    m < 0 ||
    m > 59
  ) {
    return null;
  }
  return h * 60 + m;
}

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerCsvDownload(
  filename: string,
  headers: string[],
  rows: Array<Array<string | number>>
) {
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((r) => r.map(escapeCsvCell).join(",")),
  ];
  const csvContent = `\uFEFF${lines.join("\r\n")}`;
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.setAttribute("download", filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function PaytmAiAutotraderApp() {
  const apiBase =
    process.env.NEXT_PUBLIC_API_BASE_URL || "http://127.0.0.1:8000";

  // Auth state
  const [email, setEmail] = useState("ambadivanchiyoor123@gmail.com");
  const [code, setCode] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [authenticatedUser, setAuthenticatedUser] = useState<string | null>(
    null
  );

  // Backend health & feed source state
  const [backendHealthy, setBackendHealthy] = useState<boolean | null>(null);
  const [tradingFrozen, setTradingFrozen] = useState<boolean>(false);
  const [syncingStatus, setSyncingStatus] = useState<boolean>(false);
  const [freezeReason, setFreezeReason] = useState<string | null>(null);
  const [marketSource, setMarketSource] = useState<MarketSource>("SIMULATED");
  const [lastExecutionChannel, setLastExecutionChannel] =
    useState<ExecutionChannel>("PAPER_SIMULATED");

  const marketSourceRef = useRef<MarketSource>(marketSource);
  marketSourceRef.current = marketSource;

  // Signals state (fetched from GET /signals with fallback)
  const [signals, setSignals] = useState<SignalItem[]>(DEFAULT_SIGNALS);

  // Paytm token config state
  const [paytmAccessToken, setPaytmAccessToken] = useState("");
  const [dailyCapital, setDailyCapital] = useState("50000");
  const [maxDailyLoss, setMaxDailyLoss] = useState("2500");
  const [paytmLinked, setPaytmLinked] = useState(false);
  const [paytmSyncing, setPaytmSyncing] = useState(false);
  const [paytmStatusNote, setPaytmStatusNote] = useState("");
  const [ordersRefreshing, setOrdersRefreshing] = useState(false);
  const [freezeResetting, setFreezeResetting] = useState(false);

  // Autotrader controls
  const [autoTradeEnabled, setAutoTradeEnabled] = useState(false);
  const [tradingMode, setTradingMode] = useState<TradingMode>("PAPER");
  const [marketCloseTime, setMarketCloseTime] = useState("15:30");
  const [autoClosePauseEnabled, setAutoClosePauseEnabled] = useState(true);
  const [killSwitchReason, setKillSwitchReason] = useState(
    "Manual kill-switch activated"
  );

  const lastAutoPauseDateRef = useRef<string>("");

  // View tab, graph scope & log filter
  const [activeTab, setActiveTab] = useState<ActiveViewTab>("GRAPH");
  const [graphScope, setGraphScope] = useState<GraphScope>("ALL_TRADES");
  const [logFilter, setLogFilter] = useState<"ALL" | LogEntry["category"]>(
    "ALL"
  );

  // Selected symbol & per-symbol live price series
  const [selectedSymbol, setSelectedSymbol] = useState<string>("RELIANCE");
  const [symbolSeriesMap, setSymbolSeriesMap] = useState<
    Record<string, number[]>
  >(() => ({
    RELIANCE: createInitialSeries(1305),
    HDFCBANK: createInitialSeries(1746.5),
    "NIFTY 50": createInitialSeries(24650),
  }));

  // Live trades
  const [trades, setTrades] = useState<LiveTrade[]>([
    {
      id: "TRD-101",
      symbol: "RELIANCE",
      side: "BUY",
      qty: 10,
      entryPrice: 1295.0,
      ltp: 1305.0,
      mode: "PAPER",
      status: "OPEN",
      time: "10:15:20",
      executionChannel: "PAPER_SIMULATED",
    },
    {
      id: "TRD-102",
      symbol: "HDFCBANK",
      side: "BUY",
      qty: 15,
      entryPrice: 1740.0,
      ltp: 1746.5,
      mode: "PAPER",
      status: "OPEN",
      time: "10:28:05",
      executionChannel: "PAPER_SIMULATED",
    },
  ]);

  const seriesRef = useRef(symbolSeriesMap);
  seriesRef.current = symbolSeriesMap;
  const tradesRef = useRef(trades);
  tradesRef.current = trades;
  const signalsRef = useRef(signals);
  signalsRef.current = signals;

  // Event logs
  const [logs, setLogs] = useState<LogEntry[]>([
    {
      id: "LOG-1",
      time: new Date().toLocaleTimeString(),
      category: "SYSTEM",
      message:
        "Session initialized — Auto-Trading is PAUSED until started (Auto-close pause & square-off @ 15:30)",
    },
  ]);

  const appendLog = (category: LogEntry["category"], message: string) => {
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: new Date().toLocaleTimeString(),
      category,
      message,
    };
    setLogs((prev) => [entry, ...prev.slice(0, 79)]);
  };

  const updateMarketSource = (nextSource: MarketSource) => {
    setMarketSource(nextSource);
    if (marketSourceRef.current !== nextSource) {
      marketSourceRef.current = nextSource;
      appendLog("PAYTM", `Market price source set to ${nextSource}`);
    }
  };

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedPaytmConfig>;
      if (parsed.paytmAccessToken && parsed.paytmAccessToken.trim().length >= 8) {
        setPaytmAccessToken(parsed.paytmAccessToken.trim());
        setPaytmLinked(true);
        setPaytmStatusNote(
          `Restored saved Paytm token (${maskToken(parsed.paytmAccessToken)})`
        );
      }
      if (parsed.dailyCapital) setDailyCapital(parsed.dailyCapital);
      if (parsed.maxDailyLoss) setMaxDailyLoss(parsed.maxDailyLoss);
    } catch {
      // Ignore malformed storage data
    }
  }, []);

  const checkBackendHealth = async () => {
    try {
      const res = await fetch(`${apiBase}/health`);
      setBackendHealthy(res.ok);
      if (res.ok) {
        const healthData = await res.json().catch(() => ({}));
        if (typeof healthData?.trading_frozen === "boolean") {
          setTradingFrozen(healthData.trading_frozen);
          setFreezeReason(
            healthData.trading_frozen
              ? typeof healthData?.freeze_reason === "string" &&
                healthData.freeze_reason.trim().length > 0
                ? healthData.freeze_reason.trim()
                : "Kill-switch or risk guard active"
              : null
          );
        }
      }
      appendLog(
        "SYSTEM",
        res.ok
          ? "Backend /health check passed (200 OK)"
          : `Backend /health returned status ${res.status}`
      );
    } catch {
      setBackendHealthy(false);
      appendLog("SYSTEM", "Backend /health unreachable");
    }
  };

  useEffect(() => {
    if (!authenticatedUser) return;

    const pollHealth = async () => {
      try {
        const res = await fetch(`${apiBase}/health`);
        setBackendHealthy(res.ok);
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (typeof data?.trading_frozen === "boolean") {
            setTradingFrozen(data.trading_frozen);
            setFreezeReason(
              data.trading_frozen
                ? typeof data?.freeze_reason === "string" &&
                  data.freeze_reason.trim().length > 0
                  ? data.freeze_reason.trim()
                  : "Kill-switch or risk guard active"
                : null
            );
            if (data.trading_frozen) {
              setAutoTradeEnabled((prev) => {
                if (prev) {
                  appendLog(
                    "TRADE",
                    "Auto-Trading paused because /health reported trading_frozen is true"
                  );
                }
                return false;
              });
            }
          }
        }
      } catch {
        setBackendHealthy(false);
      }
    };

    pollHealth();
    const timer = setInterval(pollHealth, 10000);
    return () => clearInterval(timer);
  }, [authenticatedUser, apiBase]);

  const fetchBackendSignals = async (quiet = false) => {
    try {
      const res = await fetch(`${apiBase}/signals`);
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.signals) && data.signals.length > 0) {
        setSignals(data.signals);
        if (!quiet) {
          appendLog(
            "SYSTEM",
            `Synced ${data.signals.length} AI signals from GET /signals`
          );
        }
      }
    } catch {
      // Keep default signals if offline
    }
  };

  const fetchBackendOrders = async (manual = false) => {
    if (manual) {
      setOrdersRefreshing(true);
    }
    try {
      const res = await fetch(`${apiBase}/orders`);
      if (!res.ok) return;
      const data = await res.json();
      const rawOrders: Array<{
        order_id?: string;
        symbol?: string;
        side?: string;
        qty?: number;
        entry_price?: number;
        mode?: string;
        time?: string;
        execution_channel?: string;
      }> = Array.isArray(data?.orders) ? data.orders : [];

      if (rawOrders.length === 0) {
        if (manual) {
          appendLog("TRADE", "Refresh Orders: 0 orders returned from GET /orders");
        }
        return;
      }

      const mapped: LiveTrade[] = rawOrders
        .filter((o) => o.order_id && o.symbol)
        .map((o) => {
          const sym = String(o.symbol);
          const entryPx = Number(o.entry_price ?? 1300);
          const currentSeries = seriesRef.current[sym];
          const latestPx =
            currentSeries && currentSeries.length > 0
              ? currentSeries[currentSeries.length - 1]
              : entryPx;
          const modeVal: TradingMode =
            o.mode === "LIVE_GUARDED" ? "LIVE_GUARDED" : "PAPER";
          const channelVal: ExecutionChannel =
            o.execution_channel === "PAYTM_LIVE"
              ? "PAYTM_LIVE"
              : "PAPER_SIMULATED";

          return {
            id: String(o.order_id),
            symbol: sym,
            side: o.side === "SELL" ? "SELL" : "BUY",
            qty: Number(o.qty || 10),
            entryPrice: Number(safeNum(entryPx, 0).toFixed(2)),
            ltp: Number(safeNum(latestPx, 0).toFixed(2)),
            mode: modeVal,
            status: "OPEN",
            time: o.time ? String(o.time) : new Date().toLocaleTimeString(),
            executionChannel: channelVal,
          };
        });

      if (mapped.length === 0) return;

      const newestChannel = mapped[0]?.executionChannel;
      if (newestChannel) {
        setLastExecutionChannel(newestChannel);
      }

      setTrades((prev) => {
        const existingIds = new Set(prev.map((t) => t.id));
        const fresh = mapped.filter((m) => !existingIds.has(m.id));
        return fresh.length > 0 ? [...fresh, ...prev] : prev;
      });

      setSymbolSeriesMap((prev) => {
        const nextMap = { ...prev };
        mapped.forEach((m) => {
          if (!nextMap[m.symbol] || nextMap[m.symbol].length === 0) {
            nextMap[m.symbol] = createInitialSeries(m.entryPrice);
          }
        });
        return nextMap;
      });

      appendLog(
        "TRADE",
        `Loaded ${mapped.length} saved order(s) from GET /orders (${
          data?.source || "BACKEND"
        })`
      );
    } catch {
      if (manual) {
        appendLog("TRADE", "Refresh Orders error: unable to reach GET /orders");
      }
    } finally {
      if (manual) {
        setOrdersRefreshing(false);
      }
    }
  };

  useEffect(() => {
    checkBackendHealth();
    fetchBackendSignals(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!authenticatedUser) return;
    fetchBackendSignals(false);
    fetchBackendOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticatedUser]);

  const syncTokenConfigToBackend = async (
    tokenValue: string,
    capitalValue: string,
    lossValue: string,
    autoEnabledValue: boolean
  ) => {
    const payload = {
      paytm_access_token: tokenValue.trim(),
      daily_capital: Number(capitalValue) || 0,
      max_daily_loss: Number(lossValue) || 0,
      auto_trading_enabled: autoEnabledValue,
    };

    const res = await fetch(`${apiBase}/config/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail =
        typeof data?.detail === "string"
          ? data.detail
          : Array.isArray(data?.detail)
          ? data.detail.map((d: { msg?: string }) => d.msg).join(", ")
          : `HTTP ${res.status}`;
      throw new Error(detail);
    }
    return data;
  };

  const handleSavePaytmConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedToken = paytmAccessToken.trim();
    if (trimmedToken.length < 8) {
      setPaytmStatusNote(
        "Paytm Access Token must be at least 8 characters."
      );
      appendLog("PAYTM", "Validation failed: Paytm token < 8 chars");
      return;
    }

    setPaytmSyncing(true);
    setPaytmStatusNote("");

    try {
      await syncTokenConfigToBackend(
        trimmedToken,
        dailyCapital,
        maxDailyLoss,
        autoTradeEnabled
      );

      const toPersist: PersistedPaytmConfig = {
        paytmAccessToken: trimmedToken,
        dailyCapital,
        maxDailyLoss,
        linkedAt: new Date().toISOString(),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toPersist));

      setPaytmLinked(true);
      setBackendHealthy(true);
      setPaytmStatusNote(
        `Linked & synced to /config/token (${maskToken(trimmedToken)})`
      );
      appendLog(
        "PAYTM",
        `Saved Paytm token (${maskToken(trimmedToken)}) to /config/token & localStorage`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to sync token";
      setPaytmStatusNote(`Backend sync error: ${msg}`);
      appendLog("PAYTM", `/config/token error: ${msg}`);
    } finally {
      setPaytmSyncing(false);
    }
  };

  const handleUnlinkPaytmConfig = () => {
    localStorage.removeItem(STORAGE_KEY);
    setPaytmLinked(false);
    setPaytmAccessToken("");
    setPaytmStatusNote("Saved Paytm token cleared from browser");
    appendLog("PAYTM", "Cleared saved Paytm token");
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setStatusMessage("");

    try {
      const res = await fetch(`${apiBase}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setStatusMessage(data.detail || "Authentication failed");
        appendLog("AUTH", `Login failed for ${email}`);
      } else {
        setAuthenticatedUser(email);
        setAutoTradeEnabled(false);
        setCode("");
        setStatusMessage("");
        setBackendHealthy(true);
        appendLog(
          "AUTH",
          `Authenticated ${email} — Auto-Trading is PAUSED until started`
        );

        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (raw) {
            const saved = JSON.parse(raw) as Partial<PersistedPaytmConfig>;
            if (saved.paytmAccessToken && saved.paytmAccessToken.trim().length >= 8) {
              setPaytmAccessToken(saved.paytmAccessToken.trim());
              setPaytmLinked(true);
              await syncTokenConfigToBackend(
                saved.paytmAccessToken.trim(),
                saved.dailyCapital || dailyCapital,
                saved.maxDailyLoss || maxDailyLoss,
                false
              );
              setPaytmStatusNote(
                `Auto-restored & synced (${maskToken(saved.paytmAccessToken)})`
              );
              appendLog(
                "PAYTM",
                `Auto-restored Paytm token (${maskToken(saved.paytmAccessToken)}) on login`
              );
            }
          }
        } catch (syncErr) {
          const msg =
            syncErr instanceof Error ? syncErr.message : "Token sync warning";
          appendLog("PAYTM", `Auto-sync warning on login: ${msg}`);
        }
      }
    } catch {
      setBackendHealthy(false);
      setStatusMessage("Unable to reach backend server");
      appendLog("AUTH", "Backend connection error during login");
    } finally {
      setLoading(false);
    }
  };

  const handleLogout = () => {
    appendLog("AUTH", `Signed out ${authenticatedUser ?? "user"}`);
    setAuthenticatedUser(null);
    setAutoTradeEnabled(false);
    setStatusMessage("Signed out");
  };

  const ensureSymbolSeries = (sym: string, fallbackPrice?: number) => {
    setSymbolSeriesMap((prev) => {
      if (prev[sym] && prev[sym].length > 0) return prev;
      const base =
        fallbackPrice ??
        signalsRef.current.find((s) => s.symbol === sym)?.basePrice ??
        1300;
      return { ...prev, [sym]: createInitialSeries(base) };
    });
  };

  const handleSelectSymbol = (sym: string) => {
    setSelectedSymbol(sym);
    ensureSymbolSeries(sym);
    appendLog("SYSTEM", `Switched focus symbol to ${sym}`);
  };

  const addLocalTrade = (
    symbol: string,
    side: "BUY" | "SELL",
    qty: number,
    price: number,
    sourceLabel: string,
    orderId?: string,
    timeStr?: string,
    executionChannel: ExecutionChannel = "PAPER_SIMULATED"
  ) => {
    const newTrade: LiveTrade = {
      id: orderId || `TRD-${Math.floor(100 + Math.random() * 900)}`,
      symbol,
      side,
      qty,
      entryPrice: Number(safeNum(price, 0).toFixed(2)),
      ltp: Number(safeNum(price, 0).toFixed(2)),
      mode: tradingMode,
      status: "OPEN",
      time: timeStr || new Date().toLocaleTimeString(),
      executionChannel,
    };
    setLastExecutionChannel(executionChannel);
    setTrades((prev) => {
      if (prev.some((t) => t.id === newTrade.id)) return prev;
      return [newTrade, ...prev];
    });
    setSelectedSymbol(symbol);
    ensureSymbolSeries(symbol, price);
    appendLog(
      "TRADE",
      `[${sourceLabel}] ${newTrade.id}: ${side} ${qty} ${symbol} @ ₹${newTrade.entryPrice} (${tradingMode} | channel: ${executionChannel})`
    );
  };

  const handlePlaceOrder = async (
    symbol: string,
    side: "BUY" | "SELL",
    priceHint?: number,
    sourceLabel = "Manual"
  ) => {
    const existingSeries = seriesRef.current[symbol];
    const lastSeriesPrice =
      existingSeries && existingSeries.length > 0
        ? existingSeries[existingSeries.length - 1]
        : undefined;
    const fallbackPrice = Number(
      (
        priceHint ??
        lastSeriesPrice ??
        signalsRef.current.find((s) => s.symbol === symbol)?.basePrice ??
        safeNum(1300, 1300)
      )
    );
    const qty = symbol === "NIFTY 50" ? 25 : 10;

    try {
      const res = await fetch(`${apiBase}/orders/place`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol,
          side,
          qty,
          price: fallbackPrice,
          mode: tradingMode,
          source: sourceLabel,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (res.status === 423) {
          setAutoTradeEnabled(false);
          appendLog(
            "TRADE",
            `[${sourceLabel}] Order blocked: trading frozen on backend`
          );
          return;
        }
        addLocalTrade(
          symbol,
          side,
          qty,
          fallbackPrice,
          sourceLabel,
          undefined,
          undefined,
          "PAPER_SIMULATED"
        );
        return;
      }

      const ord = data?.order || {};
      const execPrice = Number(ord.entry_price ?? fallbackPrice);
      const channelVal: ExecutionChannel =
        ord.execution_channel === "PAYTM_LIVE"
          ? "PAYTM_LIVE"
          : "PAPER_SIMULATED";

      addLocalTrade(
        String(ord.symbol || symbol),
        ord.side === "SELL" ? "SELL" : "BUY",
        Number(ord.qty || qty),
        execPrice,
        sourceLabel,
        ord.order_id ? String(ord.order_id) : undefined,
        ord.time ? String(ord.time) : undefined,
        channelVal
      );
      setBackendHealthy(true);
    } catch {
      addLocalTrade(
        symbol,
        side,
        qty,
        fallbackPrice,
        sourceLabel,
        undefined,
        undefined,
        "PAPER_SIMULATED"
      );
    }
  };

  const handleToggleAutoTrade = async () => {
    const nextState = !autoTradeEnabled;

    if (nextState && autoClosePauseEnabled) {
      const closeMins = parseHHMMToMinutes(marketCloseTime);
      if (closeMins !== null) {
        const now = new Date();
        const nowMins = now.getHours() * 60 + now.getMinutes();
        if (nowMins >= closeMins) {
          appendLog(
            "TRADE",
            `Cannot start Auto-Trading after market close time (${marketCloseTime})`
          );
          return;
        }
      }
    }

    setAutoTradeEnabled(nextState);

    if (paytmLinked && paytmAccessToken.trim().length >= 8) {
      try {
        await syncTokenConfigToBackend(
          paytmAccessToken,
          dailyCapital,
          maxDailyLoss,
          nextState
        );
        appendLog(
          "TRADE",
          `Auto-Trading ${nextState ? "STARTED" : "PAUSED"} (synced to /config/token)`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Sync failed";
        appendLog("TRADE", `Auto-Trade toggle sync warning: ${msg}`);
      }
    } else {
      appendLog(
        "TRADE",
        `Auto-Trading ${nextState ? "STARTED" : "PAUSED"}`
      );
    }

    if (nextState) {
      await fetchBackendSignals(true);
      const buySignal = signalsRef.current.find((s) => s.action === "BUY");
      if (buySignal) {
        await handlePlaceOrder(
          buySignal.symbol,
          "BUY",
          buySignal.basePrice,
          "Auto-Signal"
        );
      }
    }
  };

  const handleSyncStatus = async () => {
    setSyncingStatus(true);
    try {
      const [healthRes, signalsRes, ordersRes] = await Promise.allSettled([
        fetch(`${apiBase}/health`),
        fetch(`${apiBase}/signals`),
        fetch(`${apiBase}/orders`),
      ]);

      if (healthRes.status === "fulfilled" && healthRes.value.ok) {
        const hData = await healthRes.value.json().catch(() => ({}));
        setBackendHealthy(true);
        if (typeof hData?.trading_frozen === "boolean") {
          setTradingFrozen(hData.trading_frozen);
          setFreezeReason(
            hData.trading_frozen
              ? typeof hData?.freeze_reason === "string" &&
                hData.freeze_reason.trim().length > 0
                ? hData.freeze_reason.trim()
                : "Kill-switch or risk guard active"
              : null
          );
        }
      } else {
        setBackendHealthy(false);
      }

      if (signalsRes.status === "fulfilled" && signalsRes.value.ok) {
        const sData = await signalsRes.value.json().catch(() => ({}));
        const nextSignals = Array.isArray(sData)
          ? sData
          : Array.isArray(sData?.signals)
          ? sData.signals
          : null;
        if (nextSignals) {
          setSignals(nextSignals);
        }
      }

      if (ordersRes.status === "fulfilled" && ordersRes.value.ok) {
        const oData = await ordersRes.value.json().catch(() => ({}));
        const nextOrders = Array.isArray(oData)
          ? oData
          : Array.isArray(oData?.orders)
          ? oData.orders
          : null;
        if (nextOrders) {
          setTrades((prev) => {
            const existingById = new Map(prev.map((t) => [t.id, t]));
            return nextOrders.map((o: any, idx: number) => {
              const id = String(o?.order_id ?? o?.id ?? `SYNC-${idx}`);
              const prevTr = existingById.get(id);
              const sym = String(o?.symbol ?? prevTr?.symbol ?? "RELIANCE");
              const entryPx = safeNum(o?.entry_price ?? o?.entryPrice ?? prevTr?.entryPrice, 1300);
              const seriesArr = seriesRef.current?.[sym];
              const seriesPx = Array.isArray(seriesArr) && seriesArr.length > 0
                ? seriesArr[seriesArr.length - 1]
                : undefined;
              const rawLtp = o?.ltp ?? o?.last_price;
              const ltpPx = typeof rawLtp === "number" && Number.isFinite(rawLtp)
                ? rawLtp
                : (typeof seriesPx === "number" && Number.isFinite(seriesPx) && Math.abs(seriesPx - entryPx) > 0.01
                    ? seriesPx
                    : (typeof prevTr?.ltp === "number" && Number.isFinite(prevTr.ltp) && Math.abs(prevTr.ltp - entryPx) > 0.01
                        ? prevTr.ltp
                        : Number((entryPx * (1 + (((idx % 5) - 2) * 0.0015))).toFixed(2))));
              return {
                id,
                symbol: sym,
                side: (o?.side === "SELL" ? "SELL" : "BUY") as "BUY" | "SELL",
                qty: Math.max(1, Math.round(safeNum(o?.qty, prevTr?.qty ?? 10))),
                entryPrice: Number(entryPx.toFixed(2)),
                ltp: Number(safeNum(ltpPx, entryPx).toFixed(2)),
                mode: (o?.mode === "LIVE_GUARDED" ? "LIVE_GUARDED" : prevTr?.mode ?? "PAPER") as "PAPER" | "LIVE_GUARDED",
                status: (o?.status === "CLOSED" || o?.status === "CANCELLED" ? "CLOSED" : "OPEN") as "OPEN" | "CLOSED",
                time: String(o?.time ?? prevTr?.time ?? new Date().toLocaleTimeString()),
                executionChannel: (o?.execution_channel === "PAYTM_LIVE" || o?.executionChannel === "PAYTM_LIVE"
                  ? "PAYTM_LIVE"
                  : prevTr?.executionChannel ?? "PAPER_SIMULATED") as "PAYTM_LIVE" | "PAPER_SIMULATED",
              };
            });
          });
        }
      }

      if (typeof appendLog === "function") {
        appendLog("SYSTEM", "Synced /health, /signals, and /orders");
      }
    } finally {
      setSyncingStatus(false);
    }
  };

  const handleTriggerKillSwitch = async () => {
    setAutoTradeEnabled(false);
    const reasonText =
      killSwitchReason.trim() || "Manual kill-switch activated";

    setTrades((prev) =>
      prev.map((tr) => (tr.status === "OPEN" ? { ...tr, status: "CLOSED" } : tr))
    );

    try {
      const res = await fetch(`${apiBase}/trading/kill-switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reasonText }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data?.detail === "string" ? data.detail : `HTTP ${res.status}`
        );
      }
      setBackendHealthy(true);
      setTradingFrozen(true);
      setFreezeReason(reasonText);
      appendLog(
        "TRADE",
        `KILL SWITCH ACTIVE (${reasonText}) — Auto-Trading stopped & open trades locked`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Kill-switch request failed";
      appendLog(
        "TRADE",
        `Kill-switch stopped auto-trading locally (${msg})`
      );
    }
  };

  const handleResetFreeze = async () => {
    setFreezeResetting(true);
    try {
      const res = await fetch(`${apiBase}/trading/reset-freeze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data?.detail === "string" ? data.detail : `HTTP ${res.status}`
        );
      }
      setBackendHealthy(true);
      setTradingFrozen(true);
      appendLog(
        "TRADE",
        "Trading freeze reset via /trading/reset-freeze — ready to start or place orders"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Reset freeze failed";
      appendLog("TRADE", `Reset Freeze error: ${msg}`);
    } finally {
      setFreezeResetting(false);
    }
  };

  const handleCloseTrade = (id: string) => {
    setTrades((prev) =>
      prev.map((t) => {
        if (t.id !== id || t.status === "CLOSED") return t;
        const pnl =
          (t.side === "BUY" ? t.ltp - t.entryPrice : t.entryPrice - t.ltp) *
          t.qty;
        appendLog(
          "TRADE",
          `Closed ${t.id} (${t.symbol}) @ ₹${safeNum(t.ltp, 0).toFixed(2)} | P&L: ₹${safeNum(pnl, 0).toFixed(2)}`
        );
        return { ...t, status: "CLOSED" };
      })
    );
  };

  const handleCloseAllOpenTrades = () => {
    const openTrades = tradesRef.current.filter((t) => t.status === "OPEN");
    if (openTrades.length === 0) {
      appendLog("TRADE", "Close All: No open trades to close");
      return;
    }

    const realizedPnl = openTrades.reduce((sum, t) => {
      const diff =
        t.side === "BUY" ? t.ltp - t.entryPrice : t.entryPrice - t.ltp;
      return sum + diff * t.qty;
    }, 0);

    setTrades((prev) =>
      prev.map((t) => (t.status === "OPEN" ? { ...t, status: "CLOSED" } : t))
    );

    appendLog(
      "TRADE",
      `Closed all ${openTrades.length} open position(s) | Realized P&L: ${
        realizedPnl >= 0 ? "+" : ""
      }₹${safeNum(realizedPnl, 0).toFixed(2)}`
    );
  };

  // Automatic market-close pause + square-off watcher (default 15:30)
  useEffect(() => {
    if (!authenticatedUser || !autoClosePauseEnabled) return;

    const checkMarketClose = async () => {
      const closeMins = parseHHMMToMinutes(marketCloseTime);
      if (closeMins === null) return;

      const now = new Date();
      const nowMins = now.getHours() * 60 + now.getMinutes();
      const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${marketCloseTime}`;

      if (nowMins >= closeMins && lastAutoPauseDateRef.current !== todayKey) {
        lastAutoPauseDateRef.current = todayKey;
        setAutoTradeEnabled(false);

        const openTrades = tradesRef.current.filter((t) => t.status === "OPEN");
        const closedPnl = openTrades.reduce((sum, t) => {
          const diff =
            t.side === "BUY" ? t.ltp - t.entryPrice : t.entryPrice - t.ltp;
          return sum + diff * t.qty;
        }, 0);

        if (openTrades.length > 0) {
          setTrades((prev) =>
            prev.map((tr) =>
              tr.status === "OPEN" ? { ...tr, status: "CLOSED" } : tr
            )
          );
          appendLog(
            "TRADE",
            `Market close (${marketCloseTime}): Auto-paused & squared off ${openTrades.length} open trade(s) | Realized P&L: ${
              closedPnl >= 0 ? "+" : ""
            }₹${safeNum(closedPnl, 0).toFixed(2)}`
          );
        } else {
          appendLog(
            "TRADE",
            `Auto-Paused at trading end time (${marketCloseTime}) — No open trades to close`
          );
        }

        if (paytmLinked && paytmAccessToken.trim().length >= 8) {
          try {
            await syncTokenConfigToBackend(
              paytmAccessToken,
              dailyCapital,
              maxDailyLoss,
              false
            );
          } catch {
            // Ignore network error during background auto-pause sync
          }
        }
      }
    };

    checkMarketClose();
    const timer = setInterval(checkMarketClose, 15000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    authenticatedUser,
    autoClosePauseEnabled,
    marketCloseTime,
    paytmLinked,
    paytmAccessToken,
    dailyCapital,
    maxDailyLoss,
  ]);

  // Live tick loop when authenticated AND autoTradeEnabled === true
  useEffect(() => {
    if (!authenticatedUser || !autoTradeEnabled) return;

    const applySimulatedTick = () => {
      updateMarketSource("SIMULATED");
      const nextPriceBySymbol: Record<string, number> = {};

      setSymbolSeriesMap((prev) => {
        const updated: Record<string, number[]> = { ...prev };
        const allSyms = new Set<string>([
          ...Object.keys(prev),
          ...tradesRef.current.map((t) => t.symbol),
          ...signalsRef.current.map((s) => s.symbol),
        ]);

        allSyms.forEach((sym) => {
          const arr = prev[sym] ?? createInitialSeries(1300);
          const last = arr[arr.length - 1] ?? 1300;
          const stepSize = last > 10000 ? 15 : 2.5;
          const delta = (Math.random() - 0.47) * stepSize * 1.4;
          const nextPx = Number(Math.max(1, last + safeNum(delta)).toFixed(2));
          nextPriceBySymbol[sym] = nextPx;
          updated[sym] = [...arr.slice(-29), nextPx];
        });

        return updated;
      });

      setTrades((prev) =>
        prev.map((tr) => {
          if (tr.status !== "OPEN") return tr;
          const mapped = nextPriceBySymbol[tr.symbol];
          if (typeof mapped === "number") {
            return { ...tr, ltp: mapped };
          }
          const step = tr.ltp > 10000 ? 14 : 2.2;
          const move = (Math.random() - 0.47) * step * 1.4;
          return { ...tr, ltp: Number(Math.max(1, tr.ltp + safeNum(move)).toFixed(2)) };
        })
      );
    };

    const runTick = async () => {
      const symbolsToQuery = Array.from(
        new Set<string>([
          ...Object.keys(seriesRef.current),
          ...tradesRef.current.map((t) => t.symbol),
          ...signalsRef.current.map((s) => s.symbol),
        ])
      );

      try {
        const qs = encodeURIComponent(symbolsToQuery.join(","));
        const res = await fetch(`${apiBase}/market/prices?symbols=${qs}`);
        if (!res.ok) {
          applySimulatedTick();
          return;
        }
        const data = await res.json();
        const src: MarketSource =
          data?.source === "PAYTM_LIVE" ? "PAYTM_LIVE" : "SIMULATED";
        updateMarketSource(src);

        const priceList: Array<{ symbol?: string; ltp?: number }> = Array.isArray(
          data?.prices
        )
          ? data.prices
          : [];

        const mapBySym: Record<string, number> = {};
        priceList.forEach((p) => {
          if (p.symbol && typeof p.ltp === "number" && !Number.isNaN(p.ltp)) {
            mapBySym[p.symbol] = Number(safeNum(p.ltp, 0).toFixed(2));
          }
        });

        if (Object.keys(mapBySym).length === 0) {
          applySimulatedTick();
          return;
        }

        setBackendHealthy(true);
        setSymbolSeriesMap((prev) => {
          const updated: Record<string, number[]> = { ...prev };
          Object.entries(mapBySym).forEach(([sym, ltpVal]) => {
            const currentArr = prev[sym] ?? createInitialSeries(ltpVal);
            updated[sym] = [...currentArr.slice(-29), ltpVal];
          });
          return updated;
        });

        setTrades((prev) =>
          prev.map((tr) => {
            if (tr.status !== "OPEN") return tr;
            const mappedLtp = mapBySym[tr.symbol];
            return typeof mappedLtp === "number"
              ? { ...tr, ltp: mappedLtp }
              : tr;
          })
        );
      } catch {
        applySimulatedTick();
      }
    };

    runTick();
    const interval = setInterval(runTick, 2000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticatedUser, autoTradeEnabled, apiBase]);

  const totalPnl = useMemo(() => {
    return trades.reduce((acc, t) => {
      const diff = t.side === "BUY" ? t.ltp - t.entryPrice : t.entryPrice - t.ltp;
      return acc + diff * t.qty;
    }, 0);
  }, [trades]);

  const filteredLogs = useMemo(() => {
    if (logFilter === "ALL") return logs;
    return logs.filter((l) => l.category === logFilter);
  }, [logs, logFilter]);

  const handleExportTradesCsv = () => {
    const dateStamp = new Date().toISOString().slice(0, 10);
    const headers = [
      "Trade ID",
      "Time",
      "Symbol",
      "Side",
      "Qty",
      "Entry Price (INR)",
      "LTP (INR)",
      "P&L (INR)",
      "Mode",
      "Channel",
      "Status",
    ];
    const rows: Array<Array<string | number>> = trades.map((tr) => {
      const pnl =
        (tr.side === "BUY" ? tr.ltp - tr.entryPrice : tr.entryPrice - tr.ltp) *
        tr.qty;
      return [
        tr.id,
        tr.time,
        tr.symbol,
        tr.side,
        tr.qty,
        safeNum(tr.entryPrice, 0).toFixed(2),
        safeNum(tr.ltp, 0).toFixed(2),
        safeNum(pnl, 0).toFixed(2),
        tr.mode,
        tr.executionChannel || "PAPER_SIMULATED",
        tr.status,
      ];
    });
    rows.push([
      "SUMMARY",
      "",
      "TOTAL_SESSION_PNL",
      "",
      "",
      "",
      "",
      safeNum(totalPnl, 0).toFixed(2),
      tradingMode,
      lastExecutionChannel,
      "",
    ]);
    triggerCsvDownload(`paytm-trades-${dateStamp}.csv`, headers, rows);
    appendLog("SYSTEM", `Exported ${trades.length} trade(s) to CSV`);
  };

  const handleExportLogsCsv = () => {
    const dateStamp = new Date().toISOString().slice(0, 10);
    const headers = ["Log ID", "Time", "Category", "Message"];
    const rows = filteredLogs.map((entry) => [
      entry.id,
      entry.time,
      entry.category,
      entry.message,
    ]);
    triggerCsvDownload(`paytm-logs-${dateStamp}.csv`, headers, rows);
    appendLog("SYSTEM", `Exported ${filteredLogs.length} log entry(ies) to CSV`);
  };

  const activePriceSeries = useMemo(() => {
    return (
      symbolSeriesMap[selectedSymbol] ??
      createInitialSeries(
        signals.find((s) => s.symbol === selectedSymbol)?.basePrice ?? 1300
      )
    );
  }, [symbolSeriesMap, selectedSymbol, signals]);

  const multiTradeLines = useMemo(() => {
    const width = 600;
    const height = 190;
    const padX = 16;
    const padY = 18;

    const uniqueSymbols: string[] = [];
    trades.forEach((tr) => {
      if (!uniqueSymbols.includes(tr.symbol)) {
        uniqueSymbols.push(tr.symbol);
      }
    });

    const rawSeriesList = uniqueSymbols.map((sym, idx) => {
      const color = MULTI_COLORS[idx % MULTI_COLORS.length];
      const symTrades = trades.filter((t) => t.symbol === sym);
      const baseArr =
        symbolSeriesMap[sym] ??
        createInitialSeries(
          signals.find((s) => s.symbol === sym)?.basePrice ?? 1300
        );
      const anchor = symTrades[0]?.entryPrice ?? baseArr[0] ?? 1;
      const pctSeries = baseArr.map((p) =>
        Number((((p - anchor) / (anchor || 1)) * safeNum(100)).toFixed(3))
      );

      const pnlSum = symTrades.reduce((sum, t) => {
        const diff =
          t.side === "BUY" ? t.ltp - t.entryPrice : t.entryPrice - t.ltp;
        return sum + diff * t.qty;
      }, 0);

      const latestLtp = symTrades[0]?.ltp ?? baseArr[baseArr.length - 1] ?? 0;

      return {
        symbol: sym,
        color,
        pctSeries,
        latestLtp,
        pnlSum,
        tradeCount: symTrades.length,
        latestPct: pctSeries[pctSeries.length - 1] ?? 0,
      };
    });

    let minPct = -1;
    let maxPct = 1;
    rawSeriesList.forEach((s) => {
      s.pctSeries.forEach((v) => {
        if (v < minPct) minPct = v;
        if (v > maxPct) maxPct = v;
      });
    });
    const span = maxPct - minPct || 1;

    const lines = rawSeriesList.map((s) => {
      const coords = s.pctSeries.map((val, i) => {
        const x =
          padX +
          (i / Math.max(s.pctSeries.length - 1, 1)) * (width - padX * 2);
        const y =
          height - padY - ((val - minPct) / span) * (height - padY * 2);
        return { x, y, val };
      });
      const polyline = coords
        .map((c) => `${safeNum(c.x, 0).toFixed(1)},${safeNum(c.y, 0).toFixed(1)}`)
        .join(" ");
      return { ...s, coords, polyline };
    });

    return { width, height, minPct, maxPct, lines };
  }, [trades, symbolSeriesMap, signals]);

  const singleGraphMetrics = useMemo(() => {
    const min = Math.min(...activePriceSeries);
    const max = Math.max(...activePriceSeries);
    const span = max - min || 1;
    const width = 600;
    const height = 190;
    const padX = 16;
    const padY = 18;

    const coords = activePriceSeries.map((val, i) => {
      const x =
        padX +
        (i / Math.max(activePriceSeries.length - 1, 1)) * (width - padX * 2);
      const y =
        height - padY - ((val - min) / span) * (height - padY * 2);
      return { x, y, val };
    });

    const polyline = coords.map((c) => `${safeNum(c.x, 0).toFixed(1)},${safeNum(c.y, 0).toFixed(1)}`).join(" ");
    const latest = activePriceSeries[activePriceSeries.length - 1] ?? 0;
    const first = activePriceSeries[0] ?? 0;
    const changePct = first ? (((latest - first) / first) * safeNum(100)).toFixed(2) : "0.00";

    const selectedOpenTrade = trades.find(
      (t) => t.symbol === selectedSymbol && t.status === "OPEN"
    );
    let entryY: number | null = null;
    if (selectedOpenTrade) {
      const clamped = Math.min(Math.max(selectedOpenTrade.entryPrice, min), max);
      entryY =
        height - padY - ((clamped - min) / span) * (height - padY * 2);
    }

    return {
      width,
      height,
      min,
      max,
      latest,
      changePct,
      polyline,
      coords,
      entryY,
      selectedOpenTrade,
    };
  }, [activePriceSeries, trades, selectedSymbol]);

  if (authenticatedUser) {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-7">
        <div className="max-w-6xl mx-auto space-y-6">
          {/* Top Bar */}
          <header className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg">
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400" />
                <h1 className="text-xl font-semibold tracking-tight">
                  Paytm AI Autotrader Dashboard
                </h1>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium border ${
                    paytmLinked
                      ? "bg-sky-950/70 text-sky-300 border-sky-700/60"
                      : "bg-slate-800 text-slate-300 border-slate-700"
                  }`}
                >
                  {paytmLinked
                    ? `Paytm Linked (${maskToken(paytmAccessToken)})`
                    : "Paytm Not Linked"}
                </span>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium border ${
                    marketSource === "PAYTM_LIVE" ||
                    lastExecutionChannel === "PAYTM_LIVE"
                      ? "bg-emerald-950/70 text-emerald-300 border-emerald-700/60"
                      : "bg-slate-800/90 text-slate-300 border-slate-700"
                  }`}
                >
                  Source: {marketSource} | Channel: {lastExecutionChannel}
                </span>
                {tradingFrozen && (
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-rose-950/80 text-rose-300 border border-rose-700/70">
                    Trading Frozen
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-1">
                Signed in as{" "}
                <span className="text-slate-200 font-medium">
                  {authenticatedUser}
                </span>
              </p>
            </div>

            <div className="flex items-center gap-3 flex-wrap">
              <button
                type="button"
                onClick={checkBackendHealth}
                className="px-3 py-1 rounded-full text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition"
              >
                {backendHealthy === false ? "Backend Offline (Retry)" : "API: 127.0.0.1:8000"}
              </button>
              <span
                className={`px-3 py-1 rounded-full text-xs font-medium border ${
                  autoTradeEnabled
                    ? "bg-emerald-950/70 text-emerald-300 border-emerald-700/60"
                    : "bg-amber-950/60 text-amber-300 border-amber-700/60"
                }`}
              >
                {autoTradeEnabled ? "Auto-Trade Active" : "Auto-Trade Paused"}
              </span>
              <button
                type="button"
                onClick={handleLogout}
                className="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 transition"
              >
                Logout
              </button>
            </div>
              <button
                type="button"
                onClick={handleSyncStatus}
                disabled={syncingStatus}
                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 border border-slate-700 transition"
              >
                {syncingStatus ? "Syncing..." : "Sync Status"}
              </button>
          </header>

          {tradingFrozen && (
            <div
              role="alert"
              className="bg-rose-950/75 border border-rose-700/70 text-rose-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
            >
              <div className="text-xs">
                <span className="font-semibold text-rose-300">
                  Trading Frozen:
                </span>{" "}
                <span>
                  {freezeReason || "Kill-switch or risk guard active"}
                </span>
              </div>
              <span className="text-[11px] text-rose-300/90">
                Order placement & auto-trading blocked until freeze is reset
              </span>
            </div>
          )}

          {/* Summary Cards */}
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
              <p className="text-xs text-slate-400">Auth & Backend Status</p>
              <p
                className={`text-lg font-semibold mt-1 ${
                  backendHealthy === false ? "text-rose-400" : "text-emerald-400"
                }`}
              >
                {backendHealthy === false ? "Check Connection" : "Verified (200 OK)"}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                Connected to 127.0.0.1:8000
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
              <p className="text-xs text-slate-400">Paytm Token Bridge</p>
              <p
                className={`text-lg font-semibold mt-1 ${
                  paytmLinked ? "text-sky-400" : "text-amber-300"
                }`}
              >
                {paytmLinked ? "Persisted & Linked" : "Awaiting Token"}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                {paytmLinked
                  ? `Token: ${maskToken(paytmAccessToken)}`
                  : "Link once — stays saved on login"}
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
              <p className="text-xs text-slate-400">Market Close Auto-Pause</p>
              <p className="text-lg font-semibold text-slate-100 mt-1">
                {autoClosePauseEnabled ? `Auto @ ${marketCloseTime}` : "Disabled"}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                Square-off + pause at close
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
              <p className="text-xs text-slate-400">Live Session P&L</p>
              <p
                className={`text-lg font-semibold mt-1 ${
                  totalPnl >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {totalPnl >= 0 ? "+" : ""}₹{safeNum(totalPnl, 0).toFixed(2)}
              </p>
              <p className="text-xs text-slate-400 mt-1">
                {autoTradeEnabled ? "Live feed ticking (2s)" : "Paused (no auto tick)"}
              </p>
            </div>
          </section>

          {/* Main Grid */}
          <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left Column: Autotrader Controls + Persistent Paytm Token Link */}
            <div className="space-y-6">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
                <h2 className="text-sm font-semibold text-slate-200">
                  Autotrader Controls
                </h2>

                <div className="space-y-1.5">
                  <label className="text-xs text-slate-400 block">
                    Execution Mode
                  </label>
                  <select
                    value={tradingMode}
                    onChange={(e) => {
                      const nextMode = e.target.value as TradingMode;
                      setTradingMode(nextMode);
                      appendLog("TRADE", `Execution mode changed to ${nextMode}`);
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm focus:outline-none focus:border-emerald-500"
                  >
                    <option value="PAPER">PAPER (Simulated / Safe)</option>
                    <option value="LIVE_GUARDED">LIVE_GUARDED</option>
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-xs text-slate-400 block">
                      Daily Capital (₹)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="500"
                      value={dailyCapital}
                      onChange={(e) => setDailyCapital(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs text-slate-400 block">
                      Max Loss (₹)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="100"
                      value={maxDailyLoss}
                      onChange={(e) => setMaxDailyLoss(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-2">
                  <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoClosePauseEnabled}
                      onChange={(e) => {
                        setAutoClosePauseEnabled(e.target.checked);
                        appendLog(
                          "SYSTEM",
                          `Auto-pause & square-off at trading end ${
                            e.target.checked ? "enabled" : "disabled"
                          }`
                        );
                      }}
                      className="rounded border-slate-700 bg-slate-900"
                    />
                    <span>Auto-pause & close trades at end</span>
                  </label>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-400">
                      Session End Time (24h):
                    </span>
                    <input
                      type="time"
                      value={marketCloseTime}
                      onChange={(e) => {
                        setMarketCloseTime(e.target.value);
                        lastAutoPauseDateRef.current = "";
                      }}
                      className="px-2 py-1 rounded bg-slate-900 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleToggleAutoTrade}
                  className={`w-full py-2.5 rounded-lg text-sm font-medium transition ${
                    autoTradeEnabled
                      ? "bg-amber-600 hover:bg-amber-500 text-white"
                      : "bg-emerald-600 hover:bg-emerald-500 text-white"
                  }`}
                >
                  {autoTradeEnabled ? "Pause Auto-Trading" : "Start Auto-Trading"}
                </button>

                <div className="pt-2 border-t border-slate-800 space-y-2">
                  <label className="text-[11px] text-slate-400 block">
                    Kill-Switch Reason (/trading/kill-switch)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      maxLength={250}
                      value={killSwitchReason}
                      onChange={(e) => setKillSwitchReason(e.target.value)}
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs focus:outline-none focus:border-rose-500"
                    />
                    <button
                      type="button"
                      onClick={handleTriggerKillSwitch}
                      className="px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-600 text-xs font-medium text-white transition"
                    >
                      Kill Switch
                    </button>
                    <button
                      type="button"
                      disabled={freezeResetting}
                      onClick={handleResetFreeze}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-xs font-medium text-slate-200 transition"
                    >
                      {freezeResetting ? "Resetting..." : "Reset Freeze"}
                    </button>
                  </div>
                </div>
              </div>

              {/* Paytm API Token Card inside Dashboard */}
              <form
                onSubmit={handleSavePaytmConfig}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3.5"
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-200">
                    Link Paytm Token (/config/token)
                  </h2>
                  <span className="text-[11px] text-slate-400">
                    {paytmLinked ? "Saved" : "Not linked"}
                  </span>
                </div>

                <div className="space-y-1">
                  <label className="text-xs text-slate-400 block">
                    Paytm Access Token (min 8 chars)
                  </label>
                  <input
                    type="password"
                    minLength={8}
                    value={paytmAccessToken}
                    onChange={(e) => setPaytmAccessToken(e.target.value)}
                    placeholder="Enter Paytm access token..."
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs focus:outline-none focus:border-sky-500"
                  />
                </div>

                <div className="flex gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={paytmSyncing}
                    className="flex-1 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-xs font-medium text-white transition"
                  >
                    {paytmSyncing
                      ? "Syncing..."
                      : paytmLinked
                      ? "Update & Save Token"
                      : "Link & Save Token"}
                  </button>
                  {paytmLinked && (
                    <button
                      type="button"
                      onClick={handleUnlinkPaytmConfig}
                      className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-300 transition"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {paytmStatusNote && (
                  <p className="text-xs text-sky-300 pt-0.5">{paytmStatusNote}</p>
                )}
              </form>
            </div>

            {/* Right Column: Live Graph / Chart / Log + Live Trades + Signals */}
            <div className="lg:col-span-2 space-y-6">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => setActiveTab("GRAPH")}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition ${
                        activeTab === "GRAPH"
                          ? "bg-emerald-600/20 text-emerald-300 border-emerald-600/60"
                          : "bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200"
                      }`}
                    >
                      Live Trade Graph
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("CHART")}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition ${
                        activeTab === "CHART"
                          ? "bg-emerald-600/20 text-emerald-300 border-emerald-600/60"
                          : "bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200"
                      }`}
                    >
                      Chart View
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("LOG")}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition ${
                        activeTab === "LOG"
                          ? "bg-emerald-600/20 text-emerald-300 border-emerald-600/60"
                          : "bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200"
                      }`}
                    >
                      Event Log ({logs.length})
                    </button>
                  </div>

                  {activeTab === "GRAPH" && (
                    <div className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg p-1">
                      <button
                        type="button"
                        onClick={() => setGraphScope("SELECTED")}
                        className={`px-2.5 py-1 rounded text-[11px] font-medium transition ${
                          graphScope === "SELECTED"
                            ? "bg-slate-800 text-emerald-300"
                            : "text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        Selected Trade
                      </button>
                      <button
                        type="button"
                        onClick={() => setGraphScope("ALL_TRADES")}
                        className={`px-2.5 py-1 rounded text-[11px] font-medium transition ${
                          graphScope === "ALL_TRADES"
                            ? "bg-slate-800 text-sky-300"
                            : "text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        All Trades (Multi-Color)
                      </button>
                    </div>
                  )}

                  {activeTab === "CHART" ||
                  (activeTab === "GRAPH" && graphScope === "SELECTED") ? (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-400">Symbol:</span>
                      <select
                        value={selectedSymbol}
                        onChange={(e) => handleSelectSymbol(e.target.value)}
                        className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                      >
                        {signals.map((s) => (
                          <option key={s.id} value={s.symbol}>
                            {s.symbol}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}
                </div>

                {/* GRAPH TAB */}
                {activeTab === "GRAPH" && graphScope === "SELECTED" && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 bg-slate-950/80 border border-slate-800/80 rounded-xl px-4 py-2.5">
                      <div>
                        <span className="text-sm font-semibold text-slate-100">
                          {selectedSymbol}
                        </span>
                        <span className="text-xs text-slate-400 ml-2">
                          LTP: ₹{safeNum(singleGraphMetrics.latest, 0).toFixed(2)}
                        </span>
                        <span
                          className={`text-xs font-medium ml-2 ${
                            Number(singleGraphMetrics.changePct) >= 0
                              ? "text-emerald-400"
                              : "text-rose-400"
                          }`}
                        >
                          ({Number(singleGraphMetrics.changePct) >= 0 ? "+" : ""}
                          {singleGraphMetrics.changePct}%)
                        </span>
                      </div>
                      <div className="text-xs text-slate-400">
                        {singleGraphMetrics.selectedOpenTrade ? (
                          <span className="text-amber-300">
                            Open Entry: ₹
                            {singleGraphMetrics.selectedOpenTrade.entryPrice.toFixed(
                              2
                            )}{" "}
                            ({singleGraphMetrics.selectedOpenTrade.side} x
                            {singleGraphMetrics.selectedOpenTrade.qty})
                          </span>
                        ) : (
                          <span>
                            Range: ₹{safeNum(singleGraphMetrics.min, 0).toFixed(2)} – ₹
                            {safeNum(singleGraphMetrics.max, 0).toFixed(2)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 overflow-x-auto">
                      <svg
                        viewBox={`0 0 ${singleGraphMetrics.width} ${singleGraphMetrics.height}`}
                        className="w-full h-48 min-w-[420px]"
                      >
                        {singleGraphMetrics.entryY !== null && (
                          <line
                            x1={12}
                            x2={singleGraphMetrics.width - 12}
                            y1={singleGraphMetrics.entryY}
                            y2={singleGraphMetrics.entryY}
                            stroke="#f59e0b"
                            strokeDasharray="5 5"
                            strokeWidth="1.2"
                          />
                        )}
                        <polyline
                          fill="none"
                          stroke="#34d399"
                          strokeWidth="2.4"
                          points={singleGraphMetrics.polyline}
                        />
                        {singleGraphMetrics.coords.map((pt, idx) => (
                          <circle
                            key={idx}
                            cx={pt.x}
                            cy={pt.y}
                            r={
                              idx === singleGraphMetrics.coords.length - 1
                                ? 4
                                : 2
                            }
                            fill={
                              idx === singleGraphMetrics.coords.length - 1
                                ? "#10b981"
                                : "#6ee7b7"
                            }
                          />
                        ))}
                      </svg>
                    </div>
                  </div>
                )}

                {/* GRAPH TAB: ALL TRADES MULTI-COLOR + LEGEND COLUMN */}
                {activeTab === "GRAPH" && graphScope === "ALL_TRADES" && (
                  <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
                    <div className="xl:col-span-2 space-y-2.5">
                      <div className="flex items-center justify-between text-xs bg-slate-950/80 border border-slate-800/80 rounded-xl px-4 py-2">
                        <span className="font-medium text-slate-200">
                          All Today&apos;s Trades Combined (% Move)
                        </span>
                        <span className="text-slate-400">
                          {multiTradeLines.lines.length} active trade lines
                        </span>
                      </div>

                      <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 overflow-x-auto">
                        <svg
                          viewBox={`0 0 ${multiTradeLines.width} ${multiTradeLines.height}`}
                          className="w-full h-48 min-w-[380px]"
                        >
                          {multiTradeLines.lines.map((line) => (
                            <g key={line.symbol}>
                              <polyline
                                fill="none"
                                stroke={line.color}
                                strokeWidth="2.3"
                                points={line.polyline}
                              />
                              {line.coords.length > 0 && (
                                <circle
                                  cx={
                                    line.coords[line.coords.length - 1].x
                                  }
                                  cy={
                                    line.coords[line.coords.length - 1].y
                                  }
                                  r="3.8"
                                  fill={line.color}
                                />
                              )}
                            </g>
                          ))}
                        </svg>
                      </div>
                    </div>

                    {/* Side Column: Multi-Color Trade Legend & P&L */}
                    <div className="bg-slate-950/90 border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                        <span className="text-xs font-semibold text-slate-200">
                          Today&apos;s Trades (Colors)
                        </span>
                        <span className="text-[11px] text-slate-400">
                          {trades.length} total
                        </span>
                      </div>

                      <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
                        {multiTradeLines.lines.length === 0 ? (
                          <p className="text-xs text-slate-400">
                            No trades placed yet.
                          </p>
                        ) : (
                          multiTradeLines.lines.map((item) => (
                            <button
                              key={item.symbol}
                              type="button"
                              onClick={() => handleSelectSymbol(item.symbol)}
                              className="w-full text-left flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-900/90 hover:bg-slate-800/80 border border-slate-800/80 transition"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span
                                  style={{ backgroundColor: item.color }}
                                  className="h-3 w-3 rounded-full shrink-0"
                                />
                                <div className="truncate">
                                  <p className="text-xs font-semibold text-slate-100 truncate">
                                    {item.symbol}
                                  </p>
                                  <p className="text-[10px] text-slate-400">
                                    LTP ₹{safeNum(item.latestLtp, 0).toFixed(2)} ({item.tradeCount}{" "}
                                    {item.tradeCount === 1 ? "trade" : "trades"})
                                  </p>
                                </div>
                              </div>
                              <span
                                className={`text-xs font-semibold shrink-0 ${
                                  item.pnlSum >= 0
                                    ? "text-emerald-400"
                                    : "text-rose-400"
                                }`}
                              >
                                {item.pnlSum >= 0 ? "+" : ""}₹
                                {safeNum(item.pnlSum, 0).toFixed(0)}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* CHART TAB */}
                {activeTab === "CHART" && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between text-xs text-slate-400 bg-slate-950/80 border border-slate-800/80 rounded-xl px-4 py-2.5">
                      <span>
                        {selectedSymbol} — Recent Price Tick Chart (Last{" "}
                        {activePriceSeries.length} ticks)
                      </span>
                      <span className="text-slate-200 font-medium">
                        Current: ₹{safeNum(singleGraphMetrics.latest, 0).toFixed(2)}
                      </span>
                    </div>

                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-4">
                      <div className="h-44 flex items-end gap-1.5">
                        {activePriceSeries.map((val, idx) => {
                          const span =
                            singleGraphMetrics.max - singleGraphMetrics.min || 1;
                          const pct = Math.max(
                            14,
                            Math.min(
                              100,
                              ((val - singleGraphMetrics.min) / span) * 85 + 15
                            )
                          );
                          const prevVal =
                            idx > 0 ? activePriceSeries[idx - 1] : val;
                          const up = val >= prevVal;
                          return (
                            <div
                              key={idx}
                              title={`Tick ${idx + 1}: ₹${safeNum(val, 0).toFixed(2)}`}
                              className="flex-1 flex flex-col items-center justify-end h-full"
                            >
                              <div
                                style={{ height: `${pct}%` }}
                                className={`w-full rounded-t transition-all ${
                                  up ? "bg-emerald-500/80" : "bg-rose-500/80"
                                }`}
                              />
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                {/* LOG TAB */}
                {activeTab === "LOG" && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {(["ALL", "AUTH", "PAYTM", "TRADE", "SYSTEM"] as const).map(
                          (cat) => (
                            <button
                              key={cat}
                              type="button"
                              onClick={() => setLogFilter(cat)}
                              className={`px-2.5 py-1 rounded text-[11px] font-medium border ${
                                logFilter === cat
                                  ? "bg-slate-800 text-slate-100 border-slate-600"
                                  : "bg-slate-950 text-slate-400 border-slate-800"
                              }`}
                            >
                              {cat}
                            </button>
                          )
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleExportLogsCsv}
                          className="px-2.5 py-1 rounded text-[11px] font-medium bg-sky-900/60 hover:bg-sky-800/70 border border-sky-700/70 text-sky-200 transition"
                        >
                          Export Logs CSV
                        </button>
                        <button
                          type="button"
                          onClick={() => setLogs([])}
                          className="px-2.5 py-1 rounded text-[11px] bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300"
                        >
                          Clear Logs
                        </button>
                      </div>
                    </div>

                    <ul className="space-y-1.5 text-xs font-mono bg-slate-950 border border-slate-800 rounded-xl p-3.5 max-h-52 overflow-y-auto">
                      {filteredLogs.length === 0 ? (
                        <li className="text-slate-400">No log entries yet.</li>
                      ) : (
                        filteredLogs.map((entry) => (
                          <li key={entry.id} className="text-slate-300">
                            <span className="text-slate-400">[{entry.time}]</span>{" "}
                            <span className="text-sky-400">[{entry.category}]</span>{" "}
                            {entry.message}
                          </li>
                        ))
                      )}
                    </ul>
                  </div>
                )}
              </div>

              {/* Live Trades Table */}
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-200">
                      Live Trades
                    </h2>
                    <span className="text-xs text-slate-400">
                      Click a symbol to inspect on graph
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={ordersRefreshing}
                      onClick={() => fetchBackendOrders(true)}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-slate-200 transition"
                    >
                      {ordersRefreshing ? "Refreshing..." : "Refresh Orders"}
                    </button>
                    <button
                      type="button"
                      onClick={handleCloseAllOpenTrades}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-950/70 hover:bg-amber-900/70 border border-amber-700/70 text-amber-200 transition"
                    >
                      Close All
                    </button>
                    <button
                      type="button"
                      onClick={handleExportTradesCsv}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-950/70 hover:bg-emerald-900/70 border border-emerald-700/70 text-emerald-200 transition"
                    >
                      Export Trades CSV
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400">
                        <th className="py-2 pr-3">Symbol</th>
                        <th className="py-2 px-3">Side</th>
                        <th className="py-2 px-3">Qty</th>
                        <th className="py-2 px-3">Entry</th>
                        <th className="py-2 px-3">LTP</th>
                        <th className="py-2 px-3">Live P&L</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 pl-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {trades.map((tr) => {
                        const pnl =
                          (tr.side === "BUY"
                            ? tr.ltp - tr.entryPrice
                            : tr.entryPrice - tr.ltp) * tr.qty;
                        return (
                          <tr key={tr.id} className="hover:bg-slate-950/50">
                            <td className="py-2.5 pr-3 font-medium text-slate-100">
                              <button
                                type="button"
                                onClick={() => handleSelectSymbol(tr.symbol)}
                                className="hover:underline text-left"
                              >
                                {tr.symbol}
                              </button>
                            </td>
                            <td className="py-2.5 px-3">
                              <span
                                className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                                  tr.side === "BUY"
                                    ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
                                    : "bg-rose-950 text-rose-300 border border-rose-800"
                                }`}
                              >
                                {tr.side}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-slate-300">
                              {tr.qty}
                            </td>
                            <td className="py-2.5 px-3 text-slate-300">
                              ₹{safeNum(tr.entryPrice, 0).toFixed(2)}
                            </td>
                            <td className="py-2.5 px-3 text-slate-100 font-medium">
                              ₹{safeNum(tr.ltp, 0).toFixed(2)}
                            </td>
                            <td
                              className={`py-2.5 px-3 font-medium ${
                                pnl >= 0 ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              {pnl >= 0 ? "+" : ""}₹{safeNum(pnl, 0).toFixed(2)}
                            </td>
                            <td className="py-2.5 px-3 text-slate-400">
                              {tr.status}
                            </td>
                            <td className="py-2.5 pl-3 text-right">
                              {tr.status === "OPEN" ? (
                                <button
                                  type="button"
                                  onClick={() => handleCloseTrade(tr.id)}
                                  className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200"
                                >
                                  Close
                                </button>
                              ) : (
                                <span className="text-[11px] text-slate-400">
                                  Closed
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* AI Signal Preview & Quick Trade */}
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-semibold text-slate-200">
                    AI Signal Preview & Quick Trade
                  </h2>
                  <button
                    type="button"
                    onClick={() => fetchBackendSignals(false)}
                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200 transition"
                  >
                    Refresh Signals
                  </button>
                </div>
                <div className="divide-y divide-slate-800">
                  {signals.map((item) => (
                    <div
                      key={item.id}
                      className="py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={() => handleSelectSymbol(item.symbol)}
                            className="font-medium text-sm text-slate-100 hover:underline"
                          >
                            {item.symbol}
                          </button>
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                              item.action === "BUY"
                                ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
                                : "bg-slate-800 text-slate-300 border border-slate-700"
                            }`}
                          >
                            {item.action}
                          </span>
                          <span className="text-xs text-slate-400">
                            Confidence: {item.confidence}
                          </span>
                        </div>
                        <p className="text-xs text-slate-400 mt-1">
                          {item.note}
                        </p>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            handlePlaceOrder(
                              item.symbol,
                              "BUY",
                              item.basePrice
                            )
                          }
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition"
                        >
                          Buy
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handlePlaceOrder(
                              item.symbol,
                              "SELL",
                              item.basePrice
                            )
                          }
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 transition"
                        >
                          Sell
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>
        </div>
      </main>
    );
  }

  // Clean Sign In Screen
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
      <form
        onSubmit={handleLogin}
        className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4 shadow-xl"
      >
        <h1 className="text-lg font-semibold text-center">Sign In</h1>

        <div className="space-y-1">
          <label className="text-xs text-slate-400">Email</label>
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="space-y-1">
          <label className="text-xs text-slate-400">
            6-Digit Authenticator / Backup Code
          </label>
          <input
            type="text"
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="123456"
            className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm tracking-widest focus:outline-none focus:border-emerald-500"
          />
        </div>

        <button
          type="submit"
          disabled={loading}
          className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-sm font-medium transition"
        >
          {loading ? "Verifying..." : "Continue"}
        </button>

        {statusMessage && (
          <p className="text-xs text-center text-amber-400 pt-1">
            {statusMessage}
          </p>
        )}
      </form>
    </main>
  );
}























