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

COI starts counting from the first time you open the page each day. Your browser keeps that starting snapshot.

CoinDCX does not publish options data through its API and refuses browser connections, so this page uses Deribit for everything.

Information only, not trading advice.
