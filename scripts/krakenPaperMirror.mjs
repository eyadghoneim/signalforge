// Optional: mirror SignalForge paper positions into a Kraken CLI paper account.
// Spot, long-only, PAPER ONLY. Needs no Kraken account or API keys, and must never be given any.
// Runs on your own machine (Linux/macOS/WSL) where the `kraken` CLI is installed:
//   curl --proto '=https' --tlsv1.2 -LsSf https://github.com/krakenfx/kraken-cli/releases/latest/download/kraken-cli-installer.sh | sh
//   SIGNALFORGE_URL=https://signalforge-lupw.onrender.com node scripts/krakenPaperMirror.mjs
// If the server protects /api/paper (PUBLIC_READ_ENDPOINTS is not 1), also set SIGNALFORGE_ADMIN_TOKEN to the
// server's BOT_ADMIN_TOKEN. That is a SignalForge token, not a Kraken credential.
// Fills use Kraken live prices and its 0.26% fee, so results differ from SignalForge's own paper model.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE = (process.env.SIGNALFORGE_URL || 'http://localhost:3000').replace(/\/$/, '');
const WORKSPACE = process.env.KRAKEN_PAPER_WORKSPACE || 'signalforge';
// State file remembers which positions were already mirrored. Keep it between runs, or positions get bought twice.
const STATE = resolve(process.env.KRAKEN_MIRROR_STATE || '.kraken-mirror-state.json');
const EVERY_MS = Number(process.env.KRAKEN_MIRROR_INTERVAL_MS || 60_000);
const PAIRS = { BTC: 'BTCUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', PAXG: 'PAXGUSD' };
const ONCE = process.argv.includes('--once');

const env = { ...process.env, KRAKEN_WORKSPACE: WORKSPACE };
// Safety: refuse to run if any Kraken API credentials are present in the environment.
for (const k of Object.keys(process.env)) {
  if (/^KRAKEN_.*(KEY|SECRET|TOKEN)/i.test(k)) throw new Error(`Refusing to run: ${k} is set. Paper only, no keys.`);
}
const kraken = (...args) => execFileSync('kraken', ['-o', 'json', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// A damaged state file must stop the run: starting from empty state would buy every open position again.
let state;
try {
  state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { init: false, held: {} };
  if (typeof state !== 'object' || state === null || typeof state.held !== 'object' || state.held === null) throw new Error('unexpected shape');
} catch (e) {
  throw new Error(`State file ${STATE} is unreadable (${e.message}). Fix or restore it; refusing to start so positions are not bought twice.`);
}
// Atomic save: write a temp file, then rename over the state file.
const save = () => {
  const tmp = `${STATE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE);
};

function ensureWorkspace() {
  if (state.init) return;
  try { kraken('paper', 'init', WORKSPACE); } catch (e) { if (!/exist/i.test(String(e.stderr || e))) throw e; }
  state.init = true; save();
}

async function tick() {
  ensureWorkspace();
  const headers = process.env.SIGNALFORGE_ADMIN_TOKEN ? { 'x-bot-admin-token': process.env.SIGNALFORGE_ADMIN_TOKEN } : {};
  const r = await fetch(`${BASE}/api/paper`, { headers, signal: AbortSignal.timeout(15_000) });
  if (r.status === 401) throw new Error('SignalForge /api/paper -> HTTP 401: set SIGNALFORGE_ADMIN_TOKEN');
  if (!r.ok) throw new Error(`SignalForge /api/paper -> HTTP ${r.status}`);
  const { account } = await r.json();
  const open = new Map((account.open || []).map((p) => [p.id, p]));
  for (const [id, p] of open) {
    const pair = PAIRS[p.asset];
    if (!pair) continue;
    const held = state.held[id]?.qty ?? 0;
    if (!state.held[id]) {
      kraken('paper', 'buy', pair, String(p.qty)); // market buy of the current remaining qty at Kraken live price
      state.held[id] = { pair, qty: p.qty };
      console.log(`BUY  ${pair} ${p.qty} (position ${id})`); save();
    }
    const want = Math.min(state.held[id].qty, p.qty);
    const diff = +(state.held[id].qty - want).toFixed(8);
    if (diff > 0 && held > 0) { // partial take-profit
      kraken('paper', 'sell', pair, String(diff));
      state.held[id].qty = want;
      console.log(`SELL ${pair} ${diff} (partial, position ${id})`); save();
    }
  }
  for (const [id, h] of Object.entries(state.held)) {
    if (open.has(id)) continue;
    if (h.qty > 0) { kraken('paper', 'sell', h.pair, String(h.qty)); console.log(`SELL ${h.pair} ${h.qty} (closed, position ${id})`); }
    delete state.held[id]; save();
  }
  console.log(kraken('paper', 'status').trim());
}

const run = async () => { try { await tick(); } catch (e) { console.error('mirror error:', e.message || e); } };
await run();
if (!ONCE) setInterval(run, EVERY_MS);
