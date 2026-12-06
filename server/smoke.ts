// Live API smoke test - run against a RUNNING server:  npm run smoke
// Not part of npm test (which is deterministic and offline by design).

const BASE = process.env.SMOKE_BASE || 'http://localhost:3000';
const ADMIN_TOKEN = (process.env.SMOKE_ADMIN_TOKEN || process.env.SIGNALFORGE_ADMIN_TOKEN || process.env.BOT_ADMIN_TOKEN || '').trim();
const AUTH: Record<string, string> = ADMIN_TOKEN ? { 'x-bot-admin-token': ADMIN_TOKEN } : {};
let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    pass++;
    console.log(`  PASS: ${name}`);
  } else {
    fail++;
    console.error(`  FAIL: ${name}${detail ? ` - ${detail}` : ''}`);
  }
}

async function j(path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init?.headers as Record<string, string> | undefined) } });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * For endpoints a protected server may gate. 200: run the real check. 401 with no token given: the server
 * is protected correctly (pass, but say the content was not checked). 401 with a token: a real failure.
 */
function checkProtected(name: string, r: { status: number; json: any }, cond: (json: any) => boolean): void {
  if (r.status === 401) {
    if (ADMIN_TOKEN) check(name, false, '401 even with SMOKE_ADMIN_TOKEN set');
    else check(`${name} (401: protected correctly, set SMOKE_ADMIN_TOKEN to check content)`, true);
    return;
  }
  check(name, r.status === 200 && cond(r.json), `status ${r.status}`);
}

async function main(): Promise<void> {
  console.log(`Smoke against ${BASE}`);
  if (!ADMIN_TOKEN) {
    console.warn('  WARN: no admin token (SMOKE_ADMIN_TOKEN, SIGNALFORGE_ADMIN_TOKEN or BOT_ADMIN_TOKEN). Protected endpoints that answer 401 pass as "protected correctly" but their content is NOT checked.');
  }

  let health: any = null;
  try {
    const r = await j('/api/health');
    health = r.json;
    check('health responds ok:true', r.status === 200 && r.json?.ok === true);
    check('health exposes protection state', !!r.json?.protection && typeof r.json.protection.breakerTripped === 'boolean');
    check('health exposes persistence mode', r.json?.persistence === 'postgres' || r.json?.persistence === 'local_json');
    check('health exposes persistence status', r.json?.persistenceStatus === 'healthy' || r.json?.persistenceStatus === 'degraded');
    check('health exposes Paper pause state', typeof r.json?.paperEnginePaused === 'boolean');
    const ready = await j('/api/ready');
    check('readiness distinguishes ready/not-ready', (ready.status === 200 || ready.status === 503) && typeof ready.json?.ready === 'boolean');
  } catch {
    console.error(`  Server not reachable on ${BASE} - start it first with: npm run dev`);
    process.exit(2);
  }

  const summary = await j('/api/market/summary');
  check('market summary: 4 assets', summary.json?.ok === true && summary.json?.assets?.length === 4, `got ${summary.json?.assets?.length}`);

  const sig = await j('/api/signal/BTC');
  const s = sig.json?.signal;
  check('signal BTC responds', sig.status === 200 && !!s);
  check('signal score in [0,100]', typeof s?.convictionScore === 'number' && s.convictionScore >= 0 && s.convictionScore <= 100, `got ${s?.convictionScore}`);
  check('signal carries reason tags', Array.isArray(s?.reasons) && s.reasons.length >= 0);
  check('signal entryPrice > 0', typeof s?.entryPrice === 'number' && s.entryPrice > 0);
  check('signal has stop + 3 targets', s?.stopLoss > 0 && s?.target1 > 0 && s?.target2 > 0 && s?.target3 > 0);

  const hist = await j('/api/signals?limit=10');
  check('signals list responds', hist.json?.ok === true && Array.isArray(hist.json?.signals));

  const att = await j('/api/attribution/summary');
  checkProtected('attribution summary responds', att, (x) => x?.ok === true && !!x?.summary);

  const learning = await j('/api/learning');
  checkProtected('learning responds', learning, (x) => x?.ok === true && typeof x?.baselineWinRatePercent === 'number' && Array.isArray(x?.perTag));

  const cfg = await j('/api/config');
  if (cfg.json?.limited === true) {
    check('config without admin token is limited (no protection details)', !cfg.json?.config?.protection && typeof cfg.json?.config?.paperEnginePaused === 'boolean');
    if (ADMIN_TOKEN) check('config with admin token is not limited', false, 'still limited with SMOKE_ADMIN_TOKEN set');
  } else {
    check('config exposes protection', cfg.json?.ok === true && !!cfg.json?.config?.protection);
    check('config exposes effective Paper pause state', typeof cfg.json?.config?.paperEnginePaused === 'boolean');
  }

  const prov = await j('/api/providers');
  check('providers responds', prov.json?.ok === true && Array.isArray(prov.json?.providers));

  const kl = await j('/api/market/klines?asset=BTC&interval=4h&limit=300');
  check('klines 4h responds', kl.status === 200 && kl.json?.ok === true && kl.json?.candles?.length > 0, `status ${kl.status}`);

  const bt = await j('/api/backtest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ asset: 'BTC', days: 90 }) });
  checkProtected('backtest 90d responds', bt, (x) => !!x?.result);
  if (bt.status === 200) check('backtest carries performance stats', !!bt.json?.result?.performance);

  // Deliberately sent WITHOUT the token: on a protected server this must be rejected.
  const mut = await fetch(`${BASE}/api/config`, { method: 'POST', body: JSON.stringify({}), headers: { 'content-type': 'application/json' } });
  check('config mutation without a token is 401 (or 200 only on a local dev server)', mut.status === 401 || (mut.status === 200 && /localhost|127\.0\.0\.1/.test(BASE)), `status ${mut.status}`);

  console.log(`\nResult: ${pass} passed / ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

void main();