// =====================================================================================
// TRADE ENGINE v2: option BUYING only.
// Hard gates (all must pass) -> weighted confirmation score -> signal -> plan -> live management
// -> journal with MFE/MAE -> loss autopsy -> adaptive weights + auto-tuned threshold.
// v2 rules come from a 30-day BTC/ETH backtest (see "Why these rules" on the page).
// Rule-based decision support: it cannot guarantee profits. Start with paper trades.
// Settings, journal and learned weights are saved in this browser only.
// =====================================================================================
(() => {
  const VER = 2;
  const DEF = { v: VER, threshold: 70, minConf: 7, oppMax: 40, minDte: 3, maxDte: 9, delta: 0.45, maxSpread: 3, maxTheta: 20, rvIv: 0.9,
    slAtr: 2, maxLossPct: 35, t1Atr: 2.5, t2Atr: 5, trailPct: 15, timeStop: 300, cooldown: 30, hold: 30,
    lossStreak: 2, pauseMin: 120, maxDailyLosses: 3, autoPaper: true, adaptive: true, autoTune: true, minTrades: 10, qty: 1,
    // scalp mode (from the 1-minute scalping backtest)
    mode: 'swing', sCoins: ['BTC'], sBurst: 1.8, sVol: 2, sCost: 1.0, sSl: 3, sTp: 6, sHalf: false, sTp1: 3, sTrail: 0, sHold: 30,
    sDelta: 0.55, sMinDte: 0.3, sMaxDte: 4, sConf: 50, sMinConf: 2, sMaxDay: 6, sCool: 3 };
  const LBL = {
    threshold: ['Confirmation score needed (%)', 50, 95, 1], minConf: ['Min confirmations with data', 4, 10, 1], oppMax: ['Opposite side must be below (%)', 10, 70, 5],
    minDte: ['Min days to expiry', 0.5, 30, 0.5], maxDte: ['Max days to expiry', 1, 60, 1], delta: ['Target delta', 0.25, 0.7, 0.05],
    maxSpread: ['Max bid–ask spread %', 1, 15, 0.5], maxTheta: ['Max theta, % of premium per day', 3, 60, 1], rvIv: ['Min realized ÷ implied vol', 0.5, 1.5, 0.05],
    slAtr: ['Stop: underlying against by × ATR(5m)', 0.5, 5, 0.1], maxLossPct: ['Max premium loss %', 10, 80, 1],
    t1Atr: ['Target 1: underlying move × ATR(5m)', 0.5, 6, 0.1], t2Atr: ['Target 2: underlying move × ATR(5m)', 1, 12, 0.1],
    trailPct: ['Trailing stop after T1, % below peak', 5, 50, 1], timeStop: ['Time stop, minutes without T1', 30, 720, 15],
    cooldown: ['Cooldown after a trade, minutes', 0, 240, 5], hold: ['Setup must hold, seconds', 0, 300, 5],
    lossStreak: ['Pause after this many losses in a row', 1, 10, 1], pauseMin: ['Pause length, minutes', 15, 1440, 15], maxDailyLosses: ['Stop for the day after losses', 1, 20, 1],
    minTrades: ['Trades before auto-learning starts', 5, 50, 1], qty: ['Default quantity (coins)', 0.1, 100, 0.1],
    sBurst: ['Burst candle size × 1-min ATR', 1, 5, 0.1], sVol: ['Burst volume × 20-min average', 1, 6, 0.5], sCost: ['1-min ATR must be ≥ this × round-trip cost', 0.5, 4, 0.1],
    sSl: ['Stop: BTC/ETH against by × 1-min ATR', 1, 6, 0.5], sTp: ['Target: move × 1-min ATR', 2, 12, 0.5], sTp1: ['Partial target × 1-min ATR (if on)', 1, 8, 0.5],
    sTrail: ['Trail after partial, × 1-min ATR (0 = off)', 0, 6, 0.5], sHold: ['Max hold, minutes', 5, 120, 5], sDelta: ['Target delta', 0.3, 0.8, 0.05],
    sMinDte: ['Min days to expiry', 0.1, 10, 0.1], sMaxDte: ['Max days to expiry', 0.5, 14, 0.5], sConf: ['Order-flow confirmation needed (%)', 0, 100, 5],
    sMinConf: ['Min confirmations with data', 0, 7, 1], sMaxDay: ['Max scalps per day', 1, 30, 1], sCool: ['Cooldown between scalps, minutes', 0, 60, 1] };
  const SCALP_KEYS = new Set(['sBurst', 'sVol', 'sCost', 'sSl', 'sTp', 'sTp1', 'sTrail', 'sHold', 'sDelta', 'sMinDte', 'sMaxDte', 'sConf', 'sMinConf', 'sMaxDay', 'sCool']);
  const COMMON_KEYS = new Set(['lossStreak', 'pauseMin', 'maxDailyLosses', 'minTrades', 'qty']);
  // hard gates: every one must pass (they are the backtested filters + cost controls)
  const GATES = [
    ['trend1h', 'With the 1-hour trend (EMA20 vs EMA50)'], ['trend15', 'With the 15-min trend (EMA20 and its slope)'],
    ['rv', 'Market moving enough: realized ÷ implied vol'], ['ivspike', 'IV not spiking (DVOL 1h change ≤ +3)'],
    ['contract', 'Tight spread on the contract'], ['theta', 'Theta decay acceptable'], ['edge', 'Expected 1h move covers costs 2×'],
  ];
  // confirmations: weighted score, learned from results
  const CONF = [
    ['trend5', '5-min trend (EMA9 vs EMA21)'], ['vwap', 'Price on the right side of VWAP'], ['rsi', '5-min RSI in zone, not overbought/oversold'],
    ['notext', 'Not chasing: ≤ 1 ATR from EMA9'], ['cvd', 'CVD with you (5 min)'], ['delta', 'Net delta, last 3 one-min candles'],
    ['book', 'Order book imbalance (60 s average)'], ['flow', 'Aggressive options flow, ≤ 14-day expiries (30 min)'],
    ['skew', '25Δ skew moving your way (30 min)'], ['funding', 'Funding not crowded'],
  ];
  const K = {}, RR = {}, EV = {}, PEND = {}, LAST = {}, IMB = {}, FLIP = {};
  for (const c of CUR) { K[c] = { m1: [], m5: [], m60: [], ts: 0 }; RR[c] = []; PEND[c] = {}; LAST[c] = 0; IMB[c] = null; }

  const load = (k, d) => { const v = store.get(k); return v == null ? d : v; };
  const saved = load('tr_settings', {});
  // v1 -> v2: v1 defaults were too loose (10% spreads, 45-min time stop), so start fresh but keep quantity and toggles
  let SET = saved.v === VER ? { ...DEF, ...saved } : { ...DEF, qty: saved.qty ?? DEF.qty, autoPaper: saved.autoPaper ?? DEF.autoPaper };
  let JOURNAL = load('tr_journal', []), ACTIVE = load('tr_active', []), WEIGHTS = saved.v === VER ? load('tr_weights', {}) : {}, TUNE = load('tr_tune', []);
  let SIGNALS = [], jVer = 0, alertsOn = false, audio = null, wake = null;
  const save = () => { store.set('tr_settings', SET); store.set('tr_journal', JOURNAL); store.set('tr_active', ACTIVE); store.set('tr_weights', WEIGHTS); store.set('tr_tune', TUNE); };
  const W = id => WEIGHTS[id] ?? 1;
  const V2 = () => JOURNAL.filter(j => j.v === VER && (j.style || 'swing') === SET.mode);
  const CF = () => SET.mode === 'scalp' ? SCONF : CONF;

  // ---------------------------------------------------------------- indicators
  const emaArr = (a, n) => { const k = 2 / (n + 1), o = []; let e = null; for (const x of a) { e = e == null ? x : x * k + e * (1 - k); o.push(e); } return o; };
  const ema = (a, n) => a.length < n ? null : emaArr(a, n).at(-1);
  function rsi(a, n = 14) {
    if (a.length <= n) return null; let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = a[i] - a[i - 1]; d > 0 ? g += d : l -= d; } g /= n; l /= n;
    for (let i = n + 1; i < a.length; i++) { const d = a[i] - a[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
    return l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  function atr(b, n = 14) {
    if (b.length <= n) return null; const tr = [];
    for (let i = 1; i < b.length; i++) tr.push(Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)));
    let a = tr.slice(0, n).reduce((s, x) => s + x, 0) / n; for (let i = n; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n; return a;
  }
  function realizedVol(bars, n = 72) { // annualized %, from 5-min log returns over the last 6 hours
    const c = bars.slice(-n - 1).map(b => b.c); if (c.length < 20) return null;
    const r = c.slice(1).map((x, i) => Math.log(x / c[i])), m = r.reduce((s, x) => s + x, 0) / r.length;
    return Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / r.length) * Math.sqrt(288 * 365) * 100;
  }
  function group(bars, ms) { const o = []; for (const b of bars) { const t = Math.floor(b.t / ms) * ms, l = o.at(-1); if (l && l.t === t) { l.h = Math.max(l.h, b.h); l.l = Math.min(l.l, b.l); l.c = b.c; } else o.push({ t, o: b.o, h: b.h, l: b.l, c: b.c }); } return o; }
  const toBars = r => r.ticks.map((t, i) => ({ t, o: r.open[i], h: r.high[i], l: r.low[i], c: r.close[i], v: r.volume[i] }));
  async function loadCandles(c) {
    const now = Date.now(); K[c].ts = now;
    try {
      const q = (res, from) => rpc('public/get_tradingview_chart_data', { instrument_name: F[c].inst, start_timestamp: from, end_timestamp: now, resolution: res });
      const [a, b, h] = await Promise.all([q('1', Math.min(dayStart(), now - 4 * 3600000)), q('5', now - 2 * DAY), q('60', now - 6 * DAY)]);
      K[c].m1 = toBars(a); K[c].m5 = toBars(b); K[c].m60 = toBars(h);
    } catch (e) { console.warn('candles', c, e); K[c].ts = now - 20000; }
  }
  function liveBar(bars, tf, p) {
    if (!bars.length || !p) return; const t = Math.floor(Date.now() / tf) * tf, last = bars.at(-1);
    if (last.t === t) { last.c = p; last.h = Math.max(last.h, p); last.l = Math.min(last.l, p); } else if (last.t < t) bars.push({ t, o: p, h: p, l: p, c: p, v: 0 });
  }
  const valAt = (hist, t) => { let v = null; for (const [ts, x] of hist) { if (ts <= t) v = x; else break; } return v; };

  // ---------------------------------------------------------------- context per coin
  function pickExpiry(c) {
    const now = Date.now(), ts = new Map(); for (const i of O[c].inst.values()) ts.set(i.exp, i.exp_ts);
    const ex = expiries(c).map(e => [e, (ts.get(e) - now) / DAY]), mid = (SET.minDte + SET.maxDte) / 2;
    const inRange = ex.filter(([, d]) => d >= SET.minDte && d <= SET.maxDte).sort((a, b) => Math.abs(a[1] - mid) - Math.abs(b[1] - mid));
    return (inRange[0] || ex.find(([, d]) => d >= SET.minDte) || [])[0] || null;
  }
  function pickContract(c, chain, exp, dir) {
    let best = null; const idx = O[c].index || 0;
    for (const r of chain) {
      const o = dir > 0 ? r.C : r.P; if (!o || !o.ask || !o.bid || o.delta == null) continue;
      const d = Math.abs(o.delta); if (d < SET.delta - 0.15 || d > SET.delta + 0.15) continue;
      const spread = (o.ask - o.bid) / ((o.ask + o.bid) / 2) * 100;
      const cand = { inst: `${c}-${exp}-${r.k}-${dir > 0 ? 'C' : 'P'}`, k: r.k, ask: o.ask, bid: o.bid, askUsd: o.ask * idx, bidUsd: o.bid * idx, delta: o.delta, gamma: o.gamma, theta: o.theta, iv: o.iv, spread, askQty: o.ask_qty };
      // prefer the tightest spread among strikes close to the target delta
      const score = Math.abs(d - SET.delta) * 100 + spread;
      if (!best || score < best._s) best = { ...cand, _s: score };
    }
    return best;
  }
  function context(c) {
    const now = Date.now(), k = K[c], f = F[c], st = O[c], spot = f.last || st.index;
    if (!spot || k.m1.length < 40 || k.m5.length < 60 || k.m60.length < 55) return null;
    liveBar(k.m1, 60000, spot); liveBar(k.m5, 300000, spot); liveBar(k.m60, 3600000, spot);
    const c5 = k.m5.map(b => b.c), m15 = group(k.m5, 900000), e15 = emaArr(m15.map(b => b.c), 20), c60 = k.m60.map(b => b.c);
    const ds = dayStart(); let pv = 0, vv = 0; for (const b of k.m1) if (b.t >= ds && b.v) { pv += (b.h + b.l + b.c) / 3 * b.v; vv += b.v; }
    const exp = pickExpiry(c), chain = exp ? buildChain(st, exp, now) : { chain: [] };
    const te = buildTerm(st, now).find(t => t.exp === exp) || {};
    if (te.rr25 != null && (!RR[c].length || now - RR[c].at(-1)[0] > 60000)) { RR[c].push([now, te.rr25]); if (RR[c].length > 240) RR[c].shift(); }
    const rr30 = valAt(RR[c], now - 30 * 60000);
    const cvdNow = f.cvdHist.length ? f.cvdHist.at(-1)[1] : null, cvd5 = f.cvdHist.length && f.cvdHist[0][0] * 1000 <= now - 240000 ? valAt(f.cvdHist.map(([s, v]) => [s * 1000, v]), now - 300000) : null;
    const done = f.candles[60].slice(0, -1).slice(-3);
    const tb = f.bids.reduce((s, b) => s + b[1], 0), ta = f.asks.reduce((s, a) => s + a[1], 0);
    if (tb + ta) { const raw = (tb - ta) / (tb + ta); IMB[c] = IMB[c] == null ? raw : IMB[c] + (raw - IMB[c]) * 2 / 31; } // ~60 s EMA at 2 s steps
    let cb = 0, cs = 0, pb = 0, ps = 0;
    for (const t of st.win || []) if (t.t >= now - 1800000 && !t.block && (!t.exp_ts || t.exp_ts - now <= 14 * DAY)) { if (t.cp === 'C') t.side === 'BUY' ? cb += t.usd : cs += t.usd; else t.side === 'BUY' ? pb += t.usd : ps += t.usd; }
    const dv1h = valAt(st.dvolHist, now - 3600000), rv = realizedVol(k.m5);
    return { now, spot, exp, chain, te, e9: ema(c5, 9), e21: ema(c5, 21), rsi: rsi(c5), atr: atr(k.m5), vwap: vv ? pv / vv : null,
      e15: e15.at(-1), e15p: e15.at(-4), c15: m15.at(-1).c, e20h: ema(c60, 20), e50h: ema(c60, 50), c60: c60.at(-1),
      rv, rvIv: rv && st.dvol ? rv / st.dvol : null, rrChg: rr30 != null && te.rr25 != null ? te.rr25 - rr30 : null,
      cvdChg: cvd5 != null && cvdNow != null ? cvdNow - cvd5 : null, delta3: done.length === 3 ? done.reduce((s, x) => s + x.delta, 0) : null,
      imb: IMB[c], flowNet: (cb - cs) - (pb - ps), flowTot: cb + cs + pb + ps, funding: f.funding, dvol: st.dvol, dvolChg: dv1h != null && st.dvol != null ? st.dvol - dv1h : null };
  }
  const P = (p, v) => ({ p, v });
  function evalSide(c, x, dir) {
    const b = dir > 0, n = (v, d = 1) => nf(v, d), minFlow = c === 'BTC' ? 20000 : 10000, con = pickContract(c, x.chain.chain, x.exp, dir), a = x.atr;
    const thetaPct = con ? Math.abs(con.theta) / con.askUsd * 100 : null;
    const move1h = con && a ? Math.abs(con.delta) * a * Math.sqrt(12) : null, cost1h = con ? (con.askUsd - con.bidUsd) + Math.abs(con.theta) / 24 : null;
    const g = {
      trend1h: x.e50h == null ? P(null, 'loading') : P(b ? x.c60 > x.e50h && x.e20h > x.e50h : x.c60 < x.e50h && x.e20h < x.e50h, `1h EMA20 ${n(x.e20h)} · EMA50 ${n(x.e50h)}`),
      trend15: x.e15 == null ? P(null, 'loading') : P(b ? x.c15 > x.e15 && x.e15 > x.e15p : x.c15 < x.e15 && x.e15 < x.e15p, `15m EMA20 ${n(x.e15)} (${x.e15 > x.e15p ? 'rising' : 'falling'})`),
      rv: x.rvIv == null ? P(null, 'loading') : P(x.rvIv >= SET.rvIv, `realized ${n(x.rv)} ÷ DVOL ${n(x.dvol)} = ${n(x.rvIv, 2)} (need ≥ ${SET.rvIv})`),
      ivspike: x.dvolChg == null ? P(null, 'loading') : P(x.dvolChg <= 3, `DVOL 1h ${sg(x.dvolChg, 1)}`),
      contract: !con ? P(false, 'no contract near target delta') : P(con.spread <= SET.maxSpread && (con.askQty || 0) >= 0.5, `${con.inst} · spread ${n(con.spread)}% (max ${SET.maxSpread}%)`),
      theta: thetaPct == null ? P(null, '—') : P(thetaPct <= SET.maxTheta, `${n(thetaPct)}% of premium per day`),
      edge: move1h == null ? P(null, '—') : P(move1h >= 2 * cost1h, `expected $${n(move1h, 2)} vs costs $${n(cost1h, 2)}`),
    };
    const dist = a ? dir * (x.spot - x.e9) / a : null;
    const cf = {
      trend5: x.e9 == null ? P(null, 'no data') : P(b ? x.e9 > x.e21 && x.spot > x.e21 : x.e9 < x.e21 && x.spot < x.e21, `EMA9 ${n(x.e9)} / EMA21 ${n(x.e21)}`),
      vwap: x.vwap == null ? P(null, 'no data') : P(b ? x.spot > x.vwap : x.spot < x.vwap, `price ${n(x.spot)} vs VWAP ${n(x.vwap)}`),
      rsi: x.rsi == null ? P(null, 'no data') : P(b ? x.rsi >= 50 && x.rsi <= 68 : x.rsi >= 32 && x.rsi <= 50, `RSI ${n(x.rsi)} (want ${b ? '50–68' : '32–50'})`),
      notext: dist == null ? P(null, 'no data') : P(dist >= -0.3 && dist <= 1, `${sg(dist, 2)} ATR from EMA9`),
      cvd: x.cvdChg == null ? P(null, 'collecting (5 min)') : P(b ? x.cvdChg > 0 : x.cvdChg < 0, `${sg(x.cvdChg, 2)} ${c}`),
      delta: x.delta3 == null ? P(null, 'collecting (3 min)') : P(b ? x.delta3 > 0 : x.delta3 < 0, `${sg(x.delta3, 2)} ${c}`),
      book: x.imb == null ? P(null, 'no book') : P(b ? x.imb > 0.1 : x.imb < -0.1, `${sg(x.imb * 100, 0)}% avg (need ${b ? '> +10' : '< −10'}%)`),
      flow: x.flowTot < minFlow ? P(null, `thin (${usd(x.flowTot)})`) : P(b ? x.flowNet > 0 : x.flowNet < 0, `net calls − puts ${usd(x.flowNet)}`),
      skew: x.rrChg == null ? P(null, 'collecting (30 min)') : P(b ? x.rrChg > 0 : x.rrChg < 0, `RR ${sg(x.rrChg, 2)} in 30 min`),
      funding: x.funding == null ? P(null, 'no data') : P(b ? x.funding <= 0.0003 : x.funding >= -0.0003, `${sg(x.funding * 100, 4)}% / 8h`),
    };
    const gatesOk = GATES.every(([id]) => g[id].p === true), failed = GATES.filter(([id]) => g[id].p !== true).map(([, l]) => l);
    let tot = 0, got = 0, have = 0;
    for (const [id] of CONF) { const it = cf[id]; if (it.p === null) continue; have++; tot += W(id); if (it.p) got += W(id); }
    return { gates: g, conf: cf, gatesOk, failed, have, score: tot ? got / tot * 100 : 0, con };
  }
  function plan(x, dir, con) {
    const P0 = con.askUsd, est = dS => P0 + con.delta * dS + 0.5 * con.gamma * dS * dS, a = x.atr, minGap = Math.max(0.15, 2 * con.spread / 100);
    const sl = Math.min(P0 * (1 - minGap), Math.max(est(-dir * SET.slAtr * a), P0 * (1 - SET.maxLossPct / 100)));
    const t1 = Math.max(est(dir * SET.t1Atr * a), P0 * (1 + minGap)), t2 = Math.max(est(dir * SET.t2Atr * a), t1 * 1.15);
    return { P0, sl, t1, t2, rr: (t2 - P0) / (P0 - sl), S0: x.spot, atr: a, slS: x.spot - dir * SET.slAtr * a, t1S: x.spot + dir * SET.t1Atr * a, t2S: x.spot + dir * SET.t2Atr * a };
  }

  // ---------------------------------------------------------------- SCALP MODE
  // Backtest (30 days, 1-min bars, real spreads + fees + decay): scalps only made money on BTC, and only when the 1-min
  // ATR was at least the round-trip cost. So every gate below is about the move being big enough to pay for the spread.
  const SGATES = [['burst', 'Momentum burst: last 1-min candle big, on high volume, breaking the 15-min range'], ['trend15', 'With the 15-min trend'],
    ['regime', '1-min ATR covers the round-trip cost (spread + fees)'], ['contract', 'Contract with size on offer near target delta'],
    ['ivspike', 'IV not spiking (DVOL 1h ≤ +3)'], ['coin', 'Coin enabled for scalping']];
  const SCONF = [['s_bar', 'Burst candle delta: buyers vs sellers'], ['s_cvd', 'CVD with you (2 min)'], ['s_book', 'Order book imbalance (60 s avg)'],
    ['s_big', 'Big futures trade your way (2 min)'], ['s_flow', 'Options flow, ≤ 14-day expiries (5 min)'], ['s_vwap', 'Price on the right side of VWAP'], ['s_1h', 'With the 1-hour trend']];
  const LASTBAR = {}, SEV = {};
  function scalpExpiry(c) {
    const now = Date.now(), ts = new Map(); for (const i of O[c].inst.values()) ts.set(i.exp, i.exp_ts);
    return expiries(c).find(e => { const d = (ts.get(e) - now) / DAY; return d >= SET.sMinDte && d <= SET.sMaxDte; }) || null;
  }
  function scalpContract(c, exp, dir) { // cheapest round trip per unit of delta
    if (!exp) return null; const st = O[c], idx = st.index || 0; let best = null;
    for (const r of buildChain(st, exp, Date.now()).chain) {
      const o = dir > 0 ? r.C : r.P; if (!o || !o.ask || !o.bid || o.delta == null || (o.ask_qty || 0) < 0.5) continue;
      const d = Math.abs(o.delta); if (d < SET.sDelta - 0.12 || d > SET.sDelta + 0.12) continue;
      const askUsd = o.ask * idx, bidUsd = o.bid * idx, fee = Math.min(0.0003 * idx, 0.125 * askUsd), costUsd = askUsd - bidUsd + 2 * fee;
      const cand = { inst: `${c}-${exp}-${r.k}-${dir > 0 ? 'C' : 'P'}`, k: r.k, ask: o.ask, bid: o.bid, askUsd, bidUsd, delta: o.delta, gamma: o.gamma, theta: o.theta, iv: o.iv,
        spread: (o.ask - o.bid) / ((o.ask + o.bid) / 2) * 100, askQty: o.ask_qty, fee, costUsd, costUnd: costUsd / d };
      if (!best || cand.costUnd < best.costUnd) best = cand;
    }
    return best;
  }
  async function loadM1(c) {
    K[c].m1ts = Date.now();
    try { const now = Date.now(), a = await rpc('public/get_tradingview_chart_data', { instrument_name: F[c].inst, start_timestamp: Math.min(dayStart(), now - 4 * 3600000), end_timestamp: now, resolution: '1' }); K[c].m1 = toBars(a); } catch (e) { console.warn('m1', e); }
  }
  function scalpEval(c, x) {
    const now = Date.now(), m1 = K[c].m1, cur = Math.floor(now / 60000) * 60000, bi = m1.findIndex(b => b.t === cur - 60000);
    if (bi < 25) return null;
    const bar = m1[bi], prev = m1.slice(0, bi), A = atr(prev.slice(-80), 20), vavg = prev.slice(-20).reduce((s, b) => s + b.v, 0) / 20;
    const hi15 = Math.max(...prev.slice(-15).map(b => b.h)), lo15 = Math.min(...prev.slice(-15).map(b => b.l)), rng = bar.h - bar.l, pos = rng ? (bar.c - bar.l) / rng : 0.5;
    const fp = F[c].candles[60].find(k => k.t * 1000 === bar.t), f = F[c], st = O[c], exp = scalpExpiry(c);
    const cvd2 = f.cvdHist.length && f.cvdHist[0][0] * 1000 <= now - 110000 ? valAt(f.cvdHist.map(([s2, v]) => [s2 * 1000, v]), now - 120000) : null;
    const cvdChg = cvd2 != null ? f.cvdHist.at(-1)[1] - cvd2 : null;
    let fn = 0, ft = 0; for (const t of st.win || []) if (t.t >= now - 300000 && !t.block && (!t.exp_ts || t.exp_ts - now <= 14 * DAY)) { const sgn = (t.cp === 'C' ? 1 : -1) * (t.side === 'BUY' ? 1 : -1); fn += sgn * t.usd; ft += t.usd; }
    const big = f.big.filter(b => b.t >= now - 120000), n = (v, d = 1) => nf(v, d), minFlow = c === 'BTC' ? 5000 : 2000;
    const side = dir => {
      const b = dir > 0, con = scalpContract(c, exp, dir), P = (p, v) => ({ p, v });
      const burstOk = rng >= SET.sBurst * A && bar.v >= SET.sVol * vavg && (b ? pos >= 0.75 && bar.c > hi15 : pos <= 0.25 && bar.c < lo15);
      const g = {
        burst: P(burstOk, `candle ${n(rng / A, 1)}× ATR (need ${SET.sBurst}) · volume ${n(bar.v / vavg, 1)}× (need ${SET.sVol}) · ${b ? (bar.c > hi15 ? 'broke' : 'below') + ' 15-min high' : (bar.c < lo15 ? 'broke' : 'above') + ' 15-min low'}`),
        trend15: x.e15 == null ? P(null, 'loading') : P(b ? x.c15 > x.e15 && x.e15 > x.e15p : x.c15 < x.e15 && x.e15 < x.e15p, `15m EMA20 ${n(x.e15)} (${x.e15 > x.e15p ? 'rising' : 'falling'})`),
        regime: !con ? P(null, 'no contract') : P(A >= SET.sCost * con.costUnd, `1-min ATR $${n(A, 2)} vs cost $${n(con.costUnd, 2)} of ${c} movement`),
        contract: !con ? P(false, exp ? 'none near target delta with size' : `no expiry between ${SET.sMinDte} and ${SET.sMaxDte} days`) : P(true, `${con.inst} · spread ${n(con.spread)}% · fees $${n(2 * con.fee, 2)}`),
        ivspike: x.dvolChg == null ? P(null, 'loading') : P(x.dvolChg <= 3, `DVOL 1h ${sg(x.dvolChg, 1)}`),
        coin: P((SET.sCoins || []).includes(c), (SET.sCoins || []).includes(c) ? 'enabled' : 'off (turn on in settings)'),
      };
      const bd = fp && fp.buy + fp.sell ? (fp.buy - fp.sell) / (fp.buy + fp.sell) : null;
      const cf = {
        s_bar: bd == null ? P(null, 'no footprint for that minute') : P(b ? bd >= 0.2 : bd <= -0.2, `${sg(bd * 100, 0)}% (need ${b ? '≥ +20' : '≤ −20'}%)`),
        s_cvd: cvdChg == null ? P(null, 'collecting (2 min)') : P(b ? cvdChg > 0 : cvdChg < 0, `${sg(cvdChg, 2)} ${c}`),
        s_book: x.imb == null ? P(null, 'no book') : P(b ? x.imb > 0.1 : x.imb < -0.1, `${sg(x.imb * 100, 0)}% avg`),
        s_big: P(big.some(t => t.side === (b ? 'BUY' : 'SELL')), big.length ? big.map(t => `${t.side} ${usd(t.usd)}`).slice(0, 3).join(', ') : 'none in 2 min'),
        s_flow: ft < minFlow ? P(null, `thin (${usd(ft)})`) : P(b ? fn > 0 : fn < 0, `net ${usd(fn)}`),
        s_vwap: x.vwap == null ? P(null, 'no data') : P(b ? x.spot > x.vwap : x.spot < x.vwap, `price ${n(x.spot)} vs VWAP ${n(x.vwap)}`),
        s_1h: x.e50h == null ? P(null, 'loading') : P(b ? x.c60 > x.e50h && x.e20h > x.e50h : x.c60 < x.e50h && x.e20h < x.e50h, `1h EMA20 ${n(x.e20h)} · EMA50 ${n(x.e50h)}`),
      };
      const gatesOk = SGATES.every(([id]) => g[id].p === true), failed = SGATES.filter(([id]) => g[id].p !== true).map(([, l]) => l);
      let tot = 0, got = 0, have = 0; for (const [id] of SCONF) { const it = cf[id]; if (it.p === null) continue; have++; tot += W(id); if (it.p) got += W(id); }
      return { gates: g, conf: cf, gatesOk, failed, have, score: tot ? got / tot * 100 : 0, con };
    };
    return { bar: { t: bar.t, rng, A, vavg, v: bar.v, pos }, A, exp, bull: side(1), bear: side(-1) };
  }
  function scalpPlan(x, dir, con, A) {
    const S0 = x.spot, P0 = con.askUsd, est = dS => Math.max(0.01 * P0, P0 + con.delta * dS + 0.5 * con.gamma * dS * dS);
    const slS = S0 - dir * SET.sSl * A, tpS = S0 + dir * SET.sTp * A, tp1S = S0 + dir * SET.sTp1 * A;
    const sl = Math.min(P0 * 0.97, est(slS - S0)), t2 = est(tpS - S0), t1 = est(tp1S - S0);
    return { P0, sl, t1, t2, rr: (t2 - P0) / (P0 - sl), S0, atr: A, slS, tpS, tp1S, t1S: tp1S, t2S: tpS };
  }
  function scalpsToday(c) { const d = dayStart(); return JOURNAL.filter(j => j.style === 'scalp' && j.c === c && j.entryT >= d).length + ACTIVE.filter(t => t.style === 'scalp' && t.c === c).length; }
  function manageScalp(t) {
    const v = optVal(t), spot = F[t.c].last; if (!v || !spot) { t.advice = ['Waiting for prices…']; return; }
    const now = Date.now(), dir = t.dir, risk = t.entry - t.sl0, adv = [], cn = t.c;
    t.cur = v.exit; t.mark = v.mark; t.peak = Math.max(t.peak, v.mark);
    t.mfe = Math.max(t.mfe ?? 0, (v.mark - t.entry) / risk); t.mae = Math.min(t.mae ?? 0, (v.mark - t.entry) / risk);
    t.ext = t.ext == null ? spot : dir > 0 ? Math.max(t.ext, spot) : Math.min(t.ext, spot);
    if (SET.sHalf && !t.t1Hit && (spot - t.tp1S) * dir >= 0) { t.t1Hit = true; notify('Partial target hit', `${t.inst}: book 50% now.`, 'good'); }
    if (t.t1Hit && SET.sTrail > 0) t.slS = dir > 0 ? Math.max(t.slS, t.ext - SET.sTrail * t.atr) : Math.min(t.slS, t.ext + SET.sTrail * t.atr);
    let exit = null;
    if ((spot - t.slS) * dir <= 0) exit = t.t1Hit && SET.sTrail > 0 ? 'Trailing stop' : 'Stop loss';
    else if ((spot - t.tpS) * dir >= 0) exit = 'Target';
    else if (now - t.entryT >= SET.sHold * 60000) exit = 'Time stop';
    else if (v.exp_ts && v.exp_ts - now < 3600000) exit = 'Expiry near';
    if (exit) {
      if (t.mode === 'paper') return closeTrade(t, v.exit, exit);
      if (t.exitAlert !== exit) { t.exitAlert = exit; notify(`EXIT NOW: ${exit}`, `${t.inst}: sell at about $${nf(v.exit, 2)}, then press "I exited".`, 'exit'); save(); }
      adv.unshift(`EXIT NOW: ${exit}`);
    } else {
      t.exitAlert = null;
      adv.push(`Scalp: exit if ${cn} reaches ${nf(t.slS, 1)} (stop) or ${nf(t.tpS, 1)} (target). ${cn} now ${nf(spot, 1)}.`);
      if (SET.sHalf && !t.t1Hit) adv.push(`Partial: book 50% at ${nf(t.tp1S, 1)}.`);
      adv.push(`${nf(Math.max(0, SET.sHold - (now - t.entryT) / 60000), 0)} min left before the time stop. Don't add to a scalp and don't widen the stop.`);
      adv.push(`Best so far ${sg(t.mfe, 2)}R · worst ${sg(t.mae, 2)}R.`);
    }
    t.advice = adv;
  }

  // ---------------------------------------------------------------- risk brakes
  function brake() {
    const now = Date.now(), J = V2(), day = J.filter(j => j.exitT >= dayStart()), dl = day.filter(j => !j.win).length;
    if (dl >= SET.maxDailyLosses) return `Daily loss limit: ${dl} losses today. Engine resumes after 13:30 IST (08:00 UTC).`;
    let streak = 0; for (const j of J) { if (j.win) break; streak++; }
    if (streak >= SET.lossStreak && J[0] && now - J[0].exitT < SET.pauseMin * 60000) return `${streak} losses in a row: pausing until ${tm(J[0].exitT + SET.pauseMin * 60000)}.`;
    return null;
  }

  // ---------------------------------------------------------------- alerts
  function beep(freq = 880) { try { if (!audio) return; const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = freq; o.connect(g); g.connect(audio.destination); g.gain.setValueAtTime(0.2, audio.currentTime); o.start(); o.stop(audio.currentTime + 0.25); } catch { } }
  function notify(title, body, kind = 'info') {
    const box = $('toasts'), d = document.createElement('div'); d.className = 'toast ' + kind; d.innerHTML = `<b>${esc(title)}</b><br>${esc(body)}`; box.prepend(d);
    setTimeout(() => d.remove(), kind === 'exit' ? 60000 : 15000); d.onclick = () => d.remove();
    if (!alertsOn) return;
    beep(kind === 'exit' ? 440 : 880); if (kind === 'exit') setTimeout(() => beep(440), 350);
    try { navigator.vibrate?.(kind === 'exit' ? [300, 150, 300] : 200); } catch { }
    try { if (window.Notification?.permission === 'granted' && document.hidden) new Notification(title, { body }); } catch { }
  }

  // ---------------------------------------------------------------- trades
  function openTrade(sig, mode) {
    if (ACTIVE.some(t => t.c === sig.c)) return notify('Trade not opened', `${sig.c} already has an open trade.`);
    const p = sig.plan, x = EV[sig.c]?.ctx;
    const t = { v: VER, id: Date.now() + Math.random().toString(36).slice(2, 6), c: sig.c, dir: sig.dir, inst: sig.con.inst, mode, qty: SET.qty, entryT: Date.now(),
      entry: p.P0, S0: p.S0, atr: p.atr, delta: sig.con.delta, gamma: sig.con.gamma, sl: p.sl, sl0: p.sl, t1: p.t1, t2: p.t2, t1Hit: false, peak: p.P0, mfe: 0, mae: 0,
      ivEntry: sig.con.iv, score: sig.score, items: Object.fromEntries(Object.entries(sig.conf).map(([k, v]) => [k, v.p])), exp: x?.exp,
      ctx: { spread: sig.con.spread, rvIv: x?.rvIv, dvol: x?.dvol, theta: Math.abs(sig.con.theta) / p.P0 * 100, costUnd: sig.con.costUnd }, notes: '',
      style: sig.style || 'swing', slS: p.slS, tpS: p.tpS, tp1S: p.tp1S };
    ACTIVE.push(t); SIGNALS = SIGNALS.filter(s => s !== sig); save(); jVer++;
    notify(`${mode === 'paper' ? 'Paper' : 'Live'} ${t.style} opened`, t.style === 'scalp' ? `${t.inst} at $${nf(t.entry, 2)} · stop ${t.c} ${nf(t.slS, 1)} · target ${nf(t.tpS, 1)} · max ${SET.sHold} min`
      : `${t.inst} at $${nf(t.entry, 2)} · SL $${nf(t.sl, 2)} · T1 $${nf(t.t1, 2)} · T2 $${nf(t.t2, 2)}`);
  }
  function optVal(t) { const i = O[t.c].inst.get(t.inst), idx = O[t.c].index || 0; if (!i) return null; const px = i.bid || i.mark; return px ? { exit: px * idx, mark: (i.mark || px) * idx, iv: i.iv, exp_ts: i.exp_ts } : null; }
  function closeTrade(t, price, reason) {
    ACTIVE = ACTIVE.filter(a => a !== t);
    const risk = t.entry - t.sl0, R = (price - t.entry) / risk, pnl = (price - t.entry) * t.qty;
    const { advice, cur, mark, exitAlert, ...keep } = t;
    JOURNAL.unshift({ ...keep, exitT: Date.now(), exitPx: price, reason, pnl, pnlPct: (price / t.entry - 1) * 100, R, win: pnl > 0, mins: (Date.now() - t.entryT) / 60000 });
    LAST[t.c] = Date.now(); updateWeights(); autoTune(); save(); jVer++;
    notify(`Trade closed: ${reason}`, `${t.inst} ${sg(pnl, 2)} USD (${sg(R, 2)}R)`, pnl > 0 ? 'good' : 'exit');
  }
  function manage(t) {
    if (t.style === 'scalp') return manageScalp(t);
    const v = optVal(t), x = EV[t.c]; if (!v) { t.advice = ['Waiting for option price…']; return; }
    const now = Date.now(), dir = t.dir, risk = t.entry - t.sl0, adv = [];
    t.cur = v.exit; t.mark = v.mark; t.peak = Math.max(t.peak, v.mark);              // levels trigger on mark, fills at bid
    t.mfe = Math.max(t.mfe ?? 0, (v.mark - t.entry) / risk); t.mae = Math.min(t.mae ?? 0, (v.mark - t.entry) / risk);
    if (!t.t1Hit && v.mark >= t.t1) { t.t1Hit = true; t.sl = Math.max(t.sl, t.entry); notify('Target 1 hit', `${t.inst}: book 50%, stop moved to entry $${nf(t.entry, 2)}.`, 'good'); }
    if (t.t1Hit) t.sl = Math.max(t.sl, t.peak * (1 - SET.trailPct / 100));
    const own = x ? (dir > 0 ? x.bull : x.bear) : null, opp = x ? (dir > 0 ? x.bear : x.bull) : null;
    const trendOk = own?.gates.trend1h.p; if (trendOk === false) FLIP[t.id] = FLIP[t.id] || now; else delete FLIP[t.id];
    let exit = null;
    if (v.mark <= t.sl) exit = t.t1Hit ? 'Trailing stop' : 'Stop loss';
    else if (v.mark >= t.t2) exit = 'Target 2';
    else if (FLIP[t.id] && now - FLIP[t.id] > 10 * 60000) exit = '1h trend flipped';
    else if (now - t.entryT > 5 * 60000 && opp && opp.gatesOk && opp.score >= SET.threshold) exit = 'Opposite signal';
    else if (!t.t1Hit && now - t.entryT > SET.timeStop * 60000) exit = 'Time stop';
    else if (v.exp_ts && v.exp_ts - now < 6 * 3600000) exit = 'Expiry near';
    if (v.iv && t.ivEntry && v.iv <= t.ivEntry - 4) adv.push(`IV crush warning: IV ${nf(v.iv, 1)} vs ${nf(t.ivEntry, 1)} at entry, so premium lags the move.`);
    if (exit) {
      if (t.mode === 'paper') return closeTrade(t, v.exit, exit);
      if (t.exitAlert !== exit) { t.exitAlert = exit; notify(`EXIT NOW: ${exit}`, `${t.inst}: sell at about $${nf(v.exit, 2)}, then press "I exited".`, 'exit'); save(); }
      adv.unshift(`EXIT NOW: ${exit}`);
    } else {
      t.exitAlert = null;
      adv.push(t.t1Hit ? `T1 done: trail the rest. Stop $${nf(t.sl, 2)} (${SET.trailPct}% under peak $${nf(t.peak, 2)}). Target 2: $${nf(t.t2, 2)}.` :
        `Hold. Stop $${nf(t.sl, 2)}, T1 $${nf(t.t1, 2)} (book 50% there), T2 $${nf(t.t2, 2)}. Don't move the stop early: the backtest showed early breakeven stops lose money.`);
      if (FLIP[t.id]) adv.push(`Warning: 1h trend turned against you. Exits in ${nf(10 - (now - FLIP[t.id]) / 60000, 0)} min if it stays that way.`);
      if (!t.t1Hit) adv.push(`Time stop in ${nf(Math.max(0, SET.timeStop - (now - t.entryT) / 60000), 0)} min if T1 is not reached.`);
      adv.push(`Best so far ${sg(t.mfe, 2)}R · worst ${sg(t.mae, 2)}R.`);
    }
    t.advice = adv;
  }

  // ---------------------------------------------------------------- learning: weights + threshold
  function itemStats() {
    const s = {}; for (const [id] of CF()) s[id] = { np: 0, wp: 0, nf: 0, wf: 0 };
    for (const j of V2()) for (const [id] of CF()) { const v = j.items?.[id]; if (v === true) { s[id].np++; if (j.win) s[id].wp++; } else if (v === false) { s[id].nf++; if (j.win) s[id].wf++; } }
    return s;
  }
  function updateWeights() {
    const J = V2(); if (!SET.adaptive || J.length < SET.minTrades) { for (const [id] of CF()) delete WEIGHTS[id]; return; }
    const s = itemStats(), wr = J.filter(j => j.win).length / J.length;
    for (const [id] of CF()) {
      const x = s[id]; if (x.np < 3) { WEIGHTS[id] = 1; continue; }
      const edge = x.nf >= 3 ? x.wp / x.np - x.wf / x.nf : x.wp / x.np - wr;
      WEIGHTS[id] = Math.round(Math.min(2.5, Math.max(0.4, 1 + 2 * edge)) * 100) / 100;
    }
  }
  function autoTune() { // raise the bar when recent results are poor, relax it slowly when they are good
    const J = V2(); if (!SET.autoTune || J.length < SET.minTrades || J.length % 5) return;
    const key = SET.mode === 'scalp' ? 'sConf' : 'threshold', lo = SET.mode === 'scalp' ? 30 : 65;
    const last = J.slice(0, 10), e10 = last.reduce((s, j) => s + j.R, 0) / last.length, old = SET[key];
    if (e10 < -0.1 && SET[key] < 90) SET[key] = Math.min(90, SET[key] + 5);
    else if (J.length >= 20 && J.slice(0, 20).reduce((s, j) => s + j.R, 0) / 20 > 0.2 && SET[key] > lo) SET[key] = Math.max(lo, SET[key] - 5);
    if (SET[key] !== old) { TUNE.unshift({ t: Date.now(), from: old, to: SET[key], why: `${SET.mode}: last 10 trades averaged ${sg(e10, 2)}R` }); TUNE = TUNE.slice(0, 20); buildSettings(); notify('Checklist auto-tuned', `${SET.mode} confirmation threshold ${old}% → ${SET[key]}% (${TUNE[0].why}).`); }
  }

  // ---------------------------------------------------------------- main loop (every 2 s)
  async function evaluate() {
    const now = Date.now(), stop = brake();
    for (const c of CUR) {
      if (STATUS.ws && now - K[c].ts > 30000) loadCandles(c);
      const x = context(c); if (!x) { EV[c] = null; continue; }
      const bull = evalSide(c, x, 1), bear = evalSide(c, x, -1); EV[c] = { ctx: x, bull, bear };
      if (SET.mode === 'scalp') {
        if (STATUS.ws && Math.floor(now / 60000) * 60000 + 2500 < now && (K[c].m1ts || 0) < Math.floor(now / 60000) * 60000 + 2000) loadM1(c);
        const se = SEV[c] = scalpEval(c, x); if (!se) continue;
        const cap = scalpsToday(c) >= SET.sMaxDay;
        for (const [dir, r] of [[1, se.bull], [-1, se.bear]]) {
          const fresh = now - (se.bar.t + 60000) < 45000 && LASTBAR[c] !== se.bar.t;
          const ok = r.gatesOk && r.have >= SET.sMinConf && r.score >= SET.sConf && r.con && se.A;
          const busy = stop || cap || ACTIVE.some(t => t.c === c) || SIGNALS.some(s => s.c === c) || now - LAST[c] < SET.sCool * 60000;
          if (ok && fresh && !busy) {
            LASTBAR[c] = se.bar.t;
            const sig = { style: 'scalp', c, dir, t: now, score: r.score, conf: r.conf, con: r.con, plan: scalpPlan(x, dir, r.con, se.A) };
            SIGNALS.push(sig); LAST[c] = now;
            notify(`SCALP: BUY ${dir > 0 ? 'CALL' : 'PUT'} ${c}`, `${r.con.inst} · entry ≈ $${nf(sig.plan.P0, 2)} · stop ${c} ${nf(sig.plan.slS, 1)} · target ${nf(sig.plan.tpS, 1)}`, 'good');
            if (SET.autoPaper) openTrade(sig, 'paper');
          }
        }
        continue;
      }
      for (const [dir, r, o] of [[1, bull, bear], [-1, bear, bull]]) {
        const ok = r.gatesOk && r.have >= SET.minConf && r.score >= SET.threshold && o.score <= SET.oppMax && r.con && x.atr;
        if (!ok) { delete PEND[c][dir]; continue; }
        PEND[c][dir] = PEND[c][dir] || now;
        const busy = stop || ACTIVE.some(t => t.c === c) || SIGNALS.some(s => s.c === c) || now - LAST[c] < SET.cooldown * 60000;
        if (!busy && now - PEND[c][dir] >= SET.hold * 1000) {
          const sig = { c, dir, t: now, score: r.score, conf: r.conf, con: r.con, plan: plan(x, dir, r.con) };
          SIGNALS.push(sig); LAST[c] = now;
          notify(`Signal: BUY ${dir > 0 ? 'CALL' : 'PUT'} ${c}`, `${r.con.inst} · score ${nf(r.score, 0)}% · entry ≈ $${nf(sig.plan.P0, 2)}`, 'good');
          if (SET.autoPaper) openTrade(sig, 'paper');
        }
      }
    }
    SIGNALS = SIGNALS.filter(s => { if (s.style === 'scalp') return now - s.t < 60000 && SET.mode === 'scalp'; const r = EV[s.c]?.[s.dir > 0 ? 'bull' : 'bear']; return SET.mode === 'swing' && now - s.t < 180000 && r?.gatesOk && r.score >= SET.threshold - 10; });
    for (const t of ACTIVE.slice()) manage(t);
    window.ENGINE_WANT = Object.fromEntries(CUR.map(c => [c, { exps: [EV[c]?.ctx?.exp, SET.mode === 'scalp' ? scalpExpiry(c) : null].filter(Boolean) }]));
    window.ENGINE_WANT.insts = ACTIVE.map(t => t.inst);
  }
  window.ENGINE_WANT = { insts: ACTIVE.map(t => t.inst) };
  setInterval(() => evaluate().catch(e => console.warn('engine', e)), 2000);

  // ---------------------------------------------------------------- UI
  const dirTxt = d => d > 0 ? 'BUY CALL' : 'BUY PUT', dirCls = d => d > 0 ? 'pos' : 'neg';
  const mark = it => it.p === null ? '<span class="mut">–</span>' : it.p ? '<span class="pos">✓</span>' : '<span class="neg">✗</span>';
  function renderSignal() {
    const c = sel.cur, e = EV[c], el = $('trSignal'), act = ACTIVE.filter(t => t.c === c), sig = SIGNALS.filter(s => s.c === c);
    if (!e) { el.innerHTML = `<div class="trcard"><span class="trbig mut">Warming up…</span><div class="note">Loading 1-min, 5-min and 1-hour candles and order flow.</div></div>`; return; }
    let h = '';
    for (const t of act) {
      const pnl = t.cur != null ? (t.cur - t.entry) * t.qty : null, pct = t.cur != null ? (t.cur / t.entry - 1) * 100 : null;
      h += `<div class="trcard ${t.exitAlert ? 'alert' : ''}"><div class="trrow"><span class="trbig ${dirCls(t.dir)}">${dirTxt(t.dir)}</span><span class="pill">${t.mode === 'paper' ? 'PAPER' : 'LIVE'}</span><b>${esc(t.inst)}</b></div>
        <div class="trrow num"><span>Entry $${nf(t.entry, 2)}</span><span>Mark $${nf(t.mark, 2)} · bid $${nf(t.cur, 2)}</span><span class="${cls(pnl)}">P&amp;L ${sg(pnl, 2)} USD (${sg(pct, 1)}%)</span><span>Qty ${nf(t.qty, 2)}</span></div>
        <div class="ladder">${ladder(t)}</div>
        <ul class="adv">${(t.advice || []).map((a, i) => `<li class="${i === 0 && t.exitAlert ? 'neg' : ''}">${esc(a)}</li>`).join('')}</ul>
        <div class="trrow">${t.exitAlert ? `<button class="btn primary" data-act="exited" data-id="${t.id}">I exited at $${nf(t.cur, 2)}</button>` : ''}<button class="btn" data-act="close" data-id="${t.id}">Close now at $${nf(t.cur, 2)}</button></div></div>`;
    }
    for (const s of sig.filter(s => s.style === 'scalp')) {
      const p = s.plan, left = Math.max(0, 60 - (Date.now() - s.t) / 1000);
      h += `<div class="trcard"><div class="trrow"><span class="trbig ${dirCls(s.dir)}">SCALP · ${dirTxt(s.dir)}</span><span class="pill">order flow ${nf(s.score, 0)}%</span><span class="mut">valid ${nf(left, 0)} s</span></div>
        <table class="plan"><tr><td>Contract</td><td><b>${esc(s.con.inst)}</b> · Δ ${nf(s.con.delta, 2)} · spread ${nf(s.con.spread, 1)}% · round trip costs ${c} $${nf(s.con.costUnd, 1)} of movement</td></tr>
        <tr><td>Entry</td><td>buy now at about <b>$${nf(p.P0, 2)}</b> with ${c} near ${nf(p.S0, 1)}. Scalps go stale fast: skip it if price has already run past ${nf(p.S0 + s.dir * p.atr, 1)}.</td></tr>
        <tr><td>Stop</td><td class="neg">${c} ${nf(p.slS, 1)} (${SET.sSl}× 1-min ATR) ≈ option $${nf(p.sl, 2)}</td></tr>
        <tr><td>Target</td><td class="pos">${c} ${nf(p.tpS, 1)} (${SET.sTp}× ATR) ≈ option $${nf(p.t2, 2)}${SET.sHalf ? ` · book 50% at ${nf(p.tp1S, 1)}` : ''}</td></tr>
        <tr><td>Time</td><td>exit after ${SET.sHold} min whatever happens · 1-min ATR $${nf(p.atr, 1)}</td></tr></table>
        <div class="trrow"><button class="btn primary" data-act="take" data-mode="live" data-t="${s.t}">I bought it (track live)</button><button class="btn" data-act="take" data-mode="paper" data-t="${s.t}">Paper trade</button><button class="btn" data-act="skip" data-t="${s.t}">Skip</button></div>
        <div class="note">Exits watch the ${c} price itself, which is faster and cleaner than the option's mark for a scalp. On CoinDCX, buy the same strike and expiry.</div></div>`;
    }
    for (const s of sig.filter(s => s.style !== 'scalp')) {
      const p = s.plan;
      h += `<div class="trcard"><div class="trrow"><span class="trbig ${dirCls(s.dir)}">SIGNAL · ${dirTxt(s.dir)}</span><span class="pill">score ${nf(s.score, 0)}%</span><span class="mut">${tm(s.t)}</span></div>
        <table class="plan"><tr><td>Contract</td><td><b>${esc(s.con.inst)}</b> · Δ ${nf(s.con.delta, 2)} · IV ${nf(s.con.iv, 1)} · spread ${nf(s.con.spread, 1)}%</td></tr>
        <tr><td>Entry</td><td>buy at about <b>$${nf(p.P0, 2)}</b> (${nf(s.con.ask, 4)} ${c}) with spot near ${nf(p.S0, 1)}. Use a limit order; skip it if the spread is wider than ${SET.maxSpread}% on your exchange.</td></tr>
        <tr><td>Stop loss</td><td class="neg">$${nf(p.sl, 2)} (${sg((p.sl / p.P0 - 1) * 100, 0)}%) · spot ${nf(p.slS, 1)}</td></tr>
        <tr><td>Target 1</td><td class="pos">$${nf(p.t1, 2)} (${sg((p.t1 / p.P0 - 1) * 100, 0)}%) · spot ${nf(p.t1S, 1)} → book 50%, stop to entry</td></tr>
        <tr><td>Target 2</td><td class="pos">$${nf(p.t2, 2)} (${sg((p.t2 / p.P0 - 1) * 100, 0)}%) · spot ${nf(p.t2S, 1)} · trail ${SET.trailPct}% below peak after T1</td></tr>
        <tr><td>Plan</td><td>reward : risk ${nf(p.rr, 2)} : 1 · ATR(5m) ${nf(p.atr, 1)} · time stop ${nf(SET.timeStop / 60, 1)} h · expect to hold for hours, not minutes</td></tr></table>
        <div class="trrow"><button class="btn primary" data-act="take" data-mode="live" data-t="${s.t}">I bought it (track live)</button><button class="btn" data-act="take" data-mode="paper" data-t="${s.t}">Paper trade</button><button class="btn" data-act="skip" data-t="${s.t}">Skip</button></div>
        <div class="note">Prices are Deribit's. Stops and targets trigger on the option's mark price, so the spread alone never stops you out. On CoinDCX, buy the same strike and expiry, and follow the exit alerts here.</div></div>`;
    }
    if (!h && SET.mode === 'scalp') {
      const se = SEV[c], stop = brake();
      if (!se) { el.innerHTML = `<div class="trcard"><span class="trbig mut">SCALP · warming up…</span><div class="note">Loading 1-minute candles.</div></div>`; return; }
      const best = se.bull.failed.length <= se.bear.failed.length ? [1, se.bull] : [-1, se.bear], r = best[1];
      const why = stop || (scalpsToday(c) >= SET.sMaxDay ? `Daily scalp limit reached (${SET.sMaxDay}).` : !r.gates.coin.p ? `${c} scalping is off. The backtest lost money on ${c}; turn it on in settings to try anyway.`
        : !r.gates.regime.p ? `Market too slow for scalping: ${r.gates.regime.v}. Scalps only pay when the 1-min move is bigger than the spread.`
        : !r.gates.burst.p ? `Waiting for a momentum burst. Last candle: ${r.gates.burst.v}.` : r.failed.length ? `Gate failing: ${r.failed[0]}.` : r.score < SET.sConf ? `Order flow ${nf(r.score, 0)}% (need ${SET.sConf}%).` : 'Waiting for the next candle close.');
      el.innerHTML = `<div class="trcard"><div class="trrow"><span class="trbig mut">SCALP · NO TRADE</span></div><div class="${stop ? 'neg' : ''}" style="margin:4px 0 8px">${esc(why)}</div>
        <div class="meters">${meter('Call', se.bull, SGATES, SET.sConf)}${meter('Put', se.bear, SGATES, SET.sConf)}</div>
        <div class="note">Checks every completed 1-minute candle · 1-min ATR $${nf(se.A, 2)} · expiry ${esc(se.exp || '—')} · scalps today ${scalpsToday(c)}/${SET.sMaxDay}. Most minutes have no scalp; that is expected.</div></div>`;
      return;
    }
    if (!h) {
      const stop = brake(), b = e.bull, r = e.bear, best = b.score >= r.score ? [1, b, r] : [-1, r, b], left = SET.cooldown * 60000 - (Date.now() - LAST[c]);
      const why = stop ? stop : !best[1].gatesOk ? `${best[1].failed.length} gate${best[1].failed.length > 1 ? 's' : ''} failing for ${best[0] > 0 ? 'calls' : 'puts'}: ${best[1].failed.slice(0, 2).join('; ')}${best[1].failed.length > 2 ? '…' : ''}`
        : best[1].have < SET.minConf ? `only ${best[1].have} confirmations have data yet (need ${SET.minConf})` : best[1].score < SET.threshold ? `confirmations ${nf(best[1].score, 0)}% (need ${SET.threshold}%)`
        : best[2].score > SET.oppMax ? `opposite side too strong (${nf(best[2].score, 0)}%)` : PEND[c][best[0]] ? 'setup must hold a few more seconds' : left > 0 ? `cooldown ${nf(left / 60000, 0)} min` : 'waiting';
      h = `<div class="trcard"><div class="trrow"><span class="trbig mut">NO TRADE</span></div><div class="${stop ? 'neg' : ''}" style="margin:4px 0 8px">${esc(why)}</div>
        <div class="meters">${meter('Call', b, GATES, SET.threshold)}${meter('Put', r, GATES, SET.threshold)}</div>
        <div class="note">Engine expiry ${esc(e.ctx.exp || '—')} · spot ${nf(e.ctx.spot, 1)} · ATR(5m) ${nf(e.ctx.atr, 1)} · realized/implied ${nf(e.ctx.rvIv, 2)}. No trade is the most common correct answer for an option buyer.</div></div>`;
    }
    el.innerHTML = h;
  }
  const meter = (l, s, G, th) => { const g = G.length - s.failed.length; return `<div class="meter"><span>${l}</span><div class="bar"><i style="width:${Math.min(100, s.score).toFixed(0)}%;background:${s.gatesOk && s.score >= th ? 'var(--buy)' : 'var(--text-muted)'}"></i><b style="left:${th}%"></b></div><span class="num">${nf(s.score, 0)}%</span><span class="mut sm">gates ${g}/${G.length}</span></div>`; };
  function ladder(t) {
    const pts = t.style === 'scalp' ? [['Stop', t.sl, 'neg'], ['Entry', t.entry, ''], ...(SET.sHalf ? [['Partial', t.t1, 'pos']] : []), ['Target', t.t2, 'pos']] : [['SL', t.sl, 'neg'], ['Entry', t.entry, ''], ['T1', t.t1, 'pos'], ['T2', t.t2, 'pos']], lo = Math.min(t.sl, t.mark ?? t.sl) * 0.97, hi = Math.max(t.t2, t.mark ?? t.t2) * 1.02;
    const x = v => ((v - lo) / (hi - lo) * 100).toFixed(1);
    return `<div class="lad">${pts.map(([l, v, c]) => `<span class="tick ${c}" style="left:${x(v)}%"><i></i>${l}<br>$${nf(v, 2)}</span>`).join('')}${t.mark != null ? `<span class="now" style="left:${x(t.mark)}%" title="mark now"></span>` : ''}</div>`;
  }
  function renderChecklist() {
    const e = SET.mode === 'scalp' ? SEV[sel.cur] : EV[sel.cur]; if (!e) { $('trCheck').innerHTML = ''; return; }
    const row = (id, l, a, b, w) => `<tr><td>${l}<div class="mut sm">${esc(a[id].v)}${b[id].v !== a[id].v ? ' · ' + esc(b[id].v) : ''}</div></td><td>${mark(a[id])}</td><td>${mark(b[id])}</td><td class="num">${w}</td></tr>`;
    if (SET.mode === 'scalp') {
      $('trCheck').innerHTML = `<table class="chk"><thead><tr><th>Scalp gates: all must pass</th><th>Call</th><th>Put</th><th></th></tr></thead><tbody>${SGATES.map(([id, l]) => row(id, l, e.bull.gates, e.bear.gates, '')).join('')}</tbody>
        <thead><tr><th>Order-flow confirmations</th><th>Call</th><th>Put</th><th>Weight</th></tr></thead><tbody>${SCONF.map(([id, l]) => row(id, l, e.bull.conf, e.bear.conf, nf(W(id), 2))).join('')}
        <tr class="tot"><td>Score (need ${SET.sConf}%, ≥ ${SET.sMinConf} with data)</td><td class="num">${nf(e.bull.score, 0)}%</td><td class="num">${nf(e.bear.score, 0)}%</td><td></td></tr></tbody></table>`;
      return;
    }
    $('trCheck').innerHTML = `<table class="chk"><thead><tr><th>Gates: all must pass</th><th>Call</th><th>Put</th><th></th></tr></thead><tbody>${GATES.map(([id, l]) => row(id, l, e.bull.gates, e.bear.gates, '')).join('')}</tbody>
      <thead><tr><th>Confirmations: weighted score</th><th>Call</th><th>Put</th><th>Weight</th></tr></thead><tbody>${CONF.map(([id, l]) => row(id, l, e.bull.conf, e.bear.conf, nf(W(id), 2))).join('')}
      <tr class="tot"><td>Score (need ${SET.threshold}%, opposite ≤ ${SET.oppMax}%)</td><td class="num">${nf(e.bull.score, 0)}%</td><td class="num">${nf(e.bear.score, 0)}%</td><td></td></tr></tbody></table>`;
  }
  let shownJ = -1;
  function renderReview() {
    if (shownJ === jVer) return; shownJ = jVer;
    const all = JOURNAL, J = V2(), n = J.length, wins = J.filter(j => j.win), loss = J.filter(j => !j.win);
    const avgW = wins.length ? wins.reduce((s, j) => s + j.R, 0) / wins.length : 0, avgL = loss.length ? loss.reduce((s, j) => s + j.R, 0) / loss.length : 0;
    const exp = n ? J.reduce((s, j) => s + j.R, 0) / n : null, pnl = J.reduce((s, j) => s + j.pnl, 0), live = J.filter(j => j.mode === 'live');
    $('rvTiles').innerHTML = tile(`${SET.mode === 'scalp' ? 'Scalp' : 'Swing'} trades (v2)`, nf(n), `${live.length} live · ${n - live.length} paper · ${all.length - n} other`) + tile('Win rate', n ? nf(wins.length / n * 100, 0) + '%' : '—', `${wins.length} W / ${loss.length} L`) +
      tile('Expectancy', exp == null ? '—' : sg(exp, 2) + 'R', 'average result per trade', cls(exp)) + tile('Avg win / loss', `${sg(avgW, 2)}R / ${sg(avgL, 2)}R`, 'in units of initial risk') +
      tile('Total P&L', sg(pnl, 2) + ' USD', 'Deribit prices × qty', cls(pnl)) + tile('Learning', SET.adaptive ? (n >= SET.minTrades ? 'ACTIVE' : `after ${SET.minTrades - n} more`) : 'off', `threshold now ${SET.mode === 'scalp' ? SET.sConf : SET.threshold}%`);
    $('rvAutopsy').innerHTML = autopsy(all);
    const s = itemStats();
    $('rvItems').innerHTML = `<thead><tr><th>Confirmation (${SET.mode})</th><th>Win % when passed</th><th>Win % when failed</th><th>Weight</th></tr></thead><tbody>${CF().map(([id, l]) => {
      const x = s[id]; return `<tr><td>${l}</td><td class="num">${x.np ? nf(x.wp / x.np * 100, 0) + '% (' + x.np + ')' : '—'}</td><td class="num">${x.nf ? nf(x.wf / x.nf * 100, 0) + '% (' + x.nf + ')' : '—'}</td><td class="num ${W(id) > 1 ? 'pos' : W(id) < 1 ? 'neg' : ''}">${nf(W(id), 2)}</td></tr>`; }).join('')}</tbody>`;
    const rs = {}; for (const j of all) { const k = (j.v === VER ? '' : 'v1 · ') + j.reason; rs[k] = rs[k] || [0, 0]; rs[k][0]++; rs[k][1] += j.R; }
    $('rvBuckets').innerHTML = `<table><thead><tr><th>Exit reason</th><th>Trades</th><th>Avg R</th></tr></thead><tbody>${Object.entries(rs).map(([k, [m, r]]) => `<tr><td>${esc(k)}</td><td>${m}</td><td class="${cls(r)}">${sg(r / m, 2)}</td></tr>`).join('') || '<tr><td colspan="3" class="mut">No trades yet</td></tr>'}</tbody></table>
      ${TUNE.length ? `<table style="margin-top:10px"><thead><tr><th>Auto-tune log</th><th>Threshold</th></tr></thead><tbody>${TUNE.slice(0, 6).map(u => `<tr><td>${new Date(u.t).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${esc(u.why)}</td><td>${u.from}% → ${u.to}%</td></tr>`).join('')}</tbody></table>` : ''}`;
    $('rvLog').innerHTML = `<thead><tr><th>Closed</th><th>Style</th><th>Mode</th><th>Side</th><th>Contract</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>R</th><th>Best / worst</th><th>Held</th><th>Exit reason</th><th>Notes</th><th></th></tr></thead><tbody>${all.slice(0, 100).map(j =>
      `<tr><td>${new Date(j.exitT).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${j.v === VER ? (j.style || 'swing') : 'v1'}</td><td>${j.mode}</td><td class="${dirCls(j.dir)}">${j.dir > 0 ? 'CALL' : 'PUT'}</td><td>${esc(j.inst)}</td><td>$${nf(j.entry, 2)}</td><td>$${nf(j.exitPx, 2)}</td>
      <td class="${cls(j.pnl)}">${sg(j.pnl, 2)}</td><td class="${cls(j.R)}">${sg(j.R, 2)}</td><td>${j.mfe != null ? `${sg(j.mfe, 2)} / ${sg(j.mae, 2)}R` : '—'}</td><td>${nf(j.mins ?? (j.exitT - j.entryT) / 60000, 0)} min</td><td>${esc(j.reason)}</td>
      <td><input class="noteIn" data-id="${j.id}" value="${esc(j.notes || '')}" placeholder="what happened?"></td><td><button class="btn sm" data-act="del" data-id="${j.id}">✕</button></td></tr>`).join('') || '<tr><td colspan="14" class="mut">No closed trades yet. Paper trades fill this automatically.</td></tr>'}</tbody>`;
  }
  function autopsy(all) { // plain-language diagnosis of losing trades
    const L = all.filter(j => !j.win); if (!L.length) return '<div class="mut">No losing trades to analyse yet.</div>';
    const out = [], pct = (a, b) => nf(a / b * 100, 0) + '%';
    const quick = L.filter(j => j.v !== VER && /Stop|Opposite|invalid/.test(j.reason) && (j.exitT - j.entryT) / 60000 < 2).length;
    if (quick) out.push(`<b>${quick} of ${L.length}</b> losses closed within 2 minutes of entry: in v1 the stop sat inside the bid–ask spread and the setup score flickered. Both are fixed in v2.`);
    const time = L.filter(j => j.reason === 'Time stop').length; if (time) out.push(`<b>${pct(time, L.length)}</b> of losses were time stops: the move never came. v2 holds up to ${nf(SET.timeStop / 60, 1)} h and only trades when realized vol ≥ ${SET.rvIv}× implied.`);
    const wm = L.filter(j => j.mfe != null), right = wm.filter(j => j.mfe >= 0.5).length, never = wm.filter(j => j.mfe < 0.15).length;
    if (wm.length) {
      if (right) out.push(`<b>${right} of ${wm.length}</b> losses were up at least +0.5R first: right direction, profit given back. If this keeps happening, lower Target 1 a little.`);
      if (never) out.push(`<b>${never} of ${wm.length}</b> losses never went in your favour: wrong direction or late entry. If this dominates, raise the confirmation threshold.`);
    }
    const v1 = L.filter(j => j.v !== VER).length; if (v1) out.push(`<b>${v1}</b> losses came from the v1 engine (loose 10% spread limit, 45-min time stop, no trend or volatility gates). They don't count toward v2 learning.`);
    const wide = L.filter(j => j.ctx?.spread > 3).length; if (wide) out.push(`<b>${wide}</b> losses had spreads above 3%. Costs that high wipe out the edge.`);
    const sameDir = L.slice(0, 5).every(j => j.dir === L[0].dir) && L.length >= 3; if (sameDir) out.push(`Your last losses were all ${L[0].dir > 0 ? 'calls' : 'puts'}: check the 1-hour chart for a range or a reversal.`);
    return `<ul class="adv">${out.map(x => `<li>${x}</li>`).join('')}</ul>`;
  }
  function buildSettings() {
    const keys = Object.entries(LBL).filter(([k]) => COMMON_KEYS.has(k) || (SET.mode === 'scalp') === SCALP_KEYS.has(k));
    $('trSettings').innerHTML = `<div class="ck" style="grid-column:1/-1;color:var(--text-secondary)">Showing ${SET.mode} settings. Switch mode at the top of the engine.</div>` + keys.map(([k, [l, mn, mx, st]]) => `<label>${l}<input type="number" id="set_${k}" min="${mn}" max="${mx}" step="${st}" value="${SET[k]}"></label>`).join('') +
      `${SET.mode === 'scalp' ? `<label class="ck">Scalp these coins: ${CUR.map(c => `<label><input type="checkbox" class="sCoin" value="${c}" ${SET.sCoins.includes(c) ? 'checked' : ''}> ${c}</label>`).join(' ')}</label>
       <label class="ck"><input type="checkbox" id="set_sHalf" ${SET.sHalf ? 'checked' : ''}> Book 50% at the partial target (more wins, but lower profit per trade in the backtest)</label>` : ''}<label class="ck"><input type="checkbox" id="set_autoPaper" ${SET.autoPaper ? 'checked' : ''}> Auto paper-trade every signal (learns with no money at risk)</label>
       <label class="ck"><input type="checkbox" id="set_adaptive" ${SET.adaptive ? 'checked' : ''}> Re-weight confirmations from results</label>
       <label class="ck"><input type="checkbox" id="set_autoTune" ${SET.autoTune ? 'checked' : ''}> Auto-tune the threshold (raise after poor runs, relax after good ones)</label>
       <div class="trrow"><button class="btn" data-act="defaults">Restore v2 defaults</button></div>`;
  }
  $('trSettings')?.addEventListener('change', e => {
    if (e.target.classList.contains('sCoin')) { SET.sCoins = [...document.querySelectorAll('.sCoin:checked')].map(x => x.value); save(); return; }
    const id = e.target.id?.replace('set_', ''); if (!(id in DEF) || id === 'v') return;
    SET[id] = e.target.type === 'checkbox' ? e.target.checked : Math.min(+e.target.max, Math.max(+e.target.min, +e.target.value || DEF[id]));
    if (id === 'adaptive' || id === 'minTrades') updateWeights(); save(); jVer++;
  });
  document.addEventListener('change', e => { if (e.target.classList?.contains('noteIn')) { const j = JOURNAL.find(x => x.id === e.target.dataset.id); if (j) { j.notes = e.target.value; save(); } } });
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b) return; const a = b.dataset.act;
    if (a === 'take' || a === 'skip') { const s = SIGNALS.find(x => String(x.t) === b.dataset.t && x.c === sel.cur); if (!s) return; if (a === 'skip') SIGNALS = SIGNALS.filter(x => x !== s); else openTrade(s, b.dataset.mode); }
    if (a === 'close' || a === 'exited') { const t = ACTIVE.find(x => x.id === b.dataset.id); if (t && t.cur != null) closeTrade(t, t.cur, a === 'exited' ? (t.exitAlert || 'Manual exit') : 'Manual exit'); }
    if (a === 'del') { JOURNAL = JOURNAL.filter(j => j.id !== b.dataset.id); updateWeights(); save(); jVer++; }
    if (a === 'defaults') { SET = { ...DEF, qty: SET.qty, mode: SET.mode }; buildSettings(); updateWeights(); save(); jVer++; }
    if (a === 'mode') { SET.mode = b.dataset.v; SIGNALS = []; modeButtons(); buildSettings(); updateWeights(); save(); jVer++; }
    if (a === 'alerts') {
      try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); await audio.resume(); } catch { }
      try { if (window.Notification && Notification.permission === 'default') await Notification.requestPermission(); } catch { }
      alertsOn = true; b.textContent = '🔔 Alerts on'; beep();
    }
    if (a === 'wake') { try { wake = await navigator.wakeLock.request('screen'); b.textContent = 'Screen stays on'; } catch { b.textContent = 'Not supported'; } }
    if (a === 'export') { $('ioBox').value = JSON.stringify({ settings: SET, journal: JOURNAL, weights: WEIGHTS, tune: TUNE }); $('ioBox').select(); try { await navigator.clipboard.writeText($('ioBox').value); notify('Copied', 'Journal copied. Paste it into Import on another device, or send it for review.'); } catch { } }
    if (a === 'import') { try { const d = JSON.parse($('ioBox').value); if (Array.isArray(d.journal)) JOURNAL = d.journal; if (d.settings?.v === VER) SET = { ...DEF, ...d.settings }; if (Array.isArray(d.tune)) TUNE = d.tune; updateWeights(); buildSettings(); save(); jVer++; notify('Imported', `${JOURNAL.length} trades loaded.`); } catch { notify('Import failed', 'That text is not a valid export.', 'exit'); } }
    if (a === 'reset') { if (b.dataset.sure) { JOURNAL = []; WEIGHTS = {}; TUNE = []; save(); jVer++; b.textContent = 'Reset journal'; delete b.dataset.sure; } else { b.dataset.sure = 1; b.textContent = 'Tap again to erase all trades'; } }
    renderSignal();
  });
  document.addEventListener('visibilitychange', async () => { if (wake && document.visibilityState === 'visible') try { wake = await navigator.wakeLock.request('screen'); } catch { } });
  function modeButtons() { document.querySelectorAll('[data-act="mode"]').forEach(x => x.classList.toggle('on', x.dataset.v === SET.mode)); const m = $('modeNote'); if (m) m.textContent = SET.mode === 'scalp' ? 'scalp: 1-min momentum bursts, exits on the coin price, max ' + SET.sHold + ' min' : 'swing: trend + volatility gates, holds for hours'; }
  modeButtons(); buildSettings(); updateWeights(); save();
  window.afterTick = () => { try { renderSignal(); renderChecklist(); renderReview(); } catch (e) { console.error(e); } };
})();
