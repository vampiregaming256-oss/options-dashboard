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
    lossStreak: 2, pauseMin: 120, maxDailyLosses: 3, autoPaper: true, adaptive: true, autoTune: true, minTrades: 10, qty: 1 };
  const LBL = {
    threshold: ['Confirmation score needed (%)', 50, 95, 1], minConf: ['Min confirmations with data', 4, 10, 1], oppMax: ['Opposite side must be below (%)', 10, 70, 5],
    minDte: ['Min days to expiry', 0.5, 30, 0.5], maxDte: ['Max days to expiry', 1, 60, 1], delta: ['Target delta', 0.25, 0.7, 0.05],
    maxSpread: ['Max bid–ask spread %', 1, 15, 0.5], maxTheta: ['Max theta, % of premium per day', 3, 60, 1], rvIv: ['Min realized ÷ implied vol', 0.5, 1.5, 0.05],
    slAtr: ['Stop: underlying against by × ATR(5m)', 0.5, 5, 0.1], maxLossPct: ['Max premium loss %', 10, 80, 1],
    t1Atr: ['Target 1: underlying move × ATR(5m)', 0.5, 6, 0.1], t2Atr: ['Target 2: underlying move × ATR(5m)', 1, 12, 0.1],
    trailPct: ['Trailing stop after T1, % below peak', 5, 50, 1], timeStop: ['Time stop, minutes without T1', 30, 720, 15],
    cooldown: ['Cooldown after a trade, minutes', 0, 240, 5], hold: ['Setup must hold, seconds', 0, 300, 5],
    lossStreak: ['Pause after this many losses in a row', 1, 10, 1], pauseMin: ['Pause length, minutes', 15, 1440, 15], maxDailyLosses: ['Stop for the day after losses', 1, 20, 1],
    minTrades: ['Trades before auto-learning starts', 5, 50, 1], qty: ['Default quantity (coins)', 0.1, 100, 0.1] };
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
  const V2 = () => JOURNAL.filter(j => j.v === VER);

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
      ctx: { spread: sig.con.spread, rvIv: x?.rvIv, dvol: x?.dvol, theta: Math.abs(sig.con.theta) / p.P0 * 100 }, notes: '' };
    ACTIVE.push(t); SIGNALS = SIGNALS.filter(s => s !== sig); save(); jVer++;
    notify(`${mode === 'paper' ? 'Paper' : 'Live'} trade opened`, `${t.inst} at $${nf(t.entry, 2)} · SL $${nf(t.sl, 2)} · T1 $${nf(t.t1, 2)} · T2 $${nf(t.t2, 2)}`);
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
    const s = {}; for (const [id] of CONF) s[id] = { np: 0, wp: 0, nf: 0, wf: 0 };
    for (const j of V2()) for (const [id] of CONF) { const v = j.items?.[id]; if (v === true) { s[id].np++; if (j.win) s[id].wp++; } else if (v === false) { s[id].nf++; if (j.win) s[id].wf++; } }
    return s;
  }
  function updateWeights() {
    const J = V2(); if (!SET.adaptive || J.length < SET.minTrades) { WEIGHTS = {}; return; }
    const s = itemStats(), wr = J.filter(j => j.win).length / J.length;
    for (const [id] of CONF) {
      const x = s[id]; if (x.np < 3) { WEIGHTS[id] = 1; continue; }
      const edge = x.nf >= 3 ? x.wp / x.np - x.wf / x.nf : x.wp / x.np - wr;
      WEIGHTS[id] = Math.round(Math.min(2.5, Math.max(0.4, 1 + 2 * edge)) * 100) / 100;
    }
  }
  function autoTune() { // raise the bar when recent results are poor, relax it slowly when they are good
    const J = V2(); if (!SET.autoTune || J.length < SET.minTrades || J.length % 5) return;
    const last = J.slice(0, 10), e10 = last.reduce((s, j) => s + j.R, 0) / last.length, old = SET.threshold;
    if (e10 < -0.1 && SET.threshold < 90) SET.threshold = Math.min(90, SET.threshold + 5);
    else if (J.length >= 20 && J.slice(0, 20).reduce((s, j) => s + j.R, 0) / 20 > 0.2 && SET.threshold > 65) SET.threshold = Math.max(65, SET.threshold - 5);
    if (SET.threshold !== old) { TUNE.unshift({ t: Date.now(), from: old, to: SET.threshold, why: `last 10 trades averaged ${sg(e10, 2)}R` }); TUNE = TUNE.slice(0, 20); buildSettings(); notify('Checklist auto-tuned', `Confirmation threshold ${old}% → ${SET.threshold}% (${TUNE[0].why}).`); }
  }

  // ---------------------------------------------------------------- main loop (every 2 s)
  async function evaluate() {
    const now = Date.now(), stop = brake();
    for (const c of CUR) {
      if (STATUS.ws && now - K[c].ts > 30000) loadCandles(c);
      const x = context(c); if (!x) { EV[c] = null; continue; }
      const bull = evalSide(c, x, 1), bear = evalSide(c, x, -1); EV[c] = { ctx: x, bull, bear };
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
    SIGNALS = SIGNALS.filter(s => { const r = EV[s.c]?.[s.dir > 0 ? 'bull' : 'bear']; return now - s.t < 180000 && r?.gatesOk && r.score >= SET.threshold - 10; });
    for (const t of ACTIVE.slice()) manage(t);
    window.ENGINE_WANT = Object.fromEntries(CUR.map(c => [c, { exps: [EV[c]?.ctx?.exp].filter(Boolean) }]));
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
    for (const s of sig) {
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
    if (!h) {
      const stop = brake(), b = e.bull, r = e.bear, best = b.score >= r.score ? [1, b, r] : [-1, r, b], left = SET.cooldown * 60000 - (Date.now() - LAST[c]);
      const why = stop ? stop : !best[1].gatesOk ? `${best[1].failed.length} gate${best[1].failed.length > 1 ? 's' : ''} failing for ${best[0] > 0 ? 'calls' : 'puts'}: ${best[1].failed.slice(0, 2).join('; ')}${best[1].failed.length > 2 ? '…' : ''}`
        : best[1].have < SET.minConf ? `only ${best[1].have} confirmations have data yet (need ${SET.minConf})` : best[1].score < SET.threshold ? `confirmations ${nf(best[1].score, 0)}% (need ${SET.threshold}%)`
        : best[2].score > SET.oppMax ? `opposite side too strong (${nf(best[2].score, 0)}%)` : PEND[c][best[0]] ? 'setup must hold a few more seconds' : left > 0 ? `cooldown ${nf(left / 60000, 0)} min` : 'waiting';
      h = `<div class="trcard"><div class="trrow"><span class="trbig mut">NO TRADE</span></div><div class="${stop ? 'neg' : ''}" style="margin:4px 0 8px">${esc(why)}</div>
        <div class="meters">${meter('Call', b)}${meter('Put', r)}</div>
        <div class="note">Engine expiry ${esc(e.ctx.exp || '—')} · spot ${nf(e.ctx.spot, 1)} · ATR(5m) ${nf(e.ctx.atr, 1)} · realized/implied ${nf(e.ctx.rvIv, 2)}. No trade is the most common correct answer for an option buyer.</div></div>`;
    }
    el.innerHTML = h;
  }
  const meter = (l, s) => { const g = GATES.length - s.failed.length; return `<div class="meter"><span>${l}</span><div class="bar"><i style="width:${Math.min(100, s.score).toFixed(0)}%;background:${s.gatesOk && s.score >= SET.threshold ? 'var(--buy)' : 'var(--text-muted)'}"></i><b style="left:${SET.threshold}%"></b></div><span class="num">${nf(s.score, 0)}%</span><span class="mut sm">gates ${g}/${GATES.length}</span></div>`; };
  function ladder(t) {
    const pts = [['SL', t.sl, 'neg'], ['Entry', t.entry, ''], ['T1', t.t1, 'pos'], ['T2', t.t2, 'pos']], lo = Math.min(t.sl, t.mark ?? t.sl) * 0.97, hi = Math.max(t.t2, t.mark ?? t.t2) * 1.02;
    const x = v => ((v - lo) / (hi - lo) * 100).toFixed(1);
    return `<div class="lad">${pts.map(([l, v, c]) => `<span class="tick ${c}" style="left:${x(v)}%"><i></i>${l}<br>$${nf(v, 2)}</span>`).join('')}${t.mark != null ? `<span class="now" style="left:${x(t.mark)}%" title="mark now"></span>` : ''}</div>`;
  }
  function renderChecklist() {
    const e = EV[sel.cur]; if (!e) { $('trCheck').innerHTML = ''; return; }
    const row = (id, l, a, b, w) => `<tr><td>${l}<div class="mut sm">${esc(a[id].v)}${b[id].v !== a[id].v ? ' · ' + esc(b[id].v) : ''}</div></td><td>${mark(a[id])}</td><td>${mark(b[id])}</td><td class="num">${w}</td></tr>`;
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
    $('rvTiles').innerHTML = tile('v2 closed trades', nf(n), `${live.length} live · ${n - live.length} paper · ${all.length - n} older v1`) + tile('Win rate', n ? nf(wins.length / n * 100, 0) + '%' : '—', `${wins.length} W / ${loss.length} L`) +
      tile('Expectancy', exp == null ? '—' : sg(exp, 2) + 'R', 'average result per trade', cls(exp)) + tile('Avg win / loss', `${sg(avgW, 2)}R / ${sg(avgL, 2)}R`, 'in units of initial risk') +
      tile('Total P&L', sg(pnl, 2) + ' USD', 'Deribit prices × qty', cls(pnl)) + tile('Learning', SET.adaptive ? (n >= SET.minTrades ? 'ACTIVE' : `after ${SET.minTrades - n} more`) : 'off', `threshold now ${SET.threshold}%`);
    $('rvAutopsy').innerHTML = autopsy(all);
    const s = itemStats();
    $('rvItems').innerHTML = `<thead><tr><th>Confirmation</th><th>Win % when passed</th><th>Win % when failed</th><th>Weight</th></tr></thead><tbody>${CONF.map(([id, l]) => {
      const x = s[id]; return `<tr><td>${l}</td><td class="num">${x.np ? nf(x.wp / x.np * 100, 0) + '% (' + x.np + ')' : '—'}</td><td class="num">${x.nf ? nf(x.wf / x.nf * 100, 0) + '% (' + x.nf + ')' : '—'}</td><td class="num ${W(id) > 1 ? 'pos' : W(id) < 1 ? 'neg' : ''}">${nf(W(id), 2)}</td></tr>`; }).join('')}</tbody>`;
    const rs = {}; for (const j of all) { const k = (j.v === VER ? '' : 'v1 · ') + j.reason; rs[k] = rs[k] || [0, 0]; rs[k][0]++; rs[k][1] += j.R; }
    $('rvBuckets').innerHTML = `<table><thead><tr><th>Exit reason</th><th>Trades</th><th>Avg R</th></tr></thead><tbody>${Object.entries(rs).map(([k, [m, r]]) => `<tr><td>${esc(k)}</td><td>${m}</td><td class="${cls(r)}">${sg(r / m, 2)}</td></tr>`).join('') || '<tr><td colspan="3" class="mut">No trades yet</td></tr>'}</tbody></table>
      ${TUNE.length ? `<table style="margin-top:10px"><thead><tr><th>Auto-tune log</th><th>Threshold</th></tr></thead><tbody>${TUNE.slice(0, 6).map(u => `<tr><td>${new Date(u.t).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${esc(u.why)}</td><td>${u.from}% → ${u.to}%</td></tr>`).join('')}</tbody></table>` : ''}`;
    $('rvLog').innerHTML = `<thead><tr><th>Closed</th><th>Ver</th><th>Mode</th><th>Side</th><th>Contract</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>R</th><th>Best / worst</th><th>Held</th><th>Exit reason</th><th>Notes</th><th></th></tr></thead><tbody>${all.slice(0, 100).map(j =>
      `<tr><td>${new Date(j.exitT).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>v${j.v || 1}</td><td>${j.mode}</td><td class="${dirCls(j.dir)}">${j.dir > 0 ? 'CALL' : 'PUT'}</td><td>${esc(j.inst)}</td><td>$${nf(j.entry, 2)}</td><td>$${nf(j.exitPx, 2)}</td>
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
    $('trSettings').innerHTML = Object.entries(LBL).map(([k, [l, mn, mx, st]]) => `<label>${l}<input type="number" id="set_${k}" min="${mn}" max="${mx}" step="${st}" value="${SET[k]}"></label>`).join('') +
      `<label class="ck"><input type="checkbox" id="set_autoPaper" ${SET.autoPaper ? 'checked' : ''}> Auto paper-trade every signal (learns with no money at risk)</label>
       <label class="ck"><input type="checkbox" id="set_adaptive" ${SET.adaptive ? 'checked' : ''}> Re-weight confirmations from results</label>
       <label class="ck"><input type="checkbox" id="set_autoTune" ${SET.autoTune ? 'checked' : ''}> Auto-tune the threshold (raise after poor runs, relax after good ones)</label>
       <div class="trrow"><button class="btn" data-act="defaults">Restore v2 defaults</button></div>`;
  }
  $('trSettings')?.addEventListener('change', e => {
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
    if (a === 'defaults') { SET = { ...DEF, qty: SET.qty }; buildSettings(); updateWeights(); save(); jVer++; }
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
  buildSettings(); updateWeights(); save();
  window.afterTick = () => { try { renderSignal(); renderChecklist(); renderReview(); } catch (e) { console.error(e); } };
})();
