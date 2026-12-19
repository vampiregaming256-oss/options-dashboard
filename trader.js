// =====================================================================================
// TRADE ENGINE: option BUYING only. Checklist -> signal -> plan -> live management -> journal -> adaptive weights.
// Rule-based decision support. It cannot guarantee profits; start with paper trades.
// Everything (settings, journal, learned weights) is saved in this browser only.
// =====================================================================================
(() => {
  const DEF = { threshold: 70, minDte: 4, maxDte: 14, delta: 0.45, maxSpread: 10, maxTheta: 15, slAtr: 2, maxLossPct: 35,
    t1Atr: 2.5, t2Atr: 5, trailPct: 15, timeStop: 45, cooldown: 10, hold: 20, autoPaper: true, adaptive: true, minTrades: 10, qty: 1 };
  const LBL = { threshold: ['Signal threshold (score %)', 50, 95, 1], minDte: ['Min days to expiry', 0.2, 30, 0.1], maxDte: ['Max days to expiry', 1, 60, 1],
    delta: ['Target delta (0.3–0.6)', 0.2, 0.7, 0.05], maxSpread: ['Max bid–ask spread %', 2, 30, 1], maxTheta: ['Max theta, % of premium per day', 3, 60, 1],
    slAtr: ['Stop: underlying moves against by × ATR(5m)', 0.5, 4, 0.1], maxLossPct: ['Max premium loss %', 10, 80, 1],
    t1Atr: ['Target 1: underlying move × ATR', 0.5, 5, 0.1], t2Atr: ['Target 2: underlying move × ATR', 1, 10, 0.1],
    trailPct: ['Trailing stop after T1, % below peak premium', 5, 50, 1], timeStop: ['Time stop, minutes without T1', 5, 240, 5],
    cooldown: ['Cooldown after a trade, minutes', 0, 120, 1], hold: ['Setup must hold, seconds', 0, 120, 5], minTrades: ['Trades before auto-weights start', 5, 50, 1], qty: ['Default quantity (coins)', 0.1, 100, 0.1] };
  const ITEMS = [
    ['trend', 'Trend: 5m EMA9 vs EMA21'], ['vwap', 'Price vs session VWAP'], ['rsi', 'Momentum: 5m RSI(14) in zone'],
    ['breakout', '30-min range breakout'], ['cvd', 'CVD with you (last 5 min)'], ['delta', 'Net delta, last 3 one-minute candles'],
    ['book', 'Order book imbalance'], ['flow', 'Aggressive options flow (30 min)'], ['skew', '25Δ skew moving your way (30 min)'],
    ['gex', 'Gamma near spot ≤ 0 (room to move)'], ['funding', 'Funding not crowded'], ['iv', 'IV affordable (must pass)'],
    ['theta', 'Theta decay acceptable'], ['contract', 'Liquid contract, tight spread (must pass)'],
  ];
  const MAND = new Set(['iv', 'contract']);
  const K = {}, RR = {}, EV = {}, PEND = {}, LAST = {}, LOW = {};
  for (const c of CUR) { K[c] = { m1: [], m5: [], ts: 0 }; RR[c] = []; PEND[c] = {}; LAST[c] = 0; }

  const load = (k, d) => { const v = store.get(k); return v == null ? d : v; };
  let SET = Object.assign({}, DEF, load('tr_settings', {}));
  let JOURNAL = load('tr_journal', []);
  let ACTIVE = load('tr_active', []);        // open trades
  let WEIGHTS = load('tr_weights', {});
  let SIGNALS = [];                          // fired, not yet taken
  let jVer = 0, alertsOn = false, audio = null, wake = null;
  const save = () => { store.set('tr_settings', SET); store.set('tr_journal', JOURNAL); store.set('tr_active', ACTIVE); store.set('tr_weights', WEIGHTS); };
  const W = id => WEIGHTS[id] ?? 1;

  // ---------------------------------------------------------------- indicators
  const ema = (a, n) => { if (a.length < n) return null; const k = 2 / (n + 1); let e = a.slice(0, n).reduce((s, x) => s + x, 0) / n; for (let i = n; i < a.length; i++) e = a[i] * k + e * (1 - k); return e; };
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
  const toBars = r => r.ticks.map((t, i) => ({ t, o: r.open[i], h: r.high[i], l: r.low[i], c: r.close[i], v: r.volume[i] }));
  async function loadCandles(c) {
    const now = Date.now();
    try {
      const a = await rpc('public/get_tradingview_chart_data', { instrument_name: F[c].inst, start_timestamp: Math.min(dayStart(), now - 4 * 3600000), end_timestamp: now, resolution: '1' });
      const b = await rpc('public/get_tradingview_chart_data', { instrument_name: F[c].inst, start_timestamp: now - 2 * DAY, end_timestamp: now, resolution: '5' });
      K[c].m1 = toBars(a); K[c].m5 = toBars(b); K[c].ts = now;
    } catch (e) { console.warn('candles', c, e); }
  }
  function liveBar(bars, tf, p) { // keep the last bar in step with the live price between refreshes
    if (!bars.length || !p) return; const t = Math.floor(Date.now() / tf) * tf, last = bars[bars.length - 1];
    if (last.t === t) { last.c = p; last.h = Math.max(last.h, p); last.l = Math.min(last.l, p); }
    else if (last.t < t) bars.push({ t, o: p, h: p, l: p, c: p, v: 0 });
  }
  const valAt = (hist, t) => { let v = null; for (const [ts, x] of hist) { if (ts <= t) v = x; else break; } return v; };

  // ---------------------------------------------------------------- context per coin
  function pickExpiry(c) {
    const now = Date.now(), ex = expiries(c).map(e => { const i = [...O[c].inst.values()].find(x => x.exp === e); return [e, (i.exp_ts - now) / DAY]; });
    return (ex.find(([, d]) => d >= SET.minDte && d <= SET.maxDte) || ex.find(([, d]) => d >= SET.minDte) || [])[0] || null;
  }
  function pickContract(c, chain, exp, dir) {
    let best = null; const idx = O[c].index || 0;
    for (const r of chain) {
      const o = dir > 0 ? r.C : r.P; if (!o || !o.ask || !o.bid || o.delta == null) continue;
      const d = Math.abs(o.delta); if (d < SET.delta - 0.15 || d > SET.delta + 0.15) continue;
      const spread = (o.ask - o.bid) / ((o.ask + o.bid) / 2) * 100;
      const cand = { inst: `${c}-${exp}-${r.k}-${dir > 0 ? 'C' : 'P'}`, k: r.k, ask: o.ask, bid: o.bid, askUsd: o.ask * idx, delta: o.delta, gamma: o.gamma, theta: o.theta, iv: o.iv, spread, askQty: o.ask_qty };
      if (!best || Math.abs(d - SET.delta) < Math.abs(Math.abs(best.delta) - SET.delta)) best = cand;
    }
    return best;
  }
  function context(c) {
    const now = Date.now(), k = K[c], f = F[c], st = O[c], spot = f.last || st.index;
    if (!spot || k.m1.length < 40 || k.m5.length < 30) return null;
    liveBar(k.m1, 60000, spot); liveBar(k.m5, 300000, spot);
    const c5 = k.m5.map(b => b.c), ds = dayStart();
    let pv = 0, vv = 0; for (const b of k.m1) if (b.t >= ds && b.v) { pv += (b.h + b.l + b.c) / 3 * b.v; vv += b.v; }
    const prior = k.m1.slice(-33, -3);
    const exp = pickExpiry(c), chain = exp ? buildChain(st, exp, now) : { chain: [] };
    const term = buildTerm(st, now), te = term.find(t => t.exp === exp) || {};
    if (te.rr25 != null && (!RR[c].length || now - RR[c].at(-1)[0] > 60000)) { RR[c].push([now, te.rr25]); if (RR[c].length > 240) RR[c].shift(); }
    const rr30 = valAt(RR[c], now - 30 * 60000);
    const cvdNow = f.cvdHist.length ? f.cvdHist.at(-1)[1] : null, cvd5 = f.cvdHist.length && f.cvdHist[0][0] * 1000 <= now - 240000 ? valAt(f.cvdHist.map(([s, v]) => [s * 1000, v]), now - 300000) : null;
    const done = f.candles[60].slice(0, -1).slice(-3);
    const tb = f.bids.reduce((s, b) => s + b[1], 0), ta = f.asks.reduce((s, a) => s + a[1], 0);
    let cb = 0, cs = 0, pb = 0, ps = 0; for (const t of st.win || []) if (t.t >= now - 1800000) { if (t.cp === 'C') t.side === 'BUY' ? cb += t.usd : cs += t.usd; else t.side === 'BUY' ? pb += t.usd : ps += t.usd; }
    const gex = chain.chain.filter(r => Math.abs(r.k / (chain.forward || spot) - 1) <= 0.02).reduce((s, r) => s + (r.gex || 0), 0);
    const dv1h = valAt(st.dvolHist, now - 3600000);
    return { now, spot, exp, chain, te, e9: ema(c5, 9), e21: ema(c5, 21), rsi: rsi(c5), atr: atr(k.m5), vwap: vv ? pv / vv : null,
      hi30: Math.max(...prior.map(b => b.h)), lo30: Math.min(...prior.map(b => b.l)), rrChg: rr30 != null && te.rr25 != null ? te.rr25 - rr30 : null,
      cvdChg: cvd5 != null && cvdNow != null ? cvdNow - cvd5 : null, delta3: done.length === 3 ? done.reduce((s, x) => s + x.delta, 0) : null,
      imb: tb + ta ? (tb - ta) / (tb + ta) : null, flowNet: (cb - cs) - (pb - ps), flowTot: cb + cs + pb + ps, gex, funding: f.funding,
      dvol: st.dvol, dvolChg: dv1h != null && st.dvol != null ? st.dvol - dv1h : null };
  }
  const P = (p, v) => ({ p, v });
  function checklist(c, x, dir) {
    const b = dir > 0, n = (v, d = 1) => nf(v, d), minFlow = c === 'BTC' ? 20000 : 10000, con = pickContract(c, x.chain.chain, x.exp, dir);
    const r = {
      trend: x.e9 == null ? P(null, 'no data') : P(b ? x.e9 > x.e21 && x.spot > x.e21 : x.e9 < x.e21 && x.spot < x.e21, `EMA9 ${n(x.e9)} / EMA21 ${n(x.e21)}`),
      vwap: x.vwap == null ? P(null, 'no data') : P(b ? x.spot > x.vwap : x.spot < x.vwap, `price ${n(x.spot)} vs VWAP ${n(x.vwap)}`),
      rsi: x.rsi == null ? P(null, 'no data') : P(b ? x.rsi >= 55 && x.rsi <= 75 : x.rsi >= 25 && x.rsi <= 45, `RSI ${n(x.rsi)} (want ${b ? '55–75' : '25–45'})`),
      breakout: P(b ? x.spot > x.hi30 : x.spot < x.lo30, `range ${n(x.lo30)} – ${n(x.hi30)}`),
      cvd: x.cvdChg == null ? P(null, 'collecting (5 min)') : P(b ? x.cvdChg > 0 : x.cvdChg < 0, `${sg(x.cvdChg, 2)} ${c}`),
      delta: x.delta3 == null ? P(null, 'collecting (3 min)') : P(b ? x.delta3 > 0 : x.delta3 < 0, `${sg(x.delta3, 2)} ${c}`),
      book: x.imb == null ? P(null, 'no book') : P(b ? x.imb > 0.1 : x.imb < -0.1, `${sg(x.imb * 100, 0)}% (need ${b ? '> +10' : '< −10'}%)`),
      flow: x.flowTot < minFlow ? P(null, `thin (${usd(x.flowTot)})`) : P(b ? x.flowNet > 0 : x.flowNet < 0, `net calls − puts ${usd(x.flowNet)}`),
      skew: x.rrChg == null ? P(null, 'collecting (30 min)') : P(b ? x.rrChg > 0 : x.rrChg < 0, `RR ${sg(x.rrChg, 2)} in 30 min`),
      gex: P(x.gex <= 0, `${usd(x.gex)} within ±2%`),
      funding: x.funding == null ? P(null, 'no data') : P(b ? x.funding <= 0.0003 : x.funding >= -0.0003, `${sg(x.funding * 100, 4)}% / 8h`),
      iv: x.te.atm_iv == null || x.dvol == null ? P(null, 'no data') : P(x.te.atm_iv <= x.dvol + 8 && (x.dvolChg ?? 0) <= 3, `ATM ${n(x.te.atm_iv)} vs DVOL ${n(x.dvol)} (1h ${sg(x.dvolChg, 1)})`),
      theta: !con ? P(null, '—') : P(Math.abs(con.theta) / con.askUsd * 100 <= SET.maxTheta, `${nf(Math.abs(con.theta) / con.askUsd * 100, 1)}% per day`),
      contract: !con ? P(false, 'none found near target delta') : P(con.spread <= SET.maxSpread && (con.askQty || 0) >= 0.5, `${con.inst} · spread ${nf(con.spread, 1)}%`),
    };
    let tot = 0, got = 0, mand = true;
    for (const [id] of ITEMS) { const it = r[id]; if (it.p === null) { if (MAND.has(id)) mand = false; continue; } tot += W(id); if (it.p) got += W(id); else if (MAND.has(id)) mand = false; }
    return { items: r, score: tot ? got / tot * 100 : 0, mand, con };
  }
  function plan(c, x, dir, con) {
    const P0 = con.askUsd, est = dS => P0 + con.delta * dS + 0.5 * con.gamma * dS * dS, a = x.atr;
    const minGap = Math.max(0.15, 2 * con.spread / 100); // never tighter than 15% or 2x the bid-ask spread
    const sl = Math.min(P0 * (1 - minGap), Math.max(est(-dir * SET.slAtr * a), P0 * (1 - SET.maxLossPct / 100)));
    const t1 = Math.max(est(dir * SET.t1Atr * a), P0 * (1 + minGap)), t2 = Math.max(est(dir * SET.t2Atr * a), t1 * 1.15);
    return { P0, sl, t1, t2, rr: (t2 - P0) / (P0 - sl), S0: x.spot, atr: a, slS: x.spot - dir * SET.slAtr * a, t1S: x.spot + dir * SET.t1Atr * a, t2S: x.spot + dir * SET.t2Atr * a };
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
    const t = { id: Date.now() + Math.random().toString(36).slice(2, 6), c: sig.c, dir: sig.dir, inst: sig.con.inst, mode, qty: SET.qty, entryT: Date.now(),
      entry: p.P0, S0: p.S0, atr: p.atr, delta: sig.con.delta, gamma: sig.con.gamma, sl: p.sl, sl0: p.sl, t1: p.t1, t2: p.t2, t1Hit: false, peak: p.P0,
      ivEntry: sig.con.iv, score: sig.score, items: Object.fromEntries(Object.entries(sig.items).map(([k, v]) => [k, v.p])), exp: x?.exp, notes: '' };
    ACTIVE.push(t); SIGNALS = SIGNALS.filter(s => s !== sig); save(); jVer++;
    notify(`${mode === 'paper' ? 'Paper' : 'Live'} trade opened`, `${t.inst} at $${nf(t.entry, 2)} · SL $${nf(t.sl, 2)} · T1 $${nf(t.t1, 2)} · T2 $${nf(t.t2, 2)}`);
  }
  function optVal(t) { const i = O[t.c].inst.get(t.inst), idx = O[t.c].index || 0; if (!i) return null; const px = i.bid || i.mark; return px ? { exit: px * idx, mark: (i.mark || px) * idx, iv: i.iv, ts: i.tick_ts } : null; }
  function closeTrade(t, price, reason) {
    ACTIVE = ACTIVE.filter(a => a !== t);
    const pnl = (price - t.entry) * t.qty, R = (price - t.entry) / (t.entry - t.sl0);
    JOURNAL.unshift({ ...t, exitT: Date.now(), exitPx: price, reason, pnl, pnlPct: (price / t.entry - 1) * 100, R, win: pnl > 0 });
    LAST[t.c] = Date.now(); updateWeights(); save(); jVer++;
    notify(`Trade closed: ${reason}`, `${t.inst} ${sg(pnl, 2)} USD (${sg(R, 2)}R)`, pnl > 0 ? 'good' : 'exit');
  }
  function manage(t) {
    const v = optVal(t), x = EV[t.c]; if (!v) { t.advice = ['Waiting for option price…']; return; }
    t.cur = v.exit; t.mark = v.mark; t.peak = Math.max(t.peak, v.mark); const adv = [], dir = t.dir; // levels trigger on mark (fair value), fills at bid
    if (!t.t1Hit && v.mark >= t.t1) { t.t1Hit = true; t.sl = Math.max(t.sl, t.entry); notify('Target 1 hit', `${t.inst}: book 50%, stop moved to breakeven $${nf(t.entry, 2)}.`, 'good'); }
    if (t.t1Hit) t.sl = Math.max(t.sl, t.peak * (1 - SET.trailPct / 100));
    let exit = null;
    const sc = x ? (dir > 0 ? x.bull : x.bear).score : null, opp = x ? (dir > 0 ? x.bear : x.bull) : null;
    if (sc != null && sc < 40) { LOW[t.id] = LOW[t.id] || Date.now(); } else delete LOW[t.id];
    const iExp = [...O[t.c].inst.values()].find(i => i.name === t.inst);
    if (v.mark <= t.sl) exit = t.t1Hit ? 'Trailing stop' : 'Stop loss';
    else if (v.mark >= t.t2) exit = 'Target 2';
    else if (LOW[t.id] && Date.now() - LOW[t.id] > 120000) exit = 'Setup invalidated';
    else if (Date.now() - t.entryT > 60000 && opp && opp.score >= SET.threshold && opp.mand && opp.score > (sc ?? 0) + 15) exit = 'Opposite signal';
    else if (!t.t1Hit && Date.now() - t.entryT > SET.timeStop * 60000) exit = 'Time stop';
    else if (iExp && iExp.exp_ts - Date.now() < 3 * 3600000) exit = 'Expiry near';
    if (v.iv && t.ivEntry && v.iv <= t.ivEntry - 4) adv.push(`IV crush warning: IV ${nf(v.iv, 1)} vs ${nf(t.ivEntry, 1)} at entry, so premium will lag the move.`);
    if (exit) {
      if (t.mode === 'paper') return closeTrade(t, v.exit, exit);
      if (t.exitAlert !== exit) { t.exitAlert = exit; notify(`EXIT NOW: ${exit}`, `${t.inst}: sell at about $${nf(v.exit, 2)}, then press "I exited".`, 'exit'); save(); }
      adv.unshift(`EXIT NOW: ${exit}`);
    } else {
      t.exitAlert = null;
      adv.push(t.t1Hit ? `T1 done: trail the rest. Stop $${nf(t.sl, 2)} (${SET.trailPct}% under peak $${nf(t.peak, 2)}). Target 2: $${nf(t.t2, 2)}.` :
        `Hold. Stop $${nf(t.sl, 2)}, T1 $${nf(t.t1, 2)} (book 50% there), T2 $${nf(t.t2, 2)}.`);
      if (sc != null) adv.push(`Setup score now ${nf(sc, 0)}%${sc < 40 ? ': weak, exits in 2 min if it stays below 40%' : ''}.`);
      const mins = (Date.now() - t.entryT) / 60000; if (!t.t1Hit) adv.push(`Time stop in ${nf(Math.max(0, SET.timeStop - mins), 0)} min if T1 is not reached.`);
    }
    t.advice = adv;
  }

  // ---------------------------------------------------------------- adaptive weights (learn from the journal)
  function itemStats() {
    const s = {}; for (const [id] of ITEMS) s[id] = { np: 0, wp: 0, nf: 0, wf: 0 };
    for (const j of JOURNAL) for (const [id] of ITEMS) { const v = j.items?.[id]; if (v === true) { s[id].np++; if (j.win) s[id].wp++; } else if (v === false) { s[id].nf++; if (j.win) s[id].wf++; } }
    return s;
  }
  function updateWeights() {
    if (!SET.adaptive || JOURNAL.length < SET.minTrades) { WEIGHTS = {}; return; }
    const s = itemStats(), wr = JOURNAL.filter(j => j.win).length / JOURNAL.length;
    for (const [id] of ITEMS) {
      const x = s[id]; if (x.np < 3) { WEIGHTS[id] = 1; continue; }
      const edge = x.nf >= 3 ? x.wp / x.np - x.wf / x.nf : x.wp / x.np - wr;
      WEIGHTS[id] = Math.round(Math.min(2.5, Math.max(0.4, 1 + 2 * edge)) * 100) / 100;
    }
  }

  // ---------------------------------------------------------------- main loop (every 2 s)
  async function evaluate() {
    const now = Date.now();
    for (const c of CUR) {
      if (STATUS.ws && now - K[c].ts > 30000) loadCandles(c);
      const x = context(c); if (!x) { EV[c] = null; continue; }
      const bull = checklist(c, x, 1), bear = checklist(c, x, -1); EV[c] = { ctx: x, bull, bear };
      for (const [dir, r] of [[1, bull], [-1, bear]]) {
        const ok = r.score >= SET.threshold && r.mand && r.con && x.atr;
        if (!ok) { delete PEND[c][dir]; continue; }
        PEND[c][dir] = PEND[c][dir] || now;
        const busy = ACTIVE.some(t => t.c === c) || SIGNALS.some(s => s.c === c) || now - LAST[c] < SET.cooldown * 60000;
        if (!busy && now - PEND[c][dir] >= SET.hold * 1000) {
          const sig = { c, dir, t: now, score: r.score, items: r.items, con: r.con, plan: plan(c, x, dir, r.con) };
          SIGNALS.push(sig); LAST[c] = now;
          notify(`Signal: BUY ${dir > 0 ? 'CALL' : 'PUT'} ${c}`, `${r.con.inst} · score ${nf(r.score, 0)}% · entry ≈ $${nf(sig.plan.P0, 2)}`, 'good');
          if (SET.autoPaper) openTrade(sig, 'paper');
        }
      }
    }
    SIGNALS = SIGNALS.filter(s => now - s.t < 180000 && (EV[s.c]?.[s.dir > 0 ? 'bull' : 'bear']?.score ?? 0) >= SET.threshold - 10);
    for (const t of ACTIVE.slice()) manage(t);
    window.ENGINE_WANT = Object.fromEntries(CUR.map(c => [c, { exps: [EV[c]?.ctx?.exp].filter(Boolean) }]));
    window.ENGINE_WANT.insts = ACTIVE.map(t => t.inst);
  }
  window.ENGINE_WANT = { insts: ACTIVE.map(t => t.inst) };
  setInterval(() => evaluate().catch(e => console.warn('engine', e)), 2000);

  // ---------------------------------------------------------------- UI
  const dirTxt = d => d > 0 ? 'BUY CALL' : 'BUY PUT', dirCls = d => d > 0 ? 'pos' : 'neg';
  function renderSignal() {
    const c = sel.cur, e = EV[c], el = $('trSignal'); const act = ACTIVE.filter(t => t.c === c), sig = SIGNALS.filter(s => s.c === c);
    if (!e) { el.innerHTML = `<div class="trbig mut">Warming up… loading candles and order flow</div>`; return; }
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
        <tr><td>Entry</td><td>buy at about <b>$${nf(p.P0, 2)}</b> (${nf(s.con.ask, 4)} ${c}) with spot near ${nf(p.S0, 1)}</td></tr>
        <tr><td>Stop loss</td><td class="neg">$${nf(p.sl, 2)} (${sg((p.sl / p.P0 - 1) * 100, 0)}%) · spot ${nf(p.slS, 1)}</td></tr>
        <tr><td>Target 1</td><td class="pos">$${nf(p.t1, 2)} (${sg((p.t1 / p.P0 - 1) * 100, 0)}%) · spot ${nf(p.t1S, 1)} → book 50%, stop to breakeven</td></tr>
        <tr><td>Target 2</td><td class="pos">$${nf(p.t2, 2)} (${sg((p.t2 / p.P0 - 1) * 100, 0)}%) · spot ${nf(p.t2S, 1)} · trail ${SET.trailPct}% below peak after T1</td></tr>
        <tr><td>Reward : risk</td><td>${nf(p.rr, 2)} : 1 · ATR(5m) ${nf(p.atr, 1)} · time stop ${SET.timeStop} min</td></tr></table>
        <div class="trrow"><button class="btn primary" data-act="take" data-mode="live" data-t="${s.t}">I bought it (track live)</button><button class="btn" data-act="take" data-mode="paper" data-t="${s.t}">Paper trade</button><button class="btn" data-act="skip" data-t="${s.t}">Skip</button></div>
        <div class="note">Prices are Deribit's. Stops and targets trigger on the option's mark price, so the spread alone never stops you out. On CoinDCX, buy the same strike and expiry, and follow the exit alerts here.</div></div>`;
    }
    if (!h) {
      const b = e.bull, r = e.bear, best = b.score >= r.score ? [1, b] : [-1, r], left = SET.cooldown * 60000 - (Date.now() - LAST[c]);
      const why = !best[1].mand ? 'a must-pass check is failing' : best[1].score < SET.threshold ? `score below ${SET.threshold}%` : PEND[c][best[0]] ? 'setup must hold a few more seconds' : left > 0 ? `cooldown ${nf(left / 60000, 0)} min` : '';
      h = `<div class="trcard"><div class="trrow"><span class="trbig mut">NO TRADE</span><span>${why ? esc(why) : 'waiting'}</span></div>
        <div class="meters">${meter('Call setup', b.score)}${meter('Put setup', r.score)}</div>
        <div class="note">Engine expiry ${esc(e.ctx.exp || '—')} · spot ${nf(e.ctx.spot, 1)} · ATR(5m) ${nf(e.ctx.atr, 1)} · signal at ≥ ${SET.threshold}% with must-pass checks green, held ${SET.hold}s.</div></div>`;
    }
    el.innerHTML = h;
  }
  const meter = (l, v) => `<div class="meter"><span>${l}</span><div class="bar"><i style="width:${Math.min(100, v).toFixed(0)}%;background:${v >= SET.threshold ? 'var(--buy)' : 'var(--text-muted)'}"></i><b style="left:${SET.threshold}%"></b></div><span class="num">${nf(v, 0)}%</span></div>`;
  function ladder(t) {
    const pts = [['SL', t.sl, 'neg'], ['Entry', t.entry, ''], ['T1', t.t1, 'pos'], ['T2', t.t2, 'pos']], lo = Math.min(t.sl, t.mark ?? t.sl) * 0.97, hi = Math.max(t.t2, t.mark ?? t.t2) * 1.02;
    const x = v => ((v - lo) / (hi - lo) * 100).toFixed(1);
    return `<div class="lad">${pts.map(([l, v, c]) => `<span class="tick ${c}" style="left:${x(v)}%"><i></i>${l}<br>$${nf(v, 2)}</span>`).join('')}${t.mark != null ? `<span class="now" style="left:${x(t.mark)}%" title="mark now"></span>` : ''}</div>`;
  }
  function renderChecklist() {
    const e = EV[sel.cur]; if (!e) { $('trCheck').innerHTML = ''; return; }
    const mark = it => it.p === null ? '<span class="mut">–</span>' : it.p ? '<span class="pos">✓</span>' : '<span class="neg">✗</span>';
    $('trCheck').innerHTML = `<table class="chk"><thead><tr><th>Check</th><th>Call</th><th>Put</th><th>Weight</th></tr></thead><tbody>${ITEMS.map(([id, l]) =>
      `<tr><td>${l}<div class="mut sm">${esc(e.bull.items[id].v)}${e.bear.items[id].v !== e.bull.items[id].v ? ' · ' + esc(e.bear.items[id].v) : ''}</div></td><td>${mark(e.bull.items[id])}</td><td>${mark(e.bear.items[id])}</td><td class="num">${nf(W(id), 2)}</td></tr>`).join('')}
      <tr class="tot"><td>Weighted score</td><td class="num">${nf(e.bull.score, 0)}%</td><td class="num">${nf(e.bear.score, 0)}%</td><td></td></tr></tbody></table>`;
  }
  let shownJ = -1;
  function renderReview() {
    if (shownJ === jVer) return; shownJ = jVer;
    const J = JOURNAL, n = J.length, wins = J.filter(j => j.win), loss = J.filter(j => !j.win);
    const avgW = wins.length ? wins.reduce((s, j) => s + j.R, 0) / wins.length : 0, avgL = loss.length ? loss.reduce((s, j) => s + j.R, 0) / loss.length : 0;
    const exp = n ? J.reduce((s, j) => s + j.R, 0) / n : null, pnl = J.reduce((s, j) => s + j.pnl, 0), live = J.filter(j => j.mode === 'live');
    $('rvTiles').innerHTML = tile('Closed trades', nf(n), `${live.length} live · ${n - live.length} paper`) + tile('Win rate', n ? nf(wins.length / n * 100, 0) + '%' : '—', `${wins.length} W / ${loss.length} L`) +
      tile('Expectancy', exp == null ? '—' : sg(exp, 2) + 'R', 'average result per trade', cls(exp)) + tile('Avg win / loss', `${sg(avgW, 2)}R / ${sg(avgL, 2)}R`, 'in units of initial risk') +
      tile('Total P&L', sg(pnl, 2) + ' USD', 'Deribit prices × qty', cls(pnl)) + tile('Auto-weights', SET.adaptive ? (n >= SET.minTrades ? 'ACTIVE' : `after ${SET.minTrades - n} more`) : 'off', 'checklist learns from results');
    const s = itemStats();
    $('rvItems').innerHTML = `<thead><tr><th>Check</th><th>Win % when passed</th><th>Win % when failed</th><th>Weight</th></tr></thead><tbody>${ITEMS.map(([id, l]) => {
      const x = s[id]; return `<tr><td>${l}</td><td class="num">${x.np ? nf(x.wp / x.np * 100, 0) + '% (' + x.np + ')' : '—'}</td><td class="num">${x.nf ? nf(x.wf / x.nf * 100, 0) + '% (' + x.nf + ')' : '—'}</td><td class="num ${W(id) > 1 ? 'pos' : W(id) < 1 ? 'neg' : ''}">${nf(W(id), 2)}</td></tr>`; }).join('')}</tbody>`;
    const bk = [[0, 70], [70, 80], [80, 90], [90, 101]].map(([a, b]) => { const g = J.filter(j => j.score >= a && j.score < b); return [a, b, g.length, g.filter(j => j.win).length, g.reduce((s, j) => s + j.R, 0)]; });
    const rs = {}; for (const j of J) { rs[j.reason] = rs[j.reason] || [0, 0]; rs[j.reason][0]++; rs[j.reason][1] += j.R; }
    $('rvBuckets').innerHTML = `<table><thead><tr><th>Score at entry</th><th>Trades</th><th>Win %</th><th>Avg R</th></tr></thead><tbody>${bk.map(([a, b, k, w, r]) => `<tr><td>${a}–${Math.min(b, 100)}%</td><td>${k}</td><td>${k ? nf(w / k * 100, 0) + '%' : '—'}</td><td class="${cls(r)}">${k ? sg(r / k, 2) : '—'}</td></tr>`).join('')}</tbody></table>
      <table style="margin-top:10px"><thead><tr><th>Exit reason</th><th>Trades</th><th>Avg R</th></tr></thead><tbody>${Object.entries(rs).map(([k, [m, r]]) => `<tr><td>${esc(k)}</td><td>${m}</td><td class="${cls(r)}">${sg(r / m, 2)}</td></tr>`).join('') || '<tr><td colspan="3" class="mut">No trades yet</td></tr>'}</tbody></table>`;
    $('rvLog').innerHTML = `<thead><tr><th>Closed</th><th>Mode</th><th>Side</th><th>Contract</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>R</th><th>Exit reason</th><th>Score</th><th>Notes</th><th></th></tr></thead><tbody>${J.slice(0, 100).map(j =>
      `<tr><td>${new Date(j.exitT).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${j.mode}</td><td class="${dirCls(j.dir)}">${j.dir > 0 ? 'CALL' : 'PUT'}</td><td>${esc(j.inst)}</td><td>$${nf(j.entry, 2)}</td><td>$${nf(j.exitPx, 2)}</td>
      <td class="${cls(j.pnl)}">${sg(j.pnl, 2)}</td><td class="${cls(j.R)}">${sg(j.R, 2)}</td><td>${esc(j.reason)}</td><td>${nf(j.score, 0)}%</td><td><input class="noteIn" data-id="${j.id}" value="${esc(j.notes || '')}" placeholder="what happened?"></td><td><button class="btn sm" data-act="del" data-id="${j.id}">✕</button></td></tr>`).join('') || '<tr><td colspan="12" class="mut">No closed trades yet. Paper trades fill this automatically.</td></tr>'}</tbody>`;
  }
  function buildSettings() {
    $('trSettings').innerHTML = Object.entries(LBL).map(([k, [l, mn, mx, st]]) => `<label>${l}<input type="number" id="set_${k}" min="${mn}" max="${mx}" step="${st}" value="${SET[k]}"></label>`).join('') +
      `<label class="ck"><input type="checkbox" id="set_autoPaper" ${SET.autoPaper ? 'checked' : ''}> Auto paper-trade every signal (learns faster, no money)</label>
       <label class="ck"><input type="checkbox" id="set_adaptive" ${SET.adaptive ? 'checked' : ''}> Auto-update checklist weights from results</label>
       <div class="trrow"><button class="btn" data-act="defaults">Restore defaults</button></div>`;
  }
  $('trSettings')?.addEventListener('change', e => {
    const id = e.target.id?.replace('set_', ''); if (!(id in DEF)) return;
    SET[id] = e.target.type === 'checkbox' ? e.target.checked : Math.min(+e.target.max, Math.max(+e.target.min, +e.target.value || DEF[id]));
    if (id === 'adaptive' || id === 'minTrades') updateWeights(); save(); jVer++;
  });
  document.addEventListener('change', e => { if (e.target.classList?.contains('noteIn')) { const j = JOURNAL.find(x => x.id === e.target.dataset.id); if (j) { j.notes = e.target.value; save(); } } });
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b) return; const a = b.dataset.act;
    if (a === 'take' || a === 'skip') { const s = SIGNALS.find(x => String(x.t) === b.dataset.t && x.c === sel.cur); if (!s) return; if (a === 'skip') { SIGNALS = SIGNALS.filter(x => x !== s); } else openTrade(s, b.dataset.mode); }
    if (a === 'close' || a === 'exited') { const t = ACTIVE.find(x => x.id === b.dataset.id); if (t && t.cur != null) closeTrade(t, t.cur, a === 'exited' ? (t.exitAlert || 'Manual exit') : 'Manual exit'); }
    if (a === 'del') { JOURNAL = JOURNAL.filter(j => j.id !== b.dataset.id); updateWeights(); save(); jVer++; }
    if (a === 'defaults') { SET = { ...DEF }; buildSettings(); updateWeights(); save(); jVer++; }
    if (a === 'alerts') {
      try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); await audio.resume(); } catch { }
      try { if (window.Notification && Notification.permission === 'default') await Notification.requestPermission(); } catch { }
      alertsOn = true; b.textContent = '🔔 Alerts on'; beep();
    }
    if (a === 'wake') { try { wake = await navigator.wakeLock.request('screen'); b.textContent = 'Screen stays on'; } catch { b.textContent = 'Not supported'; } }
    if (a === 'export') { $('ioBox').value = JSON.stringify({ settings: SET, journal: JOURNAL, weights: WEIGHTS }); $('ioBox').select(); try { await navigator.clipboard.writeText($('ioBox').value); notify('Copied', 'Journal copied. Paste it into Import on another device.'); } catch { } }
    if (a === 'import') { try { const d = JSON.parse($('ioBox').value); if (Array.isArray(d.journal)) JOURNAL = d.journal; if (d.settings) SET = { ...DEF, ...d.settings }; updateWeights(); buildSettings(); save(); jVer++; notify('Imported', `${JOURNAL.length} trades loaded.`); } catch { notify('Import failed', 'That text is not a valid export.', 'exit'); } }
    if (a === 'reset') { if (b.dataset.sure) { JOURNAL = []; WEIGHTS = {}; save(); jVer++; b.textContent = 'Reset journal'; delete b.dataset.sure; } else { b.dataset.sure = 1; b.textContent = 'Tap again to erase all trades'; } }
    renderSignal();
  });
  document.addEventListener('visibilitychange', async () => { if (wake && document.visibilityState === 'visible') try { wake = await navigator.wakeLock.request('screen'); } catch { } });
  buildSettings(); updateWeights();
  window.afterTick = () => { try { renderSignal(); renderChecklist(); renderReview(); } catch (e) { console.error(e); } };
})();
