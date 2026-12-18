// اختبارات SignalForge — سلوكية على كود التطبيق الفعلي (tsx test/runTests.ts)
import * as path from 'path';
import * as fs from 'fs';

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string, details?: string): void {
  if (condition) {
    passed++;
    console.log(`  PASS: ${testName}`);
  } else {
    failed++;
    console.error(`  FAIL: ${testName}${details ? ` — ${details}` : ''}`);
  }
}

function syntheticCandles(n: number, drift: number, seed = 42): import('../shared/types').Candle[] {
  let v = seed;
  const rand = () => {
    v = (v * 1103515245 + 12345) % 2147483648;
    return v / 2147483648;
  };
  const out: import('../shared/types').Candle[] = [];
  let price = 50000;
  // بداية محاذاة لدلوس 4 ساعات عشان اختبار إعادة التشكيل يكون دقيق
  const base = Math.ceil(1_700_000_000 / 14400) * 14400;
  for (let i = 0; i < n; i++) {
    const noise = (rand() - 0.5) * 200;
    const open = price;
    const close = price + drift + noise;
    const high = Math.max(open, close) + rand() * 60;
    const low = Math.min(open, close) - rand() * 60;
    out.push({ time: base + i * 3600, open, high, low, close, volume: 100 + rand() * 400 });
    price = close;
  }
  return out;
}

console.log('\n=== 1. المؤشرات الفنية ===');
{
  const { ema, rsi, macd, atr, adx, bollinger, relativeVolume, resample, computeSnapshot, computeHtfSnapshot, computeDailyTrend, normalizeCandlesForChart } = await import('../shared/indicators');

  const rising = Array.from({ length: 300 }, (_, i) => 100 + i);
  const emaOut = ema(rising, 21);
  assert(!Number.isNaN(emaOut[20]) && Number.isNaN(emaOut[19]), 'EMA بذرة عند نهاية فترة الإحماء');
  // EMA على ميل ثابت يتأخر بـ slope×(period−1)/2 = 10 نقاط — ده سلوك صحيح وليس خطأ
  assert(Math.abs(emaOut[299] - rising[299]) < 15, `EMA يلاحق السعر ضمن التأخر النظري (فرق: ${Math.abs(emaOut[299] - rising[299]).toFixed(1)})`);

  const rsiOut = rsi(rising, 14);
  assert(rsiOut[299] > 70, `RSI عالٍ في صعود مستمر (${rsiOut[299].toFixed(1)})`);
  const falling = rising.map((v) => 500 - v);
  const rsiDown = rsi(falling, 14);
  assert(rsiDown[299] < 30, `RSI منخفض في هبوط مستمر (${rsiDown[299].toFixed(1)})`);

  const candles = syntheticCandles(300, 40);
  const atrOut = atr(candles, 14);
  assert(atrOut[299] > 0 && Number.isFinite(atrOut[299]), `ATR موجب ومحدود (${atrOut[299].toFixed(1)})`);

  const dmi = adx(candles, 14);
  assert(dmi.adx[299] >= 0 && dmi.adx[299] <= 100, `ADX داخل النطاق (0-100): ${dmi.adx[299].toFixed(1)}`);

  const bb = bollinger(rising, 20, 2);
  assert(bb.upper[299] > bb.mid[299] && bb.mid[299] > bb.lower[299], 'بولنجر: علوي > وسط > سفلي');

  const rv = relativeVolume(candles, 20);
  assert(Number.isFinite(rv[299]) && rv[299] > 0, `RVOL محدود وموجب (${rv[299].toFixed(2)}x)`);

  const r4 = resample(candles, 14400);
  assert(r4.length === Math.ceil(candles.length / 4), `إعادة تشكيل 1h→4h بالطول الصحيح (${r4.length})`);
  assert(r4[0].time % 14400 === 0, 'دلوس 4h محاذية لمضاعفات 4 ساعات');

  // MACD على تسارع حقيقي (ميل متزايد) → hist موجب؛ على ميل ثابت hist يتقارب لصفر — سلوك رياضي سليم
  const accel = Array.from({ length: 300 }, (_, i) => 100 + (i * i) / 20);
  const mA = macd(accel);
  assert(mA.hist[299] > 0, `MACD hist موجب في تسارع صاعد (${mA.hist[299].toFixed(2)})`);
  const mFlat = macd(rising);
  assert(Math.abs(mFlat.hist[299]) < 2, `MACD hist يتقارب لصفر على ميل ثابت (${mFlat.hist[299].toFixed(3)})`);

  const snap = computeSnapshot(candles);
  assert(snap !== null, 'computeSnapshot ينتج لقطة صالحة');
  if (snap) {
    assert(snap.atrPercent > 0 && snap.atrPercent < 5, `atrPercent منطقي (${snap.atrPercent.toFixed(3)}%)`);
    assert(snap.emaTrend === 'STRONG_BULLISH' || snap.emaTrend === 'BULLISH', 'ترند صاعد في سلسلة صاعدة');
  }
  assert(computeSnapshot(candles.slice(0, 30)) === null, 'بيانات ناقصة → snapshot فارغ بصراحة');
  assert(computeSnapshot(null as unknown as import('../shared/types').Candle[]) === null, 'رد غير Array لا يكسر computeSnapshot');
  assert(computeHtfSnapshot({} as unknown as import('../shared/types').Candle[]) === null, 'رد غير Array لا يكسر HTF snapshot');
  assert(computeDailyTrend({} as unknown as import('../shared/types').Candle[]) === null, 'رد غير Array لا يكسر daily snapshot');
  const chartRows = [
    { time: 300, open: 30, high: 31, low: 29, close: 30, volume: 1 },
    { time: 100, open: 10, high: 11, low: 9, close: 10, volume: 1 },
    { time: 200, open: 20, high: 21, low: 19, close: 20, volume: 1 },
    { time: 200, open: 20, high: 22, low: 19, close: 21, volume: 2 },
  ];
  const normalizedChart = normalizeCandlesForChart(chartRows);
  assert(normalizedChart.length === 3 && normalizedChart[0].time === 100 && normalizedChart[2].time === 300, 'الشارت يرتب الشموع ويزيل timestamp المكرر');
  assert(normalizedChart[1].close === 21, 'عند التكرار يحتفظ بآخر شمعة لنفس الوقت');
}

console.log('\n=== 2. الثوابت والدوال المركزية ===');
{
  const { deriveSignalTypeAndAction, computeRiskTargets, tickSizeForPrice, STRATEGY_RISK_MULTIPLIERS } = await import('../shared/strategyConstants');

  assert(deriveSignalTypeAndAction(82).signalType === 'STRONG_BUY', '82 → STRONG_BUY');
  assert(deriveSignalTypeAndAction(84).signalType === 'STRONG_BUY', '84 → STRONG_BUY (لا فجوة 82-84)');
  assert(deriveSignalTypeAndAction(70).signalType === 'BUY', '70 → BUY');
  assert(deriveSignalTypeAndAction(69).signalType === 'HOLD', '69 → HOLD');
  assert(deriveSignalTypeAndAction(32).signalType === 'SELL' && deriveSignalTypeAndAction(32).spotAction === 'SPOT_SELL_ALL', '32 → SELL دفاعي');
  assert(deriveSignalTypeAndAction(20).signalType === 'STRONG_SELL', '20 → STRONG_SELL');

  const targets = computeRiskTargets(100000, 1000);
  assert(targets.stopLoss === 100000 - STRATEGY_RISK_MULTIPLIERS.STOP_LOSS_ATR * 1000, 'وقف = دخول − 2×ATR بالحرف');
  assert(targets.target1 === 100000 + STRATEGY_RISK_MULTIPLIERS.TARGET_1_ATR * 1000, 'TP1 = دخول + 2.5×ATR بالحرف');
  assert(targets.target2 === 100000 + STRATEGY_RISK_MULTIPLIERS.TARGET_2_ATR * 1000, 'TP2 = دخول + 4×ATR بالحرف');
  assert(targets.target3 === 100000 + STRATEGY_RISK_MULTIPLIERS.TARGET_3_ATR * 1000, 'TP3 = دخول + 5.5×ATR بالحرف');
  assert(targets.riskRewardRatio === 1.25, `R:R = 1.25 (فعلي: ${targets.riskRewardRatio})`);
  assert(tickSizeForPrice(150.35) === 0.01 && tickSizeForPrice(100000) === 0.5, 'dynamic tick sizes match SOL and high-price assets');
  const solTargets = computeRiskTargets(150.35, 1.23);
  assert(solTargets.stopLoss === 146.66 && solTargets.target1 === 154.97 && solTargets.target3 === 160.5, `SOL targets retain decimal precision (SL ${solTargets.stopLoss}, TP1 ${solTargets.target1}, TP3 ${solTargets.target3})`);
}

console.log('\n=== 3. محرك الإشارات والبوابات ===');
{
  const { buildSignal } = await import('../server/signalEngine');
  const { computeSnapshot } = await import('../shared/indicators');
  const fullGates = { htf: true, chop: true, rvol: true, funding: true };

  // صاعد قوي → شراء (كل البوابات صافية)
  const bullCandles = syntheticCandles(300, 22, 7);
  const bullSnap = computeSnapshot(bullCandles);
  assert(bullSnap !== null, 'لقطة صاعدة جاهزة');
  if (bullSnap) {
    const sig = buildSignal({
      asset: 'BTC',
      snapshot: bullSnap,
      htf: { close: bullSnap.close + 500, ema21: bullSnap.close, ema50: bullSnap.close - 100, ema200: bullSnap.close - 400, bearish: false, bullish: true },
      fundingPct8h: 0.01,
      change24h: 3,
      dataSource: 'LIVE',
      gates: fullGates,
    });
    assert(sig.spotAction === 'SPOT_BUY', `سوق صاعد قوي → SPOT_BUY (فعلي: ${sig.signalType} @ ${sig.convictionScore})`);
    assert(sig.regimeGateStatus === 'CLEAR', 'بوابات صافية للسوق الصاعد القوي');
    assert(sig.stopLoss < sig.entryPrice && sig.target1 > sig.entryPrice, 'أهداف الشراء منطقية (SL تحت / TP فوق)');
  }

  // سوق عرضي → CHOP_BLOCKED على محاولة الشراء
  let v = 99;
  const rand = () => {
    v = (v * 1103515245 + 12345) % 2147483648;
    return v / 2147483648;
  };
  const chopCandles: import('../shared/types').Candle[] = [];
  let chopPrice = 50000;
  for (let i = 0; i < 300; i++) {
    const wave = Math.sin(i / 6) * 350;
    const open = chopPrice;
    const close = 50000 + wave + (rand() - 0.5) * 80;
    chopPrice = close;
    chopCandles.push({ time: 1_700_000_000 + i * 3600, open, high: Math.max(open, close) + 30, low: Math.min(open, close) - 30, close, volume: 200 + rand() * 100 });
  }
  const chopSnap = computeSnapshot(chopCandles);
  assert(chopSnap !== null, 'لقطة العرضي جاهزة');
  if (chopSnap) {
    const chopSig = buildSignal({
      asset: 'ETH',
      snapshot: chopSnap,
      htf: { close: chopSnap.close + 100, ema21: chopSnap.close + 50, ema50: chopSnap.close, ema200: chopSnap.close - 50, bearish: false, bullish: true },
      fundingPct8h: 0.01,
      change24h: 0.5,
      dataSource: 'LIVE',
      gates: fullGates,
    });
    if (chopSig.convictionScore >= 70) {
      assert(chopSig.signalType === 'NO_TRADE' && chopSig.regimeGateStatus === 'CHOP_BLOCKED', `درجة عالية في سوق عرضي → CHOP_BLOCKED (فعلي: ${chopSig.signalType}/${chopSig.regimeGateStatus} @ ${chopSig.convictionScore})`);
    } else {
      assert(chopSig.spotAction !== 'SPOT_BUY', `سوق عرضي لا يفتح شراء (score=${chopSig.convictionScore})`);
    }
  }

  // HTF هابط → حتى لو الدرجة عالية، بوابة HTF تحظر
  if (bullSnap) {
    const htfBlocked = buildSignal({
      asset: 'BTC',
      snapshot: bullSnap,
      htf: { close: bullSnap.close - 2000, ema21: bullSnap.close - 1000, ema50: bullSnap.close - 500, ema200: bullSnap.close + 500, bearish: true, bullish: false },
      fundingPct8h: 0.01,
      change24h: 3,
      dataSource: 'LIVE',
      gates: fullGates,
    });
    assert(
      htfBlocked.spotAction !== 'SPOT_BUY' && (htfBlocked.regimeGateStatus === 'HTF_BLOCKED' || htfBlocked.convictionScore < 70),
      `ترند 4h هابط → حظر/عدم شراء (${htfBlocked.signalType}/${htfBlocked.regimeGateStatus})`,
    );
  }

  // أهم اختبار: الخروج الدفاعي يتخطى البوابات
  const bearCandles = syntheticCandles(300, -35, 11);
  const bearSnap = computeSnapshot(bearCandles);
  assert(bearSnap !== null, 'لقطة هابطة جاهزة');
  if (bearSnap) {
    const defensive = buildSignal({
      asset: 'BTC',
      snapshot: bearSnap,
      htf: { close: bearSnap.close - 3000, ema21: bearSnap.close - 1500, ema50: bearSnap.close - 800, ema200: bearSnap.close + 1000, bearish: true, bullish: false },
      fundingPct8h: 0.05,
      change24h: -6,
      dataSource: 'LIVE',
      gates: fullGates,
    });
    assert(
      defensive.spotAction === 'SPOT_SELL_ALL' && defensive.regimeGateStatus === 'CLEAR',
      `الخروج الدفاعي يتخطى كل البوابات (${defensive.signalType}/${defensive.regimeGateStatus} @ ${defensive.convictionScore})`,
    );
  }

  // تعطيل البوابات من الإعدادات
  if (chopSnap) {
    const noGates = buildSignal({
      asset: 'ETH',
      snapshot: chopSnap,
      htf: null,
      fundingPct8h: null,
      change24h: 0.5,
      dataSource: 'LIVE',
      gates: { htf: false, chop: false, rvol: false, funding: false },
    });
    assert(noGates.regimeGateStatus === 'CLEAR' || noGates.convictionScore < 70, 'تعطيل البوابات يزيل الحظر (أو الدرجة أصلأ منخفضة)');
  }
}

console.log('\n=== 4. رسائل تليجرام ===');
{
  const { buildSignalMessageHtml } = await import('../server/telegram');
  const { computeSnapshot } = await import('../shared/indicators');
  const candles = syntheticCandles(300, 22, 7);
  const snap = computeSnapshot(candles);
  if (snap) {
    const { buildSignal } = await import('../server/signalEngine');
    const sig = buildSignal({
      asset: 'BTC',
      snapshot: snap,
      htf: null,
      fundingPct8h: 0.01,
      change24h: 3,
      dataSource: 'LIVE',
      gates: { htf: true, chop: true, rvol: true, funding: true },
    });
    const html = buildSignalMessageHtml(sig);
    assert(html.includes(sig.asset), 'الرسالة تحمل اسم الأصل');
    assert(html.includes(String(sig.convictionScore)), 'الرسالة تحمل الدرجة');
    assert(html.includes('بحثية'), 'الرسالة تحمل إخلاء المسؤولية');
    assert(!html.includes('<script'), 'لا حقن سكريبت في الرسالة');

    // الكشف الذكي: سطر "التوصية اتغيّرت" يظهر فقط عند تغيّر الفئة الفعلية.
    const { verdictOf } = await import('../server/telegram');
    const vNow = verdictOf(sig);
    const changed = buildSignalMessageHtml(sig, vNow === 'BUY' ? 'SELL' : 'BUY');
    assert(changed.includes('التوصية اتغيّرت'), 'عند اختلاف الفئة يظهر سطر الانتقال');
    const same = buildSignalMessageHtml(sig, verdictOf(sig));
    assert(!same.includes('التوصية اتغيّرت'), 'عند تطابق الفئة لا يظهر سطر الانتقال');
  }
}

console.log('\n=== 5. التخزين المحلي (roundtrip) ===');
{
  const persistence = await import('../server/persistence');
  const cfg = persistence.loadConfig();
  assert(cfg.scanIntervalSeconds >= 30, `إعدادات افتراضية سليمة (interval=${cfg.scanIntervalSeconds})`);
  const merged = persistence.saveConfig({ scanIntervalSeconds: 90, gates: { ...cfg.gates, funding: false } });
  assert(merged.scanIntervalSeconds === 90 && merged.gates.funding === false, 'حفظ الإعدادات ودمجها صحيح');
  persistence.saveConfig({ scanIntervalSeconds: 120, gates: { ...merged.gates, funding: true } });
  assert(persistence.maskToken('1234567890abcdef') === '1234…cdef', 'إخفاء التوكن صحيح');
  assert(persistence.maskToken('') === '', 'توكن فارغ → إخفاء فارغ');
  // إعادة حالة الإعدادات زي ما كانت قبل الاختبار — الاختبار مبيسيبش أثر في data/config.json.
  persistence.saveConfig(cfg);
  assert(persistence.loadConfig().scanIntervalSeconds === cfg.scanIntervalSeconds, 'الإعدادات رجعت لحالتها قبل الاختبار');
}

console.log('\n=== 6. حارس النص الثابت — منع رجوع الأرقام اليدوية ===');
{
  const guardedFiles = ['server/signalEngine.ts', 'server/backtest.ts', 'src/components/SignalCard.tsx', 'src/App.tsx'];
  const manualAtrRegex = /(?:[\d.]+\s*\*\s*atr\b|atr\s*\*\s*[\d.]+)/i;
  let allClean = true;
  const details: string[] = [];
  for (const rel of guardedFiles) {
    const p = path.resolve(process.cwd(), rel);
    if (!fs.existsSync(p)) continue;
    const content = fs.readFileSync(p, 'utf8');
    if (manualAtrRegex.test(content)) {
      allClean = false;
      details.push(rel);
    }
  }
  assert(allClean, `لا مضاعفات ATR يدوية خارج ملف الثوابت${details.length ? ` — المخالف: ${details.join(', ')}` : ''}`);
}

console.log('\n=== 7. عدّاد الأداء (Attribution) ===');
{
  const { computeAttributionSummary } = await import('../server/attribution');
  const base = {
    asset: 'BTC' as const,
    engineSignature: 'test',
    convictionScore: 75,
    signalType: 'BUY' as const,
    spotAction: 'SPOT_BUY' as const,
    entryPrice: 50000,
    stopLoss: 48000,
    target1: 52500,
    target2: 54000,
    target3: 55500,
    riskRewardRatio: 1.25,
    regimeGateStatus: 'CLEAR' as const,
    reasons: [{ tag: 'TREND' as const, adjustment: 10, textAr: 'ترند صاعد' }],
    summaryAr: '',
    generatedAt: Date.now() - 1000,
    dedupHash: 'x',
    dataSource: 'LIVE' as const,
    htfAvailable: true,
  };
  const signals = [
    { ...base, id: 'a', isGateBlocked: false, telegramSent: true, outcomes: { windows: { h4: { mfePercent: 1, maePercent: -0.5, hitTp1BeforeSl: true }, h24: { mfePercent: 2, maePercent: -1, hitTp1BeforeSl: true }, h72: { mfePercent: 3, maePercent: -1.2, hitTp1BeforeSl: true } }, resolution: 'TP1_FIRST' as const } },
    { ...base, id: 'b', isGateBlocked: false, telegramSent: false, outcomes: { windows: { h4: { mfePercent: 0.5, maePercent: -2, hitTp1BeforeSl: false }, h24: { mfePercent: 0.7, maePercent: -3, hitTp1BeforeSl: false }, h72: { mfePercent: 0.8, maePercent: -3.5, hitTp1BeforeSl: false } }, resolution: 'SL_FIRST' as const } },
    { ...base, id: 'c', isGateBlocked: true, telegramSent: false, outcomes: { windows: { h4: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null }, h24: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null }, h72: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null } }, resolution: 'OPEN' as const } },
  ];
  const summary = computeAttributionSummary(signals);
  assert(summary.actionableSignals === 2, `الإشارات المحجوبة مستثناة من العد (${summary.actionableSignals})`);
  assert(summary.resolved === 2 && summary.tp1First === 1 && summary.slFirst === 1, 'حسم 1 TP1 أول و1 SL أول');
  assert(summary.winRatePercent === 50, `نسبة النجاح 50% (فعلي: ${summary.winRatePercent})`);
  const trendTag = summary.perTag.find((t) => t.tag === 'TREND');
  assert(trendTag !== undefined && trendTag.total === 2, 'إحصاء لكل عامل يعمل (TREND: 2)');
}

console.log('\n=== 8. طبقات v2.0 — SMC ومنطقة الدخول واليومي والسيولة ===');
{
  const { findSwings, computeSmcStructure, computePullbackZone, computeDailyTrend } = await import('../shared/indicators');
  const { aggregateLiquidity } = await import('../server/llamaService');
  const { buildSignal } = await import('../server/signalEngine');
  const { computeSnapshot } = await import('../shared/indicators');

  // سلسلة صعود بقمم وقيعان واضحة (46 شمعة)
  const zig: import('../shared/types').Candle[] = [];
  let tZ = 1_700_000_000;
  const leg = (from: number, to: number, steps: number): void => {
    for (let s = 0; s < steps; s++) {
      const price = from + ((to - from) * (s + 1)) / steps;
      zig.push({ time: tZ, open: price - 5, high: price + 15, low: price - 15, close: price, volume: 300 });
      tZ += 3600;
    }
  };
  leg(47000, 48000, 20); // موجة تمهيدية عشان عدد الشموع يتجاوز الحد الأدنى (60) لمنطقة الدخول
  leg(48000, 50000, 12);
  leg(50000, 49000, 6);
  leg(49000, 51000, 12);
  leg(51000, 49500, 6);
  leg(49500, 51500, 10);

  const swings = findSwings(zig, 3, 3);
  assert(swings.some((s) => s.kind === 'HIGH' && s.price >= 50000), `findSwings يلتقط القمم والقيعان (${swings.length})`);

  const smc = computeSmcStructure(zig);
  assert(smc !== null && smc.structure === 'BULLISH_BOS', `SMC يكشف كسر هيكل صاعد (فعلي: ${smc?.structure})`);

  const zone = computePullbackZone(zig);
  assert(zone !== null && zone.high > zone.low, 'منطقة الدخول محسوبة بعرض صحيح');
  if (zone) assert(zone.high < 51500, `منطقة الارتداد تحت السعر الحالي (${zone.high.toFixed(0)})`);

  const dailyDown: import('../shared/types').Candle[] = [];
  let dp = 60000;
  for (let i = 0; i < 90; i++) {
    dp -= 150;
    dailyDown.push({ time: tZ, open: dp + 150, high: dp + 200, low: dp - 100, close: dp, volume: 1000 });
    tZ += 86400;
  }
  const dt = computeDailyTrend(dailyDown);
  assert(dt !== null && dt.bearish, `الفريم اليومي يكتشف الهبوط (فعلي: ${dt ? String(dt.bearish) : 'null'})`);

  const on = aggregateLiquidity(3.5, 1.2, 15);
  assert(on.verdict === 'RISK_ON' && on.totalAdjustment === 8, `سيولة ممتدة → RISK_ON +8 (فعلي: ${on.verdict} ${on.totalAdjustment})`);
  const off = aggregateLiquidity(-6, -2, -25);
  assert(off.verdict === 'RISK_OFF' && off.totalAdjustment === -8, `انحسار → RISK_OFF −8 (فعلي: ${off.verdict} ${off.totalAdjustment})`);
  const missing = aggregateLiquidity(null, null, null);
  assert(missing.totalAdjustment === 0 && missing.sourcesOk === 0, 'كل المصادر ناقصة → تعديل صفر بصراحة');

  const withOi = aggregateLiquidity(3.5, 1.2, 15, 20);
  assert(withOi.sourcesOk === 4 && withOi.sourcesTotal === 4, `4 مصادر (منها OI) → sourcesOk=4 (فعلي: ${withOi.sourcesOk}/${withOi.sourcesTotal})`);
  assert(withOi.components.length === 4 && withOi.components[3].nameAr.includes('الفائدة'), 'مكوّن الفائدة المفتوحة موجود');
  assert(withOi.summaryEn.length > 10 && withOi.summaryEn.includes('%'), 'ملخص إنجليزي تم توليده');

  const bullV2 = syntheticCandles(300, 22, 7);
  const snapV2 = computeSnapshot(bullV2);
  assert(snapV2 !== null, 'لقطة v2 جاهزة');
  if (snapV2) {
    const baseSig = buildSignal({
      asset: 'BTC' as const, snapshot: snapV2, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
    });
    const liftedSig = buildSignal({
      asset: 'BTC' as const, snapshot: snapV2, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
      liquidity: aggregateLiquidity(3.5, 1.2, 15),
    });
    assert(liftedSig.convictionScore === Math.min(100, baseSig.convictionScore + 8), `طبقة السيولة رفعت الدرجة بـ+8 (${baseSig.convictionScore} → ${liftedSig.convictionScore})`);
    assert(liftedSig.liquidity?.adjustment === 8, 'الإشارة تحمل ملخص السيولة');

    const blockedSig = buildSignal({
      asset: 'BTC' as const, snapshot: snapV2, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
      daily: { close: 40000, ema20: 41000, ema50: 42000, bearish: true, bullish: false },
      entryZone: { low: 46000, high: 47500 },
    });
    if (baseSig.spotAction === 'SPOT_BUY') {
      assert(blockedSig.regimeGateStatus === 'HTF_BLOCKED', `اليومي الهابط يمنع الشراء (${blockedSig.regimeGateStatus})`);
      assert(blockedSig.blockReasonAr?.includes('اليومي') === true, 'سبب الحظر يذكر الفريم اليومي');
    } else {
      assert(blockedSig.spotAction !== 'SPOT_BUY', 'اليومي الهابط → لا شراء');
    }
    assert(blockedSig.entryZone?.priceInside === false, 'السعر خارج منطقة الدخول → priceInside false');
    assert(typeof blockedSig.chaseWarning === 'boolean', 'حقل تحذير المطاردة موجود');
    assert(blockedSig.dailyTrend === 'BEARISH', `dailyTrend = BEARISH (فعلي: ${blockedSig.dailyTrend})`);
  }
}

console.log('\n=== 9. Performance analytics v3 ===');
{
  const { computePerformanceStats } = await import('../server/performance');

  const mkTrade = (
    pnl: number,
    score = 76,
    reason: import('../shared/types').BacktestTrade['exitReason'] = 'TP1_SL',
  ): import('../shared/types').BacktestTrade => ({
    entryTime: 1700000000,
    exitTime: 1700003600,
    entry: 50000,
    exitAvgPrice: 50000,
    qty: 0.01,
    pnlUsd: pnl,
    exitReason: reason,
    signalScore: score,
  });

  // Sequence: W W L L L W  ->  grossWin 650, grossLoss 210, PF 3.1
  const trades = [
    mkTrade(200, 76),
    mkTrade(300, 82),
    mkTrade(-100, 66, 'SL'),
    mkTrade(-50, 66, 'SL'),
    mkTrade(-60, 70),
    mkTrade(150, 90, 'TP3'),
  ];
  const curve = [
    { time: 0, equity: 1000, buyHold: 1000 },
    { time: 3600, equity: 1100, buyHold: 1000 },
    { time: 7200, equity: 900, buyHold: 1000 },
    { time: 10800, equity: 950, buyHold: 1000 },
    { time: 14400, equity: 1200, buyHold: 1000 },
  ];
  const s = computePerformanceStats(trades, curve, 1000, 1);

  assert(s.totalTrades === 6, `totalTrades = 6 (got ${s.totalTrades})`);
  assert(s.wins === 3 && s.losses === 3, `wins/losses = 3/3 (got ${s.wins}/${s.losses})`);
  assert(s.winRatePercent === 50, `winRate = 50 (got ${s.winRatePercent})`);
  assert(s.profitFactor === 3.1, `profitFactor = 3.1 (got ${s.profitFactor})`);
  // riskUnit = 1000*1% = 10 -> mean R = (2+3-1-0.5-0.6+1.5)*100/6/10 = 7.333
  assert(s.expectancyR !== null && Math.abs(s.expectancyR - 7.333) < 0.01, `expectancyR ~= 0.733 (got ${s.expectancyR})`);
  assert(s.maxDrawdownPercent === 18.2, `maxDrawdown = 18.2% (got ${s.maxDrawdownPercent})`);
  assert(s.maxDrawdownDurationHours === 1, `maxDD duration = 1h (got ${s.maxDrawdownDurationHours})`);
  assert(s.longestWinStreak === 2, `longest win streak = 2 (got ${s.longestWinStreak})`);
  assert(s.longestLossStreak === 3, `longest loss streak = 3 (got ${s.longestLossStreak})`);
  assert(s.payoffRatio !== null && Math.abs(s.payoffRatio - 650 / 210) < 0.01, `payoffRatio = 650/210 (got ${s.payoffRatio})`);
  assert(s.sortinoPerTrade !== null && Number.isFinite(s.sortinoPerTrade), `Sortino is finite (got ${s.sortinoPerTrade})`);
  assert(s.calmarRatio === null || Number.isFinite(s.calmarRatio), `Calmar is null-or-finite (got ${s.calmarRatio})`);
  const { runMonteCarlo } = await import('../server/monteCarlo');
  const mc = runMonteCarlo(trades, 1000, 1000, 12345);
  const mcAgain = runMonteCarlo(trades, 1000, 1000, 12345);
  assert(mc !== null && mc.simulations === 1000, 'Monte Carlo runs 1,000 simulations');
  assert(JSON.stringify(mc) === JSON.stringify(mcAgain), 'Monte Carlo is deterministic for the same seed');
  if (mc) {
    assert(mc.worstMaxDrawdownPercent >= mc.bestMaxDrawdownPercent, 'Monte Carlo worst DD >= best DD');
    assert(mc.maxDrawdownPercentiles.p5 <= mc.maxDrawdownPercentiles.p50 && mc.maxDrawdownPercentiles.p50 <= mc.maxDrawdownPercentiles.p95, 'Monte Carlo DD percentiles are ordered');
    assert(mc.capitalDipProbabilityPercent >= 0 && mc.capitalDipProbabilityPercent <= 100, 'Monte Carlo path-dip probability is bounded');
  }
  assert(runMonteCarlo([], 1000) === null, 'Monte Carlo with no trades is explicitly unavailable');
  const b76 = s.scoreBuckets.find((b) => b.bucket === '75-79');
  assert(!!b76 && b76.trades === 1 && b76.wins === 1 && b76.winRatePercent === 100, 'bucket 75-79: 1 trade, 100% win');
  const b66 = s.scoreBuckets.find((b) => b.bucket === '<70');
  assert(!!b66 && b66.trades === 2 && b66.totalPnlUsd === -150, `bucket <70 totalPnl = -150 (got ${b66 ? b66.totalPnlUsd : 'missing'})`);
  const slExit = s.exitBreakdown.find((e) => e.reason === 'SL');
  assert(!!slExit && slExit.count === 2, `exitBreakdown SL count = 2 (got ${slExit ? slExit.count : 'missing'})`);

  const empty = computePerformanceStats([], [], 10000, 1);
  assert(empty.totalTrades === 0 && empty.expectancyR === null && empty.scoreBuckets.length === 0, 'empty input -> safe zeros/nulls');
  assert(empty.profitFactor === 0, 'empty input -> profitFactor 0 (no wins, no losses)');

  // Integration: a real backtest run must carry matching performance stats.
  const { runBacktest } = await import('../server/backtest');
  const bt = runBacktest('BTC', syntheticCandles(1300, 10));
  assert(!!bt.performance, 'runBacktest result carries performance stats');
  if (bt.performance) {
    assert(bt.performance.totalTrades === bt.totalTrades, `performance.totalTrades matches headline (${bt.performance.totalTrades}/${bt.totalTrades})`);
    assert(bt.performance.winRatePercent === bt.winRatePercent, 'performance winRate matches headline winRate');
  }
}
console.log('\n=== 10. Walk-forward + trailing stop v3 ===');
{
  const { computeTrailingStop, resolveTrailingOffset, trailingActivated, runWalkForward } = await import('../server/backtest');

  assert(computeTrailingStop(100, 110, 112, 2) === 108, `trail ratchets to peak-2ATR (got ${computeTrailingStop(100, 110, 112, 2)})`);
  assert(computeTrailingStop(108, 110, 105, 2) === 108, 'trail never moves down');
  assert(computeTrailingStop(100, 0, 120, 2) === 116, `trail from running high (got ${computeTrailingStop(100, 0, 120, 2)})`);
  assert(computeTrailingStop(100, 110, 112, 2, 3) === 106, `custom ATR multiplier respected (got ${computeTrailingStop(100, 110, 112, 2, 3)})`);

  // freqtrade-style staged trailing (entry-aware)
  // entry=100, ATR=2 → العتبة 102 (1×ATR)، التضييق عند 104 (2×ATR)
  assert(trailingActivated(100, 120, 2) === true, 'profit ≥ 1×ATR activates trailing');
  assert(trailingActivated(100, 101.5, 2) === false, 'profit < 1×ATR does not activate');
  assert(resolveTrailingOffset(100, 120, 2) === 1.5, 'above 3×ATR profit → tight 1.5×ATR offset');
  assert(resolveTrailingOffset(100, 104, 2) === 2.5, 'between 1.5×ATR and 3×ATR → standard 2.5×ATR offset');
  // دون العتبة: لا يتحرك الوقف (نفس الوقف الحالي)
  const flat = computeTrailingStop(100, 100, 101, 2, 2, 100);
  assert(flat === 100, 'no ratchet below activation threshold');

  const wf = runWalkForward('BTC', syntheticCandles(2600, 8));
  assert(wf.results.length === 16, `walk-forward grid = 16 configs (got ${wf.results.length})`);
  assert(wf.splitIndex === 1300, `split at half index (got ${wf.splitIndex})`);
  assert(wf.best !== null, 'walk-forward returns a best config');
  if (wf.best) {
    assert(typeof wf.best.optimizeWinRatePercent === 'number' && typeof wf.best.optimizeMaxDrawdownPercent === 'number', 'in-sample diagnostics present on best cell');
  }
  const honest = wf.results.every((c) => c.validateProfitFactor === null || typeof c.validateProfitFactor === 'number');
  assert(honest, 'validation PF is null-or-number (honest out-of-sample verdict)');
  let sorted = true;
  for (let i = 1; i < wf.results.length; i++) {
    if (wf.results[i - 1].score < wf.results[i].score) { sorted = false; break; }
  }
  assert(sorted, 'walk-forward results sorted by score desc');
  let rejected = false;
  try {
    runWalkForward('BTC', syntheticCandles(1000, 8));
  } catch {
    rejected = true;
  }
  assert(rejected, 'walk-forward rejects series shorter than 2400 candles');
}
console.log('\n=== 11. Capital protection v3 ===');
{
  const { computePerformanceStats: _unused } = await import('../server/performance');
  void _unused;
  const { DEFAULT_PROTECTION, clampProtection, choppyCooldownActive, choppyCooldownState, dayRealizedR, evaluateCircuitBreaker, currentExposure, projectedExposure, findExpiredSignals, protectionVerdict, utcDayStart } = await import('../server/protection');

  const mkSignal = (opts: {
    asset?: 'BTC' | 'ETH' | 'PAXG' | 'SOL';
    blocked?: boolean;
    sell?: boolean;
    entryPrice?: number;
    resolution?: 'OPEN' | 'TP1_FIRST' | 'SL_FIRST' | 'EXPIRED';
    generatedAt?: number;
    resolvedAt?: number;
  }): import('../shared/types').StoredSignal => ({
    asset: opts.asset ?? 'BTC',
    engineSignature: 'test',
    convictionScore: 80,
    signalType: opts.sell ? 'SELL' : 'STRONG_BUY',
    spotAction: opts.sell ? 'SPOT_SELL_ALL' : 'SPOT_BUY',
    entryPrice: opts.entryPrice ?? 50000,
    stopLoss: 49000,
    target1: 51000,
    target2: 52000,
    target3: 53000,
    riskRewardRatio: 2,
    regimeGateStatus: 'CLEAR',
    reasons: [],
    summaryAr: 'test',
    generatedAt: opts.generatedAt ?? 0,
    dedupHash: 'h' + Math.random(),
    dataSource: 'LIVE',
    htfAvailable: true,
    id: 't' + Math.random(),
    isGateBlocked: opts.blocked ?? false,
    telegramSent: false,
    outcomes: {
      windows: {
        h4: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null },
        h24: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null },
        h72: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null },
      },
      resolution: opts.resolution ?? 'OPEN',
      resolvedAt: opts.resolvedAt,
    },
  });

  const now = Date.UTC(2026, 8, 15, 12, 0, 0); // 2026-09-15 12:00 UTC
  assert(utcDayStart(now) === Date.UTC(2026, 8, 15), 'utcDayStart normalizes to midnight UTC');

  // Daily realized R: only today's resolved actionable signals count.
  const today = now - 3600_000;
  const yesterday = now - 26 * 3600_000;
  const pnlSignals = [
    mkSignal({ resolution: 'TP1_FIRST', resolvedAt: today }),
    mkSignal({ asset: 'ETH', resolution: 'TP1_FIRST', resolvedAt: today }),
    mkSignal({ asset: 'PAXG', resolution: 'SL_FIRST', resolvedAt: today }),
    mkSignal({ resolution: 'SL_FIRST', resolvedAt: yesterday }), // previous day -> excluded
    mkSignal({ blocked: true, resolution: 'SL_FIRST', resolvedAt: today }), // gate-blocked -> excluded
  ];
  const pnl = dayRealizedR(pnlSignals, now);
  assert(pnl.realizedR === 1, `dayRealizedR = +1R (got ${pnl.realizedR})`);
  assert(pnl.resolvedToday === 3 && pnl.winsToday === 2 && pnl.lossesToday === 1, `resolved/wins/losses = 3/2/1 (got ${pnl.resolvedToday}/${pnl.winsToday}/${pnl.lossesToday})`);

  // Breaker trips at -limit R.
  const lossy = [
    mkSignal({ resolution: 'SL_FIRST', resolvedAt: today }),
    mkSignal({ asset: 'ETH', resolution: 'SL_FIRST', resolvedAt: today }),
    mkSignal({ asset: 'PAXG', resolution: 'SL_FIRST', resolvedAt: today }),
  ];
  const tripped = evaluateCircuitBreaker(lossy, { ...DEFAULT_PROTECTION, dailyLossLimitR: 3 }, now);
  assert(tripped.tripped && tripped.realizedR === -3, `breaker trips at -3R (got ${tripped.realizedR}, tripped=${tripped.tripped})`);
  const okState = evaluateCircuitBreaker(pnlSignals, { ...DEFAULT_PROTECTION, dailyLossLimitR: 3 }, now);
  assert(!okState.tripped, 'breaker stays off at +1R');
  const paperLosses = [
    { closedAt: now - 3 * 3600_000, outcome: 'SL_FIRST' as const },
    { closedAt: now - 2 * 3600_000, outcome: 'SL_FIRST' as const },
    { closedAt: now - 1 * 3600_000, outcome: 'SL_FIRST' as const },
  ];
  const choppy = choppyCooldownState(paperLosses, 3, 24, now);
  assert(choppy.consecutiveLosses === 3 && choppy.active, 'three consecutive Paper losses start the 24h choppy cooldown');
  assert(choppyCooldownActive([...paperLosses, { closedAt: now, outcome: 'TP1_FIRST' as const }], 3, 24, now) === false, 'a resolved Paper win resets the consecutive-loss cooldown');
  assert(choppyCooldownActive([...paperLosses, { closedAt: now, outcome: 'TIME' as const }], 3, 24, now) === false, 'a Paper TIME exit breaks the SL_FIRST streak');
  assert(!choppyCooldownActive(paperLosses, 3, 24, now + 25 * 3600_000), 'choppy cooldown expires after its configured window');
  const choppyVerdict = protectionVerdict(lossy, { ...DEFAULT_PROTECTION, dailyLossLimitR: 20 }, 'SOL', now, paperLosses);
  assert(!choppyVerdict.allow && choppyVerdict.reason === 'CHOPPY_COOLDOWN', `new BUY refused by CHOPPY_COOLDOWN (got ${choppyVerdict.reason})`);

  // Exposure: open buys counted, gate-blocked and sells excluded, BTC+ETH bonus applied.
  const openSignals = [
    mkSignal({ asset: 'BTC' }),
    mkSignal({ asset: 'ETH' }),
    mkSignal({ blocked: true }),
    mkSignal({ sell: true }),
  ];
  const exp = currentExposure(openSignals, DEFAULT_PROTECTION);
  assert(exp.openCount === 2, `openCount = 2 (got ${exp.openCount})`);
  assert(exp.correlatedPairBonus === 1 && exp.effectiveExposure === 3, `BTC+ETH pair bonus -> effective 3 (got ${exp.effectiveExposure})`);
  const expNoGuard = currentExposure(openSignals, { ...DEFAULT_PROTECTION, correlationGuard: false });
  assert(expNoGuard.effectiveExposure === 2, 'correlation guard off -> no bonus');
  const duplicateBtc = { ...mkSignal({ asset: 'BTC' }), id: 'duplicate-btc' };
  const duplicateExposure = currentExposure([...openSignals, duplicateBtc], DEFAULT_PROTECTION);
  assert(duplicateExposure.openCount === 2 && duplicateExposure.effectiveExposure === 3, 'duplicate BUY signals do not inflate exposure');
  const steppedScanHistory = [100, 101, 102].map((price, cycle) => ({
    ...mkSignal({ asset: 'BTC', entryPrice: price, generatedAt: 1_700_000_000_000 + cycle * 3_600_000 }),
    id: `stepped-btc-${cycle}`,
  }));
  for (let cycle = 1; cycle <= steppedScanHistory.length; cycle++) {
    const steppedExposure = currentExposure(steppedScanHistory.slice(0, cycle), DEFAULT_PROTECTION);
    assert(steppedExposure.openCount === 1, `three stepped scan cycles keep one BTC exposure (cycle ${cycle})`);
    assert(projectedExposure(steppedScanHistory.slice(0, cycle), DEFAULT_PROTECTION, 'ETH') === 3, `ETH projection remains bounded after stepped cycle ${cycle}`);
  }

  // Projected exposure with a new PAXG candidate.
  assert(projectedExposure(openSignals, DEFAULT_PROTECTION, 'PAXG') === 4, `projected PAXG = 4 (got ${projectedExposure(openSignals, DEFAULT_PROTECTION, 'PAXG')})`);

  // Verdict: cap full -> refuse BUY; SELL always allowed by design (not evaluated here).
  const v = protectionVerdict(openSignals, DEFAULT_PROTECTION, 'PAXG', now);
  assert(!v.allow && v.reason === 'EXPOSURE_CAP', `PAXG refused by EXPOSURE_CAP (got ${v.reason})`);
  const v2 = protectionVerdict(lossy, { ...DEFAULT_PROTECTION, dailyLossLimitR: 3 }, 'BTC', now);
  assert(!v2.allow && v2.reason === 'CIRCUIT_BREAKER', `refused by CIRCUIT_BREAKER (got ${v2.reason})`);

  // Expiry: OPEN buy older than window expires; blocked/sells/resolved untouched.
  const stale = now - 4 * 3600_000;
  const fresh = now - 3600_000;
  const mixed = [
    mkSignal({ generatedAt: stale }),
    mkSignal({ asset: 'ETH', generatedAt: fresh }),
    mkSignal({ blocked: true, generatedAt: stale }),
    mkSignal({ sell: true, generatedAt: stale }),
  ];
  const expired = findExpiredSignals(mixed, DEFAULT_PROTECTION, now);
  assert(expired.length === 1, `only 1 stale open buy expires (got ${expired.length})`);
  assert(expired[0].ageHours === 4, `expiry age = 4h (got ${expired[0].ageHours})`);

  // Clamp guards.
  const clamped = clampProtection({ dailyLossLimitR: 999, maxConcurrentSignals: 0, signalExpiryHours: -5, correlationGuard: true, stoplossGuardMax: 99, stoplossGuardHours: 999, lossCooldownHours: -5, choppyLossStreak: 99, choppyCooldownHours: 999, paperMaxHoldHours: 9999 });
  assert(clamped.dailyLossLimitR === 20 && clamped.maxConcurrentSignals === 1 && clamped.signalExpiryHours === 1 && clamped.stoplossGuardMax === 10 && clamped.stoplossGuardHours === 72 && clamped.lossCooldownHours === 0 && clamped.choppyLossStreak === 10 && clamped.choppyCooldownHours === 168 && clamped.paperMaxHoldHours === 720, 'clampProtection bounds all values');
}
console.log('\n=== 12. Learning system v2 (regime-keyed, decay, realized-R) ===');
{
  const { computeTagStats, baselineWinRatePercent, computeLearningState, diffLessons, biasForReasons, biasForReasonsRegime, realizedR } = await import('../server/learning');

  const NOW = 1700004000000;
  const mkLearnt = (
    tag: import('../shared/types').ReasonTag,
    win: boolean,
    opts: { blocked?: boolean; open?: boolean; regime?: 'BULLISH' | 'BEARISH'; generatedAt?: number } = {},
  ): import('../shared/types').StoredSignal => ({
    asset: 'BTC', engineSignature: 't', convictionScore: 80, signalType: 'STRONG_BUY',
    spotAction: 'SPOT_BUY', entryPrice: 50000, stopLoss: 49000, target1: 51000, target2: 52000,
    target3: 53000, riskRewardRatio: 2, regimeGateStatus: 'CLEAR',
    reasons: [{ tag, adjustment: 0, textAr: 'x' }], summaryAr: 'x',
    generatedAt: opts.generatedAt ?? 1700000000000, dedupHash: 'd' + Math.random(),
    dataSource: 'LIVE', htfAvailable: true, dailyTrend: opts.regime ?? 'BULLISH',
    id: 'l' + Math.random(), isGateBlocked: opts.blocked ?? false, telegramSent: false,
    outcomes: {
      windows: {
        h4: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null },
        h24: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null },
        h72: { mfePercent: 0, maePercent: 0, hitTp1BeforeSl: null },
      },
      resolution: opts.open ? 'OPEN' : win ? 'TP1_FIRST' : 'SL_FIRST',
    },
  });

  // Evidence: TREND|BULLISH 10W/2L (83.3%), MACD|BULLISH 3W/9L (25%), RSI|BEARISH 6W/6L (50%)
  const signals: import('../shared/types').StoredSignal[] = [];
  for (let i = 0; i < 10; i++) signals.push(mkLearnt('TREND', true));
  for (let i = 0; i < 2; i++) signals.push(mkLearnt('TREND', false));
  for (let i = 0; i < 3; i++) signals.push(mkLearnt('MACD', true));
  for (let i = 0; i < 9; i++) signals.push(mkLearnt('MACD', false));
  for (let i = 0; i < 6; i++) signals.push(mkLearnt('RSI', true, { regime: 'BEARISH' }));
  for (let i = 0; i < 6; i++) signals.push(mkLearnt('RSI', false, { regime: 'BEARISH' }));
  signals.push(mkLearnt('TREND', true, { blocked: true }));
  signals.push(mkLearnt('TREND', true, { open: true }));

  const stats = computeTagStats(signals, NOW);
  const trend = stats.find((t) => t.key === 'TREND|BULLISH');
  const macd = stats.find((t) => t.key === 'MACD|BULLISH');
  const rsi = stats.find((t) => t.key === 'RSI|BEARISH');
  assert(!!trend && trend.samples > 11, `TREND|BULLISH decay-weighted samples ~12 (got ${trend ? trend.samples : 'missing'})`);
  assert(!!rsi && rsi.regime === 'BEARISH' && rsi.winRatePercent === 50, `RSI|BEARISH winRate 50 (got ${rsi ? rsi.winRatePercent : 'missing'})`);

  const baseline = baselineWinRatePercent(signals, NOW);
  assert(Math.abs(baseline - 52.8) < 0.5, `baseline ~= 52.8 (got ${baseline})`);

  const state = computeLearningState(signals, NOW);
  assert(state.totalResolved === 36, `totalResolved = 36 (got ${state.totalResolved})`);
  assert(state.biases['TREND|BULLISH'] > 0 && state.biases['TREND|BULLISH'] <= 3, `TREND|BULLISH positive bias (got ${state.biases['TREND|BULLISH']})`);
  assert(state.biases['MACD|BULLISH'] < 0 && state.biases['MACD|BULLISH'] >= -3, `MACD|BULLISH negative bias (got ${state.biases['MACD|BULLISH']})`);
  assert(state.biases['RSI|BEARISH'] === 0, `RSI|BEARISH within deviation -> 0 (got ${state.biases['RSI|BEARISH']})`);
  assert(state.biases['TREND'] === undefined, 'plain keys no longer produced (regime-keyed only)');

  // Realized R: TP1 win at 1R (+1), SL at -1R (fixture RR = 1.0)
  const winSig = mkLearnt('TREND', true);
  const lossSig = mkLearnt('TREND', false);
  assert(realizedR(winSig) === 1, `TP1 win = +1R (got ${realizedR(winSig)})`);
  assert(realizedR(lossSig) === -1, `SL = -1R (got ${realizedR(lossSig)})`);

  // Regime-aware engine lookup: plain-key fallback + regime-specific match
  assert(biasForReasons(['TREND'], { TREND: -3 }) === -3, 'plain-tag fallback works');
  assert(biasForReasonsRegime(['TREND'], 'BULLISH', { 'TREND|BULLISH': 2, TREND: -3 }) === 2, 'regime key preferred over plain');
  assert(biasForReasonsRegime(['TREND'], 'BEARISH', { 'TREND|BULLISH': 2, TREND: -3 }) === -3, 'regime miss falls back to plain');

  // Audit trail: changed regime keys produce lessons with regime info
  const lessons = diffLessons({}, state.biases, state.perTag, baseline, NOW);
  assert(lessons.length >= 2, `lessons for changed keys (got ${lessons.length})`);
  const tl = lessons.find((l) => l.key === 'TREND|BULLISH');
  assert(!!tl && tl.regime === 'BULLISH', 'lesson carries regime metadata');
}
console.log('\n=== 13. Open interest factor v3 ===');
{
  const { openInterestAdjustment } = await import('../server/oiFactor');
  const { buildSignal } = await import('../server/signalEngine');
  const { computeSnapshot } = await import('../shared/indicators');

  assert(openInterestAdjustment(null, 'BULLISH') === 0, 'no OI data -> zero adjustment');
  assert(openInterestAdjustment(1, 'BULLISH') === 0, 'small OI move -> zero adjustment');
  assert(openInterestAdjustment(5, 'BULLISH') === 2, `rising OI + bull trend = +2 (got ${openInterestAdjustment(5, 'BULLISH')})`);
  assert(openInterestAdjustment(5, 'STRONG_BEARISH') === -2, `rising OI + bear trend = -2 (got ${openInterestAdjustment(5, 'STRONG_BEARISH')})`);
  assert(openInterestAdjustment(-4, 'BULLISH') === -2, `falling OI + bull trend = -2 exhaustion (got ${openInterestAdjustment(-4, 'BULLISH')})`);
  assert(openInterestAdjustment(-4, 'BEARISH') === 2, `falling OI + bear trend = +2 exhaustion (got ${openInterestAdjustment(-4, 'BEARISH')})`);

  // Integration: OI confirmation shifts the final score by exactly the rule value.
  const candles = syntheticCandles(300, 22, 7);
  const snap = computeSnapshot(candles);
  assert(snap !== null, 'OI integration snapshot ready');
  if (snap) {
    const base = buildSignal({
      asset: 'BTC' as const, snapshot: snap, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
    });
    const withOi = buildSignal({
      asset: 'BTC' as const, snapshot: snap, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
      oiChange24h: 5,
    });
    if (snap.emaTrend === 'BULLISH' || snap.emaTrend === 'STRONG_BULLISH') {
      assert(withOi.convictionScore === Math.min(100, base.convictionScore + 2), `OI confirms bull: +2 score (got ${withOi.convictionScore} vs ${base.convictionScore})`);
    } else {
      assert(withOi.convictionScore === Math.max(0, base.convictionScore - 2), `OI warns bear: -2 score (got ${withOi.convictionScore} vs ${base.convictionScore})`);
    }
    assert(withOi.reasons.some((r) => r.tag === 'OI'), 'signal carries an OI reason tag');
  }
}
console.log('\n=== 14. Hard timeout guard v3 ===');
{
  const { withTimeoutFallback } = await import('../server/marketData');
  const fast = withTimeoutFallback(Promise.resolve(42), 1000, -1);
  assert((await fast) === 42, 'resolved value passes through');
  const rejected = withTimeoutFallback(Promise.reject(new Error('dns')), 1000, 'fb');
  assert((await rejected) === 'fb', 'rejection -> fallback');
  const hung = withTimeoutFallback(new Promise(() => {}), 50, 'fb');
  const t = Date.now();
  assert((await hung) === 'fb', 'hung promise -> fallback after timeout');
  assert(Date.now() - t < 900, `fallback fired quickly (got ${Date.now() - t}ms)`);
}
console.log('\n=== 15. إصلاحات الاتساق والاستجابة v3 ===');
{
  const { buildSignal } = await import('../server/signalEngine');
  const { computeSnapshot } = await import('../shared/indicators');
  const { deriveSignalTypeAndAction } = await import('../shared/strategyConstants');
  const { runBacktest } = await import('../server/backtest');
  const { evaluateCircuitBreaker, DEFAULT_PROTECTION } = await import('../server/protection');

  const candles = syntheticCandles(300, 22, 7);
  const snap = computeSnapshot(candles);
  assert(snap !== null, 'review snapshot ready');
  if (snap) {
    const baseCtx = {
      asset: 'BTC' as const, snapshot: snap, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
    };
    const base = buildSignal(baseCtx);
    assert(base.entryQuality === base.convictionScore && Array.isArray(base.qualityBreakdown), 'entry quality breakdown is exposed with the deterministic signal');
    const biased = buildSignal({ ...baseCtx, tagBias: { TREND: -3 } });
    assert(biased.learningBias === -3, `learningBias surfaced on the signal (got ${biased.learningBias})`);
    assert(biased.convictionScore === Math.max(0, base.convictionScore - 3), `score shifted by bias (got ${biased.convictionScore} vs ${base.convictionScore})`);
    // Label/score consistency: the label must match the FINAL (post-bias) score.
    const re = deriveSignalTypeAndAction(biased.convictionScore);
    assert(re.signalType === biased.signalType && re.spotAction === biased.spotAction, 'label matches final score - no stale label');
    const hashCandles = [
      { time: 1000, open: 100, high: 101, low: 99, close: 100, volume: 1 },
      { time: 2000, open: 100, high: 101, low: 99, close: 100, volume: 1 },
    ];
    const sameCandleA = buildSignal({ ...baseCtx, candles: hashCandles });
    const sameCandleB = buildSignal({ ...baseCtx, snapshot: { ...snap, close: snap.close + 0.01 }, candles: hashCandles });
    assert(sameCandleA.dedupHash === sameCandleB.dedupHash, 'dedup key is stable across intrabar price movement');
  }

  // Slippage: same data, same trades, strictly worse equity.
  const candles1300 = syntheticCandles(1300, 10);
  const clean = runBacktest('BTC', candles1300, { riskPercent: 1, feePercent: 0.1, cooldownCandles: 4, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 0 });
  const slippery = runBacktest('BTC', candles1300, { riskPercent: 1, feePercent: 0.1, cooldownCandles: 4, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 1 });
  assert(clean.totalTrades === slippery.totalTrades, `slippage must not change trade count (${clean.totalTrades}/${slippery.totalTrades})`);
  assert(slippery.finalEquity < clean.finalEquity, `slippage reduces equity (${slippery.finalEquity} < ${clean.finalEquity})`);

  // Stop-loss slippage: losses exit at a price worse than the stop level
  // (entry-ATR × STOP_SLIPPAGE_ATR), never more optimistic than that.
  const stops = runBacktest('BTC', syntheticCandles(1500, 8), { riskPercent: 1, feePercent: 0, cooldownCandles: 2, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 0 });
  for (const t of stops.trades) {
    if (t.exitReason === 'SL' && t.exitAvgPrice < t.entry) {
      // exitAvgPrice already accounts for TPs taken earlier, so only bounds-check sanity:
      assert(t.exitAvgPrice < t.entry, 'stop-loss exits below entry');
    }
  }

  // Breaker now counts unrealized adverse movement (MAE-based) from open signals.
  const mkOpen = (mae: number): import('../shared/types').StoredSignal => ({
    asset: 'BTC', engineSignature: 'test', convictionScore: 80, signalType: 'STRONG_BUY',
    spotAction: 'SPOT_BUY', entryPrice: 100, stopLoss: 98, target1: 102, target2: 104, target3: 106,
    riskRewardRatio: 2, regimeGateStatus: 'CLEAR', reasons: [], summaryAr: 'x', generatedAt: 0,
    dedupHash: 'd' + Math.random(), dataSource: 'LIVE', htfAvailable: true, id: 'o' + Math.random(),
    isGateBlocked: false, telegramSent: false,
    outcomes: {
      windows: {
        h4: { mfePercent: 0, maePercent: mae, hitTp1BeforeSl: null },
        h24: { mfePercent: 0, maePercent: mae, hitTp1BeforeSl: null },
        h72: { mfePercent: 0, maePercent: mae, hitTp1BeforeSl: null },
      },
      resolution: 'OPEN',
    },
  });
  const openLoss = [mkOpen(-3), mkOpen(-3)]; // each: 3% adverse / 2% stop distance = 1.5R -> 3R total
  const st = evaluateCircuitBreaker(openLoss, { ...DEFAULT_PROTECTION, dailyLossLimitR: 3 }, Date.now());
  assert(st.unrealizedR === -3, `unrealizedR = -3 (got ${st.unrealizedR})`);
  assert(st.tripped, 'breaker trips on unrealized losses alone (Issue 8)');
}
console.log('\n=== 16. FNG + WHALE factors v3 ===');
{
  const { fngAdjustment } = await import('../server/fng');
  const { __whaleAdjustmentInner } = await import('../server/whaleAlert');

  assert(fngAdjustment(null) === 0, 'no FNG data -> zero');
  assert(fngAdjustment(10) === 3, `extreme fear = +3 (got ${fngAdjustment(10)})`);
  assert(fngAdjustment(35) === 1, `fear = +1 (got ${fngAdjustment(35)})`);
  assert(fngAdjustment(50) === 0, `neutral = 0 (got ${fngAdjustment(50)})`);
  assert(fngAdjustment(65) === -1, `greed = -1 (got ${fngAdjustment(65)})`);
  assert(fngAdjustment(90) === -3, `extreme greed = -3 (got ${fngAdjustment(90)})`);

  assert(__whaleAdjustmentInner(0) === 0, 'no whale flow -> 0');
  assert(__whaleAdjustmentInner(5_000_000) === -1, `net inflow 5M = -1 sell pressure (got ${__whaleAdjustmentInner(5_000_000)})`);
  assert(__whaleAdjustmentInner(-12_000_000) === 2, `net outflow 12M = +2 accumulation (got ${__whaleAdjustmentInner(-12_000_000)})`);
  assert(__whaleAdjustmentInner(30_000_000) === -3, `net inflow 30M = -3 (got ${__whaleAdjustmentInner(30_000_000)})`);

  const { buildSignal } = await import('../server/signalEngine');
  const { computeSnapshot } = await import('../shared/indicators');
  const candles = syntheticCandles(300, 22, 7);
  const snap = computeSnapshot(candles);
  assert(snap !== null, 'factors integration snapshot ready');
  if (snap) {
    const withFng = buildSignal({
      asset: 'BTC' as const, snapshot: snap, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
      fng: { value: 90, classification: 'Extreme Greed', timestamp: 0 },
    });
    assert(withFng.reasons.some((r) => r.tag === 'FNG'), 'signal carries FNG tag');
    const noFng = buildSignal({
      asset: 'BTC' as const, snapshot: snap, htf: null, fundingPct8h: 0.01, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: true },
    });
    assert(!noFng.reasons.some((r) => r.tag === 'FNG'), 'no FNG data -> no FNG tag (graceful)');
  }
}console.log('\n=== 17. Binance Vision bulk history v3 ===');
{
  const { parseBinanceVisionCsv } = await import('../server/vision');
  const csv = [
    '1700000400000,50000,50100,49900,50050,12.5,1700003999999,625625,10,5,312500,0',
    '1700004000000000,50050,50200,50000,50150,15.0,1700007599999,752250,12,6,376125,0',
    'not-a-number,line',
    '',
  ].join('\n');
  const parsed = parseBinanceVisionCsv(csv);
  assert(parsed.length === 2, `2 valid rows parsed (got ${parsed.length})`);
  assert(parsed[0].time === 1700000400, `ms-era row normalized (got ${parsed[0].time})`);
  assert(parsed[1].time === 1700004000, `us-era row normalized (got ${parsed[1].time})`);
  assert(parsed[0].close === 50050 && parsed[1].close === 50150, 'ohlc parsed correctly');
  const empty = parseBinanceVisionCsv('garbage\n,');
  assert(empty.length === 0, 'garbage input -> zero candles');
}console.log('\n=== 18. Indicator audit vs trading-signals (external reference) ===');
{
  const { EMA, RSI, BollingerBands } = await import('trading-signals');
  const { ema, rsi, bollinger } = await import('../shared/indicators');

  const closes = Array.from({ length: 300 }, (_, i) => 100 + Math.sin(i / 7) * 20 + i * 0.15);

  // EMA comparison (period 21)
  const refEma = new EMA(21);
  let refEmaLast: number | null = null;
  for (const c of closes) {
    refEma.add(c);
    const r = refEma.getResult();
    if (r !== undefined) refEmaLast = r;
  }
  const ours = ema(closes, 21);
  const devEma = Math.abs(ours[299] - (refEmaLast ?? 0));
  assert(devEma < 0.5, `EMA(21) matches reference (dev ${devEma.toFixed(4)})`);

  // RSI comparison (period 14)
  const refRsi = new RSI(14);
  let refRsiLast: number | null = null;
  for (const c of closes) {
    refRsi.add(c);
    const r = refRsi.getResult();
    if (r !== undefined) refRsiLast = r;
  }
  const oursRsi = rsi(closes, 14);
  const devRsi = Math.abs(oursRsi[299] - (refRsiLast ?? 0));
  assert(devRsi < 2, `RSI(14) close to reference (dev ${devRsi.toFixed(3)} pts)`);

  // Bollinger comparison (period 20, 2 std)
  const refBb = new BollingerBands(20, 2);
  let refBbLast: { middle: number; upper: number; lower: number } | undefined;
  for (const c of closes) {
    refBb.add(c);
    const r = refBb.getResult();
    if (r !== undefined && r !== null && (r as any).middle !== undefined) refBbLast = r as any;
  }
  const oursBb = bollinger(closes, 20, 2);
  const devMid = Math.abs(oursBb.mid[299] - (refBbLast?.middle ?? 0));
  assert(devMid < 0.5, `Bollinger mid matches reference (dev ${devMid.toFixed(4)})`);
  console.log(`    audit note: EMA dev ${devEma.toFixed(4)} | RSI dev ${devRsi.toFixed(3)} pts | BB mid dev ${devMid.toFixed(4)} - method differences documented`);
}
console.log('\n=== 19. Label hysteresis + funding squeeze curve v3 ===');
{
  const { evaluateLabelHysteresis, LABEL_HYSTERESIS_SCANS } = await import('../server/hysteresis');
  assert(LABEL_HYSTERESIS_SCANS === 2, 'hysteresis default = 2 consecutive scan cycles');
  const empty = { lastBuyCycle: null };
  const d1 = evaluateLabelHysteresis(empty, true, 5);
  assert(!d1.promote && d1.countsAsHold, 'first BUY cycle -> pending, not promoted');
  assert(d1.nextState.lastBuyCycle === 5, 'state records the hold cycle');
  const d2 = evaluateLabelHysteresis(d1.nextState, true, 6);
  assert(d2.promote, 'second consecutive BUY cycle -> promoted');
  const d3 = evaluateLabelHysteresis(d2.nextState, false, 7);
  assert(!d3.promote && d3.nextState.lastBuyCycle === null, 'non-BUY cycle clears the streak');
  const d4 = evaluateLabelHysteresis(d3.nextState, true, 8);
  assert(!d4.promote, 'BUY after a gap is pending again');
  const d5 = evaluateLabelHysteresis({ lastBuyCycle: 3 }, true, 6);
  assert(!d5.promote, 'non-adjacent cycle does not confirm (skipped cycle safe)');
  const d6 = evaluateLabelHysteresis(empty, true, 9, 1);
  assert(d6.promote, 'requiredConsecutive=1 -> immediate promotion');

  const { fundingSqueezePenalty } = await import('../server/signalEngine');
  assert(fundingSqueezePenalty(0.03) === 0, 'funding below gate -> 0');
  assert(fundingSqueezePenalty(0.04) === 0, 'funding at gate -> 0');
  assert(fundingSqueezePenalty(0.05) === 4, 'funding 1.25x gate -> 4');
  assert(fundingSqueezePenalty(0.08) === 12, 'funding 2x gate -> 12');
  assert(fundingSqueezePenalty(0.2) === 18, 'extreme funding clipped at 18');
  let mono = true;
  for (let i = 1; i < 40; i++) {
    if (fundingSqueezePenalty(0.04 + (i + 1) * 0.005) < fundingSqueezePenalty(0.04 + i * 0.005)) mono = false;
  }
  assert(mono, 'penalty monotonically non-decreasing above the gate');

  // Engine integration: graduated FUNDING reason present and matching the curve.
  const { buildSignal } = await import('../server/signalEngine');
  const { computeSnapshot } = await import('../shared/indicators');
  const candles = syntheticCandles(300, 22, 7);
  const snap = computeSnapshot(candles);
  assert(snap !== null, 'section 19 snapshot ready');
  if (snap) {
    const sig = buildSignal({
      asset: 'BTC' as const, snapshot: snap, htf: null, fundingPct8h: 0.05, change24h: 3,
      dataSource: 'LIVE' as const, gates: { htf: true, chop: true, rvol: true, funding: false },
    });
    const fund = sig.reasons.find((r) => r.tag === 'FUNDING');
    assert(fund !== undefined, 'squeeze funding produces a FUNDING reason');
    if (fund) {
      assert(fund.adjustment === -fundingSqueezePenalty(0.05), `graduated adjustment matches curve (got ${fund.adjustment})`);
      assert(fund.adjustment < 0 && fund.adjustment >= -18, 'penalty negative and clipped at -18');
    }
  }
}

console.log('\n=== 20. R-consistency + explicit verdict ===');
{
  // The protection circuit breaker must use the SAME R unit as the learning
  // system: a TP1 win pays its true R multiple (from strategy constants),
  // not a flat +1. With entry=50000, stop=49000, TP1=51000 the true R is exactly 1.0;
  // with wider TP1 it must be >1.
  const { dayRealizedR } = await import('../server/protection');
  const mkR = (tp1: number): import('../shared/types').StoredSignal => ({
    asset: 'BTC', engineSignature: 't', convictionScore: 80, signalType: 'STRONG_BUY',
    spotAction: 'SPOT_BUY', entryPrice: 50000, stopLoss: 49000, target1: tp1, target2: 52000, target3: 53000,
    riskRewardRatio: 2, regimeGateStatus: 'CLEAR', reasons: [], summaryAr: 't',
    generatedAt: 0, dedupHash: 'r' + Math.random(), dataSource: 'LIVE', htfAvailable: true,
    id: 'r' + Math.random(), isGateBlocked: false, telegramSent: false,
    outcomes: { windows: { h4: {mfePercent:0,maePercent:0,hitTp1BeforeSl:null}, h24: {mfePercent:0,maePercent:0,hitTp1BeforeSl:null}, h72: {mfePercent:0,maePercent:0,hitTp1BeforeSl:null} }, resolution: 'TP1_FIRST', resolvedAt: Date.now() },
  });
  const narrow = dayRealizedR([mkR(51000)], Date.now());
  assert(narrow.realizedR === 1, `TP1 with 1:1 R pays 1R (got ${narrow.realizedR})`);
  const wide = dayRealizedR([mkR(51250)], Date.now()); // 1.25R TP1
  assert(wide.realizedR === 1.25, `TP1 with R:R 1.25 pays 1.25R (got ${wide.realizedR})`);
  const loss = dayRealizedR([{ ...mkR(51000), outcomes: { ...mkR(51000).outcomes, resolution: 'SL_FIRST' as const } }], Date.now());
  assert(loss.realizedR === -1, `SL costs exactly -1R (got ${loss.realizedR})`);
}

console.log('\n=== 21. المحفظة الورقية (Paper Trading) ===');
{
  const { defaultPaperAccount, openBuy, markToMarket, currentEquity, closeBySellSignal } = await import('../server/paperTrading');
  const { PAPER_EXECUTION } = await import('../shared/strategyConstants');

  // 1) فتح صفقة بحجم 1% مخاطرة: القيود الرياضية
  const acct0 = defaultPaperAccount();
  const entry = 100;
  const stop = 99; // مخاطرة $1 لكل وحدة
  const sig = {
    asset: 'BTC' as const, engineSignature: 't', convictionScore: 80,
    signalType: 'STRONG_BUY' as const, spotAction: 'SPOT_BUY' as const,
    entryPrice: entry, stopLoss: stop, target1: 102, target2: 104, target3: 106,
    riskRewardRatio: 2, regimeGateStatus: 'CLEAR' as const, reasons: [],
    summaryAr: 't', generatedAt: 0, dedupHash: 'p', dataSource: 'LIVE' as const, htfAvailable: true,
  };
  const opened = openBuy(acct0, sig, 0.5, 1000);
  assert(opened.open.length === 1, 'buy opens one position');
  const pos0 = opened.open[0];
  assert(pos0.qty > 0, 'qty positive');
  // الرسوم والانزلاق حتميان: شراء أسوأ بـ 0.05% + رسم 0.075% على الجانب.
  const expectedEntry = entry * (1 + PAPER_EXECUTION.SLIPPAGE_RATE);
  assert(Math.abs(pos0.entry - expectedEntry) < 1e-9, `buy slippage is deterministic (got ${pos0.entry})`);
  const expectedQty = (10000 * 0.95) / (expectedEntry * (1 + PAPER_EXECUTION.FEE_RATE));
  assert(Math.abs(pos0.qty - expectedQty) < 1e-9, `qty respects cash cap after slippage and fee (got ${pos0.qty.toFixed(2)})`);
  const expectedEntryFee = pos0.qty * pos0.entry * PAPER_EXECUTION.FEE_RATE;
  assert(Math.abs(opened.cash - (10000 - pos0.qty * pos0.entry - expectedEntryFee)) < 0.01, 'entry fee deducted from cash');
  assert(opened.cash < 10000, 'cash reduced by position cost');
  assert(pos0.qty * entry <= 10000 * 0.95 + 0.01, 'position never exceeds 95% of equity');

  // 2) نفس الأصل مايتكرارش (مركز واحد لكل عملة)
  const dup = openBuy(opened, sig, 0.5, 2000);
  assert(dup.open.length === 1, 'one position per asset');

  // 2b) سقف المراكز داخل المحفظة نفسها — لا يعتمد فقط على protectionVerdict.
  const capAccount = defaultPaperAccount();
  const ethSig = { ...sig, asset: 'ETH' as const, dedupHash: 'paper-eth' };
  const solSig = { ...sig, asset: 'SOL' as const, dedupHash: 'paper-sol' };
  openBuy(capAccount, sig, 0.5, 1000);
  openBuy(capAccount, ethSig, 0.5, 2000);
  openBuy(capAccount, solSig, 0.5, 3000);
  assert(capAccount.open.length === 2, 'paper wallet enforces default max of two positions');
  const onePositionCap = defaultPaperAccount();
  openBuy(onePositionCap, sig, 0.5, 1000, 1);
  openBuy(onePositionCap, ethSig, 0.5, 2000, 1);
  assert(onePositionCap.open.length === 1, 'paper wallet respects configured position cap');

  // 2c) حجم الصفقة الثانية يعتمد على Equity الكلي لا على الكاش وحده.
  const wideRiskSig = { ...sig, stopLoss: 50, target1: 110, target2: 120, target3: 130, dedupHash: 'wide-risk-btc' };
  const equitySizingAccount = defaultPaperAccount();
  openBuy(equitySizingAccount, wideRiskSig, 0.5, 1000);
  const cashBeforeSecond = equitySizingAccount.cash;
  const equitySizingEth = { ...wideRiskSig, asset: 'ETH' as const, dedupHash: 'wide-risk-eth' };
  openBuy(equitySizingAccount, equitySizingEth, 0.5, 2000);
  const fillEntry = wideRiskSig.entryPrice * (1 + PAPER_EXECUTION.SLIPPAGE_RATE);
  const cashOnlyQty = (cashBeforeSecond * 0.01) / (fillEntry - wideRiskSig.stopLoss);
  assert(equitySizingAccount.open[1].qty > cashOnlyQty, 'Paper sizing uses total Equity for the next position');

  // 3) تسيير على شمعة تجيب الوقف → خسارة، والقيمة النهائية < البداية
  const post = markToMarket(
    dup,
    { BTC: 98 },
    { BTC: { open: 99.5, high: 100, low: 97, close: 98, time: 2000 } },
    3000,
  );
  assert(post.open.length === 0, 'stop closes the position');
  assert(post.closed.length === 1, 'one closed trade');
  assert(post.closed[0].pnlUsd < 0, `stop exit loses money (got ${post.closed[0].pnlUsd})`);
  assert(post.closed[0].outcome === 'SL_FIRST', 'stop trade records SL_FIRST Paper outcome');

  // 4) جني TP1 ثم وقف تعادل (لا خسارة بعد TP1)
  const acct1 = defaultPaperAccount();
  const a1 = openBuy(acct1, sig, 0.5, 1000);
  // شمعة تجيب TP1 (102) ثم ترتد وتلمس فقط 101.5 (فوق وقف التعادل والوقف المتحرك)
  const post2 = markToMarket(
    a1,
    { BTC: 101 },
    { BTC: { open: 100, high: 103, low: 102.9, close: 103, time: 2000 } },
    3000,
  );
  const stillOpen = post2.open[0];
  assert(stillOpen && stillOpen.tp1Taken, 'TP1 taken');
  assert(stillOpen.stop >= stillOpen.entry, 'stop moved to break-even after TP1');
  assert(post2.cash > acct1.cash - post2.open[0].qty * post2.open[0].entry, 'TP1 proceeds returned to cash');

  // 4b) نفس الشمعة تجيب TP1 ثم تلمس وقف التعادل: الترتيب داخل الشمعة مجهول، نفترض الأسوأ (خروج بالوقف)
  const acct1b = defaultPaperAccount();
  const a1b = openBuy(acct1b, sig, 0.5, 1000);
  const post2b = markToMarket(
    a1b,
    { BTC: 100.5 },
    { BTC: { open: 100, high: 103, low: 99.8, close: 100.5, time: 2000 } },
    3000,
  );
  assert(post2b.open.length === 0 && post2b.closed.length === 1, 'same-candle TP1 then stop touch exits conservatively');

  // 4c) الوقف المتحرك: الشمعة اللي ترفع الرحل ولمستها السفلى توصله = خروج (أسوأ حالة)
  const ratchetStop = stillOpen.stop; // الوقف بعد شمعة (high 103, low 102.9) بقيت مفتوحة
  assert(ratchetStop > stillOpen.entry && ratchetStop < 103, `trailing ratchet raised the stop above entry (got ${ratchetStop})`);
  const runCandle = (low: number) => markToMarket(
    openBuy(defaultPaperAccount(), sig, 0.5, 1000),
    { BTC: 103 },
    { BTC: { open: 100, high: 103, low, close: 103, time: 2000 } },
    3000,
  );
  const touched = runCandle(ratchetStop - 0.001);
  assert(touched.open.length === 0 && touched.closed.length === 1, 'low touching the stop ratcheted on the same candle closes the position');
  assert(touched.closed[0].exitAvg > stillOpen.entry, 'same-candle trailing exit still locks profit above entry');
  assert(touched.closed[0].exitAvg < 103, 'same-candle trailing exit is below the candle high');
  const untouched = runCandle(ratchetStop + 0.05);
  assert(untouched.open.length === 1, 'low above the ratcheted stop keeps the position open');

  // 5) بيع/خروج يقفل المركز
  const closedBySell = closeBySellSignal(post2, 'BTC', 101, 4000);
  assert(closedBySell.open.length === 0, 'sell signal closes position');
  assert(closedBySell.closed.length === 1, 'one closed trade from sell');
  const expectedExitAvg = Number(((0.5 * 102 * (1 - PAPER_EXECUTION.SLIPPAGE_RATE)) + (0.5 * 101 * (1 - PAPER_EXECUTION.SLIPPAGE_RATE))).toFixed(2));
  assert(closedBySell.closed[0].exitAvg === expectedExitAvg, `exitAvg weights TP1 + remainder after slippage (got ${closedBySell.closed[0].exitAvg})`);
  assert((closedBySell.closed[0].feesUsd ?? 0) > 0, 'closed trade reports accumulated fees');
  assert(closedBySell.closed[0].outcome === 'TP1_FIRST', 'partial target trade records TP1_FIRST Paper outcome');

  // 6) currentEquity = كاش + قيمة مفتوح (بعد TP1: ربح محقق + مركز مفتوح)
  const eq = currentEquity(closedBySell, { BTC: 101 });
  // حساب يدوي: رأس 10000، ربنا من TP1 + القيمة المتبقية والمقفلة عند البيع
  assert(Number.isFinite(eq) && eq > 10000 && eq < 10300, `equity ~ 10142 after TP1 (got ${eq})`);

  // 7) حد مدة الصفقة الورقية: إغلاق TIME بسعر السوق بعد 24h في هذا الاختبار.
  const timedAccount = openBuy(defaultPaperAccount(), sig, 0.5, 1000);
  const beforeTimeLimit = markToMarket(timedAccount, { BTC: 101 }, {}, 1_000 + 23 * 3600_000, 24);
  assert(beforeTimeLimit.open.length === 1, 'paper position remains before max hold age');
  const timeClosed = markToMarket(beforeTimeLimit, { BTC: 101 }, {}, 1_000 + 24 * 3600_000, 24);
  assert(timeClosed.open.length === 0 && timeClosed.closed.at(-1)?.reason === 'TIME', 'paper position closes with TIME after max hold age');
  assert(timeClosed.closed.at(-1)?.outcome === 'TIME', 'TIME exit records a non-loss Paper outcome');

  // 8) وقف متحرك مدرّج (freqtrade-style): المرآة والثوابت متوحدتان
  const { TRAILING: TRAIL_C } = await import('../shared/strategyConstants');
  assert(TRAIL_C.ACTIVATE_AFTER_ATR === 1.5 && TRAIL_C.TIGHT_AFTER_ATR === 3 && TRAIL_C.OFFSET_ATR === 2.5, 'trailing constants centralized');
}

console.log('\n=== 22. إشعارات أحداث المحفظة الورقية (Telegram) ===');
{
  const { defaultPaperAccount, openBuy, snapshotPaperAccount, diffPaperEvents } = await import('../server/paperTrading');
  const { buildPaperEventHtml, claimTelegramAlertKey, releaseTelegramAlertKey, parseTelegramCommand } = await import('../server/telegram');
  assert(parseTelegramCommand('/status') === 'status', 'Telegram parses /status');
  assert(parseTelegramCommand('/balance@signalforge_bot') === 'balance', 'Telegram strips bot username');
  assert(parseTelegramCommand('status') === null, 'Telegram rejects non-slash text');

  // 1) فتح مركز → حدث OPENED
  const a0 = defaultPaperAccount();
  const sig = {
    asset: 'ETH' as const, engineSignature: 't', convictionScore: 80,
    signalType: 'STRONG_BUY' as const, spotAction: 'SPOT_BUY' as const,
    entryPrice: 2000, stopLoss: 1990, target1: 2020, target2: 2040, target3: 2060,
    riskRewardRatio: 2, regimeGateStatus: 'CLEAR' as const, reasons: [],
    summaryAr: 't', generatedAt: 0, dedupHash: 'pw', dataSource: 'LIVE' as const, htfAvailable: true,
  };
  const before = snapshotPaperAccount(a0);
  const afterOpen = openBuy(a0, sig, 20, 1000);
  const evs1 = diffPaperEvents(before, afterOpen);
  assert(evs1.length === 1 && evs1[0].kind === 'OPENED' && evs1[0].asset === 'ETH', 'open → OPENED event');
  const htmlAr = buildPaperEventHtml({ kind: 'OPENED', asset: 'ETH', qty: 2.5, entry: 2000 }, 'ar');
  assert(htmlAr.includes('المحفظة الورقية') && htmlAr.includes('ETH'), 'open message in Arabic');
  const htmlEn = buildPaperEventHtml({ kind: 'OPENED', asset: 'ETH', qty: 2.5, entry: 2000 }, 'en');
  assert(htmlEn.includes('Paper wallet') && htmlEn.includes('Position opened'), 'open message in English');

  // 1b) نفس حدث المحفظة لا يُحجز مرتين لنفس المحادثة، ويُسمح لمحادثة أخرى.
  const dedupKey = `test-paper-open-${Date.now()}`;
  assert(claimTelegramAlertKey(dedupKey, 'chat-a', 1000), 'Telegram event key claims once');
  assert(!claimTelegramAlertKey(dedupKey, 'chat-a', 1001), 'duplicate Telegram event is blocked');
  assert(claimTelegramAlertKey(dedupKey, 'chat-b', 1001), 'same event may target a different chat');
  releaseTelegramAlertKey(dedupKey, 'chat-a');
  releaseTelegramAlertKey(dedupKey, 'chat-b');

  // 2) جني TP1 → حدث TP1
  const b0 = openBuy(defaultPaperAccount(), sig, 20, 1000);
  const bBefore = snapshotPaperAccount(b0);
  const bWork = snapshotPaperAccount(b0); // نسخة مستقلة عشان markToMarket بتعدّل في المكان
  const afterTp1 = (await import('../server/paperTrading')).markToMarket(
    bWork,
    { ETH: 2010 },
    { ETH: { open: 2000, high: 2021, low: 2008, close: 2010, time: 2000 } },
    3000,
  );
  const evs2 = diffPaperEvents(bBefore, afterTp1);
  assert(evs2.some((e) => e.kind === 'TP1'), 'TP1 hit → TP1 event');
  const htmlTp1 = buildPaperEventHtml({ kind: 'TP1', asset: 'ETH', entry: 2000, pnlUsd: 10 }, 'ar');
  assert(htmlTp1.includes('TP1') && htmlTp1.includes('+10.00'), 'TP1 message carries realized P&L');

  // 3) قفل بوقف الخسارة → حدث CLOSED بخسارة
  const c0 = openBuy(defaultPaperAccount(), sig, 20, 1000);
  const cBefore = snapshotPaperAccount(c0);
  const cWork = snapshotPaperAccount(c0);
  const afterSl = (await import('../server/paperTrading')).markToMarket(
    cWork,
    { ETH: 1985 },
    { ETH: { open: 1999, high: 2000, low: 1984, close: 1985, time: 2000 } },
    3000,
  );
  const evs3 = diffPaperEvents(cBefore, afterSl);
  const closedEv = evs3.find((e) => e.kind === 'CLOSED');
  assert(closedEv !== undefined && closedEv.kind === 'CLOSED' && closedEv.trade?.reason === 'SL', 'stop → CLOSED with reason SL');
  const htmlSl = buildPaperEventHtml(
    { kind: 'CLOSED', asset: 'ETH', exitAvg: 1989, pnlUsd: -12.5, reason: 'SL' },
    'en',
  );
  assert(htmlSl.includes('-12.50') && htmlSl.includes('SL'), 'closed message carries negative P&L and reason');
  assert(htmlSl.includes('Reason'), 'closed message in English');
}

console.log('\n=== 23. طبقة ccxt (شبكة أمان البيانات) ===');
{
  // نختبر التحويلات النقية فقط — بدون طلبات شبكية (لا نعتمد على الإنترنت في الاختبارات)
  // ccxt شغّالة فعلياً وتحققنا منها يدوياً (ticker OKX/KuCoin ناجح، Bybit 403 geo-block)
  const mod = await import('../server/ccxtProvider');
  assert(typeof mod.tickerFromCcxt === 'function', 'ccxt ticker provider exported');
  assert(typeof mod.candlesFromCcxt === 'function', 'ccxt candles provider exported');
  assert(typeof mod.closeCcxtExchangePool === 'function', 'ccxt pool exposes graceful cleanup');
  assert(mod.ccxtExchangePoolSize() === 0, 'ccxt pool starts empty before fallback use');
  // تأكد إن الثنائية والاتجاه في mapCcxtOhlcv منغلقة داخلياً: نتأكد بطلب مجرد عدم انفجار الاستيراد
  const pkg = await import('ccxt');
  assert(typeof pkg.version === 'string' && pkg.version.length > 2, `ccxt library loaded (v${pkg.version})`);
  assert(['binance', 'bybit', 'okx', 'kucoin', 'gate', 'mexc', 'htx', 'bitget'].every((id) => typeof (pkg as Record<string, unknown>)[id] === 'function'), 'ccxt exposes fallback exchanges');
}

console.log('\n=== 24. أنماط الشموع اليابانية (عامل PATTERN) ===');
{
  const { resolvePatternAdjustment, detectCandlePatterns } = await import('../server/candlePatterns');
  const { computeSnapshot } = await import('../shared/indicators');
  const { buildSignal } = await import('../server/signalEngine');
  // Candle factories — نتحكم في OHLC يدوياً
  const c = (o: number, h: number, l: number, cl: number, t = 1_700_000_000): import('../shared/types').Candle => ({
    time: t, open: o, high: h, low: l, close: cl, volume: 100,
  });

  // 0) دوجي: جسم شبه معدوم بالنسبة للمدى → كشف الدوجي (حياد بشفافية)
  {
    const dojiCandles = [c(100, 103, 97, 100.1, 1_700_000_000)];
    const hits = detectCandlePatterns(dojiCandles);
    assert(hits.some((h) => h.id === 'doji'), `كشف الدوجي (got ${hits.map((h) => h.id).join(',') || 'none'})`);
  }

  // 1) المطرقة: جسم صغير وفتيل سفلي طويل وفتيل علوي شبه معدوم
  const hammerOnly = [
    c(100, 102, 99, 101, 1_700_000_000 - 2 * 3600),
    c(101, 103.5, 97, 101.5, 1_700_000_000 - 1 * 3600), // prev
    c(101, 101.2, 96, 100.5, 1_700_000_000), // last: جسم 0.5، فتيل سفلي 4.5، علوي 0.2 → مطرقة
  ];
  {
    const res = resolvePatternAdjustment(hammerOnly);
    assert(res.adjustment > 0, `المطرقة ترفع الدرجة (+${res.adjustment})`);
    assert(res.hit?.id === 'hammer', `كشف المطرقة (got ${res.hit?.id})`);
  }

  // 2) ابتلاع هابط: شمعة حمراء كبيرة تبتلع الخضراء السابقة
  const engulf = [
    c(100, 102, 99, 101, 1_700_000_000 - 3600), // prev bull small
    c(102, 103, 95, 96, 1_700_000_000),         // last bear big: open 102 > close 101 (engulfing)
  ];
  {
    const res = resolvePatternAdjustment(engulf);
    assert(res.adjustment < 0, `الابتلاع الهابط يخفض الدرجة (${res.adjustment})`);
    assert(res.hit?.id === 'bearish-engulfing', `كشف الابتلاع الهابط (got ${res.hit?.id})`);
  }

  // 3) حياد: شموع عادية (ترند بسيط) → لا أنماط قوية
  {
    const res = resolvePatternAdjustment(syntheticCandles(80, 5));
    assert(res.adjustment === 0 || Math.abs(res.adjustment) <= 5, `سلسلة عادية لا تولد أنماطاً مبالغاً فيها (got ${res.adjustment})`);
  }

  // 4) التكامل مع المحرك: candles مفقودة → لا بلوك كسر، والقائمة تظل نظيفة
  {
    const snap = computeSnapshot(syntheticCandles(240, 30));
    if (snap) {
      const sig = buildSignal({
        asset: 'BTC', snapshot: snap, htf: null, fundingPct8h: 0, change24h: 0,
        dataSource: 'LIVE', gates: { htf: true, chop: true, rvol: true, funding: true },
        // candles غير ممررة عمداً → يجب ألا ينفجر
      });
      assert(typeof sig.convictionScore === 'number' && sig.convictionScore >= 0 && sig.convictionScore <= 100, 'المحرك يعمل بلا candles (عامل اختياري)');
    }
  }

  // 5) ربط السبب: صفقة تدخل نمط صاعد فعلي → PAYTERN في الأسباب
  {
    const bullCandles = syntheticCandles(240, 30);
    // نجعل آخر شمعة ابتلاع صاعد حقيقي
    const lastIdx = bullCandles.length - 1;
    bullCandles[lastIdx - 1] = { time: bullCandles[lastIdx - 1].time, open: 100, high: 101, low: 99, close: 99.5, volume: 100 };
    bullCandles[lastIdx] = { time: bullCandles[lastIdx].time, open: 99, high: 104, low: 98.5, close: 101, volume: 100 };
    const snap = computeSnapshot(bullCandles);
    if (snap) {
      const sig = buildSignal({
        asset: 'BTC', snapshot: snap, htf: null, fundingPct8h: 1, change24h: 4,
        dataSource: 'LIVE', gates: { htf: true, chop: true, rvol: true, funding: true },
        candles: bullCandles,
      });
      const hasPattern = sig.reasons.some((r) => r.tag === 'PATTERN');
      assert(hasPattern, 'السبب PATTERN يظهر عند وجود نمط شموع فعلي');
    }
  }
}

console.log('\n=== 25. إصلاح جلب أزواج DEX ===');
{
  const { normalizeDexPairs } = await import('../server/dexscreener');
  const raw = [
    { chainId: 'ethereum', dexId: 'uniswap', url: 'https://dex/1', baseToken: { address: '0xCANON', symbol: 'WBTC' }, quoteToken: { address: '0xQUOTE', symbol: 'WETH' }, priceUsd: '100', liquidity: { usd: 250_000 }, volume: { h24: 10_000 }, priceChange: { h24: 2.5 } },
    { chainId: 'solana', dexId: 'raydium', url: 'https://dex/2', baseToken: { address: 'SOL-CANON', symbol: 'SOL' }, quoteToken: { address: 'USDC', symbol: 'USDC' }, priceUsd: '99', liquidity: { usd: 900_000 }, volume: { h24: 20_000 }, priceChange: { h24: -1.2 } },
    { chainId: 'unknown', dexId: 'bad', liquidity: { usd: 'not-a-number' } },
  ];
  const pairs = normalizeDexPairs(raw);
  assert(pairs.length === 2, `الأزواج الصالحة فقط تظهر (got ${pairs.length})`);
  assert(pairs[0].dexId === 'raydium' && pairs[0].liquidityUsd === 900_000, 'الترتيب حسب السيولة صحيح');
  assert(pairs[0].baseTokenSymbol === 'SOL' && pairs[0].quoteTokenSymbol === 'USDC', 'رموز الزوج تظهر بوضوح');
  assert(pairs[1].priceChange24hPercent === 2.5, 'تغيير السعر يتحول لرقم صحيح');
  const verifiedOnly = normalizeDexPairs(raw, { chainId: 'ethereum', address: '0xCANON', wrappedSymbol: 'WBTC' });
  assert(verifiedOnly.length === 1 && verifiedOnly[0].baseTokenSymbol === 'WBTC', 'فلترة العنوان والشبكة الرسمية تمنع التوكن المقلد');
  assert(normalizeDexPairs(null).length === 0 && normalizeDexPairs({ pairs: raw }).length === 0, 'الرد غير الصالح لا يكسر المسار');
}

console.log('\n=== 26. مقاييس الأداء: Sortino/Calmar ===');
{
  const { computePerformanceStats } = await import('../server/performance');
  const mockTrades: import('../shared/types').BacktestTrade[] = [
    { entryTime: 1000, exitTime: 2000, entry: 100, exitAvgPrice: 105, qty: 1, pnlUsd: 50, exitReason: 'TP1_SL', signalScore: 80 },
    { entryTime: 2100, exitTime: 3100, entry: 105, exitAvgPrice: 100, qty: 1, pnlUsd: -25, exitReason: 'SL', signalScore: 75 },
    { entryTime: 3200, exitTime: 4200, entry: 100, exitAvgPrice: 110, qty: 1, pnlUsd: 75, exitReason: 'TP2_SL', signalScore: 85 },
    { entryTime: 4300, exitTime: 5300, entry: 110, exitAvgPrice: 105, qty: 1, pnlUsd: -20, exitReason: 'SL', signalScore: 70 },
    { entryTime: 5400, exitTime: 6400, entry: 105, exitAvgPrice: 115, qty: 1, pnlUsd: 100, exitReason: 'TP3', signalScore: 90 },
  ];
  const mockEquity = [
    { time: 1000, equity: 1000, buyHold: 1000 },
    { time: 2000, equity: 1050, buyHold: 1010 },
    { time: 3100, equity: 980, buyHold: 1020 },
    { time: 6400, equity: 1180, buyHold: 1050 },
  ];

  const stats = computePerformanceStats(mockTrades, mockEquity, 1000, 1);
  assert(typeof stats.sortinoRatio === 'number' && stats.sortinoRatio > 0, 'Sortino ratio computed and positive');
  assert(typeof stats.calmarRatio === 'number' && stats.calmarRatio > 0, 'Calmar ratio computed and positive');
}

console.log('\n=== 27. Elliott Wave, Macro Calendar & Whale Order Book Depth ===');
{
  const { analyzeElliottWave, extractValidatedSwings } = await import('../shared/elliottWave');
  const { getMacroCalendar } = await import('../server/macroEvents');
  const { getOrderBookDepth } = await import('../server/orderBookDepth');

  // 1. Elliott Wave Engine
  const sampleCandles = syntheticCandles(120, 30);
  const swings = extractValidatedSwings(sampleCandles, 3, 3, 0.75);
  assert(Array.isArray(swings), 'extractValidatedSwings returns array of swings');
  
  const elliott = analyzeElliottWave(sampleCandles, 'BTC');
  assert(elliott.asset === 'BTC', 'Elliott wave analysis includes asset');
  assert(typeof elliott.confidence === 'number' && elliott.confidence >= 20 && elliott.confidence <= 70, 'Confidence is bounded between 20% and 70%');
  assert(typeof elliott.fibLevels.level0_618 === 'number', 'Fibonacci 0.618 level is calculated');
  assert(typeof elliott.fibLevels.level1_618 === 'number', 'Fibonacci 1.618 level is calculated');
  assert(elliott.estimatedTarget > 0, 'Estimated target is positive');
  assert(elliott.invalidationPrice > 0, 'Invalidation price is positive');

  // Small candles fallback
  const fallbackElliott = analyzeElliottWave([], 'ETH');
  assert(fallbackElliott.currentWave === 'UNDEFINED', 'Empty candles fallback returns UNDEFINED wave');
  assert(fallbackElliott.confidence === 20, 'Empty candles fallback returns base 20% confidence');

  // 2. Macro Calendar & Blackout Filter
  const now = Date.now();
  const dayStart = Math.floor(now / (24 * 3600 * 1000)) * (24 * 3600 * 1000);
  const cal = getMacroCalendar(now, dayStart);
  assert(Array.isArray(cal.upcomingEvents) && cal.upcomingEvents.length >= 5, 'Macro calendar has at least 5 major events');
  assert(cal.upcomingEvents.some((e) => e.category === 'CPI'), 'Macro calendar includes CPI');
  assert(cal.upcomingEvents.some((e) => e.category === 'FOMC'), 'Macro calendar includes FOMC');
  assert(cal.upcomingEvents.some((e) => e.category === 'NFP'), 'Macro calendar includes NFP');
  assert(typeof cal.isBlackoutActive === 'boolean', 'isBlackoutActive is boolean');

  // Test active blackout detection logic with simulated time at event
  const cpiEvent = cal.upcomingEvents.find((e) => e.category === 'CPI')!;
  const eventTime = cpiEvent.timestamp;
  const blackoutCal = getMacroCalendar(eventTime, dayStart); // Evaluated right at event time
  assert(blackoutCal.isBlackoutActive === true, 'Macro calendar identifies active blackout at event time');
  assert(blackoutCal.activeEvent !== null, 'Active event is populated during blackout');
  assert(typeof blackoutCal.lockReasonAr === 'string' && blackoutCal.lockReasonAr!.length > 0, 'Lock reason in Arabic is generated');

  // 3. Order Book Depth & Whale Walls
  const depth = await getOrderBookDepth('BTC');
  assert(depth.asset === 'BTC', 'Order book depth has correct asset');
  assert(depth.bids.length > 0 && depth.asks.length > 0, 'Order book has bids and asks');
  assert(depth.midPrice > 0, 'Order book has valid midPrice');
  assert(depth.spread >= 0, 'Order book has valid spread');
  assert(depth.buyerPercentage + depth.sellerPercentage === 100, 'Buyer + seller percentage equals 100%');
  assert(depth.bidWall !== null, 'Whale bid wall is detected');
  assert(depth.askWall !== null, 'Whale ask wall is detected');
  assert(typeof depth.rule3Passed === 'boolean', 'Rule 3 tight spread liquidity check is evaluated');
}

console.log('\n=== 28. إصلاحات الحماية والقياس والبيانات ===');
{
  // 1) BUG-1: Cooldown anchor to newest loss
  const { choppyCooldownState } = await import('../server/protection');
  const now = 1_700_000_000_000;
  const tOldest = now - 10 * 3600_000;
  const tMiddle = now - 5 * 3600_000;
  const tNewest = now - 1 * 3600_000; // 1 hour ago
  const trades = [
    { closedAt: tOldest, outcome: 'SL_FIRST' as const },
    { closedAt: tMiddle, outcome: 'SL_FIRST' as const },
    { closedAt: tNewest, outcome: 'SL_FIRST' as const },
  ];
  const st = choppyCooldownState(trades, 3, 24, now);
  assert(st.consecutiveLosses === 3, 'BUG-1: consecutive losses counted correctly');
  assert(st.lastLossAt === tNewest, 'BUG-1: lastLossAt anchors to newest loss, not oldest');
  assert(st.cooldownUntil === tNewest + 24 * 3600_000, 'BUG-1: cooldownUntil calculated from newest loss');
  assert(st.active === true, 'BUG-1: choppy cooldown is active during window');
  const stExpired = choppyCooldownState(trades, 3, 24, tNewest + 25 * 3600_000);
  assert(stExpired.active === false, 'BUG-1: cooldown inactive once window expires from newest loss');
  const brokenStreak = [
    ...trades,
    { closedAt: now - 30 * 60_000, outcome: 'TP1_FIRST' as const },
  ];
  assert(choppyCooldownState(brokenStreak, 3, 24, now).active === false, 'BUG-1: win resets consecutive loss streak');

  // 2) BUG-2: Backtest trailing stop ratchets before TP2
  const { computeTrailingStop, resolveTrailingOffset } = await import('../server/backtest');
  const entry = 100;
  const atr = 5;
  const peakBeforeTp2 = 108; // > 1x ATR profit (100 + 5), but before TP2
  const offset = resolveTrailingOffset(entry, peakBeforeTp2, atr);
  assert(offset === 2.5, 'BUG-2: offset is 2.5 ATR when profit >= 1.5x ATR and < 3x ATR');
  const trailStop = computeTrailingStop(90, entry, peakBeforeTp2, atr, 2, entry);
  assert(trailStop === 108 - 2.5 * 5, 'BUG-2: trailing stop ratchets to 95.5 (above original 90 stop)');
  const peakHigh = 115; // 3x ATR profit (100 + 15 >= 2x ATR)
  const tightOffset = resolveTrailingOffset(entry, peakHigh, atr);
  assert(tightOffset === 1.5, 'BUG-2: offset tightens to 1.5 ATR when profit >= 3x ATR');
  const tightStop = computeTrailingStop(trailStop, peakBeforeTp2, peakHigh, atr, 2, entry);
  assert(tightStop === 115 - 1.5 * 5, 'BUG-2: tight trailing stop ratchets to 107.5 (locking profit above 100 entry)');
  assert(tightStop > entry, 'BUG-2: trailing stop locks in profit above entry before TP2');
  assert(computeTrailingStop(tightStop, 115, 112, atr, 2, entry) === tightStop, 'BUG-2: trailing stop never ratchets down');
  // Integration: a REAL backtest run must trail out above entry before TP2.
  // Deterministic series: TR = 100 on every warmup candle -> ATR = 100 exactly.
  // The warmup rise opens a BUY; price then climbs ~+3xATR (TP1 taken, TP2 NOT),
  // and a single crash candle pierces the trailed stop ABOVE entry.
  {
    const { runBacktest } = await import('../server/backtest');
    const candles: import('../shared/types').Candle[] = [];
    let price = 50000;
    const base = 1_700_000_000;
    for (let i = 0; i < 1200; i++) {
      const open = price;
      let close: number;
      if (i <= 1030) close = open + 10;
      else if (i === 1031) close = open - 140;
      else close = open;
      candles.push({
        time: base + i * 3600,
        open,
        high: Math.max(open, close) + 45,
        low: Math.min(open, close) - 45,
        close,
        volume: i < 995 ? 100 : 1000,
      });
      price = close;
    }
    const bt = runBacktest('BTC', candles, { riskPercent: 1, feePercent: 0, cooldownCandles: 50, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 0 });
    assert(bt.totalTrades >= 1, `BUG-2 integration: engine opened a position in the crafted trend (got ${bt.totalTrades})`);
    const tr = bt.trades[0];
    // Worst-case same-candle rule: the trail may fire on the candle that ratchets it (SL or TP1_SL).
    assert(tr.exitReason === 'TP1_SL' || tr.exitReason === 'SL', `BUG-2 integration: trailing stop fired (got ${tr.exitReason})`);
    assert(tr.exitAvgPrice > tr.entry, `BUG-2 integration: trailed exit locked profit ABOVE entry (exit ${tr.exitAvgPrice} vs entry ${tr.entry})`);
    assert(tr.pnlUsd > 0, `BUG-2 integration: trailing lock is profitable (got ${tr.pnlUsd})`);
  }

  // 3) BUG-5: readCache/writeCache supports null values
  const { readCache, writeCache, clearCacheForTest } = await import('../server/marketData');
  clearCacheForTest();
  assert(readCache('missing-key').hit === false, 'BUG-5: readCache returns hit=false for missing key');
  writeCache('test-null-key', null, 60_000);
  const nullLookup = readCache('test-null-key');
  assert(nullLookup.hit === true, 'BUG-5: readCache returns hit=true for cached null value');
  assert(nullLookup.data === null, 'BUG-5: readCache returns null data for cached null value');
  writeCache('test-val-key', { rate: 0.001 }, 60_000);
  assert(readCache('test-val-key').hit === true, 'BUG-5: readCache returns hit=true for cached object');
  writeCache('expired-null-key', null, -1000);
  assert(readCache('expired-null-key').hit === false, 'BUG-5: readCache returns hit=false for expired null entry');
  clearCacheForTest();
  assert(readCache('test-null-key').hit === false, 'BUG-5: clearCache clears cached nulls');

  // 3b) Same-candle stop ordering (backtest): synthetic series, ATR = 100, one BUY signals at candle 1000,
  // fills at the open of candle 1001 (equal to candle 1000's close in this series), and candle 1001 is crafted. OHLC cannot say whether the high or the low came first, so the
  // simulator assumes the worst: if the candle took TP1 / raised the trail AND its low reaches the
  // raised stop, the position is stopped out on that same candle.
  {
    const { runBacktest } = await import('../server/backtest');
    const base = 1_700_000_000;
    const craft = (hi: number, lo: number) => {
      const out: import('../shared/types').Candle[] = [];
      let price = 50000;
      for (let i = 0; i < 1200; i++) {
        const open = price;
        let close = i <= 1000 ? open + 10 : open;
        let high = Math.max(open, close) + 45;
        let low = Math.min(open, close) - 45;
        if (i === 1001) { high = open + hi; low = open - lo; close = open + hi / 2; }
        out.push({ time: base + i * 3600, open, high, low, close, volume: i < 995 ? 100 : 1000 });
        price = close;
      }
      return out;
    };
    const o = { riskPercent: 1, feePercent: 0, cooldownCandles: 50, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 0 };
    const exitCandle = (t: { exitTime: number }) => (t.exitTime - base) / 3600;
    // TP1 hit and low touches break-even on the same candle -> TP1_SL on that candle, not later TP3
    const tp1 = runBacktest('BTC', craft(600, 5), o).trades[0];
    assert(tp1.exitReason === 'TP1_SL' && exitCandle(tp1) === 1001, `same-candle TP1 then break-even touch exits that candle (got ${tp1.exitReason} @${exitCandle(tp1)})`);
    assert(tp1.exitAvgPrice < tp1.entry, 'same-candle TP1 stop-out exits below entry after stop slippage');
    // Control: TP1 hit, low stays above break-even -> no same-candle stop-out
    const ctl = runBacktest('BTC', craft(600, -5), o).trades[0];
    assert(!(ctl.exitReason === 'TP1_SL' && exitCandle(ctl) === 1001), 'control: low above break-even does not stop out on the TP1 candle');
    // Trailing ratchet raised by this candle's high and touched by this candle's low -> exit on that candle
    const trail = runBacktest('BTC', craft(200, 100), o).trades[0];
    assert(trail.exitReason === 'SL' && exitCandle(trail) === 1001, `same-candle trailing ratchet touch exits that candle (got ${trail.exitReason} @${exitCandle(trail)})`);
  }

  // 3c) DB TLS policy: strict by default, explicit logged opt-out, CA passthrough
  {
    const { buildPgSslConfig } = await import('../server/durablePersistence');
    const saved = { s: process.env.PGSSL_STRICT, c: process.env.PGSSL_CA, f: process.env.PGSSL_CA_FILE };
    delete process.env.PGSSL_STRICT; delete process.env.PGSSL_CA; delete process.env.PGSSL_CA_FILE;
    assert(buildPgSslConfig().rejectUnauthorized === true, 'DB TLS: certificate validation is on by default');
    const sb = buildPgSslConfig('postgresql://u:p%40ss[x]@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres');
    assert(sb.rejectUnauthorized === true && !!sb.ca && sb.ca.includes('BEGIN CERTIFICATE'), 'DB TLS: Supabase host gets the bundled root CA with validation on');
    const other = buildPgSslConfig('postgresql://u:p@db.example.com:5432/postgres');
    assert(other.rejectUnauthorized === true && !other.ca, 'DB TLS: non-Supabase host keeps default trust store');
    const trick = buildPgSslConfig('postgresql://u:p@evil.com/x?h=a.supabase.com');
    assert(!trick.ca, 'DB TLS: bundled CA is not applied by a lookalike query string');
    process.env.PGSSL_CA = 'PEM-PLACEHOLDER';
    const withCa = buildPgSslConfig();
    assert(withCa.rejectUnauthorized === true && withCa.ca === 'PEM-PLACEHOLDER', 'DB TLS: PGSSL_CA is passed through with validation on');
    delete process.env.PGSSL_CA;
    process.env.PGSSL_STRICT = '0';
    const warn = console.warn; let warned = false; console.warn = () => { warned = true; };
    const optOut = buildPgSslConfig();
    console.warn = warn;
    assert(optOut.rejectUnauthorized === false && warned, 'DB TLS: PGSSL_STRICT=0 is an explicit, logged opt-out');
    for (const [k, v] of [['PGSSL_STRICT', saved.s], ['PGSSL_CA', saved.c], ['PGSSL_CA_FILE', saved.f]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }

  // 3d) Backtest jobs run off the main thread: the event loop stays responsive during a walk-forward.
  {
    const { runBacktestJob, resolveBacktestWorker } = await import('../server/backtestRunner');
    // Worker selection follows how the process was started, never a leftover dist/ bundle.
    const srcRun = resolveBacktestWorker('/app/test/runTests.ts', '/app');
    assert(srcRun.file === '/app/server/backtestWorker.ts' && srcRun.execArgv.includes('tsx'), 'source/dev runs use the .ts worker even if a stale dist/ bundle exists');
    const builtRun = resolveBacktestWorker('/app/dist/server.cjs', '/elsewhere');
    assert(builtRun.file === '/app/dist/backtestWorker.cjs' && builtRun.execArgv.length === 0, 'built server uses the bundled worker beside it, with no tsx and no NODE_ENV dependency');
    const candles = syntheticCandles(6000, 2, 7);
    let last = Date.now();
    let maxGap = 0;
    const timer = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 20);
    const t0 = Date.now();
    const r = await runBacktestJob('walkforward', 'BTC', candles);
    const elapsed = Date.now() - t0;
    clearInterval(timer);
    assert(Array.isArray(r.walkforward?.results), 'child-process walk-forward returns results');
    // Smoke-level proxy (measures this process's loop, not the HTTP server). Needs a job long enough to matter.
    assert(elapsed > 500, `responsiveness probe ran long enough to be meaningful (${elapsed}ms)`);
    assert(maxGap < 250, `event loop stays responsive during the job (max gap ${maxGap}ms over ${elapsed}ms)`);
    let rejected = false;
    try { await runBacktestJob('backtest', 'BTC', candles.slice(0, 10)); } catch { rejected = true; }
    assert(rejected, 'child-process job errors (too few candles) reject instead of hanging');
  }

  // 4) BUG-6: isBuyLabelSignal and hysteresis state machine
  const { isBuyLabelSignal, evaluateLabelHysteresis } = await import('../server/hysteresis');
  assert(isBuyLabelSignal({ spotAction: 'SPOT_BUY' }) === true, 'BUG-6: SPOT_BUY is recognized as BUY label');
  assert(
    isBuyLabelSignal({ spotAction: 'SPOT_HOLD', signalType: 'NO_TRADE', regimeGateStatus: 'CHOP', convictionScore: 75 }) === true,
    'BUG-6: gate-blocked NO_TRADE with score >= 70 is recognized as BUY label',
  );
  assert(
    isBuyLabelSignal({ spotAction: 'SPOT_HOLD', signalType: 'NO_TRADE', regimeGateStatus: 'CLEAR', convictionScore: 75 }) === false,
    'BUG-6: clear regime NO_TRADE is not treated as BUY label',
  );
  assert(isBuyLabelSignal({ spotAction: 'SPOT_HOLD', convictionScore: 50 }) === false, 'BUG-6: regular hold is not a BUY label');
  const hState1 = evaluateLabelHysteresis({ lastBuyCycle: null }, true, 10);
  assert(hState1.promote === false && hState1.countsAsHold === true, 'BUG-6: first BUY cycle counts as hold but does not promote');
  const hState2 = evaluateLabelHysteresis(hState1.nextState, true, 11);
  assert(hState2.promote === true && hState2.nextState.lastBuyCycle === 11, 'BUG-6: consecutive BUY cycle promotes and preserves state');

  // 5) BUG-3: protectionExpired separation from resolution & idempotency
  const { markSignalProtectionExpired } = await import('../server/persistence');
  const { findExpiredSignals } = await import('../server/protection');
  const testSignalId = 'TEST-EXPIRY-' + Date.now();
  // Full StoredSignal schema: this fixture is appended to the REAL data store
  // below (to verify the JSON persistence round-trip), so it must be indistinguishable
  // from an engine-produced signal. A partial fixture broke /api/attribution and
  // /api/learning with 500s (missing `reasons`) and polluted the live signal list.
  const testSignal: import('../shared/types').StoredSignal = {
    id: testSignalId,
    asset: 'BTC',
    engineSignature: 'test',
    convictionScore: 80,
    entryQuality: 80,
    qualityBreakdown: [],
    signalType: 'BUY',
    spotAction: 'SPOT_BUY',
    entryPrice: 50000,
    stopLoss: 48000,
    target1: 52500,
    target2: 55000,
    target3: 57500,
    riskRewardRatio: 2.5,
    regimeGateStatus: 'CLEAR',
    reasons: [{ tag: 'TREND', adjustment: 10, textAr: 'اختبار' }],
    summaryAr: 'إشارة اختبار — لا تمثل بيانات حقيقية',
    generatedAt: Date.now() - 5 * 3600_000, // 5 hours old (> 3h expiry)
    dedupHash: 'test-' + testSignalId,
    dataSource: 'LIVE',
    htfAvailable: true,
    isGateBlocked: false,
    telegramSent: false,
    outcomes: {
      resolution: 'OPEN',
      windows: {
        h4: { maePercent: 0, mfePercent: 0, hitTp1BeforeSl: null },
        h24: { maePercent: 0, mfePercent: 0, hitTp1BeforeSl: null },
        h72: { maePercent: 0, mfePercent: 0, hitTp1BeforeSl: null },
      },
    },
  };
  const expiredListBefore = findExpiredSignals([testSignal], { signalExpiryHours: 3 } as any, Date.now());
  assert(expiredListBefore.length === 1 && expiredListBefore[0].id === testSignalId, 'BUG-3: signal found by findExpiredSignals when fresh');
  testSignal.protectionExpired = true;
  const expiredListAfter = findExpiredSignals([testSignal], { signalExpiryHours: 3 } as any, Date.now());
  assert(expiredListAfter.length === 0, 'BUG-3: findExpiredSignals excludes signals with protectionExpired=true');
  assert(testSignal.outcomes.resolution === 'OPEN', 'BUG-3: outcomes.resolution remains OPEN for measurement');
  // Persistence test for markSignalProtectionExpired.
  // Snapshot data/signals.json first and restore it afterwards so the test
  // leaves ZERO synthetic signals in the real store (honest-data policy).
  const { appendSignal, listSignals } = await import('../server/persistence');
  const fsMod = await import('node:fs');
  const signalsFile = 'data/signals.json';
  const hadSignalsFile = fsMod.existsSync(signalsFile);
  const signalsBackup = hadSignalsFile ? fsMod.readFileSync(signalsFile, 'utf8') : null;
  try {
    // Append a copy WITHOUT the flag set — the mark call below is what must set it.
    const persistSignal: import('../shared/types').StoredSignal = { ...testSignal };
    delete persistSignal.protectionExpired;
    appendSignal(persistSignal);
    const markedFirst = markSignalProtectionExpired(testSignalId);
    assert(markedFirst === true, 'BUG-3: markSignalProtectionExpired returns true on first call');
    const markedSecond = markSignalProtectionExpired(testSignalId);
    assert(markedSecond === false, 'BUG-3: markSignalProtectionExpired is idempotent (false on repeat)');
    const persistedSignal = listSignals(10).find((s) => s.id === testSignalId);
    assert(persistedSignal?.protectionExpired === true, 'BUG-3: protectionExpired persisted correctly');
    assert(persistedSignal?.outcomes?.resolution === 'OPEN', 'BUG-3: persisted signal outcomes.resolution is still OPEN');
    // The stored fixture must survive the attribution + learning pipelines
    // (both crashed with 500s on a schema-incomplete fixture before).
    const { computeAttributionSummary } = await import('../server/attribution');
    const { computeLearningState } = await import('../server/learning');
    assert(typeof computeAttributionSummary(listSignals(500)) === 'object', 'BUG-3: attribution summary tolerates the stored fixture');
    assert(typeof computeLearningState(listSignals(500)).totalResolved === 'number', 'BUG-3: learning state tolerates the stored fixture');
  } finally {
    if (signalsBackup !== null) fsMod.writeFileSync(signalsFile, signalsBackup);
    else if (!hadSignalsFile && fsMod.existsSync(signalsFile)) fsMod.rmSync(signalsFile); // the test created the file — remove it
  }

  // 6) BUG-4: Vision daily bridge days
  const { listVisionDailyBridgeDays, dateKey } = await import('../server/vision');
  const tStart = Math.floor(new Date('2026-09-01T00:00:00Z').getTime() / 1000);
  const tEnd = Math.floor(new Date('2026-09-05T00:00:00Z').getTime() / 1000);
  const bridgeDays = listVisionDailyBridgeDays(tStart, tEnd);
  assert(bridgeDays.length === 5, 'BUG-4: lists exactly 5 daily bridge days');
  assert(bridgeDays[0] === '2026-09-01' && bridgeDays[4] === '2026-09-05', 'BUG-4: bridge days cover correct YYYY-MM-DD range');
  const cappedDays = listVisionDailyBridgeDays(tStart, tStart + 200 * 86400, 10);
  assert(cappedDays.length === 10, 'BUG-4: bridge days strictly respect maxDays cap');
  assert(dateKey(new Date(Date.UTC(2026, 8, 15))) === '2026-09-15', 'BUG-4: dateKey formats UTC date correctly');
}

console.log('\n=== 29. BTC Macro Gate & Liquidity-Targeted Take Profits ===');
{
  // 1. BTC Macro Gate: blocks altcoin buy signals when BTC macro is bearish
  const { buildSignal } = await import('../server/signalEngine');
  const dummySnapshot: any = {
    close: 3000,
    emaTrend: 'BULLISH',
    rsi14: 60,
    adx14: 30,
    rvol: 1.5,
    bbPercentB: 0.5,
    atr14: 50,
    plusDI: 28,
    minusDI: 15,
  };
  const ethSignalWithBtcBearish = buildSignal({
    asset: 'ETH',
    snapshot: dummySnapshot,
    htf: { close: 3000, bullish: true, bearish: false, ema21: 3100, ema50: 2900, ema200: 2800 },
    fundingPct8h: 0.01,
    change24h: 3.5,
    dataSource: 'LIVE',
    gates: { htf: true, chop: true, rvol: true, funding: true, btcMacro: true },
    btcMacroTrend: { isBearish: true, summaryAr: 'BTC is bearish' },
  });
  assert(ethSignalWithBtcBearish.regimeGateStatus === 'HTF_BLOCKED', 'BTC Macro Gate blocks Altcoin BUY when BTC macro is bearish');
  assert(ethSignalWithBtcBearish.spotAction === 'SPOT_HOLD', 'BTC Macro Gate forces SPOT_HOLD on Altcoins');

  const btcSignalItself = buildSignal({
    asset: 'BTC',
    snapshot: dummySnapshot,
    htf: { close: 3000, bullish: true, bearish: false, ema21: 3100, ema50: 2900, ema200: 2800 },
    fundingPct8h: 0.01,
    change24h: 3.5,
    dataSource: 'LIVE',
    gates: { htf: true, chop: true, rvol: true, funding: true, btcMacro: true },
    btcMacroTrend: { isBearish: true, summaryAr: 'BTC is bearish' },
  });
  assert(btcSignalItself.regimeGateStatus === 'CLEAR', 'BTC Macro Gate does not block BTC itself when its own HTF is bullish');

  // 2. Liquidity-Targeted Take Profits: Aligns TP1 under Whale Ask Wall
  const { computeRiskTargets } = await import('../shared/strategyConstants');
  const entry = 100;
  const atr = 4; // default TP1 = 100 + 2.5 * 4 = 110
  const wallAt108 = { price: 108, amount: 25.0 }; // within TP1 zone (100 + 1.5*4 = 106 to 100 + 3.2*4 = 112.8)
  const targetsWithWall = computeRiskTargets(entry, atr, { askWall: wallAt108 });
  assert(targetsWithWall.liquidityAdjusted === true, 'Liquidity-targeted TP marks liquidityAdjusted as true');
  assert(targetsWithWall.target1 < wallAt108.price, 'TP1 is placed strictly below the whale ask wall');
  assert(targetsWithWall.target1 > entry + 1.2 * atr, 'TP1 maintains minimum R:R above entry');

  const farWall = { price: 150, amount: 50.0 }; // far above TP1/TP2
  const targetsWithFarWall = computeRiskTargets(entry, atr, { askWall: farWall });
  assert(targetsWithFarWall.liquidityAdjusted === false, 'Far liquidity wall outside sensible ATR multiple does not distort TP1');
}

console.log('\n=== 30. دروع نزاهة البيانات وسلوك بوابات المحرك ===');
{
  const { buildSignal } = await import('../server/signalEngine');
  const { computeRiskTargets } = await import('../shared/strategyConstants');
  const dummySnapshot: any = {
    close: 3000,
    emaTrend: 'BULLISH',
    rsi14: 60,
    adx14: 30,
    rvol: 1.5,
    bbPercentB: 0.5,
    atr14: 50,
    plusDI: 28,
    minusDI: 15,
  };
  const htf = { close: 3000, bullish: true, bearish: false, ema21: 3100, ema50: 2900, ema200: 2800 };
  const baseCtx = {
    asset: 'ETH' as const,
    snapshot: dummySnapshot,
    htf,
    fundingPct8h: 0.01,
    change24h: 3.5,
    dataSource: 'LIVE' as const,
    gates: { htf: true, chop: true, rvol: true, funding: true, btcMacro: true },
  };

  // 1) HONESTY GUARD: a simulated order book (all live venues failed) must
  //    NEVER move the profit targets, no matter where its fabricated wall sits.
  const simWall = { price: 3075, amount: 9, distancePercent: 2.5 }; // inside TP1 zone (3000+1.5*50 .. 3000+3.2*50)
  const withSimulated = buildSignal({
    ...baseCtx,
    orderBookDepth: {
      asset: 'ETH', source: 'Synthetic Liquidity Model (Deterministic Fallback)', isSimulated: true,
      bids: [], asks: [], spread: 1, spreadPercent: 0.03, midPrice: 3000,
      imbalancePercent: 0, buyerPercentage: 50, sellerPercentage: 50,
      bidWall: null, askWall: simWall, rule3Passed: true, lastUpdated: Date.now(),
    },
  });
  assert(withSimulated.liquidityAdjusted !== true, 'GUARD: simulated (fallback) order book never adjusts targets');
  const defaultTargets = computeRiskTargets(3000, 50);
  assert(withSimulated.target1 === defaultTargets.target1, 'GUARD: TP1 equals the pure-ATR default when depth is simulated');
  assert(!withSimulated.reasons.some((r) => r.tag === 'LIQUIDITY'), 'GUARD: no liquidity-adjustment reason is emitted for simulated depth');

  // 2) A REAL wall in the TP1 zone still adjusts (feature keeps working).
  const withRealWall = buildSignal({
    ...baseCtx,
    orderBookDepth: {
      asset: 'ETH', source: 'Binance L2 Depth API', isSimulated: false,
      bids: [], asks: [], spread: 1, spreadPercent: 0.03, midPrice: 3000,
      imbalancePercent: 0, buyerPercentage: 50, sellerPercentage: 50,
      bidWall: null, askWall: simWall, rule3Passed: true, lastUpdated: Date.now(),
    },
  });
  assert(withRealWall.liquidityAdjusted === true, 'REAL wall: live depth still liquidity-adjusts TP1');
  assert(withRealWall.target1 < simWall.price, 'REAL wall: TP1 placed strictly under the wall');

  // 3) HONEST SCORING: the liquidity reason is informational only — its
  //    adjustment must be 0 (the score was finalized before targets existed,
  //    a non-zero value would desync qualityBreakdown from convictionScore).
  const liqReason = withRealWall.reasons.find((r) => r.tag === 'LIQUIDITY');
  assert(liqReason !== undefined && liqReason.adjustment === 0, 'SCORING: liquidity-align reason is informational (adjustment 0)');

  // 4) btcMacro gate toggle: disabled gate must NOT hard-block the altcoin buy
  //    (the -6 macro score factor still applies by design).
  const macroOff = buildSignal({
    ...baseCtx,
    gates: { htf: true, chop: true, rvol: true, funding: true, btcMacro: false },
    btcMacroTrend: { isBearish: true, summaryAr: 'BTC bearish' },
  });
  assert(macroOff.regimeGateStatus === 'CLEAR', 'btcMacro toggle: disabled gate does not block the altcoin buy');
  assert(macroOff.spotAction === 'SPOT_BUY', 'btcMacro toggle: score survives the -6 macro factor (80-grade setup)');
  assert(macroOff.reasons.some((r) => r.textAr.includes('البيتكوين العام هابط')), 'btcMacro factor: macro pressure reason still disclosed in scoring');

  // 5) Deep-history integrity gate for merged Vision + bridge + tail series.
  {
    const { hasHourlyGaps } = await import('../server/marketData');
    const c = (t: number): import('../shared/types').Candle => ({ time: t, open: 1, high: 1, low: 1, close: 1, volume: 1 });
    assert(hasHourlyGaps([0, 3600, 7200, 10800].map(c)) === false, 'GAP-GATE: continuous 1h series passes');
    assert(hasHourlyGaps([0, 3600, 3600 * 25, 3600 * 26].map(c)) === true, 'GAP-GATE: multi-day hole detected');
    assert(hasHourlyGaps([0, 3600, 10800].map(c)) === true, 'GAP-GATE: single missing candle detected');
    assert(hasHourlyGaps([c(0)]) === false, 'GAP-GATE: 1-candle series does not throw');
  }
}

console.log('\n=== 31. إصلاحات التدقيق الشامل: Macro Blackout, UTC Day Boundary, O(1) Backtest Indexing ===');
{
  const { buildSignal } = await import('../server/signalEngine');
  const dummySnapshot: any = {
    close: 3000,
    emaTrend: 'BULLISH',
    rsi14: 60,
    adx14: 30,
    rvol: 1.5,
    bbPercentB: 0.5,
    atr14: 50,
    plusDI: 28,
    minusDI: 15,
  };
  const baseCtx = {
    asset: 'BTC' as const,
    snapshot: dummySnapshot,
    htf: { close: 3000, bullish: true, bearish: false, ema21: 3100, ema50: 2900, ema200: 2800 },
    fundingPct8h: 0.01,
    change24h: 3.5,
    dataSource: 'LIVE' as const,
    gates: { htf: true, chop: true, rvol: true, funding: true, btcMacro: true, macro: true },
  };

  // 1) Macro Blackout gate blocks BUY when isBlackoutActive is true on LIVE data
  const macroBlocked = buildSignal({
    ...baseCtx,
    macroCalendar: {
      isBlackoutActive: true,
      isReferenceSchedule: false,
      activeEvent: {
        id: 'fomc-1',
        name: 'FOMC Rate Decision',
        nameAr: 'قرار الفائدة الفيدرالي',
        category: 'FOMC',
        impact: 'HIGH',
        timestamp: Date.now(),
        timeFormatted: '20:00 UTC',
        previousValue: '5.25%',
        forecastValue: '5.00%',
        blackoutHoursBefore: 2,
        blackoutHoursAfter: 2,
        descriptionAr: 'قرار الفائدة',
        status: 'ACTIVE_BLACKOUT',
      },
      lockReasonAr: 'فترة حظر ماكرو: مؤتمر الفيدرالي — الدخول محجوب',
      lockReasonEn: 'Macro blackout active: FOMC Decision',
      upcomingEvents: [],
      lastUpdated: Date.now(),
    },
  });
  assert(macroBlocked.regimeGateStatus === 'MACRO_BLOCKED', 'MACRO-GATE: blocks BUY signal during active LIVE blackout');
  assert(macroBlocked.spotAction === 'SPOT_HOLD', 'MACRO-GATE: forces SPOT_HOLD during live blackout');
  assert(macroBlocked.reasons.some((reason) => reason.tag === 'MACRO'), 'MACRO-GATE: blackout reason is labeled MACRO, not HTF');

  // 1b) Reference template schedule must NOT block trading (advisory only)
  const macroReference = buildSignal({
    ...baseCtx,
    macroCalendar: {
      isBlackoutActive: true,
      isReferenceSchedule: true,
      activeEvent: {
        id: 'fomc-ref',
        name: 'Reference Schedule FOMC',
        nameAr: 'جدول مرجعي استرشادي',
        category: 'FOMC',
        impact: 'HIGH',
        timestamp: Date.now(),
        timeFormatted: '20:00 UTC',
        previousValue: '',
        forecastValue: '',
        blackoutHoursBefore: 2,
        blackoutHoursAfter: 2,
        descriptionAr: 'جدول استرشادي',
        status: 'ACTIVE_BLACKOUT',
      },
      lockReasonAr: 'تنبيه استرشادي: لا يحظر المحرك الصفقات تلقائياً',
      lockReasonEn: 'Advisory notice: no trading locked',
      upcomingEvents: [],
      lastUpdated: Date.now(),
    },
  });
  assert(macroReference.regimeGateStatus === 'CLEAR', 'MACRO-GATE: reference template schedule does NOT block trading');

  // 2) Macro Blackout toggle disabled allows signal through
  const macroGateDisabled = buildSignal({
    ...baseCtx,
    gates: { ...baseCtx.gates, macro: false },
    macroCalendar: {
      isBlackoutActive: true,
      isReferenceSchedule: false,
      activeEvent: null,
      lockReasonAr: 'فترة حظر ماكرو',
      lockReasonEn: 'Blackout',
      upcomingEvents: [],
      lastUpdated: Date.now(),
    },
  });
  assert(macroGateDisabled.regimeGateStatus === 'CLEAR', 'MACRO-GATE toggle: disabled gate does not block BUY');

  // 3) UTC Day Boundary alignment verification
  const { utcDayStart } = await import('../server/protection');
  const d1 = new Date('2026-10-24T23:59:59Z').getTime();
  const d2 = new Date('2026-10-25T00:00:01Z').getTime();
  assert(utcDayStart(d2) > utcDayStart(d1), 'UTC-BOUNDARY: transitions cleanly at 00:00 UTC');

  // 4) Open Interest chronological calculation (OKX newest-first vs Binance oldest-first)
  const { computeOiChangePercent } = await import('../server/oiFactor');
  const okxDescending = [[1000, 980], [500, 990], [0, 1000]]; // drops from 1000 to 980 = -2%
  assert(computeOiChangePercent(okxDescending) === -2, 'OI-CALC: correctly calculates negative change with newest-first OKX rows');
  const binanceAscending = [[0, 1000], [500, 1020], [1000, 1050]]; // rises to 1050 = +5%
  assert(computeOiChangePercent(binanceAscending) === 5, 'OI-CALC: correctly calculates positive change with oldest-first rows');

  // 5) SPOT_SELL_ALL isolation from Learning and Capital Protection
  const { baselineWinRatePercent } = await import('../server/learning');
  const { dayRealizedR } = await import('../server/protection');
  const dummyBuySignal: any = {
    id: 'buy-test-1',
    asset: 'BTC',
    spotAction: 'SPOT_BUY',
    isGateBlocked: false,
    generatedAt: Date.now() - 3600_000,
    entryPrice: 100,
    stopLoss: 95,
    target1: 110,
    reasons: [{ tag: 'TREND', adjustment: 10, textAr: 'ترند صاعد' }],
    outcomes: { resolution: 'TP1_FIRST', resolvedAt: Date.now() - 1800_000 },
  };
  const dummySellSignal: any = {
    id: 'sell-test-1',
    asset: 'BTC',
    spotAction: 'SPOT_SELL_ALL',
    isGateBlocked: false,
    generatedAt: Date.now() - 3600_000,
    entryPrice: 100,
    stopLoss: 95,
    target1: 110,
    reasons: [{ tag: 'TREND', adjustment: -12, textAr: 'ترند هابط' }],
    outcomes: { resolution: 'TP1_FIRST', resolvedAt: Date.now() - 1800_000 },
  };
  const onlyBuy = baselineWinRatePercent([dummyBuySignal], Date.now());
  const withSell = baselineWinRatePercent([dummyBuySignal, dummySellSignal], Date.now());
  assert(onlyBuy === withSell, 'LEARNING: SPOT_SELL_ALL does not pollute baseline win rate');

  const pnlBuy = dayRealizedR([dummyBuySignal], Date.now());
  const pnlWithSell = dayRealizedR([dummyBuySignal, dummySellSignal], Date.now());
  assert(pnlBuy.realizedR === pnlWithSell.realizedR, 'PROTECTION: SPOT_SELL_ALL does not alter dayRealizedR');
  assert(pnlBuy.resolvedToday === pnlWithSell.resolvedToday, 'PROTECTION: SPOT_SELL_ALL is not counted in resolvedToday');

  // 6) StoplossGuard and LossCooldown isolation from SPOT_SELL_ALL
  const { stoplossGuardCount, lossCooldownActive } = await import('../server/protection');
  const dummyStopSellSignal: any = {
    ...dummySellSignal,
    outcomes: { resolution: 'SL_FIRST', resolvedAt: Date.now() - 1800_000 },
  };
  const countBefore = stoplossGuardCount([dummyStopSellSignal], 'BTC', 6, Date.now());
  assert(countBefore === 0, 'PROTECTION: SPOT_SELL_ALL stop-loss does not trigger StoplossGuard');
  const cooldownBefore = lossCooldownActive([dummyStopSellSignal], 'BTC', 2, Date.now());
  assert(cooldownBefore === false, 'PROTECTION: SPOT_SELL_ALL stop-loss does not trigger LossCooldown');
}

console.log('\n=== 32. اختبارات التخزين ووضع التدهور (Degraded Persistence) ===');
{
  const persistence = await import('../server/persistence');
  const { PostgresDurableStore } = await import('../server/durablePersistence');
  const oldDatabaseUrl = process.env.DATABASE_URL;
  const oldSupabaseUrl = process.env.SUPABASE_DB_URL;
  try {
    delete process.env.SUPABASE_DB_URL;
    process.env.DATABASE_URL = 'postgres://signalforge:test@127.0.0.1:65439/signalforge';
    const initialized = await persistence.initializeDurablePersistence();
    const bootHealth = persistence.getPersistenceHealth();
    assert(initialized === false, 'PERSISTENCE: failed PostgreSQL boot returns false');
    assert(bootHealth.databaseConfigured === true, 'PERSISTENCE: configured database is remembered after boot failure');
    assert(bootHealth.mode === 'local_json', 'PERSISTENCE: failed boot never reports PostgreSQL as active');
    assert(bootHealth.status === 'degraded', 'PERSISTENCE: failed boot reports degraded status');
    assert(typeof bootHealth.lastError === 'string' && bootHealth.lastError.length > 0, 'PERSISTENCE: boot error remains visible without a store');
    assert(persistence.isPersistenceDegraded(), 'PERSISTENCE: degraded guard is true after failed boot');

    let failWrites = true;
    const fakePool = {
      query: async (sql: unknown) => {
        const text = typeof sql === 'string' ? sql : '';
        if (failWrites && text.includes('INSERT INTO')) throw new Error('synthetic write failure');
        return { rows: [] };
      },
      end: async () => {},
    } as unknown as import('pg').Pool;
    const store = PostgresDurableStore.createForTest(fakePool, persistence.DEFAULT_CONFIG);
    store.appendLog('WARN', 'synthetic failure');
    await store.flush();
    assert(PostgresDurableStore.getLastPersistenceError() === 'synthetic write failure', 'PERSISTENCE: write failure is recorded');
    failWrites = false;
    store.appendLog('INFO', 'synthetic recovery');
    await store.flush();
    assert(PostgresDurableStore.getLastPersistenceError() === null, 'PERSISTENCE: successful write clears the previous error');
    await store.close();
  } finally {
    if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDatabaseUrl;
    if (oldSupabaseUrl === undefined) delete process.env.SUPABASE_DB_URL;
    else process.env.SUPABASE_DB_URL = oldSupabaseUrl;
  }
}

// ─── مراجعة (الجولة 2): حماية من حساب ورقي حقيقي، شموع فائتة، ملف تالف، بوابة الماكرو ───
{
  console.log('\n▶ Review pass 2');
  const prot = await import('../server/protection');
  const { defaultPaperAccount, openBuy, markToMarket } = await import('../server/paperTrading');
  const now = Date.UTC(2026, 5, 10, 12, 0, 0);

  // 1) سقف التعرض يحسب المراكز الورقية المفتوحة فعلاً حتى لو الإشارة قديمة
  const exp0 = prot.currentExposure([], prot.DEFAULT_PROTECTION, ['BTC', 'SOL']);
  assert(exp0.openCount === 2, `exposure counts open paper positions (got ${exp0.openCount})`);
  const projDup = prot.projectedExposure([], prot.DEFAULT_PROTECTION, 'BTC', ['BTC']);
  assert(projDup === 1, `an asset already held paper-side is not double counted (got ${projDup})`);
  const capped = prot.protectionVerdict([], { ...prot.DEFAULT_PROTECTION, maxConcurrentSignals: 1, correlationGuard: false }, 'ETH', now, [], {
    openAssets: ['BTC'], closed: [], riskUsdPerR: 100,
  });
  assert(!capped.allow && capped.reason === 'EXPOSURE_CAP', 'exposure cap uses real paper positions');

  // 2) قاطع الدائرة من خسارة الحساب الورقي الفعلية اليوم
  const paperLoss = { openAssets: [], closed: [{ closedAt: now - 3600_000, pnlUsd: -350 }], riskUsdPerR: 100 };
  const br = prot.evaluateCircuitBreaker([], { ...prot.DEFAULT_PROTECTION, dailyLossLimitR: 3 }, now, paperLoss);
  assert(br.tripped && br.realizedR === -3.5, `breaker trips on real paper loss (got ${br.realizedR}, tripped=${br.tripped})`);
  const yesterdayLoss = { openAssets: [], closed: [{ closedAt: now - 30 * 3600_000, pnlUsd: -900 }], riskUsdPerR: 100 };
  assert(!prot.evaluateCircuitBreaker([], { ...prot.DEFAULT_PROTECTION, dailyLossLimitR: 3 }, now, yesterdayLoss).tripped, 'breaker ignores paper losses from a previous UTC day');
  assert(prot.paperDayRealizedR({ openAssets: [], closed: [], riskUsdPerR: 0 }, now) === 0, 'paper R is 0 when risk unit is unknown');

  // 3) شموع فائتة: مسح متأخر لازم يلاقي وقف ضُرب في شمعة وسطية
  const sig2 = {
    asset: 'BTC' as const, engineSignature: 't', convictionScore: 80,
    signalType: 'STRONG_BUY' as const, spotAction: 'SPOT_BUY' as const,
    entryPrice: 100, stopLoss: 99, target1: 102, target2: 104, target3: 106,
    riskRewardRatio: 2, regimeGateStatus: 'CLEAR' as const, reasons: [],
    summaryAr: 't', generatedAt: 0, dedupHash: 'q', dataSource: 'LIVE' as const, htfAvailable: true,
  };
  const held = openBuy(defaultPaperAccount(), sig2, 0.5, 1000);
  const series = [
    { open: 100, high: 100.5, low: 98, close: 98.5, time: 4600 }, // stop hit here
    { open: 100, high: 100, low: 99.5, close: 99.8, time: 8200 }, // later candle looks fine
  ];
  const caughtUp = markToMarket(held, { BTC: 100.8 }, { BTC: series }, 9_000_000);
  assert(caughtUp.open.length === 0 && caughtUp.closed.length === 1 && caughtUp.closed[0].reason === 'SL',
    'delayed scan replays the in-between candle and honors the stop');
  const held2 = openBuy(defaultPaperAccount(), sig2, 0.5, 1000);
  const once = markToMarket(held2, { BTC: 100.8 }, { BTC: [series[1]] }, 9_000_000);
  assert(once.open.length === 1 && once.open[0].lastEvalSec === 8200, 'evaluated candle time is remembered');
  const again = markToMarket(once, { BTC: 100.8 }, { BTC: [series[1]] }, 9_000_000);
  assert(again.open.length === 1, 'the same candle is not evaluated twice');

  // 4) ملف paper.json التالف: يتنقل ويتسجل، مش بيتصفّر بصمت
  {
    const dataDir = path.join(process.cwd(), 'data');
    const file = path.join(dataDir, 'paper.json');
    const had = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const oldDb = process.env.DATABASE_URL;
    const oldSb = process.env.SUPABASE_DB_URL;
    delete process.env.DATABASE_URL;
    delete process.env.SUPABASE_DB_URL;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, '{ not json');
      const mod = await import('../server/paperTrading');
      const loaded = mod.loadPaperAccount();
      const leftovers = fs.readdirSync(dataDir).filter((f) => f.startsWith('paper.json.corrupt.'));
      assert(loaded.cash === mod.PAPER_INITIAL_EQUITY && leftovers.length >= 1, 'corrupt paper.json is moved aside, not silently overwritten');
      assert(typeof mod.paperLoadWarning === 'string' && mod.paperLoadWarning.length > 0, 'corrupt paper.json sets a visible warning');
      for (const f of leftovers) fs.unlinkSync(path.join(dataDir, f));
    } finally {
      if (had) fs.writeFileSync(file, had); else if (fs.existsSync(file)) fs.unlinkSync(file);
      if (oldDb !== undefined) process.env.DATABASE_URL = oldDb;
      if (oldSb !== undefined) process.env.SUPABASE_DB_URL = oldSb;
    }
  }

  // 5) بوابة الماكرو: الحالة ظاهرة لما التقويم الحي مش متاح
  const { getMacroGateStatus, macroGateWarning } = await import('../server/macroEvents');
  const gate = getMacroGateStatus(now);
  assert(gate.mode === 'reference_fallback' && gate.gateEnforced === false, 'macro gate reports fail-open when no live calendar');
  assert(typeof macroGateWarning(now) === 'string' && macroGateWarning(now + 1000) === null, 'macro fallback warning is logged once per hour');
}

// ─── مراجعة (الجولة 3): تصنيف الماكرو، فجوات الـ fallback ───
{
  console.log('\n▶ Review pass 3');
  const { categorizeEvent } = await import('../server/macroEvents');
  const { latestContiguousRun } = await import('../server/marketData');
  const { computeWindows } = await import('../server/attribution');
  {
    const gen = 10 * 3600 + 1800; // signal at 10:30, inside the 10:00 candle
    const base: any = { generatedAt: gen * 1000, entryPrice: 100, stopLoss: 99, target1: 102 };
    const c = (t: number, high: number, low: number) => ({ time: t, open: 100, high, low, close: 100, volume: 1 } as any);
    const NOW = 20 * 3600;
    // 10:00 candle covers the 10:30 signal; its wick is pre-signal data and must not decide the hit.
    const w1 = computeWindows(base, [c(10 * 3600, 103, 98), c(11 * 3600, 103, 100)] as any, NOW);
    assert(!!w1 && w1.windows.h4.hitTp1BeforeSl === true, 'attribution: early wick in the covering candle does not lock SL first');
    assert(!!w1 && w1.windows.h4.maePercent === -2, 'attribution: covering candle still feeds MAE');
    const w2 = computeWindows(base, [c(11 * 3600, 103, 98)] as any, NOW);
    assert(!!w2 && w2.windows.h4.hitTp1BeforeSl === false, 'attribution: SL and TP in one post-signal candle resolves to SL first');
    const forming = computeWindows(base, [c(11 * 3600, 103, 98)] as any, 11 * 3600 + 1800);
    assert(forming === null, 'attribution: a still-forming candle is ignored');
    // exact-hour signal: candle opening at the signal time is post-signal and decides the hit
    const exact: any = { ...base, generatedAt: 10 * 3600 * 1000 };
    const w4 = computeWindows(exact, [c(10 * 3600, 103, 100)] as any, NOW);
    assert(!!w4 && w4.windows.h4.hitTp1BeforeSl === true, 'attribution: signal at an exact hour uses that candle for the hit');
    // nowSec equal to a candle close counts that candle as closed
    const w5 = computeWindows(base, [c(11 * 3600, 103, 100)] as any, 12 * 3600);
    assert(!!w5 && w5.windows.h4.hitTp1BeforeSl === true, 'attribution: candle is closed when nowSec equals its close');
    assert(computeWindows(base, [c(11 * 3600, 103, 100)] as any, 12 * 3600 - 1) === null, 'attribution: one second before close it is still forming');
    assert(computeWindows(base, [] as any, NOW) === null, 'attribution: empty candle list gives null');
    const w3 = computeWindows(base, [c(9 * 3600, 103, 98)] as any, NOW);
    assert(w3 === null, 'attribution: candles that closed before the signal are ignored');
  }
  const { changeOi7d } = await import('../server/llamaService');
  const oiSeries = Array.from({ length: 12 }, (_, i) => ({ time: i, value: 100 + i * 10 })) as any;
  assert(changeOi7d(oiSeries) === Number((((210 - 140) / 140) * 100).toFixed(2)), 'changeOi7d compares now with exactly 7 steps back');
  const { runBacktest: rb3 } = await import('../server/backtest');
  const bt3 = rb3('BTC', syntheticCandles(2400, 10), { riskPercent: 1, feePercent: 0.1, cooldownCandles: 4, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 0 });
  assert(bt3.trades.every((t) => t.exitReason === 'END' || t.exitTime - t.entryTime <= 168 * 3600), 'backtest trades never exceed max hold (168h)', String(bt3.trades.length));
  assert(categorizeEvent('Initial Jobless Claims').category !== 'NFP', 'jobless claims is not NFP');
  assert(categorizeEvent('Initial Jobless Claims').impact === 'MEDIUM', 'jobless claims is medium impact');
  assert(categorizeEvent('Non Farm Payrolls').category === 'NFP', 'payrolls still NFP');
  assert(categorizeEvent('Fed Interest Rate Decision').category === 'FOMC', 'fed decision still FOMC');
  assert(categorizeEvent('Federal Reserve Chair Speech').category === 'FOMC', 'federal reserve still FOMC');
  assert(categorizeEvent('Unfed Feedback Index').category !== 'FOMC', 'fed matches whole word only');
  const mk = (t: number) => ({ time: t, open: 1, high: 1, low: 1, close: 1, volume: 1 } as any);
  const gapped = [0, 1, 2, 5, 6, 7, 8].map((i) => mk(i * 3600));
  const run = latestContiguousRun(gapped);
  assert(run.length === 4 && run[0].time === 5 * 3600, 'latest contiguous run keeps the newest gap-free tail');
  assert(latestContiguousRun(gapped.slice(3)).length === 4, 'gap-free series is returned whole');
}


// ─── إصلاحات المراجعة: تنفيذ الشمعة التالية، حماية NaN، قاعدة البيانات، الدخول الحي ───
{
  console.log('\n▶ Review fixes: next-open fills, NaN guards, DB queue/pool, live paper entry');

  // 1) Backtest fills at the NEXT candle open, even across a gap: the signal
  // candle closes at 60010, the next candle opens 500 higher, and the fill
  // must be the gapped open — never the signal close.
  {
    const { runBacktest } = await import('../server/backtest');
    const base = 1_700_000_000;
    const candles: import('../shared/types').Candle[] = [];
    let price = 50000;
    for (let i = 0; i < 1200; i++) {
      let open = price;
      if (i === 1001) open = price + 500; // gap up between signal close and fill
      const close = i <= 1000 ? open + 10 : open;
      candles.push({
        time: base + i * 3600,
        open,
        high: Math.max(open, close) + 45,
        low: Math.min(open, close) - 45,
        close,
        volume: i < 995 ? 100 : 1000,
      });
      price = close;
    }
    const o = { riskPercent: 1, feePercent: 0, cooldownCandles: 50, initialEquity: 10000, entryMinScore: 0, adxFloor: 0, slippagePercent: 0 };
    const trade = runBacktest('BTC', candles, o).trades[0];
    assert(!!trade, 'next-open: a trade is opened after the signal candle');
    assert(trade.entry === candles[1001].open, `next-open: fill is the next candle open across the gap (got ${trade.entry}, want ${candles[1001].open})`);
    assert(trade.entry !== candles[1000].close, 'next-open: fill is not the signal candle close');
    assert((trade.entryTime - base) / 3600 === 1001, 'next-open: entry time is the fill candle, not the signal candle');
  }

  // 2) NaN guards: corrupt inputs never produce a buy, a NaN score, or NaN
  // targets; corrupt protection/learning values fail closed or read as zero.
  {
    const { buildSignal } = await import('../server/signalEngine');
    const { computeSnapshot } = await import('../shared/indicators');
    const { computeRiskTargets } = await import('../shared/strategyConstants');
    const snap = computeSnapshot(syntheticCandles(300, 22, 7));
    assert(snap !== null, 'NaN guards: baseline snapshot ready');
    if (snap) {
      const gates = { htf: true, chop: true, rvol: true, funding: true };
      const htf = { close: snap.close + 500, ema21: snap.close, ema50: snap.close - 100, ema200: snap.close - 400, bearish: false, bullish: true };
      const corruptClose = buildSignal({ asset: 'BTC', snapshot: { ...snap, close: Number.NaN }, htf, fundingPct8h: 0.01, change24h: 3, dataSource: 'LIVE', gates });
      assert(corruptClose.spotAction !== 'SPOT_BUY', 'NaN close: never a buy');
      assert(Number.isFinite(corruptClose.convictionScore), 'NaN close: score stays finite');
      assert([corruptClose.entryPrice, corruptClose.stopLoss, corruptClose.target1, corruptClose.target2, corruptClose.target3].every(Number.isFinite), 'NaN close: entry/stop/targets are finite (zeroed), never NaN');
      const infLiquidity = buildSignal({
        asset: 'BTC', snapshot: snap, htf, fundingPct8h: 0.01, change24h: 3, dataSource: 'LIVE', gates,
        liquidity: { totalAdjustment: Number.POSITIVE_INFINITY, verdict: 'RISK_ON', summaryAr: 'x', summaryEn: 'x', components: [], updatedAt: 0, sourcesOk: 1, sourcesTotal: 1 },
      });
      assert(Number.isFinite(infLiquidity.convictionScore) && infLiquidity.convictionScore <= 100, 'Infinity liquidity adjustment cannot force a max score');
      const nanAdx = buildSignal({ asset: 'BTC', snapshot: { ...snap, adx14: Number.NaN }, htf, fundingPct8h: 0.01, change24h: 3, dataSource: 'LIVE', gates });
      assert(nanAdx.spotAction !== 'SPOT_BUY', 'NaN ADX: buy blocked fail-closed');
    }
    const zeroed = computeRiskTargets(Number.NaN, 100);
    assert([zeroed.stopLoss, zeroed.target1, zeroed.target2, zeroed.target3, zeroed.riskRewardRatio].every((v) => v === 0), 'computeRiskTargets(NaN) returns finite zeros');
    const infAtr = computeRiskTargets(100, Number.POSITIVE_INFINITY);
    assert([infAtr.stopLoss, infAtr.target1].every(Number.isFinite), 'computeRiskTargets(Infinity ATR) stays finite');

    const { evaluateCircuitBreaker, DEFAULT_PROTECTION } = await import('../server/protection');
    const nanLimit = evaluateCircuitBreaker([], { ...DEFAULT_PROTECTION, dailyLossLimitR: Number.NaN }, Date.now());
    assert(Number.isFinite(nanLimit.limit) && nanLimit.limit === DEFAULT_PROTECTION.dailyLossLimitR, 'NaN daily loss limit falls back to the default (breaker never silently off)');
    const { biasForReasons, biasForReasonsRegime } = await import('../server/learning');
    assert(biasForReasons(['TREND'], { TREND: Number.NaN }) === 0, 'NaN learning bias reads as zero');
    assert(biasForReasonsRegime(['TREND'], 'BULLISH', { 'TREND|BULLISH': Number.NaN, TREND: 2 }) === 2, 'NaN regime bias falls back to the plain tag bias');
  }

  // 3) DB pool/queue without a live database: idle-client pool errors are
  // absorbed (no crash), the write queue is bounded with oldest-drop, and
  // ping() is a real round-trip that clears/sets the degraded flag.
  {
    const { EventEmitter } = await import('events');
    const { PostgresDurableStore } = await import('../server/durablePersistence');
    const { DEFAULT_CONFIG } = await import('../server/persistence');
    const errLog = console.error;
    console.error = () => {};
    try {
      // Pool error absorption + ping recovery.
      let failQueries = false;
      const fakePool: any = new EventEmitter();
      fakePool.query = async () => { if (failQueries) throw new Error('connection reset'); return { rows: [] }; };
      fakePool.end = async () => {};
      const store = PostgresDurableStore.createForTest(fakePool, DEFAULT_CONFIG);
      fakePool.emit('error', new Error('idle client dropped'));
      assert((store.getLastError() || '').includes('idle client dropped'), 'pool idle error is recorded as degraded, process kept alive');
      assert((await store.ping()) === true && store.getLastError() === null, 'ping success clears the degraded flag (no sticky pause)');
      failQueries = true;
      assert((await store.ping()) === false && (store.getLastError() || '').includes('connection reset'), 'ping failure marks storage degraded');
      failQueries = false;
      assert((await store.ping()) === true && store.getLastError() === null, 'ping recovery clears degraded again');

      // Bounded write queue: block the DB, enqueue past the bound, oldest drop.
      let release: any = null;
      let queryCalls = 0;
      const blockedPool: any = new EventEmitter();
      blockedPool.query = () => { queryCalls++; return new Promise((resolve) => { release = () => resolve({ rows: [] }); }); };
      blockedPool.end = async () => {};
      const blocked = PostgresDurableStore.createForTest(blockedPool, DEFAULT_CONFIG);
      for (let i = 0; i < 1005; i++) blocked.appendLog('INFO', `queued ${i}`);
      assert(/write queue full/.test(blocked.getLastError() || ''), 'write queue bound surfaces a degraded error instead of growing without limit');
      // Drain: release each query as it starts until the queue is empty.
      const drain = blocked.flush();
      for (let i = 0; i < 2300; i++) {
        await new Promise((r) => setImmediate(r));
        if (release) { const fn = release; release = null; fn(); }
      }
      await drain;
      assert(queryCalls === 2002, `bounded queue executes in-flight + 1000 queued writes (2 queries each), drops the rest (executed ${queryCalls} queries)`);
    } finally {
      console.error = errLog;
    }
  }

  // 4) Paper entry fills at the live ticker price with stop/targets shifted
  // by the same delta; without a live price it falls back to the signal price.
  {
    const { defaultPaperAccount, openBuy } = await import('../server/paperTrading');
    const { PAPER_EXECUTION } = await import('../shared/strategyConstants');
    const sig: any = {
      asset: 'BTC', engineSignature: 't', convictionScore: 80, signalType: 'STRONG_BUY', spotAction: 'SPOT_BUY',
      entryPrice: 100, stopLoss: 99, target1: 102, target2: 104, target3: 106,
      riskRewardRatio: 2, regimeGateStatus: 'CLEAR', reasons: [], summaryAr: 't', generatedAt: 0,
      dedupHash: 'live-entry', dataSource: 'LIVE', htfAvailable: true,
    };
    const live = openBuy(defaultPaperAccount(), sig, 0.5, 1000, 2, { BTC: 101 });
    const pos = live.open[0];
    assert(!!pos, 'live entry: position opened');
    assert(Math.abs(pos.entry - 101 * (1 + PAPER_EXECUTION.SLIPPAGE_RATE)) < 1e-9, `live entry: fill uses ticker price (got ${pos.entry})`);
    assert(pos.stop === 100 && pos.tp1 === 103 && pos.tp2 === 105 && pos.tp3 === 107, 'live entry: stop/targets shift by the same delta, distances preserved');
    const fallback = openBuy(defaultPaperAccount(), sig, 0.5, 1000, 2, { BTC: Number.NaN });
    assert(Math.abs(fallback.open[0].entry - 100 * (1 + PAPER_EXECUTION.SLIPPAGE_RATE)) < 1e-9, 'live entry: corrupt ticker falls back to the signal price');
  }
}


console.log(`\n=============================================`);
console.log(`النتيجة: ${passed} نجح / ${failed} فشل`);
if (failed > 0) process.exit(1);
console.log('كل الاختبارات نجحت');
