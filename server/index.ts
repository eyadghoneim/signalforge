// خادم SignalForge: API + حلقة المسح الآلي + نشر الواجهة
import express from 'express';
import path from 'path';
import { timingSafeEqual } from 'crypto';
import dotenv from 'dotenv';

import type { SupportedAsset, StoredSignal } from '../shared/types';
import { SUPPORTED_ASSETS, ASSET_LABELS_AR } from '../shared/types';
import { ENGINE_SIGNATURE, PAPER_EXECUTION, TELEGRAM_COOLDOWN_MS } from '../shared/strategyConstants';
import {
  DataUnavailableError,
  getCandles1h,
  getCandles4h,
  getCandles1d,
  getFundingPct8h,
  getHistoricalCandles1h,
  getTicker,
  isDataStale,
  providerHealth,
} from './marketData';
import { buildSignal, type GateToggles } from './signalEngine';
import { evaluateLabelHysteresis, isBuyLabelSignal, type HysteresisState } from './hysteresis';
import { getLiquidityRegime, bootstrapLiquidityCache } from './llamaService';
import {
  appendLog,
  appendSignal,
  defaultOutcomes,
  getLastSignalForAsset,
  listLogs,
  listSignals,
  loadConfig,
  markSignalProtectionExpired,
  markTelegramSent,
  maskToken,
  saveConfig,
  updateSignalOutcomes,
  loadTagBias,
  saveTagBias,
  appendLesson,
  listLessons,
  initializeDurablePersistence,
  getDurablePersistence,
  getPersistenceHealth,
  isPersistenceDegraded,
  closeDurablePersistence,
} from './persistence';
import {
  buildSignalMessageHtml,
  buildTestMessageHtml,
  buildPaperEventHtml,
  sendTelegramMessage,
  sendTelegramDedupedMessage,
  startTelegramPolling,
  stopTelegramPolling,
  verdictOf,
  verdictLabel,
} from './telegram';
import { computeAttributionSummary, updateOutcomes } from './attribution';
import type { PaperProtectionState } from './protection';
import { choppyCooldownState, clampProtection, currentExposure, evaluateCircuitBreaker, findExpiredSignals, protectionVerdict, utcDayStart } from './protection';
import { computeLearningState, diffLessons } from './learning';
import { getOpenInterestChange24h } from './oiFactor';
import { getFearGreedIndex } from './fng';
import { getTopDexPairs } from './dexscreener';
import { getMacroCalendar, getMacroCalendarAsync, getMacroGateStatus, macroGateWarning } from './macroEvents';
import { getOrderBookDepth } from './orderBookDepth';
import { analyzeElliottWave } from '../shared/elliottWave';
import { closeCcxtExchangePool } from './ccxtProvider';
import { getWhaleNetflow } from './whaleAlert';
import { getLiquidationRadar } from './liquidationRadar';
import {
  loadPaperAccount,
  savePaperAccount,
  resetPaperAccount,
  markToMarket,
  openBuy,
  closeBySellSignal,
  currentEquity,
  snapshotPaperAccount,
  diffPaperEvents,
  PAPER_INITIAL_EQUITY,
  PAPER_RISK_PERCENT,
  paperLoadWarning,
  type PaperAccount,
  type PaperCandle,
} from './paperTrading';
import { invalidateCandleCache } from './marketData';
import { runBacktestJob } from './backtestRunner';
import { getHistoricalCandlesDeep } from './marketData';
import { computeSnapshot, computeHtfSnapshot, computeSmcStructure, computeDailyTrend, computePullbackZone } from '../shared/indicators';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
// Fail closed: anything other than an explicit development run is treated as production
// (security headers on, no local admin bypass, no Vite dev middleware). `npm run dev` passes --dev.
const IS_DEV = process.env.NODE_ENV === 'development' || process.argv.includes('--dev');
const VERSION = '3.1.1';

app.disable('x-powered-by');
// خلف البروكسي السحابي (Render وغيره) كل الطلبات توصل من localhost فيظهر أي زائر كأنه
// "محلي". لذلك trust proxy ضروري عشان نعرف عنوان الفعلي للمستخدم من X-Forwarded-For.
app.set('trust proxy', 1);

// ─── أمان: رؤوس CSP عامة في الإنتاج + rate limit قبل معالجة أي body ───
if (!IS_DEV) {
  app.use((req, res, next) => {
    const isApi = req.path.startsWith('/api');
    const csp = isApi
      ? "default-src 'none'; frame-ancestors 'none'; base-uri 'none';"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none';";
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // HSTS: browsers ignore it over plain http, so it only takes effect behind HTTPS.
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const backtestBuckets = new Map<string, { count: number; resetAt: number }>();
const RATE_BUCKETS_MAX = 10_000; // سقف أمان ضد النمو غير المحدود
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 240; // 240 طلب/دقيقة لكل عنوان
const BACKTEST_WINDOW_MS = 10 * 60_000;
const BACKTEST_MAX_STANDARD = 12;
const BACKTEST_MAX_HEAVY = 3;

// Rate limiting يُطبق أولاً قبل تحليل الـ JSON body لحماية الذاكرة من فيضانات الطلبات
app.use('/api', (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }
  bucket.count++;
  // رؤوس معلوماتية قياسية — تساعد العملاء على ضبط الإيقاع (freqtrade-style).
  const remaining = Math.max(0, RATE_LIMIT_MAX - bucket.count);
  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
  if (bucket.count > RATE_LIMIT_MAX) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ ok: false, error: 'Too many requests', retryAfterSeconds: retryAfter });
  }
  next();
});

app.use(express.json({ limit: '100kb' }));
// تنظيف دوري: يمسح الإدخالات المنتهية + يفرض السقف الأقصى — يمنع تسريب الذاكرة
// على السيرفرات الدائمة (Render وغيره) اللي بيفضل شغال أسابيع.
function sweepRateBuckets(): void {
  const now = Date.now();
  for (const [ip, b] of rateBuckets) {
    if (b.resetAt <= now) rateBuckets.delete(ip);
  }
  for (const [ip, b] of backtestBuckets) {
    if (b.resetAt <= now) backtestBuckets.delete(ip);
  }
  if (rateBuckets.size > RATE_BUCKETS_MAX) {
    const oldest = [...rateBuckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
    for (const [ip] of oldest.slice(0, rateBuckets.size - RATE_BUCKETS_MAX)) rateBuckets.delete(ip);
  }
  if (backtestBuckets.size > RATE_BUCKETS_MAX) {
    const oldest = [...backtestBuckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
    for (const [ip] of oldest.slice(0, backtestBuckets.size - RATE_BUCKETS_MAX)) backtestBuckets.delete(ip);
  }
}
setInterval(sweepRateBuckets, 60_000).unref();

function allowBacktestRequest(req: express.Request, res: express.Response, heavy: boolean): boolean {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const max = heavy ? BACKTEST_MAX_HEAVY : BACKTEST_MAX_STANDARD;
  const bucket = backtestBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    backtestBuckets.set(key, { count: 1, resetAt: now + BACKTEST_WINDOW_MS });
    return true;
  }
  bucket.count++;
  if (bucket.count <= max) return true;
  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  res.setHeader('Retry-After', String(retryAfter));
  res.setHeader('X-Backtest-RateLimit-Limit', String(max));
  res.setHeader('X-Backtest-RateLimit-Remaining', '0');
  res.status(429).json({ ok: false, error: 'Backtest rate limit exceeded', retryAfterSeconds: retryAfter });
  return false;
}

// ─── أدمن: توكن صريح (فقط إذا تم تعيين BOT_ADMIN_TOKEN أو adminToken) ───
const LOCAL_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const config = loadConfig();
  // Environment configuration wins so a leaked/old persisted token cannot block rotation.
  const token = (process.env.BOT_ADMIN_TOKEN || config.adminToken || '').trim();
  // Local bypass is development-only. Production must fail closed even when a proxy
  // reports a loopback address or forwards a spoofed X-Forwarded-For value.
  if (!token) {
    // The raw socket address, never req.ip: with trust proxy, req.ip comes from X-Forwarded-For
    // and a client can spoof it.
    const remote = req.socket.remoteAddress || '';
    if (IS_DEV && LOCAL_ADDRS.has(remote)) return next();
    res.status(401).json({ ok: false, error: 'Unauthorized: Admin token required' });
    return;
  }
  const provided = String(req.headers['x-bot-admin-token'] || '').trim();
  if (provided.length === token.length && timingSafeEqual(Buffer.from(provided), Buffer.from(token))) return next();
  res.status(401).json({ ok: false, error: 'Unauthorized: Invalid Admin Token' });
}

// Read access for data that reveals account state (paper account, logs, learning, attribution).
// Same token as admin. Set PUBLIC_READ_ENDPOINTS=1 to keep these readable without a token
// (only for a demo you are happy to expose publicly).
function requireReadAccess(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (String(process.env.PUBLIC_READ_ENDPOINTS || '').trim() === '1') return next();
  return requireAdmin(req, res, next);
}

// ═══════════════════ API ═══════════════════

const startedAt = Date.now();
let lastScanAt = 0;
let lastDigestAt = 0;
let heavyJobRunning = false; // قفل حماية الـ event loop من طلبات الباك تست المتزامنة

app.get('/api/health', (_req, res) => {
  const protection = loadConfig().protection;
  const signals = listSignals(500);
  const now = Date.now();
  const breaker = evaluateCircuitBreaker(signals, protection, now, paperProtectionState());
  const exposure = currentExposure(signals, protection, paperProtectionState().openAssets);
  const choppy = choppyCooldownState(paperAccount.closed, protection.choppyLossStreak, protection.choppyCooldownHours, now);
  const persistence = getPersistenceHealth();
  res.json({
    ok: true,
    version: VERSION,
    engineSignature: ENGINE_SIGNATURE,
    persistence: persistence.mode,
    persistenceConfigured: persistence.databaseConfigured,
    persistenceStatus: persistence.status,
    lastPersistenceError: persistence.lastError,
    paperEnginePaused: isPaperEnginePaused(),
    paperManualPaused,
    paperPersistencePaused: isPersistenceDegraded(),
    lastScanAt,
    macroGate: getMacroGateStatus(),
    paperLoadWarning,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    protection: {
      breakerTripped: breaker.tripped,
      dailyRealizedR: breaker.realizedR,
      dailyLossLimitR: breaker.limit,
      openSignals: exposure.openCount,
      effectiveExposure: exposure.effectiveExposure,
      maxConcurrentSignals: protection.maxConcurrentSignals,
      choppyCooldown: {
        active: choppy.active,
        consecutiveLosses: choppy.consecutiveLosses,
        cooldownUntil: choppy.cooldownUntil,
      },
    },
  });
});

app.get('/api/ready', (_req, res) => {
  const persistence = getPersistenceHealth();
  const config = loadConfig();
  const now = Date.now();
  const scanWindowMs = Math.max(5 * 60_000, Math.max(30, config.scanIntervalSeconds) * 3_000);
  const scanAgeMs = lastScanAt > 0 ? now - lastScanAt : null;
  const scanReady = scanAgeMs !== null && scanAgeMs >= 0 && scanAgeMs <= scanWindowMs;
  const persistenceReady = persistence.status === 'healthy';
  const ready = persistenceReady && scanReady;
  res.status(ready ? 200 : 503).json({
    ok: ready,
    ready,
    checks: {
      persistence: {
        ok: persistenceReady,
        mode: persistence.mode,
        configured: persistence.databaseConfigured,
        status: persistence.status,
        lastError: persistence.lastError,
      },
      scan: {
        ok: scanReady,
        lastScanAt,
        ageMs: scanAgeMs,
        maxAgeMs: scanWindowMs,
      },
      paper: {
        ok: !isPersistenceDegraded(),
        paused: isPaperEnginePaused(),
        manualPaused: paperManualPaused,
        persistencePaused: isPersistenceDegraded(),
      },
    },
  });
});

app.get('/api/market/summary', async (_req, res) => {
  const results = await Promise.all(
    SUPPORTED_ASSETS.map(async (asset) => {
      try {
        const t = await getTicker(asset);
        const { asset: _a, ...rest } = t;
        void _a;
        return { asset, labelAr: ASSET_LABELS_AR[asset], ok: true, ...rest };
      } catch {
        return { asset, labelAr: ASSET_LABELS_AR[asset], ok: false };
      }
    }),
  );
  res.json({ ok: true, assets: results });
});

// ─── 1. المفكرة الاقتصادية وفترات الحظر (Macro Calendar & Blackout Filter) ───
app.get('/api/market/macro-events', async (_req, res) => {
  try {
    const calendar = await getMacroCalendarAsync();
    res.json({ ok: true, ...calendar });
  } catch (e) {
    try {
      const fallback = getMacroCalendar();
      res.json({ ok: true, ...fallback });
    } catch (e2) {
      res.status(500).json({ ok: false, error: e2 instanceof Error ? e2.message : String(e2) });
    }
  }
});

// ─── 2. دفتر الأوامر وعمق السيولة وجدران الحيتان (L2 Depth & Whale Walls) ───
app.get('/api/market/depth', async (req, res) => {
  const asset = String(req.query.asset || 'BTC').toUpperCase() as SupportedAsset;
  if (!SUPPORTED_ASSETS.includes(asset)) {
    return res.status(400).json({ ok: false, error: 'unsupported asset' });
  }
  try {
    const depth = await getOrderBookDepth(asset);
    res.json({ ok: true, depth });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── 3. محرك موجات إليوت وفيبوناتشي الحسابي ───
app.get('/api/market/elliott', async (req, res) => {
  const asset = String(req.query.asset || 'BTC').toUpperCase() as SupportedAsset;
  if (!SUPPORTED_ASSETS.includes(asset)) {
    return res.status(400).json({ ok: false, error: 'unsupported asset' });
  }
  try {
    const candles = await getCandles1h(asset);
    const analysis = analyzeElliottWave(candles, asset);
    res.json({ ok: true, analysis });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

// رادار التصفية — بيانات حقيقية من OKX (بدون أرقام وهمية)
app.get('/api/liquidations/:asset?', async (req, res) => {
  const asset = String(req.query.asset || req.params.asset || 'BTC').toUpperCase() as SupportedAsset;
  if (!SUPPORTED_ASSETS.includes(asset)) return res.status(400).json({ ok: false, error: 'unsupported asset' });
  try {
    const radar = await getLiquidationRadar(asset);
    return res.json({ ok: true, radar });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── المحفظة الورقية: قراءة الحالة الحية ───
app.get('/api/paper', requireReadAccess, (_req, res) => {
  res.json({
    ok: true,
    account: {
      paused: isPaperEnginePaused(),
      manualPaused: paperManualPaused,
      persistencePaused: isPersistenceDegraded(),
      startingEquity: paperAccount.startingEquity,
      cash: paperAccount.cash,
      realizedPnl: paperAccount.realizedPnl,
      open: paperAccount.open,
      closed: paperAccount.closed.slice(-30).reverse(),
      equityCurve: paperAccount.equityCurve,
      updatedAt: paperAccount.updatedAt,
    },
    initialEquity: PAPER_INITIAL_EQUITY,
    execution: {
      feeRate: PAPER_EXECUTION.FEE_RATE,
      slippageRate: PAPER_EXECUTION.SLIPPAGE_RATE,
      mode: 'PAPER_ONLY',
    },
  });
});

// إعادة ضبط الحساب الورقي (إجراء أدمن لأنه يمحو السجل)
app.post('/api/paper/reset', requireAdmin, (_req, res) => {
  paperAccount = resetPaperAccount();
  appendLog('INFO', 'Paper trading account reset to $10,000');
  res.json({ ok: true });
});

// خارطة السوق: كل الأصول في نظرة واحدة (سعر + تغير + توصية + تصفية سريعة)
app.get('/api/market/map', async (_req, res) => {
  const rows = await Promise.all(
    SUPPORTED_ASSETS.map(async (asset) => {
      try {
        const t = await getTicker(asset);
        return {
          asset,
          labelAr: ASSET_LABELS_AR[asset],
          ok: true,
          price: t.price,
          change24h: t.change24h,
          source: t.source,
        };
      } catch {
        return { asset, labelAr: ASSET_LABELS_AR[asset], ok: false };
      }
    }),
  );
  res.json({ ok: true, rows });
});

app.get('/api/market/klines', async (req, res) => {
  const asset = String(req.query.asset || 'BTC').toUpperCase() as SupportedAsset;
  const interval = String(req.query.interval || '1h') === '4h' ? '4h' : '1h';
  const limit = Math.floor(Math.min(500, Math.max(60, Number(req.query.limit) || 300)));
  if (!SUPPORTED_ASSETS.includes(asset)) return res.status(400).json({ ok: false, error: 'unsupported asset' });
  try {
    const candles = interval === '4h' ? await getCandles4h(asset, limit) : await getCandles1h(asset, limit);
    if (!candles) {
      return res.status(503).json({ ok: false, error: `بيانات شموع ${interval} غير متاحة حالياً من المزود`, dataUnavailable: true });
    }
    return res.json({ ok: true, asset, interval, candles });
  } catch (e) {
    return res.status(503).json({ ok: false, error: 'بيانات الشموع غير متاحة — كل المزودين فشلوا', dataUnavailable: true, detail: e instanceof Error ? e.message : String(e) });
  }
});

async function computeSignalFor(asset: SupportedAsset, refresh = false) {
  const config = loadConfig();
  const tagBias = loadTagBias();
  if (refresh) invalidateCandleCache(asset); // forced refresh → bypass TTL caches for this asset
  const candles1h = await getCandles1h(asset, 500);
  // القرار على شموع مقفولة فقط — آخر شمعة من المزود لسه بتتكون (تحديث داخل الشمعة يغيّر الدرجة).
  // نفس اصطلاح الباك تست: القرار عند إغلاق الشمعة، وبالتالي الإشارة الحية مطابقة لما كان سيُحسب تاريخياً.
  const closedCandles = candles1h.length > 1 ? candles1h.slice(0, -1) : candles1h;
  const snapshot = computeSnapshot(closedCandles);
  if (!snapshot) throw new Error(`بيانات غير كافية لحساب إشارة ${asset}`);
  const [candles4h, candles1d, funding, oiChange, fng, whale, ticker, liquidity, orderBook, macroCalendar] = await Promise.all([
    getCandles4h(asset, 400),
    getCandles1d(asset, 400).catch(() => null),
    getFundingPct8h(asset),
    getOpenInterestChange24h(asset),
    getFearGreedIndex(),
    getWhaleNetflow(asset),
    getTicker(asset),
    config.regimeEnabled ? getLiquidityRegime() : Promise.resolve(null),
    getOrderBookDepth(asset).catch(() => null),
    getMacroCalendarAsync().catch(() => null),
  ]);
  const htf = candles4h ? computeHtfSnapshot(candles4h) : null;
  const daily = candles1d ? computeDailyTrend(candles1d) : null;
  const smc = computeSmcStructure(closedCandles, undefined, snapshot.atr14);
  const entryZone = computePullbackZone(closedCandles);
  return buildSignal({
    asset,
    snapshot,
    htf,
    fundingPct8h: funding,
    oiChange24h: oiChange,
    fng,
    whale,
    change24h: ticker.change24h,
    dataSource: isDataStale(candles1h, 3600) ? 'STALE' : 'LIVE',
    gates: config.gates,
    smc,
    liquidity,
    daily,
    entryZone,
    candles: closedCandles,
    tagBias,
    orderBookDepth: orderBook,
    macroCalendar,
  });
}

app.get('/api/signal/:asset', async (req, res) => {
  const asset = String(req.query.asset || req.params.asset || 'BTC').toUpperCase() as SupportedAsset;
  if (!SUPPORTED_ASSETS.includes(asset)) return res.status(400).json({ ok: false, error: 'unsupported asset' });
  try {
    const signal = await computeSignalFor(asset, req.query.refresh === '1');
    return res.json({ ok: true, signal });
  } catch (e) {
    if (e instanceof DataUnavailableError) {
      return res.status(503).json({ ok: false, error: e.message, dataUnavailable: true });
    }
    return res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.get('/api/signals', (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));
  res.json({ ok: true, signals: listSignals(limit) });
});

app.get('/api/attribution/summary', requireReadAccess, (_req, res) => {
  res.json({ ok: true, summary: computeAttributionSummary(listSignals(500)) });
});
app.get('/api/learning', requireReadAccess, (_req, res) => {
  const allSignals = listSignals(500);
  const state = computeLearningState(allSignals);
  res.json({
    ok: true,
    baselineWinRatePercent: state.baselineWinRatePercent,
    totalResolved: state.totalResolved,
    perTag: state.perTag,
    biases: loadTagBias(),
    lessons: listLessons(50),
  });
});

app.get('/api/logs', requireReadAccess, (_req, res) => {
  res.json({ ok: true, logs: listLogs(60) });
});

app.post('/api/backtest', requireAdmin, async (req, res) => {
  const body = (req.body || {}) as { asset?: string; days?: number; robustness?: boolean; walkforward?: boolean };
  const asset = String(body.asset || 'BTC').toUpperCase() as SupportedAsset;
  if (!SUPPORTED_ASSETS.includes(asset)) return res.status(400).json({ ok: false, error: 'unsupported asset' });
  if (!allowBacktestRequest(req, res, Boolean(body.robustness || body.walkforward))) return;
  // الحساب الثقيل متزامن على الـ event loop: طلبان في نفس الوقت يعني حجب مضاعف
  // للسيرفر كله (بما فيه /api/health). قفل بسيط يمنع التكدس — الطلبات المتزامنة تُرد فوراً.
  if (heavyJobRunning) {
    return res.status(503).json({ ok: false, error: 'A backtest/walk-forward job is already running; retry shortly', busy: true });
  }
  heavyJobRunning = true;
  const days = Math.min(1095, Math.max(90, Number(body.days) || 365));
  if (body.walkforward && days * 24 < 2400) {
    heavyJobRunning = false;
    return res.status(400).json({ ok: false, error: `Walk-forward needs at least 100 days (2400 hourly candles); got days=${days}` });
  }
  try {
    const candles = await getHistoricalCandlesDeep(asset, Math.min(30000, days * 24));
    // Heavy compute runs in a child process so health checks and other requests are not blocked.
    if (body.robustness) {
      const r = await runBacktestJob('robustness', asset, candles);
      appendLog('INFO', `Backtest robustness ${asset} (${days}d): 9 scenarios computed`);
      return res.json({ ok: true, result: r.result, robustness: r.robustness });
    }
    if (body.walkforward) {
      const { walkforward: wf } = await runBacktestJob('walkforward', asset, candles);
      appendLog('INFO', `Walk-forward ${asset}: ${wf.results.length} configs computed, best score ${wf.best?.score ?? 'n/a'}`);
      return res.json({ ok: true, walkforward: wf });
    }
    const { result } = await runBacktestJob('backtest', asset, candles);
    appendLog('INFO', `Backtest ${asset} (${days}d): ${result.totalTrades} trades, final $${result.finalEquity} vs B&H $${result.buyHoldFinal}`);
    return res.json({ ok: true, result });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  } finally {
    heavyJobRunning = false;
  }
});

app.get('/api/liquidity-regime', async (_req, res) => {
  try {
    const regime = await getLiquidityRegime();
    res.json({ ok: true, regime });
  } catch {
    res.status(503).json({ ok: false, error: 'طبقة السيولة غير متاحة حالياً' });
  }
});

// ─── Daily Comprehensive Terminal Report ───
app.get('/api/report/daily', requireReadAccess, async (_req, res) => {
  try {
    const config = loadConfig();
    const paper = snapshotPaperAccount(paperAccount);
    const winRate = paper.closed.length > 0
      ? (paper.closed.filter((t) => t.pnlUsd > 0).length / paper.closed.length) * 100
      : 0;

    const fng = await getFearGreedIndex().catch(() => null);
    // Equity must be marked to the live market (sell-side slippage + fees), not the
    // entry price. Adding pnlAccum on top of entry-value double-counts realized
    // partial profits (TP1/TP2) — currentEquity() is the single source of truth.
    const openPrices = await getOpenPaperPrices();
    const liveEquity = currentEquity(paperAccount, openPrices);

    const signals = SUPPORTED_ASSETS.map((asset) => {
      const last = getLastSignalForAsset(asset);
      return {
        asset,
        labelAr: ASSET_LABELS_AR[asset],
        signalType: last?.signalType || 'HOLD',
        spotAction: last?.spotAction || 'SPOT_HOLD',
        convictionScore: last?.convictionScore ?? null,
        entryPrice: last?.entryPrice ?? null,
        stopLoss: last?.stopLoss ?? null,
        target1: last?.target1 ?? null,
        target2: last?.target2 ?? null,
        target3: last?.target3 ?? null,
        regimeGateStatus: last?.regimeGateStatus ?? 'CLEAR',
        reasons: last?.reasons?.map((r) => `${r.tag}: ${r.textAr}`) ?? [],
        generatedAt: last?.generatedAt ?? null,
      };
    });

    res.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      timestamp: Date.now(),
      engine: {
        signature: ENGINE_SIGNATURE,
        version: VERSION,
        breakerTripped: evaluateCircuitBreaker(listSignals(500), config.protection, Date.now(), paperProtectionState()).tripped,
        protection: config.protection,
      },
      market: {
        fearAndGreed: fng,
      },
      signals,
      paperTrading: {
        initialBalance: paper.startingEquity,
        cash: Math.round(paper.cash * 100) / 100,
        equity: Math.round(liveEquity * 100) / 100,
        totalRealizedPnlUsd: Math.round(paper.realizedPnl * 100) / 100,
        winRatePercent: Math.round(winRate * 10) / 10,
        openPositionsCount: paper.open.length,
        closedTradesCount: paper.closed.length,
        openPositions: paper.open,
        recentClosedTrades: paper.closed.slice(-5),
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.get('/api/dex/pairs', async (req, res) => {
  const raw = String(req.query.asset || 'BTC');
  // حد أمان: مصطلح البحث أقصاه 30 حرف — يمنع نص عشوائي طويل يتكدس في الكاش
  const asset = raw.trim().toUpperCase().slice(0, 30);
  try {
    const pairs = await getTopDexPairs(asset);
    res.json({ ok: true, pairs: pairs ?? [] });
  } catch {
    res.status(503).json({ ok: false, pairs: [] });
  }
});
app.get('/api/providers', (_req, res) => {
  const providers = [...providerHealth.entries()].map(([provider, h]) => ({
    provider,
    lastOkAt: h.lastOkAt,
    lastFailAt: h.lastFailAt,
    lastError: h.lastError,
  }));
  res.json({ ok: true, providers });
});

// Public callers only learn whether admin is required and the engine state. The full settings
// (gates, protection, Telegram status) need the admin token.
function hasValidAdminToken(req: express.Request): boolean {
  const config = loadConfig();
  const token = (process.env.BOT_ADMIN_TOKEN || config.adminToken || '').trim();
  if (!token) return IS_DEV && LOCAL_ADDRS.has(req.socket.remoteAddress || '');
  const provided = String(req.headers['x-bot-admin-token'] || '').trim();
  return provided.length === token.length && timingSafeEqual(Buffer.from(provided), Buffer.from(token));
}

app.get('/api/config', (req, res) => {
  if (!hasValidAdminToken(req)) {
    const c = loadConfig();
    res.json({
      ok: true,
      limited: true,
      config: {
        adminRequired: Boolean(c.adminToken || process.env.BOT_ADMIN_TOKEN),
        paperEnginePaused: isPaperEnginePaused(),
        paperManualPaused,
        paperPersistencePaused: isPersistenceDegraded(),
        scanIntervalSeconds: c.scanIntervalSeconds,
      },
    });
    return;
  }
  const config = loadConfig();
  const activeToken = config.telegramToken || process.env.TELEGRAM_BOT_TOKEN || '';
  const activeChatId = config.telegramChatId || process.env.TELEGRAM_CHAT_ID || '';
  const hasEnvTelegram = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  res.json({
    ok: true,
    config: {
      scanIntervalSeconds: config.scanIntervalSeconds,
      telegramEnabled: config.telegramEnabled || hasEnvTelegram,
      telegramTokenMasked: maskToken(activeToken),
      telegramChatId: activeChatId ? maskToken(activeChatId) : '',
      hasTelegramToken: Boolean(activeToken),
      hasChatId: Boolean(activeChatId),
      gates: config.gates,
      adminRequired: Boolean(config.adminToken || process.env.BOT_ADMIN_TOKEN),
      regimeEnabled: config.regimeEnabled,
      digestEnabled: config.digestEnabled,
      paperAlertsEnabled: config.paperAlertsEnabled,
      paperEnginePaused: isPaperEnginePaused(),
      paperManualPaused,
      paperPersistencePaused: isPersistenceDegraded(),
      telegramLang: config.telegramLang,
      protection: config.protection,
    },
  });
});

app.post('/api/config', requireAdmin, (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const patch: Parameters<typeof saveConfig>[0] = {};
  if (typeof body.scanIntervalSeconds === 'number' && Number.isFinite(body.scanIntervalSeconds)) {
    patch.scanIntervalSeconds = body.scanIntervalSeconds;
  }
  if (typeof body.telegramEnabled === 'boolean') patch.telegramEnabled = body.telegramEnabled;
  if (typeof body.regimeEnabled === 'boolean') patch.regimeEnabled = body.regimeEnabled;
  if (typeof body.digestEnabled === 'boolean') patch.digestEnabled = body.digestEnabled;
  if (typeof body.paperAlertsEnabled === 'boolean') patch.paperAlertsEnabled = body.paperAlertsEnabled;
  if (body.telegramLang === 'ar' || body.telegramLang === 'en') patch.telegramLang = body.telegramLang;
  if (typeof body.telegramToken === 'string' && body.telegramToken.trim()) patch.telegramToken = body.telegramToken.trim();
  if (typeof body.telegramChatId === 'string' && body.telegramChatId.trim()) patch.telegramChatId = body.telegramChatId.trim();
  if (body.gates && typeof body.gates === 'object') {
    const g = body.gates as Partial<GateToggles>;
    // Preserve every known gate, including btcMacro (it was previously dropped
    // here, which made the BTC macro gate impossible to disable via UI/API).
    patch.gates = {
      htf: typeof g.htf === 'boolean' ? g.htf : loadConfig().gates.htf,
      chop: typeof g.chop === 'boolean' ? g.chop : loadConfig().gates.chop,
      rvol: typeof g.rvol === 'boolean' ? g.rvol : loadConfig().gates.rvol,
      funding: typeof g.funding === 'boolean' ? g.funding : loadConfig().gates.funding,
      btcMacro: typeof g.btcMacro === 'boolean' ? g.btcMacro : loadConfig().gates.btcMacro ?? true,
      macro: typeof g.macro === 'boolean' ? g.macro : loadConfig().gates.macro ?? true,
    };
  }
  if (body.protection && typeof body.protection === 'object') {
    const pr = body.protection as Record<string, unknown>;
    const cur = loadConfig().protection;
    patch.protection = clampProtection({
      dailyLossLimitR: typeof pr.dailyLossLimitR === 'number' ? pr.dailyLossLimitR : cur.dailyLossLimitR,
      maxConcurrentSignals: typeof pr.maxConcurrentSignals === 'number' ? pr.maxConcurrentSignals : cur.maxConcurrentSignals,
      signalExpiryHours: typeof pr.signalExpiryHours === 'number' ? pr.signalExpiryHours : cur.signalExpiryHours,
      correlationGuard: typeof pr.correlationGuard === 'boolean' ? pr.correlationGuard : cur.correlationGuard,
      stoplossGuardMax: typeof pr.stoplossGuardMax === 'number' ? pr.stoplossGuardMax : cur.stoplossGuardMax,
      stoplossGuardHours: typeof pr.stoplossGuardHours === 'number' ? pr.stoplossGuardHours : cur.stoplossGuardHours,
      lossCooldownHours: typeof pr.lossCooldownHours === 'number' ? pr.lossCooldownHours : cur.lossCooldownHours,
      choppyLossStreak: typeof pr.choppyLossStreak === 'number' ? pr.choppyLossStreak : cur.choppyLossStreak,
      choppyCooldownHours: typeof pr.choppyCooldownHours === 'number' ? pr.choppyCooldownHours : cur.choppyCooldownHours,
      paperMaxHoldHours: typeof pr.paperMaxHoldHours === 'number' ? pr.paperMaxHoldHours : cur.paperMaxHoldHours,
    });
  }
  const next = saveConfig(patch);
  appendLog('INFO', `Config updated (telegram: ${next.telegramEnabled ? 'on' : 'off'}, interval: ${next.scanIntervalSeconds}s)`);
  res.json({ ok: true });
});

app.post('/api/telegram/test', requireAdmin, async (req, res) => {
  const config = loadConfig();
  // Credentials typed in the settings form (not yet saved) take priority, so the test checks
  // what the user sees; otherwise fall back to the saved config / environment.
  const body = (req.body || {}) as { token?: unknown; chatId?: unknown };
  const bodyToken = typeof body.token === 'string' ? body.token.trim() : '';
  const bodyChatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
  const token = bodyToken || config.telegramToken || process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = bodyChatId || config.telegramChatId || process.env.TELEGRAM_CHAT_ID || '';
  try {
    const result = await sendTelegramMessage(token, chatId, buildTestMessageHtml());
    appendLog(result.ok ? 'INFO' : 'WARN', `Telegram test: ${result.ok ? 'sent' : `failed (${result.error})`}`);
    res.json({ ok: result.ok, error: result.error });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

// ═══════════════════ حلقة المسح الآلي ═══════════════════

let scanning = false;
let consecutiveScanFailures = 0;
let lastFailureAlertAt = 0;
const lastTelegramSentAt = new Map<SupportedAsset, number>();
// آخر توصية تم الإعلان عنها لكل عملة — نعلن فقط عند تغيّر الصورة، فلا تتكرر الرسائل سدى.
const lastAnnouncedVerdict = new Map<SupportedAsset, import('./telegram').VerdictClass>();
let lastBreakerAlertDay = 0;
let backgroundTimer: NodeJS.Timeout | null = null;

// Label hysteresis state (per asset) + scan cycle counter (see server/hysteresis.ts).
const hysteresisState = new Map<SupportedAsset, HysteresisState>();
let scanCycle = 0;

// ─── المحفظة الورقية: حالة حية تُحمَّل من القرص عند الإقلاع ───
let paperAccount: PaperAccount = loadPaperAccount();
// آخر شموع 1h مكتملة لكل أصل (لتسيير الصفقات بدون تسرب داخل نفس الشمعة)
function paperProtectionState(): PaperProtectionState {
  const closedAtMs = (t: { closedAt: number }) => t.closedAt;
  return {
    openAssets: paperAccount.open.map((p) => p.asset),
    closed: paperAccount.closed.map((t) => ({ closedAt: closedAtMs(t), pnlUsd: t.pnlUsd })),
    riskUsdPerR: Math.max(0, (paperAccount.startingEquity + paperAccount.realizedPnl) * (PAPER_RISK_PERCENT / 100)),
  };
}

const lastPaperCandles = new Map<SupportedAsset, PaperCandle>();
// Closed 1h candles per asset (newest last). Replayed against open paper positions so a delayed
// scan cannot skip a stop or target that was hit in between.
const lastPaperSeries = new Map<SupportedAsset, PaperCandle[]>();
// Manual pause (persisted, set by /pause and /panic) is kept separate from the
// transient persistence pause: while durable storage is degraded the paper
// engine is effectively paused, but it must resume on its own once storage
// recovers instead of staying stuck until a manual /resume (sticky pause).
let paperManualPaused = false;
function isPaperEnginePaused(): boolean {
  return paperManualPaused || isPersistenceDegraded();
}

function telegramRuntimeConfig(): { enabled: boolean; token: string; chatId: string } {
  const config = loadConfig();
  const token = config.telegramToken || process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = config.telegramChatId || process.env.TELEGRAM_CHAT_ID || '';
  const hasEnvKeys = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  const enabled = (config.telegramEnabled || hasEnvKeys) && Boolean(token) && Boolean(chatId);
  return {
    enabled,
    token,
    chatId,
  };
}

async function getOpenPaperPrices(): Promise<Partial<Record<SupportedAsset, number>>> {
  const prices: Partial<Record<SupportedAsset, number>> = {};
  await Promise.all(
    paperAccount.open.map(async (position) => {
      try {
        const ticker = await getTicker(position.asset);
        if (Number.isFinite(ticker.price) && ticker.price > 0) prices[position.asset] = ticker.price;
      } catch {
        // A missing ticker is reported as unavailable; it must not be invented.
      }
    }),
  );
  return prices;
}

function formatPaperUsd(value: number): string {
  return Number.isFinite(value) ? `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : '—';
}

function buildTelegramHelpMessage(): string {
  return [
    '🤖 <b>SignalForge — دليل الأوامر التفاعلية</b>',
    '',
    '• <b>/status</b> — تقرير شامل عن المحفظة والأداء والمراكز المفتوحة',
    '• <b>/signals</b> — آخر إشارات التداول وتوافق الفريمات MTF ونقاط الدخول',
    '• <b>/positions</b> — تفاصيل الصفقات الحالية مع أهداف الربح والـ Trailing SL',
    '• <b>/history</b> — سجل آخر الصفقات المكتملة ومعدل الربح',
    '• <b>/balance</b> — ملخص الرصيد والكاش والأرباح المحققة',
    '• <b>/ping</b> — فحص استقرار السيرفر وقاعدة البيانات وقوة الاتصال',
    '• <b>/pause</b> — إيقاف التداول والمحاكاة مؤقتاً',
    '• <b>/resume</b> — استئناف التداول والمحاكاة',
    '• <b>/panic</b> — إغلاق فوري لكافة الصفقات المفتوحة بالسعر السوقي',
    '',
    '💡 <i>يمكنك أيضاً استخدام الأزرار التفاعلية السريعة أدناه للتحكم بلمسة واحدة!</i>',
  ].join('\n');
}

async function buildTelegramSignalsMessage(): Promise<string> {
  const signals = listSignals(40);
  if (!signals || signals.length === 0) {
    return '🚨 <b>SignalForge — الإشارات</b>\nلا توجد إشارات مسجلة حالياً. جاري الفحص الدوري...';
  }
  const latestByAsset = new Map<SupportedAsset, StoredSignal>();
  for (const s of signals) {
    if (!latestByAsset.has(s.asset)) latestByAsset.set(s.asset, s);
  }
  const lines: string[] = ['🚨 <b>[SignalForge — آخر إشارات السوق]</b>', ''];
  for (const [asset, s] of latestByAsset) {
    const verdict = verdictOf(s);
    const mtfAlign = s.mtfConfluence ? s.mtfConfluence.summaryAr : 'الفريمات قيد التحليل';
    lines.push(
      `• <b>${ASSET_LABELS_AR[asset] || asset} (${asset}):</b> ${verdictLabel(verdict)} (${s.convictionScore}/100)`,
      `  السعر: ${formatPaperUsd(s.entryPrice)} | الوقف: ${formatPaperUsd(s.stopLoss)}`,
      `  🎯 الأهداف: TP1 ${formatPaperUsd(s.target1)} | TP2 ${formatPaperUsd(s.target2)}`,
      `  🌐 توافق الفريمات: <i>${mtfAlign}</i>`,
      '',
    );
  }
  lines.push('<i>محاكاة وبحث كمي — ليست نصيحة استثمارية.</i>');
  return lines.join('\n');
}

async function buildTelegramPositionsMessage(): Promise<string> {
  const prices = await getOpenPaperPrices();
  if (paperAccount.open.length === 0) {
    return '🧾 <b>[المراكز المفتوحة]</b>\nلا توجد صفقات مفتوحة حالياً في المحفظة الورقية.';
  }
  const lines: string[] = ['🧾 <b>[تفاصيل الصفقات المفتوحة]</b>', ''];
  for (const p of paperAccount.open) {
    const mark = prices[p.asset] ?? p.entry;
    const diffUsd = (mark - p.entry) * p.qty;
    const diffPct = p.entry > 0 ? ((mark - p.entry) / p.entry) * 100 : 0;
    const sign = diffUsd >= 0 ? '+' : '';
    const icon = diffUsd >= 0 ? '🟢' : '🔴';
    lines.push(
      `🔹 <b>${ASSET_LABELS_AR[p.asset]} (${p.asset}):</b>`,
      `  • سعر الدخول: ${formatPaperUsd(p.entry)}`,
      `  • السعر اللحظي: ${formatPaperUsd(mark)}`,
      `  • الربح/الخسارة اللحظية: ${icon} ${sign}${formatPaperUsd(diffUsd)} (${sign}${diffPct.toFixed(2)}%)`,
      `  • وقف الخسارة (Trailing SL): ${formatPaperUsd(p.stop)} ${p.tp1Taken ? '🛡️ (Breakeven مُفعل)' : ''}`,
      `  • الأهداف: TP1 ${formatPaperUsd(p.tp1)} ${p.tp1Taken ? '✅' : '⏳'} | TP2 ${formatPaperUsd(p.tp2)} ${p.tp2Taken ? '✅' : '⏳'} | TP3 ${formatPaperUsd(p.tp3)}`,
      '',
    );
  }
  return lines.join('\n');
}

function buildTelegramHistoryMessage(): string {
  const closed = paperAccount.closed;
  if (!closed || closed.length === 0) {
    return '📜 <b>[سجل الصفقات السابقة]</b>\nلا توجد صفقات مغلقة حتى الآن.';
  }
  const recent = closed.slice(-5).reverse();
  const wins = closed.filter((c) => c.pnlUsd > 0).length;
  const winRate = closed.length > 0 ? ((wins / closed.length) * 100).toFixed(1) : '0';
  const lines: string[] = [
    '📜 <b>[سجل آخر الصفقات المكتملة]</b>',
    `إجمالي الصفقات: <b>${closed.length}</b> | نسبة النجاح (Win Rate): <b>${winRate}%</b>`,
    `صافي الأرباح المحققة: <b>${formatPaperUsd(paperAccount.realizedPnl)}</b>`,
    '',
  ];
  for (const c of recent) {
    const sign = c.pnlUsd >= 0 ? '+' : '';
    const icon = c.pnlUsd >= 0 ? '🟢' : '🔴';
    lines.push(
      `• ${ASSET_LABELS_AR[c.asset]} (${c.asset}): ${icon} ${sign}${formatPaperUsd(c.pnlUsd)} (${c.reason})`,
      `  دخول: ${formatPaperUsd(c.entry)} ➔ خروج: ${formatPaperUsd(c.exitAvg)}`,
    );
  }
  return lines.join('\n');
}

function buildTelegramPingMessage(): string {
  const uptimeHours = (process.uptime() / 3600).toFixed(1);
  const memMb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
  const persistence = getPersistenceHealth();
  const dbStatus = persistence.status === 'degraded'
    ? `🔴 متدهورة: ${persistence.lastError || 'خطأ غير معروف'}`
    : persistence.mode === 'postgres'
      ? '🟢 متصلة بنجاح (PostgreSQL / Supabase)'
      : '🟡 تخزين محلي (Local Filesystem)';
  return [
    '⚡ <b>[حالة السيرفر وقاعدة البيانات — SignalForge]</b>',
    '',
    `• <b>حالة السيرفر:</b> 🟢 متصل ونشط 24/7`,
    `• <b>وقت التشغيل (Uptime):</b> ${uptimeHours} ساعة`,
    `• <b>استهلاك الذاكرة:</b> ${memMb} MB`,
    `• <b>قاعدة البيانات السحابية:</b> ${dbStatus}`,
    `• <b>دورة الفحص الحالية:</b> #${scanCycle}`,
    `• <b>نظام منع النوم (Self-Keepalive):</b> 🟢 مفعل ويعمل كل 4 دقائق`,
    '',
    '<i>سيرفرك جاهز ومحمي من الإيقاف التلقائي.</i>',
  ].join('\n');
}

let keepaliveTimer: NodeJS.Timeout | null = null;

export function stopKeepaliveRunner(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

export function startKeepaliveRunner(port: number): void {
  stopKeepaliveRunner();
  const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes
  keepaliveTimer = setInterval(async () => {
    try {
      // 1. Local / API ping
      const localRes = await fetch(`http://localhost:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (!localRes.ok) {
        appendLog('WARN', `[Keepalive] Self-health ping returned status ${localRes.status}`);
      }
      // 2. External public URL ping if configured (keeps Render / Railway router warm)
      const publicUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
      if (publicUrl) {
        const target = publicUrl.endsWith('/') ? `${publicUrl}api/health` : `${publicUrl}/api/health`;
        const extRes = await fetch(target, { signal: AbortSignal.timeout(8000) }).catch(() => null);
        if (extRes && !extRes.ok) {
          appendLog('WARN', `[Keepalive] Public ping returned status ${extRes.status}`);
        }
      }
      // 3. Cloud Database heartbeat to ensure Supabase never sleeps.
      // listSignals() only reads the in-memory cache and never touches the
      // database, so it cannot keep anything awake; ping() runs SELECT 1.
      const durable = getDurablePersistence();
      if (durable?.ping) {
        const ok = await durable.ping();
        if (!ok) appendLog('WARN', '[Keepalive] Database ping failed; storage is degraded until it recovers');
      }
    } catch (err) {
      appendLog('WARN', `[Keepalive] Ping failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, KEEPALIVE_INTERVAL_MS);
  if (typeof keepaliveTimer.unref === 'function') {
    keepaliveTimer.unref();
  }
}

async function buildPaperStatusMessage(includePositions = true): Promise<string> {
  const prices = await getOpenPaperPrices();
  const equity = currentEquity(paperAccount, prices);
  const lines = [
    '📊 <b>SignalForge Paper Trading</b>',
    `الحالة / Status: <b>${isPaperEnginePaused() ? 'متوقف مؤقتًا / PAUSED' : 'يعمل / RUNNING'}</b>`,
    `القيمة / Equity: <b>${formatPaperUsd(equity)}</b>`,
    `الكاش / Cash: ${formatPaperUsd(paperAccount.cash)}`,
    `المحقق / Realized PnL: ${formatPaperUsd(paperAccount.realizedPnl)}`,
    `المراكز / Open positions: ${paperAccount.open.length}`,
  ];
  if (includePositions && paperAccount.open.length > 0) {
    lines.push('', '<b>المراكز الحالية / Current positions:</b>');
    for (const position of paperAccount.open) {
      const mark = prices[position.asset];
      const gross = Number.isFinite(mark) ? (mark! - position.entry) * position.qty : Number.NaN;
      lines.push(
        `• ${ASSET_LABELS_AR[position.asset]}: qty ${position.qty.toFixed(6)} | entry ${formatPaperUsd(position.entry)} | mark ${formatPaperUsd(mark ?? Number.NaN)} | PnL ${formatPaperUsd(gross)}`,
      );
    }
  } else if (includePositions) {
    lines.push('', 'لا توجد مراكز مفتوحة / No open positions.');
  }
  lines.push('', '<i>Paper-only — لا يتم إرسال أوامر لبورصة.</i>');
  return lines.join('\n');
}

async function handlePaperPanic(): Promise<string> {
  paperManualPaused = true;
  saveConfig({ paperEnginePaused: true });
  const positions = [...paperAccount.open];
  if (positions.length === 0) {
    return '🛑 <b>/panic</b>\nلا توجد مراكز ورقية مفتوحة. تم إبقاء المحرك متوقفًا مؤقتًا.\nNo open paper positions; engine remains paused.';
  }

  const closed: string[] = [];
  const failed: string[] = [];
  const handled = new Set<SupportedAsset>();
  for (const position of positions) {
    if (handled.has(position.asset)) continue;
    handled.add(position.asset);
    try {
      const ticker = await getTicker(position.asset);
      if (!Number.isFinite(ticker.price) || ticker.price <= 0) throw new Error('invalid market price');
      paperAccount = closeBySellSignal(paperAccount, position.asset, ticker.price, Date.now());
      closed.push(`${ASSET_LABELS_AR[position.asset]} @ ${formatPaperUsd(ticker.price)}`);
    } catch {
      failed.push(ASSET_LABELS_AR[position.asset]);
    }
  }
  savePaperAccount(paperAccount);
  const lines = [
    '🛑 <b>/panic — Paper only</b>',
    `تم إغلاق ${closed.length} مركز/مراكز بالسعر السوقي الأخير. / Closed ${closed.length} position(s) at the latest market price.`,
    ...closed.map((item) => `✅ ${item}`),
    ...failed.map((asset) => `⚠️ تعذر الإغلاق / Could not close: ${asset}`),
    'المحرك متوقف مؤقتًا؛ استخدم /resume لإعادة التشغيل. / Engine paused; use /resume to restart.',
  ];
  appendLog('WARN', `Paper panic: closed ${closed.length}, failed ${failed.length}`);
  return lines.join('\n');
}

async function runScanCycle(): Promise<void> {
  if (scanning) return;
  scanning = true;
  scanCycle++;
  try {
    const config = loadConfig();
    const protection = config.protection;
    // Never create or mutate Paper state while a configured durable database is degraded.
    // Local JSON remains available for read-only diagnostics, but it is not a durable Paper ledger.
    // Effective pause is computed (manual || degraded) at each use site;
    // never latch the degraded state into the manual flag.
    const nowMs = Date.now();
    let signalsNow = listSignals(500);
    const tagBias = loadTagBias();
    // Expiry pass: retire stale unexecuted buy signals from protection calculations (BUG-3)
    // Keep outcomes.resolution intact so attribution windows (4h/24h/72h) can measure MFE/MAE/resolution
    try {
      for (const c of findExpiredSignals(signalsNow, protection, nowMs)) {
        const s = signalsNow.find((x) => x.id === c.id);
        if (s && !s.protectionExpired) {
          s.protectionExpired = true;
          markSignalProtectionExpired(s.id);
        }
      }
    } catch {
      // non-fatal
    }
    const breaker = evaluateCircuitBreaker(signalsNow, protection, nowMs, paperProtectionState());
    if (breaker.tripped && lastBreakerAlertDay !== utcDayStart(nowMs)) {
      lastBreakerAlertDay = utcDayStart(nowMs);
      appendLog('WARN', `CIRCUIT BREAKER: ${breaker.realizedR}R today (limit -${breaker.limit}R) - new BUY signals refused until next UTC day`);
      const tg = telegramRuntimeConfig();
      if (tg.enabled) {
        void sendTelegramMessage(tg.token, tg.chatId, '<b>Circuit breaker</b>: ' + breaker.realizedR + 'R today (limit -' + breaker.limit + 'R). New BUY signals paused until 00:00 UTC.');
      }
    }
    // لقطة المحفظة قبل تغييرات هذه الدورة — لنشتق أحداث فتح/جني/قفل بدقة.
    const paperBefore = snapshotPaperAccount(paperAccount);
    const paperSizingPrices = !isPaperEnginePaused() && paperAccount.open.length > 0 ? await getOpenPaperPrices() : {};

    // ─── اتجاه البيتكوين العام وفترات حظر الماكرو لحماية المحفظة ───
    let btcMacroTrend: { isBearish: boolean; summaryAr: string } | null = null;
    const [btcCandlesResult, macroCalendar] = await Promise.all([
      Promise.all([
        getCandles4h('BTC', 300).catch(() => null),
        getCandles1d('BTC', 300).catch(() => null),
      ]).catch(() => [null, null]),
      getMacroCalendarAsync().catch(() => null),
    ]);
    {
      const macroWarn = macroGateWarning();
      if (macroWarn) appendLog('WARN', macroWarn);
    }
    try {
      const [btcH4, btcD1] = btcCandlesResult;
      const btcHtf = btcH4 ? computeHtfSnapshot(btcH4) : null;
      const btcDaily = btcD1 ? computeDailyTrend(btcD1) : null;
      if (btcHtf && btcDaily) {
        const isBearish = btcHtf.bearish || (btcDaily.bearish && !btcHtf.bullish);
        btcMacroTrend = {
          isBearish,
          summaryAr: isBearish
            ? 'اتجاه البيتكوين العام هابط (تحت متوسطات 4h/1D) — حذر إضافي على العملات البديلة'
            : 'اتجاه البيتكوين العام إيجابي ومستقر',
        };
      }
    } catch {
      // non-fatal
    }

    for (const asset of SUPPORTED_ASSETS) {
      try {
        const [candles1h, candles4h, funding, oiChange, fng, whale, ticker, liquidity, orderBook] = await Promise.all([
          getCandles1h(asset, 500),
          getCandles4h(asset, 400),
          getFundingPct8h(asset),
          getOpenInterestChange24h(asset),
          getFearGreedIndex(),
          getWhaleNetflow(asset),
          getTicker(asset),
          config.regimeEnabled ? getLiquidityRegime().catch(() => null) : Promise.resolve(null),
          getOrderBookDepth(asset).catch(() => null),
        ]);
        // Keep the latest completed candle fresh even when no new signal is
        // emitted; open paper positions must still receive stop/TP evaluation.
        const lastClosed = candles1h[candles1h.length - 2] ?? candles1h[candles1h.length - 1];
        if (lastClosed) {
          lastPaperCandles.set(asset, {
            open: lastClosed.open,
            high: lastClosed.high,
            low: lastClosed.low,
            close: lastClosed.close,
            time: lastClosed.time,
          });
        }
        lastPaperSeries.set(
          asset,
          candles1h
            .slice(0, -1)
            .slice(-240)
            .map((c) => ({ open: c.open, high: c.high, low: c.low, close: c.close, time: c.time })),
        );
        // نفس قاعدة computeSignalFor: القرار على شموع مقفولة فقط — لا إعادة رسم داخل الشمعة.
        const closedCandles = candles1h.length > 1 ? candles1h.slice(0, -1) : candles1h;
        const snapshot = computeSnapshot(closedCandles);
        if (!snapshot) continue;
        const [candles1d] = await Promise.all([getCandles1d(asset, 400).catch(() => null)]);
        const htf = candles4h ? computeHtfSnapshot(candles4h) : null;
        const daily = candles1d ? computeDailyTrend(candles1d) : null;
        const smc = computeSmcStructure(closedCandles, undefined, snapshot.atr14);
        const entryZone = computePullbackZone(closedCandles);
        const signal = buildSignal({
          asset,
          snapshot,
          htf,
          fundingPct8h: funding,
          oiChange24h: oiChange,
          fng,
          whale,
          change24h: ticker.change24h,
          dataSource: isDataStale(candles1h, 3600) ? 'STALE' : 'LIVE',
          gates: config.gates,
          smc,
          liquidity,
          daily,
          entryZone,
          tagBias,
          candles: closedCandles,
          btcMacroTrend,
          orderBookDepth: orderBook,
          macroCalendar,
        });

        const gateBlocked = signal.regimeGateStatus !== 'CLEAR';
        // Label hysteresis: a NEW actionable BUY label must hold its score above
        // the BUY threshold on 2 consecutive scan cycles before it is promoted
        // (stored + Telegram). Gate-blocked BUYs still confirm the label (score held)
        // and are stored as before (transparency); SELL/exit labels are never delayed.
        // Update hysteresis state for EVERY scan cycle to prevent stuck states (BUG-6).
        const isBuyLabel = isBuyLabelSignal(signal);
        const hyst = evaluateLabelHysteresis(hysteresisState.get(asset) ?? { lastBuyCycle: null }, isBuyLabel, scanCycle);
        hysteresisState.set(asset, hyst.nextState);

        const eligible = signal.spotAction === 'SPOT_BUY' || signal.spotAction === 'SPOT_SELL_ALL';
        if (!eligible && !gateBlocked) continue;

        if (signal.spotAction === 'SPOT_BUY' && !gateBlocked && !hyst.promote) {
          appendLog('INFO', `${asset}: ${signal.signalType} @ ${signal.entryPrice} hysteresis 1/2 (score ${signal.convictionScore} held - waiting for next scan)`);
          continue;
        }

        // Capital protection: refuse BUY candidates when breaker tripped or exposure cap is full.
        if (eligible && signal.spotAction === 'SPOT_BUY' && !gateBlocked) {
          const verdict = protectionVerdict(signalsNow, protection, asset, Date.now(), paperAccount.closed, paperProtectionState());
          if (!verdict.allow) {
            appendLog('WARN', `${asset}: ${signal.signalType} REFUSED by ${verdict.reason} @ ${signal.entryPrice}`);
            continue;
          }
        }

        const last = getLastSignalForAsset(asset);
        if (last && last.dedupHash === signal.dedupHash) continue;

        const stored: StoredSignal = {
          ...signal,
          id: `${asset}-${signal.generatedAt}`,
          isGateBlocked: gateBlocked,
          telegramSent: false,
          outcomes: defaultOutcomes(),
        };
        appendSignal(stored);
        signalsNow.push(stored);
        appendLog('INFO', `${asset}: ${signal.signalType}${gateBlocked ? ` (${signal.regimeGateStatus})` : ''} @ ${signal.entryPrice}`);

        // ─── المحفظة الورقية: فتح شراء / قفل على بيع ───
        // نقيّم على آخر شمعة مكتملة فقط (نستبعد الشمعة الجارية لتجنب تسرب زمني).
        if (!isPaperEnginePaused()) {
          if (!gateBlocked && signal.spotAction === 'SPOT_BUY') {
            paperAccount = openBuy(
              paperAccount,
              signal,
              snapshot.atr14,
              Date.now(),
              protection.maxConcurrentSignals,
              { ...paperSizingPrices, [asset]: ticker.price },
            );
          } else if (!gateBlocked && signal.spotAction === 'SPOT_SELL_ALL') {
            paperAccount = closeBySellSignal(paperAccount, asset, ticker.price, Date.now());
          }
          savePaperAccount(paperAccount);
        }

        // إشعار تليجرام الذكي: نُعلن فقط عندما تتغيّر الصورة القابلة للتنفيذ
        // (توصية جديدة أو مختلفة عن آخر ما أُعلن)، لا مع كل مسح يتكرر نفس الحال.
        const tg = telegramRuntimeConfig();
        const now = Date.now();
        const lastSent = lastTelegramSentAt.get(asset) || 0;
        const vNow = verdictOf(signal);
        const vPrev = lastAnnouncedVerdict.get(asset) ?? null;
        const verdictChanged = vPrev !== vNow;
        const cooldownOk = now - lastSent > TELEGRAM_COOLDOWN_MS;
        // نُعلن دائمًا عن توصية قابلة للتنفيذ (BUY/SELL) إن تغيّرت؛ أما البوابات
        // والتكرار فيخضعان لفحص التغيّر + التهدئة.
        const shouldSend =
          tg.enabled &&
          verdictChanged &&
          (eligible ? true : cooldownOk); // gate-blocked transitions also respect cooldown
        if (shouldSend) {
          const sendResult = await sendTelegramMessage(tg.token, tg.chatId, buildSignalMessageHtml(signal, vPrev));
          markTelegramSent(stored.id, sendResult.ok);
          if (sendResult.ok) {
            lastTelegramSentAt.set(asset, now);
            lastAnnouncedVerdict.set(asset, vNow);
          }
          appendLog(sendResult.ok ? 'INFO' : 'WARN', `Telegram ${asset}: ${sendResult.ok ? 'sent' : sendResult.error}`);
        }
      } catch (e) {
        appendLog('WARN', `Scan ${asset}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // ─── المحفظة الورقية: تسيير المراكز المفتوحة بآخر الأسعار والشموع المكتملة ───
    try {
      if (!isPaperEnginePaused() && paperAccount.open.length > 0) {
        const prices: Partial<Record<SupportedAsset, number>> = {};
        for (const p of paperAccount.open) {
          try {
            const t = await getTicker(p.asset);
            prices[p.asset] = t.price;
          } catch {
            // فشل مزود → نُبقي آخر سعر معروف
          }
        }
        const candleMap: Partial<Record<SupportedAsset, PaperCandle | PaperCandle[]>> = {};
        for (const a of lastPaperCandles.keys()) {
          const series = lastPaperSeries.get(a);
          candleMap[a] = series && series.length > 0 ? series : (lastPaperCandles.get(a) as PaperCandle);
        }
        paperAccount = markToMarket(paperAccount, prices, candleMap, Date.now(), protection.paperMaxHoldHours);
        savePaperAccount(paperAccount);
      }
    } catch {
      // غير قاتل — المحاولة القادمة
    }

    // ─── إشعارات أحداث المحفظة الورقية (فتح / جني TP / قفل) ───
    try {
      const paperAfter = snapshotPaperAccount(paperAccount);
      const events = diffPaperEvents(paperBefore, paperAfter);
      const tg = telegramRuntimeConfig();
      if (events.length > 0 && config.paperAlertsEnabled && tg.enabled) {
        const tgLang = config.telegramLang ?? 'ar';
        for (const ev of events) {
          let html = '';
          if (ev.kind === 'OPENED') {
            html = buildPaperEventHtml(
              { kind: 'OPENED', asset: ev.asset, qty: ev.pos.qty, entry: ev.pos.entry, feesUsd: ev.pos.feesPaid },
              tgLang,
            );
          } else if (ev.kind === 'TP1' || ev.kind === 'TP2') {
            html = buildPaperEventHtml(
              { kind: ev.kind, asset: ev.asset, entry: ev.pos.entry, pnlUsd: ev.pos.pnlAccum, feesUsd: ev.pos.feesPaid },
              tgLang,
            );
          } else {
            html = buildPaperEventHtml(
              {
                kind: 'CLOSED',
                asset: ev.asset,
                exitAvg: ev.trade?.exitAvg,
                pnlUsd: ev.trade?.pnlUsd,
                feesUsd: ev.trade?.feesUsd,
                reason: ev.trade?.reason,
              },
              tgLang,
            );
          }
          const eventIdentity =
            ev.kind === 'CLOSED'
              ? ev.trade?.id ?? ev.posBefore?.id ?? `${ev.asset}:${paperAfter.updatedAt}`
              : ev.pos.id;
          const pwResult = await sendTelegramDedupedMessage(tg.token, tg.chatId, html, `paper:${ev.kind}:${ev.asset}:${eventIdentity}`);
          if (!pwResult.ok) {
            appendLog('WARN', `Paper alert ${ev.kind} ${ev.asset}: ${pwResult.error ?? 'failed'}`);
          }
        }
      }
    } catch {
      // إشعارات المحفظة غير قاتلة — لا توقف المسح
    }

    // تحديث عدّاد الأداء (Attribution) للإشارات المفتوحة وحفظها في التخزين الدائم
    try {
      await updateOutcomes(
        listSignals(120),
        (a, _iv, limit) => getCandles1h(a, limit),
        (id, outcomes) => {
          if (outcomes) updateSignalOutcomes(id, outcomes);
        },
      );
    } catch {
      // تجاهل — المحاولة القادمة
    }

    // Learning pass: recompute factor biases from resolved outcomes (audited changes only).
    try {
      const allSignals = listSignals(500);
      const state = computeLearningState(allSignals);
      const oldBiases = loadTagBias();
      const lessons = diffLessons(oldBiases, state.biases, state.perTag, state.baselineWinRatePercent, Date.now());
      if (lessons.length > 0) {
        saveTagBias(state.biases);
        for (const l of lessons) appendLesson(l);
        appendLog('INFO', `Learning: bias updated for ${lessons.map((l) => l.tag).join(', ')}`);
      }
    } catch {
      // non-fatal
    }

    consecutiveScanFailures = 0;
    lastScanAt = Date.now();
  } catch (err) {
    consecutiveScanFailures++;
    appendLog('ERROR', `Scan cycle failed (${consecutiveScanFailures}): ${err instanceof Error ? err.message : String(err)}`);
    const now = Date.now();
    const tg = telegramRuntimeConfig();
    if (consecutiveScanFailures >= 3 && tg.enabled && now - lastFailureAlertAt > TELEGRAM_COOLDOWN_MS) {
      lastFailureAlertAt = now;
      void sendTelegramMessage(tg.token, tg.chatId, '🚨 <b>[تنبيه طوارئ — SignalForge]</b>\nفشل حلقة المسح 3 مرات متتالية — الحلقة مستمرة ولن تتوقف.');
    }
  } finally {
    scanning = false;
  }
}

function scheduleNextScan(delayMs?: number): void {
  if (backgroundTimer) clearTimeout(backgroundTimer);
  const config = loadConfig();
  const delay = typeof delayMs === 'number' ? delayMs : Math.max(30, config.scanIntervalSeconds) * 1000;
  backgroundTimer = setTimeout(async () => {
    try {
      await runScanCycle();
    } finally {
      scheduleNextScan();
    }
  }, delay);
}

// ═══════════════════ التقرير اليومي الصادق ═══════════════════

function buildDailyDigestHtml(): string {
  const all = listSignals(500);
  const summary = computeAttributionSummary(all);
  const lines = [
    '📊 <b>[التقرير اليومي — SignalForge]</b>',
    '',
    '<b>الموقف الحالي لكل أصل:</b>',
  ];
  // آخر إشارة محفوظة لكل أصل = موقفه الحالي (توصية صريحة).
  for (const asset of SUPPORTED_ASSETS) {
    const last = all.find((s) => s.asset === asset);
    if (!last) {
      lines.push(`• ${ASSET_LABELS_AR[asset]}: — لا توجد إشارات بعد`);
      continue;
    }
    const v = verdictOf(last);
    const gate = v === 'GATED' ? ` (${last.regimeGateStatus.replace(/_/g, ' ')})` : '';
    lines.push(`• ${ASSET_LABELS_AR[asset]}: ${verdictLabel(v)}${gate} @ ${last.entryPrice ? `$${last.entryPrice.toLocaleString('en-US')}` : '—'}`);
  }
  const actionableToday = all.filter((s) => !s.isGateBlocked && s.spotAction !== 'SPOT_HOLD').length;
  lines.push('', `<b>إشارات قابلة للتنفيذ في السجل:</b> ${actionableToday}`);
  if (summary.resolved > 0) {
    lines.push(
      `<b>الإجمالي المُتتبع:</b> ${summary.resolved} محسومة — نجاح ${summary.winRatePercent ?? 0}% (TP1 قبل الوقف: ${summary.tp1First}، وقف أولاً: ${summary.slFirst})`,
    );
  } else {
    lines.push('<b>الإجمالي المُتتبع:</b> لسه مفيش إشارات محسومة — العدّاد بيجمع');
  }
  if (summary.avgMfePercent !== null) {
    lines.push(`MFE متوسط ${summary.avgMfePercent}% | MAE متوسط ${summary.avgMaePercent}%`);
  }
  const topTags = summary.perTag.slice(0, 3);
  if (topTags.length) {
    lines.push('', '<b>أقوى العوامل:</b>');
    for (const t of topTags) {
      lines.push(`• ${t.tag}: ${t.winRatePercent ?? '—'}% نجاح (${t.total} محسومة)`);
    }
  }
  lines.push('', '<i>أداة بحثية — ليست نصيحة استثمارية.</i>');
  return lines.join('\n');
}

async function sendDailyDigestIfDue(): Promise<void> {
  const config = loadConfig();
  const tg = telegramRuntimeConfig();
  if (!config.digestEnabled || !tg.enabled) return;
  const nowMs = Date.now();
  const lastUtcDay = utcDayStart(lastDigestAt);
  const nowUtcDay = utcDayStart(nowMs);
  const isNewDay = nowUtcDay > lastUtcDay;
  if (!isNewDay) return;
  const result = await sendTelegramMessage(tg.token, tg.chatId, buildDailyDigestHtml());
  if (result.ok) {
    lastDigestAt = nowMs;
    saveConfig({ lastDigestAt: nowMs });
    appendLog('INFO', 'Daily digest sent');
  }
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (backgroundTimer) clearTimeout(backgroundTimer);
  stopKeepaliveRunner();
  stopTelegramPolling();
  await closeCcxtExchangePool();
  appendLog('INFO', `Server stopped (${signal})`);
  await closeDurablePersistence();
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
// Node >= 15 turns an unhandled rejection into a process crash. A 24/7 paper
// engine must not die from one stray promise; log it loudly instead.
process.on('unhandledRejection', (reason) => {
  appendLog('ERROR', `Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

// Keep unknown API requests from falling through to Vite's SPA middleware in development.
app.use('/api', (_req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

// ═══════════════════ الواجهة ═══════════════════

async function main(): Promise<void> {
  const durable = await initializeDurablePersistence();
  if (durable) {
    // Reload after migration so the running process uses the remote paper state,
    // not the JSON snapshot that existed before the database was initialized.
    paperAccount = loadPaperAccount();
    appendLog('INFO', 'Durable PostgreSQL storage enabled');
  }
  const persistedConfig = loadConfig();
  const persistence = getPersistenceHealth();
  const persistenceBlocksPaper = persistence.databaseConfigured && persistence.status === 'degraded';
  if (persistenceBlocksPaper) {
    appendLog('ERROR', `Durable PostgreSQL storage unavailable at boot; Paper engine is paused (${persistence.lastError || 'unknown error'})`);
  }
  paperManualPaused = persistedConfig.paperEnginePaused;
  lastDigestAt = Number(persistedConfig.lastDigestAt) || 0;

  if (IS_DEV) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, () => {
    console.log(`╔════════════════════════════════════════════╗`);
    console.log(`║  SignalForge — منصة الإشارات الكمية          ║`);
    console.log(`║  ${ENGINE_SIGNATURE}`);
    console.log(`║  يعمل الآن على: http://localhost:${PORT}`);
    console.log(`╚════════════════════════════════════════════╝`);
    appendLog('INFO', `Server started (port ${PORT}, ${IS_DEV ? 'dev' : 'production'})`);
    bootstrapLiquidityCache();
    scheduleNextScan(30_000);
    startKeepaliveRunner(PORT);
    startTelegramPolling(telegramRuntimeConfig, {
      start: buildTelegramHelpMessage,
      help: buildTelegramHelpMessage,
      status: () => buildPaperStatusMessage(true),
      balance: () => buildPaperStatusMessage(false),
      signals: buildTelegramSignalsMessage,
      positions: buildTelegramPositionsMessage,
      trades: buildTelegramPositionsMessage,
      history: buildTelegramHistoryMessage,
      ping: buildTelegramPingMessage,
      health: buildTelegramPingMessage,
      pause: () => {
        paperManualPaused = true;
        saveConfig({ paperEnginePaused: true });
        appendLog('WARN', 'Paper engine paused from Telegram');
        return '⏸️ <b>Paper engine paused</b>\nتم إيقاف محرك التداول الورقي مؤقتًا. / Paper execution is paused.';
      },
      resume: () => {
        // Clearing the manual flag is the user's intent even while degraded:
        // the engine then resumes by itself when storage recovers.
        paperManualPaused = false;
        saveConfig({ paperEnginePaused: false });
        if (isPersistenceDegraded()) {
          return '⚠️ <b>Paper engine remains paused</b>\nالتخزين الدائم غير متاح حالياً؛ لن يتم استئناف Paper قبل عودة PostgreSQL. / Durable persistence is degraded; Paper execution cannot resume yet.';
        }
        appendLog('INFO', 'Paper engine resumed from Telegram');
        return '▶️ <b>Paper engine resumed</b>\nتم استئناف محرك التداول الورقي. / Paper execution is active again.';
      },
      panic: handlePaperPanic,
    });
    // التقرير اليومي: فحص كل ساعة، يُرسل مرة واحدة يومياً عند أول فحص بعد منتصف الليل
    setInterval(() => {
      void sendDailyDigestIfDue().catch(() => {});
    }, 60 * 60 * 1000);
    // أول فحص بعد 5 دقائق من الإقلاع
    setTimeout(() => {
      void sendDailyDigestIfDue().catch(() => {});
    }, 5 * 60 * 1000);
  });
}

void main();
