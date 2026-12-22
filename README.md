# Options buying dashboard (live)

A live BTC/ETH options dashboard that runs entirely in the browser, on phone or desktop.

**Open it:** https://vampiregaming256-oss.github.io/options-dashboard/

All data is public market data streamed live from Deribit straight to your browser. There are no API keys, no server and no accounts.

| Panel | What it shows |
|---|---|
| Option chain | OI, COI (OI change since the 08:00 UTC day start), volume, bid/ask price and qty, IV, delta, gamma, theta, vega |
| DVOL | 30-day implied volatility index (the crypto "VIX"), 24h chart |
| Skew | IV smile, ATM IV term structure, 25Δ risk reversal and butterfly |
| Positioning | Put/call ratios (OI, volume, COI), max pain, gamma exposure by strike, OI by expiry |
| Options order flow | Every option trade with aggressor side, IV and premium; call/put buy/sell totals for the day |
| Futures order flow | Footprint (1m/5m/15m), candle delta, POC, CVD, order book imbalance, big trades, funding (BTC/ETH perpetual) |

## Trade engine (option buying only)
Two modes, switched at the top of the engine:
- **Swing:** trend and volatility gates, holds for hours (details below).
- **Scalp:** 1-minute momentum bursts on BTC (ETH optional). A signal needs all of these:
  - the completed 1-minute candle is at least 1.8× ATR, on at least 2× average volume, and breaks the 15-minute high or low
  - it agrees with the 15-minute trend
  - the 1-minute ATR is at least the live round-trip cost (spread + fees) of the cheapest suitable contract
  - order-flow confirmations (candle delta, CVD, book, big trades, options flow) score at least 50%

  Exits trigger on the coin price: stop 3× ATR, target 6× ATR, at most 30 minutes, at most 6 scalps a day. In a 30-day backtest, BTC made +0.18R per trade over only 24 trades, while ETH lost. Most minutes are too slow for option scalping to pay for the spread.

### Swing mode
- **Checklist:** 14 checks are scored separately for a call and a put: trend (5m EMA), VWAP, RSI, 30-min breakout, CVD, candle delta, order book, aggressive options flow, skew change, gamma near spot, funding, IV affordability (must pass), theta and contract liquidity (must pass).
- **Signal:** fires when the weighted score is at or above the threshold (default 70%), the must-pass checks are green, and the setup holds for 20 s. Then a cooldown applies.
- **Plan:** contract near the target delta (default 0.45) on an expiry 4–14 days out. Entry at the ask. Stop, T1 and T2 come from ATR(5m), converted to premium with delta and gamma. The stop is never tighter than 15% or 2× the spread, and loses at most 35%.
- **During the trade:** stops and targets trigger on the option's mark price. At T1, book 50% and move the stop to breakeven; after that, the stop trails 15% under the peak. Exit alerts cover: stop, trailing stop, T2, setup invalidated, opposite signal, time stop (45 min without T1), expiry near, and an IV-crush warning.
- **Review:** journal, win rate, expectancy in R, results by score and by exit reason. After 10 trades, each check's weight is re-tuned from how often trades won when it passed vs failed. Auto paper-trading builds this history with no money at risk.
- Settings, journal and weights are saved in your browser only. Use Export/Import to move them to another device.

COI starts counting from the first time you open the page each day. Your browser keeps that starting snapshot.

CoinDCX does not publish options data through its API and refuses browser connections, so this page uses Deribit for everything.

Information only, not trading advice.
