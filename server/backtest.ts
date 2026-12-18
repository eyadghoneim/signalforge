// محرك الباك تست: نفس محرك الإشارات الحي بالحرف — على شموع تاريخية حقيقية
import type { Candle, SupportedAsset, BacktestTrade, BacktestResult, MonthlyStat, RobustnessCell, SmcSnapshot, WalkForwardCell, WalkForwardResult } from '../shared/types';
import { DEFAULT_PROTECTION } from './protection';
import {
  computeHtfSnapshot,
  computeSmcStructure,
  computeDailyTrend,
  resample,
  ema,
  rsi,
  macd,
  atr as atrSeries,
  adx,
  bollinger,
  relativeVolume,
  type IndicatorSnapshot,
} from '../shared/indicators';
import { computeRiskTargets, STRATEGY_RISK_MULTIPLIERS, TRAILING } from '../shared/strategyConstants';
import { computePerformanceStats } from './performance';
import { runMonteCarlo } from './monteCarlo';
import { buildSignal } from './signalEngine';

export interface BacktestOptions {
  riskPercent: number; // مخاطرة لكل صفقة % من الرصيد
  feePercent: number; // عمولة كل جانب
  cooldownCandles: number; // فترة تهدئة بعد الخروج (شموع 1h)
  initialEquity: number;
  entryMinScore: number; // فلتر إضافي للدرجة (0 = افتراضي المحرك)
  adxFloor: number;
  slippagePercent: number; // فلتر إضافي لقوة الاتجاه (0 = بلا فلتر)
}

export const DEFAULT_BACKTEST_OPTIONS: BacktestOptions = {
  riskPercent: 1,
  feePercent: 0.1,
  cooldownCandles: 48, // تهدئة يومين بعد الخروج: الدخول المتكرر في نفس الحركة كان أكبر مصدر خسارة في باك تست سنتين
  initialEquity: 10000,
  entryMinScore: 0,
  adxFloor: 0,
  slippagePercent: 0.05,
};

interface OpenPosition {
  entry: number;
  entryTime: number;
  qty: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number;
  remainingRatio: number; // 1 → 0.5 → 0.2 → 0
  tp1Taken: boolean;
  tp2Taken: boolean;
  realizedPnl: number;
  entryFeeTotal: number;
  score: number;
  trailAtr: number;
  trailPeak: number;
}

/** ينفذ الباك تست على شموع 1h (يفترض ≥ 1200 شمعة تشمل فترة إحماء المؤشرات) */
const MAX_HOLD_HOURS = DEFAULT_PROTECTION.paperMaxHoldHours;

export function runBacktest(
  asset: SupportedAsset,
  candles1h: Candle[],
  opts: BacktestOptions = DEFAULT_BACKTEST_OPTIONS,
): BacktestResult {
  if (candles1h.length < 1200) {
    throw new Error(`بيانات غير كافية للباك تست (${candles1h.length} شمعة — المطلوب 1200+)`);
  }

  // ─── حساب المؤشرات مرة واحدة على السلسلة الكاملة (كل القيم causal — لا تسريب مستقبلي) ───
  const closes = candles1h.map((c) => c.close);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  const r14 = rsi(closes, 14);
  const m = macd(closes);
  const a14 = atrSeries(candles1h, 14);
  const dmi = adx(candles1h, 14);
  const bb = bollinger(closes, 20, 2);
  const rv = relativeVolume(candles1h, 20);

  // ─── فريم 4h من نفس البيانات ───
  const htf = resample(candles1h, 14400);

  // آخر شمعة 1h داخل كل دلو 4h — نستخدم فقط الدلوس المكتملة (بلا تسريب)
  const htfLast1hIndex: number[] = [];
  {
    let hIdx = -1;
    let currentBucket = -1;
    for (let i = 0; i < candles1h.length; i++) {
      const bucket = Math.floor(candles1h[i].time / 14400) * 14400;
      if (bucket !== currentBucket) {
        hIdx++;
        currentBucket = bucket;
      }
      htfLast1hIndex[hIdx] = i;
    }
  }

  // ─── الفريم اليومي من نفس البيانات + خريطة دلوس مكتملة ───
  const daily = resample(candles1h, 86400);
  const dailyLast1hIndex: number[] = [];
  {
    let dIdx = -1;
    let currentBucket = -1;
    for (let i = 0; i < candles1h.length; i++) {
      const bucket = Math.floor(candles1h[i].time / 86400) * 86400;
      if (bucket !== currentBucket) {
        dIdx++;
        currentBucket = bucket;
      }
      dailyLast1hIndex[dIdx] = i;
    }
  }

  function snapshotAt(i: number): IndicatorSnapshot | null {
    const close = closes[i];
    const atr14 = a14[i];
    const ema21 = e21[i];
    const ema50 = e50[i];
    const adx14 = dmi.adx[i];
    const bbU = bb.upper[i];
    const bbL = bb.lower[i];
    if ([close, atr14, ema21, ema50, adx14, bbU, bbL].some((v) => Number.isNaN(v))) return null;
    const distancePct = Math.abs(close - ema50) / close;
    let emaTrend: IndicatorSnapshot['emaTrend'] = 'NEUTRAL';
    if (close > ema21 && ema21 > ema50) emaTrend = distancePct > 0.03 ? 'STRONG_BULLISH' : 'BULLISH';
    else if (close < ema21 && ema21 < ema50) emaTrend = distancePct > 0.03 ? 'STRONG_BEARISH' : 'BEARISH';
    const bbRange = bbU - bbL;
    return {
      index: i,
      close,
      volume: candles1h[i].volume,
      ema21,
      ema50,
      rsi14: r14[i],
      macdHist: m.hist[i],
      macdHistPrev: m.hist[i - 1],
      atr14,
      atrPercent: (atr14 / close) * 100,
      adx14,
      plusDI: dmi.plusDI[i],
      minusDI: dmi.minusDI[i],
      bbPercentB: bbRange > 0 ? (close - bbL) / bbRange : 0.5,
      rvol: Number.isNaN(rv[i]) ? 1 : rv[i],
      emaTrend,
    };
  }

  // ─── حلقة المحاكاة ───
  const WARMUP = 1000;
  // Round-trip cost model: entry fee + exit fee + slippage, charged at entry.
  const feeRate = (opts.feePercent * 2 + opts.slippagePercent) / 100;
  let equity = opts.initialEquity;
  let position: OpenPosition | null = null;
  // إشارة تولّدت عند إغلاق شمعة وتنتظر التنفيذ على افتتاح الشمعة التالية
  let pendingEntry: { score: number; atr14: number } | null = null;
  let cooldownUntil = -1;
  let hPtr = -1; // monotonic pointer into htfLast1hIndex
  let dPtr = -1; // monotonic pointer into dailyLast1hIndex
  const trades: BacktestTrade[] = [];
  const equityCurve: { time: number; equity: number; buyHold: number }[] = [];
  const firstPrice = candles1h[WARMUP].close;

  // Pre-index candle times for O(1) lookups during exit recording
  const candleIndexByTime = new Map<number, number>();
  for (let c = 0; c < candles1h.length; c++) {
    candleIndexByTime.set(candles1h[c].time, c);
  }

  for (let i = WARMUP; i < candles1h.length; i++) {
    const candle = candles1h[i];

    // Advance the completed-bucket pointers monotonically (O(n) total instead of
    // a per-candle rescan). htfLast1hIndex/dailyLast1hIndex are strictly increasing,
    // so the "last bucket completed before i" is a prefix — identical semantics
    // to the previous linear scan, without the O(n·m) cost.
    while (hPtr + 1 < htfLast1hIndex.length && htfLast1hIndex[hPtr + 1] < i) hPtr++;
    while (dPtr + 1 < dailyLast1hIndex.length && dailyLast1hIndex[dPtr + 1] < i) dPtr++;

    // ─── 0) تنفيذ إشارة الشمعة السابقة على افتتاح هذه الشمعة ───
    // الإشارة تُعرف فقط عند إغلاق شمعتها، فلا يصح التنفيذ على نفس الإغلاق؛
    // أول سعر قابل للتنفيذ هو افتتاح الشمعة التالية. الأهداف والوقف والحجم
    // تُحسب من سعر التنفيذ الفعلي وبـ ATR وقت الإشارة، ثم تُدار الصفقة على
    // نطاق هذه الشمعة كاملاً في الخطوة التالية (الدخول كان عند افتتاحها).
    if (pendingEntry && !position) {
      const entryPrice = candle.open;
      const targets = computeRiskTargets(entryPrice, pendingEntry.atr14);
      const riskAmount = equity * (opts.riskPercent / 100);
      const perUnitRisk = Math.max(entryPrice - targets.stopLoss, entryPrice * 0.001);
      let qty = riskAmount / perUnitRisk;
      const notional = qty * entryPrice;
      if (notional > equity * 0.95) qty = (equity * 0.95) / entryPrice;
      const entryFeeTotal = qty * entryPrice * feeRate;
      position = {
        entry: entryPrice,
        entryTime: candle.time,
        qty,
        stop: targets.stopLoss,
        tp1: targets.target1,
        tp2: targets.target2,
        tp3: targets.target3,
        remainingRatio: 1,
        tp1Taken: false,
        tp2Taken: false,
        realizedPnl: 0,
        entryFeeTotal,
        score: pendingEntry.score,
        trailAtr: pendingEntry.atr14,
        trailPeak: entryPrice,
      };
      pendingEntry = null;
    }

    // ─── 1) إدارة مركز مفتوح (افتُتح عند افتتاح هذه الشمعة أو قبلها) ───
    if (position) {
      const stopAtCandleStart = position.stop;
      // الوقف أولاً (متحفظ) — مع معالجة فجوة الفتح + انزلاق تنفيذي واقعي
      if (candle.low <= position.stop) {
        // انزلاق وقف السوق: أمر Stop-Market في الواقع يتنفذ أسوأ من سعر الوقف
        // وقت الفجوات والضغط. نحاكي ده بـ نسبة صغيرة من ATR بدل تنفيذ مثالي.
        const stopSlippage = position.trailAtr * STRATEGY_RISK_MULTIPLIERS.STOP_SLIPPAGE_ATR;
        const gapOpen = Math.min(candle.open, position.stop); // فجوة: تنفيذ على الفتح
        const exit = Math.min(gapOpen, position.stop - stopSlippage);
        const qtyPart = position.qty * position.remainingRatio;
        const pnl = (exit - position.entry) * qtyPart - position.entryFeeTotal * position.remainingRatio;
        position.realizedPnl += pnl;
        const reason: BacktestTrade['exitReason'] = position.tp2Taken ? 'TP2_SL' : position.tp1Taken ? 'TP1_SL' : 'SL';
        const pos = position;
        position = null;
        recordAndClose(pos, exit, reason, candle.time);
      } else {
        // سلّم الأهداف
        if (!position.tp1Taken && candle.high >= position.tp1) {
          const qtyPart = position.qty * 0.5;
          position.realizedPnl += (position.tp1 - position.entry) * qtyPart - position.entryFeeTotal * 0.5;
          position.remainingRatio -= 0.5;
          position.tp1Taken = true;
          position.stop = position.entry; // وقف تعادل بعد TP1
          // Same-candle ambiguity: OHLC does not say whether the high that hit TP1 came before this
          // candle's low. Worst case: high first, then a fall through the new break-even stop, so the rest
          // is stopped out on this same candle. No opening gap is priced in; the fill is the stop minus
          // stop slippage. (A stop set before the candle still fills at min(open, stop - slippage).)
          if (candle.low <= position.stop) {
            const stopSlippage = position.trailAtr * STRATEGY_RISK_MULTIPLIERS.STOP_SLIPPAGE_ATR;
            const exit = position.stop - stopSlippage;
            const qtyRest = position.qty * position.remainingRatio;
            position.realizedPnl += (exit - position.entry) * qtyRest - position.entryFeeTotal * position.remainingRatio;
            const pos = position;
            position = null;
            recordAndClose(pos, exit, 'TP1_SL', candle.time);
          }
        }
        if (position && position.tp1Taken && !position.tp2Taken && candle.high >= position.tp2) {
          const qtyPart = position.qty * 0.3;
          position.realizedPnl += (position.tp2 - position.entry) * qtyPart - position.entryFeeTotal * 0.3;
          position.remainingRatio -= 0.3;
          position.tp2Taken = true;
        }
        if (position && position.tp2Taken && candle.high >= position.tp3) {
          const qtyPart = position.qty * position.remainingRatio;
          position.realizedPnl += (position.tp3 - position.entry) * qtyPart - position.entryFeeTotal * position.remainingRatio;
          position.remainingRatio = 0;
        }
        if (position && position.remainingRatio <= 0) {
          const pos = position;
          const avgExit = computeAvgExit(pos);
          position = null;
          recordAndClose(pos, avgExit, 'TP3', candle.time);
        }
      }
      // freqtrade-style active trailing stop: wait for 1×ATR profit, then
      // follow the peak with 2×ATR margin, tightening to 1×ATR above 2×ATR profit (matching markToMarket).
      // Note: stop = entry exactly after TP1 in backtest vs entry*(1+2*feeRate) in paper (~0.15% fee model difference).
      if (position) {
        position.trailPeak = Math.max(position.trailPeak, candle.high);
        if (trailingActivated(position.entry, position.trailPeak, position.trailAtr) || position.tp1Taken) {
          const offset = (position.tp2Taken || (position.trailAtr > 0 && (position.trailPeak - position.entry) / position.trailAtr >= TRAILING.TIGHT_AFTER_ATR))
            ? TRAILING.TIGHT_OFFSET_ATR
            : TRAILING.OFFSET_ATR;
          const trail = position.trailPeak - position.trailAtr * offset;
          if (trail > position.stop) position.stop = trail;
        }
        // Same-candle ambiguity for the trail: if this candle's high raised the trailing stop and
        // this candle's low already reaches it, assume the high came first and we were stopped out.
        // Fill model as for TP1: worst-case path (high first, then a fall through the raised stop), so no
        // opening gap is priced in; fill at the stop minus stop slippage.
        if (position.stop > stopAtCandleStart && candle.low <= position.stop) {
          const stopSlippage = position.trailAtr * STRATEGY_RISK_MULTIPLIERS.STOP_SLIPPAGE_ATR;
          const exit = position.stop - stopSlippage;
          const qtyRest = position.qty * position.remainingRatio;
          position.realizedPnl += (exit - position.entry) * qtyRest - position.entryFeeTotal * position.remainingRatio;
          const reason: BacktestTrade['exitReason'] = position.tp2Taken ? 'TP2_SL' : position.tp1Taken ? 'TP1_SL' : 'SL';
          const pos = position;
          position = null;
          recordAndClose(pos, exit, reason, candle.time);
        }
      }
    }

    // انتهاء مدة الاحتفاظ القصوى (نفس حد المحفظة الورقية الحية): خروج بسعر إغلاق الشمعة
    if (position && candle.time - position.entryTime >= MAX_HOLD_HOURS * 3600) {
      const pos = position;
      const qtyRest = pos.qty * pos.remainingRatio;
      pos.realizedPnl += (candle.close - pos.entry) * qtyRest - pos.entryFeeTotal * pos.remainingRatio;
      position = null;
      recordAndClose(pos, candle.close, 'MAX_HOLD', candle.time);
    }

    // ─── 2) إشارة جديدة (عند عدم وجود مركز) ───
    if (!position && i >= cooldownUntil) {
      const snap = snapshotAt(i);
      if (snap) {
        // آخر دلو 4h مكتمل قبل هذه الشمعة (مؤشر تزايدي)
        const hIdx = hPtr;
        const htfSnap = hIdx >= 200 ? computeHtfSnapshot(htf, hIdx) : null;
        // آخر دلو يومي مكتمل (مؤشر تزايدي)
        const dIdx = dPtr;
        const dailySnap = dIdx >= 70 ? computeDailyTrend(daily, dIdx) : null;
        // بنية SMC على نافذة 160 شمعة حتى i
        const smcSnap: SmcSnapshot | null = computeSmcStructure(candles1h, i, snap.atr14);
        const sig = buildSignal({
          asset,
          snapshot: snap,
          htf: htfSnap,
          fundingPct8h: null, // قيد تاريخي معلن: التمويل التاريخي غير متوفر مجاناً
          change24h: 0,
          dataSource: 'LIVE',
          gates: { htf: true, chop: true, rvol: true, funding: true },
          smc: smcSnap,
          daily: dailySnap,
          // طبقة السيولة معطلة داخل الباك تست — بياناتها التاريخية غير متاحة مجاناً (قيد معلن)
          candles: candles1h.slice(Math.max(0, i - 5), i + 1), // لا تسرّب: الأنماط تقرأ حتى اللحظة i فقط (آخر 3-5 شموع كافية تماماً للأنماط وتمنع تجميد المعالج)
        });

        const entryAllowed =
          sig.spotAction === 'SPOT_BUY' &&
          (opts.entryMinScore <= 0 || sig.convictionScore >= opts.entryMinScore) &&
          (opts.adxFloor <= 0 || snap.adx14 >= opts.adxFloor);

        if (entryAllowed) {
          // لا تنفيذ على إغلاق شمعة الإشارة: تُحفظ الإشارة وتُنفذ على افتتاح
          // الشمعة التالية (الخطوة 0). إشارة آخر شمعة لا تُنفذ لعدم وجود تالية.
          pendingEntry = { score: sig.convictionScore, atr14: snap.atr14 };
        }
      }
    }
  }

  function computeAvgExit(pos: OpenPosition): number {
    // متوسط سعر خروج تقديري لصفقة اكتملت بسلم الأهداف
    return (pos.tp1 * 0.5 + pos.tp2 * 0.3 + pos.tp3 * 0.2);
  }

  function recordAndClose(
    pos: OpenPosition,
    exitAvgPrice: number,
    reason: BacktestTrade['exitReason'],
    time: number,
  ): void {
    trades.push({
      entryTime: pos.entryTime,
      exitTime: time,
      entry: pos.entry,
      exitAvgPrice: Number(exitAvgPrice.toFixed(2)),
      qty: Number(pos.qty.toFixed(6)),
      pnlUsd: Number((pos.realizedPnl).toFixed(2)),
      exitReason: reason,
      signalScore: pos.score,
    });
    equity += pos.realizedPnl;
    const idx = candleIndexByTime.get(time) ?? -1;
    const bh = idx >= 0 ? opts.initialEquity * (candles1h[idx].close / firstPrice) : opts.initialEquity;
    equityCurve.push({ time, equity: Number(equity.toFixed(2)), buyHold: Number(bh.toFixed(2)) });
    const exitIdx = idx >= 0 ? idx : (candles1h.length - 1);
    cooldownUntil = exitIdx + opts.cooldownCandles;
  }

  // ─── صفقة مفتوحة في النهاية → تُقفل على آخر إغلاق ───
  if (position && position.remainingRatio > 0) {
    const lastCandle = candles1h[candles1h.length - 1];
    const qtyPart = position.qty * position.remainingRatio;
    position.realizedPnl += (lastCandle.close - position.entry) * qtyPart - position.entryFeeTotal * position.remainingRatio;
    const pos = position;
    position = null;
    recordAndClose(pos, lastCandle.close, 'END', lastCandle.time);
  }

  // ─── الإحصائيات ───
  const wins = trades.filter((t) => t.pnlUsd > 0).length;
  const grossWin = trades.filter((t) => t.pnlUsd > 0).reduce((a, t) => a + t.pnlUsd, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnlUsd <= 0).reduce((a, t) => a + t.pnlUsd, 0));
  const profitFactor = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? null : 0;

  let peak = opts.initialEquity;
  let maxDD = 0;
  for (const p of equityCurve) {
    peak = Math.max(peak, p.equity);
    maxDD = Math.max(maxDD, ((peak - p.equity) / peak) * 100);
  }

  const lastCandle = candles1h[candles1h.length - 1];
  const buyHoldFinal = Number((opts.initialEquity * (lastCandle.close / firstPrice)).toFixed(2));
  const finalEquity = Number(equity.toFixed(2));
  const outperform = finalEquity >= buyHoldFinal;

  if (equityCurve.length === 0 || equityCurve[equityCurve.length - 1].time !== lastCandle.time) {
    equityCurve.push({
      time: lastCandle.time,
      equity: finalEquity,
      buyHold: buyHoldFinal,
    });
  }

  // ─── الإحصائيات الشهرية — هل الأداء ثابت ولا شهر حظ؟ ───
  const monthlyMap = new Map<string, MonthlyStat>();
  for (const t of trades) {
    const d = new Date(t.exitTime * 1000);
    const monthKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const cur = monthlyMap.get(monthKey) || { monthKey, trades: 0, wins: 0, winRatePercent: 0, pnlUsd: 0 };
    cur.trades++;
    if (t.pnlUsd > 0) cur.wins++;
    cur.pnlUsd = Number((cur.pnlUsd + t.pnlUsd).toFixed(2));
    monthlyMap.set(monthKey, cur);
  }
  const monthlyStats: MonthlyStat[] = [...monthlyMap.values()]
    .map((m) => ({ ...m, winRatePercent: m.trades ? Number(((m.wins / m.trades) * 100).toFixed(1)) : 0 }))
    .sort((a, b) => a.monthKey.localeCompare(b.monthKey));

  return {
    asset,
    period: { from: candles1h[WARMUP].time, to: lastCandle.time, candles: candles1h.length },
    startEquity: opts.initialEquity,
    finalEquity,
    buyHoldFinal,
    totalTrades: trades.length,
    wins,
    winRatePercent: trades.length ? Number(((wins / trades.length) * 100).toFixed(1)) : 0,
    profitFactor,
    maxDrawdownPercent: Number(maxDD.toFixed(1)),
    performance: computePerformanceStats(
      trades,
      equityCurve,
      opts.initialEquity,
      opts.riskPercent,
      candles1h[WARMUP].time,
      lastCandle.time,
    ),
    monteCarlo: runMonteCarlo(trades, opts.initialEquity),
    trades: trades.slice(-50).reverse(),
    equityCurve,
    verdictAr: outperform
      ? '✅ تفوقت الاستراتيجية على الشراء والاحتفاظ في هذه الفترة — لكن النتائج التاريخية لا تضمن المستقبل'
      : '⚠️ الاستراتيجية أدّت أقل من الشراء والاحتفاظ بعد العمولات في هذه الفترة — هذه أداة بحثية وليست نصيحة استثمارية',
    limitsAr: [
      'بوابة التمويل معطلة داخل الباك تست (التمويل التاريخي غير متاح مجاناً)',
      'طبقة السيولة (DefiLlama) معطلة داخل الباك تست — بياناتها التاريخية غير متاحة مجاناً',
      'زخم 24h صفر داخل الباك تست، وعوامل OI والخوف والطمع والحيتان وبوابة ماكرو البيتكوين وجدار دفتر الأوامر كلها مطفية — الباك تست نسخة مختصرة من اللايف، فمقارنة أرقام اللايف بالباك تست حرفياً غير دقيقة',
      'الدخول يُنفذ على افتتاح الشمعة التالية لشمعة الإشارة (لا على إغلاق شمعة الإشارة نفسها)، والوقف والأهداف محسوبان من سعر التنفيذ الفعلي وبـ ATR وقت الإشارة',
      'الوقف يُنفذ بأسلوب متحفظ: لو الوقف والهدف في نفس الشمعة يُحسب الوقف أولاً',
      'العمولة 0.1% لكل جانب، مع انزلاق تفيذي 15% من ATR عند ضرب الوقف (محاكاة لواقع أوامر Stop-Market)',
      'أقصى تراجع مقاس عند إغلاق الصفقات فقط — انخفاض الأوفري بين الصفقات غير مرصود فيه',
    ],
    monthlyStats,
  };
}

/** شبكة المتانة: 3 مستويات درجة × 3 أرضيات ADX = 9 سيناريوهات — عشان نعرف هل النتائج حساسة للتضبيط أم لا */
export function runRobustness(
  asset: SupportedAsset,
  candles1h: Candle[],
  opts: BacktestOptions = DEFAULT_BACKTEST_OPTIONS,
): { base: BacktestResult; grid: RobustnessCell[] } {
  const base = runBacktest(asset, candles1h, opts);
  const entryLevels = [70, 75, 80];
  const adxFloors = [12, 18, 24];
  const grid: RobustnessCell[] = [];
  for (const entryMinScore of entryLevels) {
    for (const adxFloor of adxFloors) {
      const r = runBacktest(asset, candles1h, { ...opts, entryMinScore, adxFloor });
      grid.push({
        entryMinScore,
        adxFloor,
        totalTrades: r.totalTrades,
        winRatePercent: r.winRatePercent,
        profitFactor: r.profitFactor,
        finalEquity: r.finalEquity,
        maxDrawdownPercent: r.maxDrawdownPercent,
      });
    }
  }
  return { base, grid };
}

/**
 * Pure trailing-stop rule with freqtrade-style activation offset:
 * the stop does not ratchet until the running peak clears `entry + activationAtr * ATR`,
 * then it follows the peak with `offsetAtr * ATR` margin, tightening to `tightOffsetAtr`
 * once the peak profit reaches `tightAfterAtr * ATR`.
 * The stop may only ratchet up, never down.
 */
export function computeTrailingStop(
  currentStop: number,
  trailPeak: number,
  candleHigh: number,
  trailAtr: number,
  atrMultiplier = 2,
  entry?: number,
): number {
  const peak = Math.max(trailPeak, candleHigh);
  const offset = entry !== undefined ? resolveTrailingOffset(entry, peak, trailAtr, atrMultiplier) : atrMultiplier;
  const candidate = peak - offset * trailAtr;
  return Math.max(currentStop, candidate);
}

/** يختار هامش الرحل: مضيق فوق العتبة العليا، وإلا الافتراضي. */
export function resolveTrailingOffset(
  entry: number,
  peak: number,
  trailAtr: number,
  defaultMultiplier = 2,
): number {
  const profitAtr = trailAtr > 0 ? (peak - entry) / trailAtr : 0;
  if (profitAtr >= TRAILING.TIGHT_AFTER_ATR) return TRAILING.TIGHT_OFFSET_ATR;
  if (profitAtr >= TRAILING.ACTIVATE_AFTER_ATR) return TRAILING.OFFSET_ATR;
  // دون العتبة: لم يفعل الرحل — نحافظ على الوقف الحالي (الهامش عديم الأثر عملياً)
  return defaultMultiplier;
}

/** هل فعّل الرحل عند هذه القمة؟ (نفس عتبة التفعيل الرسمية) */
export function trailingActivated(entry: number, peak: number, trailAtr: number): boolean {
  return trailAtr > 0 && peak - entry >= TRAILING.ACTIVATE_AFTER_ATR * trailAtr;
}

/**
 * Walk-forward optimizer: grid-search entry/ADX thresholds on the first half
 * (in-sample) and rank by IN-SAMPLE score with a drawdown penalty. The second half
 * is reported as out-of-sample validation only; it is not used for ranking.
 * The validation slice reuses the last 1000 candles of the in-sample half as
 * indicator warm-up only; trading starts exactly at the split index.
 */
export function runWalkForward(
  asset: SupportedAsset,
  candles1h: Candle[],
  opts: BacktestOptions = DEFAULT_BACKTEST_OPTIONS,
): WalkForwardResult {
  if (candles1h.length < 2400) {
    throw new Error(`Walk-forward needs >= 2400 candles (got ${candles1h.length})`);
  }
  const splitIdx = Math.floor(candles1h.length / 2);
  const firstHalf = candles1h.slice(0, splitIdx);
  const secondHalf = candles1h.slice(Math.max(0, splitIdx - 1000));
  const entryLevels = [0, 70, 75, 80];
  const adxFloors = [0, 12, 18, 24];
  const results: WalkForwardCell[] = [];
  for (const entryMinScore of entryLevels) {
    for (const adxFloor of adxFloors) {
      const o = runBacktest(asset, firstHalf, { ...opts, entryMinScore, adxFloor });
      const v = runBacktest(asset, secondHalf, { ...opts, entryMinScore, adxFloor });
      // Rank ONLY by in-sample performance; validation half is the honest out-of-sample verdict.
      // PF للخلية اللي كسبت بلا خسائر يُقصّ عند 5 — غير كده خلية محظوظة بصفقتين
      // تتفوق دايمًا على إعداد حقيقي بصفقات كتير (PF=99 القديم كان يسيطر على الترتيب دايمًا).
      const opf = Math.min(5, o.profitFactor ?? (o.finalEquity > opts.initialEquity ? 5 : 0));
      results.push({
        entryMinScore,
        adxFloor,
        cooldownCandles: opts.cooldownCandles,
        optimizeTrades: o.totalTrades,
        optimizeProfitFactor: o.profitFactor,
        optimizeWinRatePercent: o.winRatePercent,
        optimizeMaxDrawdownPercent: o.maxDrawdownPercent,
        optimizeFinalEquity: o.finalEquity,
        validateTrades: v.totalTrades,
        validateProfitFactor: v.profitFactor,
        validateWinRatePercent: v.winRatePercent,
        validateMaxDrawdownPercent: v.maxDrawdownPercent,
        validateFinalEquity: v.finalEquity,
        score: Math.round((opf * 100 - o.maxDrawdownPercent) * 10) / 10 + Math.min(9, o.totalTrades) / 10,
      });
    }
  }
  // Tie-break: equal in-sample scores prefer more evidence (in-sample trades).
  results.sort((a, b) => b.score - a.score || b.optimizeTrades - a.optimizeTrades);
  return { splitIndex: splitIdx, results, best: results.length > 0 ? results[0] : null };
}