// محرك الإشارات الحتمي — نفس الدوال للسيرفر والباك تست (صفر انحراف بين الحي والمحاكى)
import type {
  Signal,
  SignalReason,
  SupportedAsset,
  RegimeGateStatus,
  SmcSnapshot,
  FngPoint,
  LiquidityRegime,
  DailyTrend,
  OrderBookDepth,
  MacroCalendarResponse,
} from '../shared/types';
import {
  ENGINE_SIGNATURE,
  STRATEGY_THRESHOLDS,
  deriveSignalTypeAndAction,
  computeRiskTargets,
  tickSizeForPrice,
  fnv1a64Hex,
} from '../shared/strategyConstants';
import type { IndicatorSnapshot, HtfSnapshot } from '../shared/indicators';
import { computeMtfConfluence } from '../shared/indicators';
import { openInterestAdjustment } from './oiFactor';
import { biasForReasonsRegime } from './learning';
import { fngAdjustment } from './fng';
import { whaleAdjustmentInner } from './whaleAlert';
import { resolvePatternAdjustment } from './candlePatterns';

export { openInterestAdjustment };

export interface GateToggles {
  htf: boolean;
  chop: boolean;
  rvol: boolean;
  funding: boolean;
  btcMacro?: boolean;
  macro?: boolean;
}

export interface BuildSignalContext {
  asset: SupportedAsset;
  snapshot: IndicatorSnapshot;
  htf: HtfSnapshot | null;
  fundingPct8h: number | null;
  change24h: number;
  dataSource: 'LIVE' | 'STALE';
  gates: GateToggles;
  // ─── طبقات v2.0 & v3.1 ───
  smc?: SmcSnapshot | null;
  liquidity?: LiquidityRegime | null;
  daily?: DailyTrend | null;
  entryZone?: { low: number; high: number } | null;
  oiChange24h?: number | null;
  tagBias?: Record<string, number>;
  fng?: FngPoint | null;
  whale?: { netInflowUsd: number; txCount: number } | null;
  candles?: import('../shared/types').Candle[] | null;
  btcMacroTrend?: { isBearish: boolean; summaryAr: string } | null;
  orderBookDepth?: OrderBookDepth | null;
  macroCalendar?: MacroCalendarResponse | null;
}

// Log-scaled funding squeeze penalty (backlog item 5). Flat -12 replaced
// by a curve: 0 at or below the squeeze gate, minimum -2 just above it, -4 at
// 1.25x the gate, -12 at 2x, clipped at -18 for extremes. Deterministic and
// pure; backtests pass funding=null so they are unaffected.
export function fundingSqueezePenalty(fundingPct8h: number): number {
  const gate = STRATEGY_THRESHOLDS.FUNDING_SQUEEZE_PCT_8H;
  // NaN/−Infinity: no measurable squeeze; +Infinity is the extreme case → max penalty.
  if (!Number.isFinite(fundingPct8h)) return fundingPct8h > 0 ? 18 : 0;
  if (!(fundingPct8h > gate)) return 0;
  const ratio = fundingPct8h / gate;
  return Math.max(2, Math.min(18, Math.round(12 * Math.log2(ratio))));
}

export function buildSignal(ctx: BuildSignalContext): Signal {
  const { asset, snapshot: s, htf, fundingPct8h, change24h } = ctx;
  const reasons: SignalReason[] = [];
  let score = 50;
  let learningBiasValue = 0;

  const add = (tag: SignalReason['tag'], adjustment: number, textAr: string): void => {
    // A non-finite adjustment (corrupt external layer) must never reach the
    // score: NaN would poison it silently, +Infinity would clamp to a STRONG_BUY.
    if (!Number.isFinite(adjustment) || adjustment === 0) return;
    score += adjustment;
    reasons.push({ tag, adjustment, textAr });
  };

  // 1. الترند (EMA 21/50)
  const bullTrend = s.close > s.ema21 && s.ema21 > s.ema50;
  const bearTrend = s.close < s.ema21 && s.ema21 < s.ema50;
  if (bullTrend) {
    add('TREND', s.emaTrend === 'STRONG_BULLISH' ? 14 : 10, 'الترند صاعد (السعر فوق EMA21 وEMA50)');
  } else if (bearTrend) {
    add('TREND', s.emaTrend === 'STRONG_BEARISH' ? -16 : -12, 'الترند هابط (السعر تحت EMA21 وEMA50)');
  }

  // 2. MACD
  if (s.macdHist > 0) {
    add('MACD', s.macdHist > s.macdHistPrev ? 8 : 3, s.macdHist > s.macdHistPrev ? 'زخم MACD موجب ومتسارع' : 'زخم MACD موجب لكن يتباطأ');
  } else if (s.macdHist < 0) {
    add('MACD', s.macdHist < s.macdHistPrev ? -8 : -3, s.macdHist < s.macdHistPrev ? 'زخم MACD سالب ومتسارع نزولاً' : 'زخم MACD سالب لكنه يتحسن');
  }

  // 3. RSI
  if (s.rsi14 < 30) add('RSI', 8, `RSI في تشبع بيعي (${s.rsi14.toFixed(0)})`);
  else if (s.rsi14 <= 45) add('RSI', 3, `RSI منخفض (${s.rsi14.toFixed(0)})`);
  else if (s.rsi14 > 70) add('RSI', -8, `RSI في تشبع شرائي (${s.rsi14.toFixed(0)})`);
  else if (s.rsi14 >= 55) add('RSI', 3, `RSI يدعم الصعود (${s.rsi14.toFixed(0)})`);

  // 4. ADX — قوة الاتجاه
  if (s.adx14 >= 25 && s.plusDI > s.minusDI) add('ADX', 8, `اتجاه صاعد قوي (ADX ${s.adx14.toFixed(0)})`);
  else if (s.adx14 >= 25 && s.minusDI > s.plusDI) add('ADX', -8, `اتجاه هابط قوي (ADX ${s.adx14.toFixed(0)})`);
  else if (s.adx14 < STRATEGY_THRESHOLDS.CHOP_ADX_MAX) add('ADX', -4, `سوق بلا اتجاه (ADX ${s.adx14.toFixed(0)} < ${STRATEGY_THRESHOLDS.CHOP_ADX_MAX})`);

  // 5. الفوليوم النسبي
  if (s.rvol >= STRATEGY_THRESHOLDS.RVOL_BONUS_MIN) add('RVOL', 8, `فوليوم مرتفع مؤكد (${s.rvol.toFixed(1)}x المتوسط)`);
  else if (s.rvol <= 0.6) add('RVOL', -6, `فوليوم ضعيف (${s.rvol.toFixed(1)}x المتوسط)`);

  // 6. زخم 24 ساعة
  if (Number.isFinite(change24h) && change24h >= 2.5) add('MOMENTUM', 5, `زخم 24h موجب (+${change24h.toFixed(1)}%)`);
  else if (Number.isFinite(change24h) && change24h <= -2.5) add('MOMENTUM', -5, `زخم 24h سالب (${change24h.toFixed(1)}%)`);

  // 7. تمويل العقود (قيمة غير محدودة لا تُسجَّل هنا؛ بوابة الشراء أدناه تحجبها)
  if (fundingPct8h !== null && Number.isFinite(fundingPct8h)) {
    if (fundingPct8h > STRATEGY_THRESHOLDS.FUNDING_SQUEEZE_PCT_8H)
      add('FUNDING', -fundingSqueezePenalty(fundingPct8h), `تمويل مرتفع (${fundingPct8h.toFixed(3)}%/8h) — خطر تصفية المشترين`);
    else if (fundingPct8h <= 0) add('FUNDING', 2, 'تمويل صفر أو سالب — لا ضغط شراء مفرط');
  }

  // 8. بولنجر
  if (s.bbPercentB < 0.15) add('BOLLINGER', 5, 'السعر ملاصق للحد السفلي لبولنجر');
  else if (s.bbPercentB > 0.9) add('BOLLINGER', -5, 'السعر ملاصق للحد العلوي لبولنجر');

  // 9. بنية السوق (SMC) — كسر الهيكل ومناطق الطلب/العرض
  if (ctx.smc) {
    if (ctx.smc.structure === 'BULLISH_BOS')
      add('SMC', 8, `كسر هيكل صاعد (BOS) فوق القمة ${ctx.smc.lastSwingHigh?.toLocaleString('en-US')}`);
    else if (ctx.smc.structure === 'BEARISH_BOS')
      add('SMC', -8, `كسر هيكل هابط (BOS) تحت القاع ${ctx.smc.lastSwingLow?.toLocaleString('en-US')}`);
    if (ctx.smc.orderBlock?.kind === 'BULLISH' && ctx.smc.nearOrderBlock && ctx.smc.structure !== 'BEARISH_BOS')
      add('SMC', 4, 'السعر يرتد من منطقة طلب صاعدة (Bullish Order Block)');
    else if (ctx.smc.orderBlock?.kind === 'BEARISH' && ctx.smc.nearOrderBlock && ctx.smc.structure !== 'BULLISH_BOS')
      add('SMC', -4, 'السعر يصطدم بمنطقة عرض هابطة (Bearish Order Block)');
  }

  // 10. طبقة السيولة العالمية (DefiLlama) — ±8 كحد أقصى
  if (ctx.liquidity && ctx.liquidity.sourcesOk > 0) {
    add('LIQUIDITY', ctx.liquidity.totalAdjustment, ctx.liquidity.summaryAr);
  }

  // 11. تأكيد الفريم اليومي وتوافق الفريمات المتعددة (MTF Confluence)
  const mtf = computeMtfConfluence(s, htf, ctx.daily ?? null);
  if (mtf.alignment === 'STRONG_BULLISH') {
    add('MTF', 8, mtf.summaryAr);
  } else if (mtf.alignment === 'BULLISH') {
    add('MTF', 4, mtf.summaryAr);
  } else if (mtf.alignment === 'STRONG_BEARISH') {
    add('MTF', -8, mtf.summaryAr);
  } else if (mtf.alignment === 'BEARISH') {
    add('MTF', -4, mtf.summaryAr);
  } else if (ctx.daily) {
    if (htf && htf.bullish && ctx.daily.bullish) add('HTF', 4, 'تأكيد مزدوج: فريم 4 ساعات واليومي صاعدين معاً');
    else if (ctx.daily.bearish && !(htf && htf.bullish)) add('HTF', -4, 'الفريم اليومي هابط — الصعود الحالي مضاربي قصير المدى');
  }

  // BTC Macro Trend: ضغط اتجاه البيتكوين العام على سائر العملات البديلة
  if (asset !== 'BTC' && ctx.btcMacroTrend?.isBearish) {
    add('HTF', -6, 'اتجاه البيتكوين العام هابط — ضغط عام على سوق العملات البديلة');
  }

  // Open interest: rising OI confirms the prevailing move, falling OI warns of exhaustion.
  const oiAdj = openInterestAdjustment(ctx.oiChange24h ?? null, s.emaTrend);
  if (oiAdj !== 0) {
    const oiVal = ctx.oiChange24h ?? 0;
    add('OI', oiAdj, `Open interest 24h: ${(oiVal > 0 ? '+' : '') + oiVal.toFixed(1)}% (${oiAdj > 0 ? 'confirms trend' : 'warns exhaustion'})`);
  }

  // Fear & Greed (contrarian): extreme fear = accumulation, extreme greed = euphoria warning.
  const fngAdj = fngAdjustment(ctx.fng ? ctx.fng.value : null);
  if (fngAdj !== 0) {
    const fv = ctx.fng ? ctx.fng.value : 0;
    add('FNG', fngAdj, `Fear & Greed: ${fv} (${ctx.fng ? ctx.fng.classification : 'n/a'})`);
  }
  // Whale netflow: net exchange deposits = potential sell pressure; net withdrawals = accumulation.
  if (ctx.whale && ctx.whale.txCount > 0 && Number.isFinite(ctx.whale.netInflowUsd)) {
    const wn = ctx.whale.netInflowUsd;
    const wAdj = whaleAdjustmentInner(wn);
    if (wAdj !== 0) {
      add('WHALE', wAdj, `Whale netflow 1h: ${(wn > 0 ? '+' : '')}${(wn / 1_000_000).toFixed(1)}M USD`);
    }
  }
  // أنماط الشموع اليابانية: تأكيد أو تحذير من البنية اللحظية (عامل #15)
  if (ctx.candles && ctx.candles.length > 0) {
    const p = resolvePatternAdjustment(ctx.candles);
    if (p.adjustment !== 0 && p.hit) {
      add('PATTERN', p.adjustment, `نمط شموع ${p.hit.nameAr} (${p.hit.nameEn})`);
    } else if (p.hits.length > 0) {
      reasons.push({ tag: 'PATTERN', adjustment: 0, textAr: `نمط شموع غير حاسم: ${p.hits.map((h) => h.nameAr).join('، ')}` });
    }
  }

  score = Math.min(100, Math.max(0, Math.round(score)));

  // ─── بنية هابطة صلبة → خروج دفاعي (يتخطى كل البوابات دائماً) ───
  const hardBearish =
    (s.emaTrend === 'BEARISH' || s.emaTrend === 'STRONG_BEARISH') && s.macdHist < 0 && s.close < s.ema50;
  if (hardBearish) {
    reasons.push({ tag: 'TREND', adjustment: 0, textAr: 'بنية هابطة صلبة — الخروج الدفاعي مُقدَّم على أي بوابة' });
  }

  // Learning bias v2 (bounded, regime-aware): applied BEFORE type derivation so
  // signalType/spotAction always match the final score. Keys are TAG|REGIME with a
  // plain-TAG fallback for simple configurations.
  if (ctx.tagBias) {
    const regime = ctx.daily ? (ctx.daily.bearish ? 'BEARISH' : ctx.daily.bullish ? 'BULLISH' : 'UNKNOWN') : 'UNKNOWN';
    const bias = biasForReasonsRegime(Array.from(new Set(reasons.map((r) => r.tag))), regime, ctx.tagBias);
    if (Number.isFinite(bias) && bias !== 0) {
      score = Math.max(0, Math.min(100, score + bias));
      learningBiasValue = bias;
    }
  }
  // Invariant: the score reaching type derivation is always finite.
  if (!Number.isFinite(score)) score = 50;
  let { signalType, spotAction } = deriveSignalTypeAndAction(score);
  if (hardBearish && spotAction !== 'SPOT_SELL_ALL') {
    signalType = score <= STRATEGY_THRESHOLDS.STRONG_SELL_MAX_SCORE ? 'STRONG_SELL' : 'SELL';
    spotAction = 'SPOT_SELL_ALL';
  }

  // ─── بوابات المخاطر: تُطبق على محاولات الشراء فقط ───
  let regimeGateStatus: RegimeGateStatus = 'CLEAR';
  let blockReasonAr: string | undefined;

  if (spotAction === 'SPOT_BUY') {
    const buyScore = score;
    // 1) بوابة الفريم الأكبر (4 ساعات + اليومي + ماكرو البيتكوين للعملات البديلة)
    const htf4hBearish = ctx.gates.htf && htf && htf.bearish;
    const dailyBearish = ctx.gates.htf && ctx.daily && ctx.daily.bearish;
    const btcMacroBlocked = asset !== 'BTC' && (ctx.gates.btcMacro ?? true) && ctx.gates.htf && ctx.btcMacroTrend?.isBearish;

    if (htf4hBearish || dailyBearish || btcMacroBlocked) {
      regimeGateStatus = 'HTF_BLOCKED';
      blockReasonAr = btcMacroBlocked
        ? 'محجوب بفلتر اتجاه البيتكوين العام (BTC Macro Gate) — البيتكوين في مسار هابط يهدد العملات البديلة'
        : htf4hBearish
        ? 'الترند الأكبر (4 ساعات) هابط — الصعود الحالي ارتداد مضاربي محتمل'
        : 'الفريم اليومي هابط (تحت EMA50) — الدخول ضد الماكرو ممنوع';
      reasons.push({ tag: 'HTF', adjustment: 0, textAr: blockReasonAr });
    }
    // 2) بوابة السوق العرضي (ADX غير محدود = بيانات تالفة → حجب احترازي، لا تخطٍّ صامت)
    else if (ctx.gates.chop && (!Number.isFinite(s.adx14) || s.adx14 < STRATEGY_THRESHOLDS.CHOP_ADX_MAX)) {
      regimeGateStatus = 'CHOP_BLOCKED';
      blockReasonAr = Number.isFinite(s.adx14)
        ? `سوق عرضي خامل (ADX<${STRATEGY_THRESHOLDS.CHOP_ADX_MAX}) — الدخول هنا يأكل العمولات في ذبذبة بلا اتجاه`
        : 'بيانات ADX تالفة (قيمة غير محدودة) — الدخول محجوب احترازياً';
      reasons.push({ tag: 'ADX', adjustment: 0, textAr: blockReasonAr });
    }
    // 3) بوابة الفوليوم (RVOL غير محدود يحجب أيضاً)
    else if (ctx.gates.rvol && (!Number.isFinite(s.rvol) || s.rvol < STRATEGY_THRESHOLDS.RVOL_BLOCK_MAX)) {
      regimeGateStatus = 'RVOL_BLOCKED';
      blockReasonAr = Number.isFinite(s.rvol)
        ? `كسر بفوليوم شبه معدوم (RVOL ${s.rvol.toFixed(2)}x) — فخ سيولة كاذب محتمل`
        : 'بيانات RVOL تالفة (قيمة غير محدودة) — الدخول محجوب احترازياً';
      reasons.push({ tag: 'RVOL', adjustment: 0, textAr: blockReasonAr });
    }
    // 4) بوابة التمويل (تمويل حاضر لكن غير محدود = بيانات تالفة → حجب، بخلاف null = لا بيانات)
    else if (ctx.gates.funding && fundingPct8h !== null && (!Number.isFinite(fundingPct8h) || fundingPct8h > STRATEGY_THRESHOLDS.FUNDING_SQUEEZE_PCT_8H)) {
      regimeGateStatus = 'SQUEEZE_BLOCKED';
      blockReasonAr = Number.isFinite(fundingPct8h)
        ? `تمويل العقود مرتفع (${fundingPct8h.toFixed(3)}%/8h) — خطر تصفية عقود الشراء`
        : 'بيانات تمويل العقود تالفة (قيمة غير محدودة) — الدخول محجوب احترازياً';
      reasons.push({ tag: 'FUNDING', adjustment: 0, textAr: blockReasonAr });
    }
    // 5) بوابة فترات حظر الماكرو (Macro Blackout Gate: FOMC / CPI / NFP)
    // لا تُطبق على الجداول المرجعية الاسترشادية (isReferenceSchedule) — فقط عند توفر بيانات حية
    else if ((ctx.gates.macro ?? true) && ctx.macroCalendar?.isBlackoutActive && !ctx.macroCalendar?.isReferenceSchedule) {
      regimeGateStatus = 'MACRO_BLOCKED';
      blockReasonAr = ctx.macroCalendar.lockReasonAr || 'فترة حظر ماكرو نشطة (FOMC / CPI / NFP) — الدخول محجوب لتجنب الانزلاقات العنيفة';
      reasons.push({ tag: 'MACRO', adjustment: 0, textAr: blockReasonAr });
    }

    // سعر دخول غير صالح (NaN/Infinity/≤0): لا شراء مهما كانت الدرجة — الوقف والأهداف بلا معنى.
    // ليست بوابة نظام (regimeGateStatus يبقى CLEAR) بل رفض بيانات تالفة.
    if (regimeGateStatus === 'CLEAR' && !(Number.isFinite(s.close) && s.close > 0)) {
      signalType = 'NO_TRADE';
      spotAction = 'SPOT_HOLD';
      blockReasonAr = 'سعر الدخول غير صالح (بيانات سعر تالفة) — الشراء محجوب احترازياً';
      reasons.push({ tag: 'TREND', adjustment: 0, textAr: blockReasonAr });
    } else if (regimeGateStatus !== 'CLEAR') {
      signalType = 'NO_TRADE';
      spotAction = 'SPOT_HOLD';
      if (buyScore >= STRATEGY_THRESHOLDS.ENTRY_QUALITY_MIN_SCORE) {
        reasons.push({
          tag: 'TREND',
          adjustment: 0,
          textAr: `الدرجة كانت ${buyScore} كافية للشراء لكن بوابة المخاطر منعت الدخول — الإشارة محفوظة للتدقيق`,
        });
      }
    }
  }

  // ─── أهداف المخاطرة مع مواءمة ديناميكية لجدران السيولة ───
  // Honesty guard: only a REAL order-book wall may move the profit targets.
  // getOrderBookDepth falls back to a deterministic synthetic book (isSimulated)
  // when every live venue fails — a fabricated wall must never adjust live TPs
  // (no-fake-data policy). NOTE: the backtest cannot reproduce wall-adjusted
  // targets (no historical order books) — a disclosed live-vs-backtest divergence.
  // Corrupt close: entry/targets become finite zeros, never NaN in a stored signal.
  const entryPrice = Number.isFinite(s.close) && s.close > 0 ? s.close : 0;
  const realAskWall = ctx.orderBookDepth && !ctx.orderBookDepth.isSimulated && Number.isFinite(ctx.orderBookDepth.askWall?.price)
    ? ctx.orderBookDepth.askWall
    : null;
  // ATR غير محدود → 0 فيفعّل computeRiskTargets بديله النسبي بدل أهداف Infinity/NaN.
  const targets = computeRiskTargets(entryPrice, Number.isFinite(s.atr14) ? s.atr14 : 0, {
    askWall: realAskWall ?? null,
  });
  if (targets.liquidityAdjusted) {
    // Informational only (adjustment 0): the score was finalized before targets
    // were computed — a non-zero adjustment here would desync qualityBreakdown
    // from convictionScore. Liquidity alignment is risk management, not conviction.
    reasons.push({
      tag: 'LIQUIDITY',
      adjustment: 0,
      textAr: 'تمت مواءمة الأهداف ديناميكياً مع جدران سيولة الحيتان في دفتر الأوامر',
    });
  }
  // Deduplicate within a completed candle, not by rounded price. A price-based
  // key turns ordinary intrabar movement into a new signal for the same setup.
  // Callers pass a CLOSED-candle slice (live strips the forming candle), so the
  // last element is always the completed decision candle — same as the backtest.
  const dedupCandleTime = ctx.candles?.[ctx.candles.length - 1]?.time;

  const qualityTotals = new Map<SignalReason['tag'], number>();
  for (const reason of reasons) {
    if (reason.adjustment === 0) continue;
    qualityTotals.set(reason.tag, (qualityTotals.get(reason.tag) ?? 0) + reason.adjustment);
  }
  const qualityBreakdown = [...qualityTotals.entries()].map(([tag, adjustment]) => ({ tag, adjustment }));

  const summaryAr =
    signalType === 'STRONG_BUY' ? 'قناعة شرائية قوية — كل الشروط الفنية متوافقة'
    : signalType === 'BUY' ? 'إشارة شراء بدرجة كافية لتجاوز بوابة الجودة'
    : signalType === 'SELL' ? 'ضعف فني واضح — تخفيف أو خروج'
    : signalType === 'STRONG_SELL' ? 'انهيار فني — خروج دفاعي فوري'
    : signalType === 'NO_TRADE' ? (blockReasonAr || 'بوابة مخاطر منعت الدخول')
    : 'لا إشارة — الانتظار أفضل';

  return {
    asset,
    engineSignature: ENGINE_SIGNATURE,
    learningBias: learningBiasValue !== 0 ? learningBiasValue : undefined,
    convictionScore: score,
    entryQuality: score,
    qualityBreakdown,
    signalType,
    spotAction,
    entryPrice,
    stopLoss: targets.stopLoss,
    target1: targets.target1,
    target2: targets.target2,
    target3: targets.target3,
    riskRewardRatio: targets.riskRewardRatio,
    regimeGateStatus,
    blockReasonAr,
    reasons,
    summaryAr,
    generatedAt: Date.now(),
    dedupHash: fnv1a64Hex(`${asset}|${signalType}|${regimeGateStatus}|${dedupCandleTime ?? 'runtime'}`),
    dataSource: ctx.dataSource,
    htfAvailable: htf !== null,
    // ─── حقول v2.0 ───
    entryZone: ctx.entryZone && Number.isFinite(ctx.entryZone.low) && Number.isFinite(ctx.entryZone.high)
      ? (() => {
          const tick = tickSizeForPrice(s.close);
          const decimals = Math.max(0, Math.ceil(-Math.log10(tick)));
          return {
            low: Number(ctx.entryZone.low.toFixed(decimals)),
            high: Number(ctx.entryZone.high.toFixed(decimals)),
            basisAr: 'منطقة ارتداد: بين EMA21 وتصحيح 38.2-50% لآخر موجة',
            priceInside:
              ctx.entryZone.low <= s.close && s.close <= ctx.entryZone.high,
          };
        })()
      : null,
    chaseWarning: Number.isFinite(s.close) && Number.isFinite(s.ema21) && Number.isFinite(s.atr14)
      ? s.close - s.ema21 > STRATEGY_THRESHOLDS.CHASE_ATR_DISTANCE * s.atr14
      : false,
    smc: ctx.smc ?? null,
    liquidity: ctx.liquidity
      ? { adjustment: Number.isFinite(ctx.liquidity.totalAdjustment) ? ctx.liquidity.totalAdjustment : 0, verdict: ctx.liquidity.verdict, summaryAr: ctx.liquidity.summaryAr, summaryEn: ctx.liquidity.summaryEn }
      : null,
    dailyTrend: ctx.daily
      ? ctx.daily.bullish && !ctx.daily.bearish
        ? 'BULLISH'
        : ctx.daily.bearish && !ctx.daily.bullish
          ? 'BEARISH'
          : 'UNKNOWN'
      : 'UNKNOWN',
    mtfConfluence: mtf,
    liquidityAdjusted: targets.liquidityAdjusted,
    btcMacroTrend: ctx.btcMacroTrend ?? null,
  };
}
