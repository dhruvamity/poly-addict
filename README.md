# Poly-Addict: High-Frequency Algorithmic Execution System

Welcome to the definitive internal quantitative infrastructure for Polymarket Binary Options. This engine is specifically programmed to interface natively with the **ClobClient API** and the **Ethereum Polygon Network** to process automated 5-minute to 15-minute BTC market loops. 

---

## 🏗️ Project Architecture & Layout

To strictly isolate risk profiles and avoid testing bugs on live capital, the system relies on physical directory boundaries:

1. **`src/strategies/`**  
   Contains the pure functional runtime implementations of mathematical strategies. These classes hook directly into the `Bot` daemon (`main.ts`) which instantiates API connection logic and routes orderbooks.
2. **`src/backtesting/`**  
   Contains `backtest_engine.ts` and `matrix_runner.ts`. Simulates raw CSV tick-by-tick logs mapping latency, synchronization limits, and slippage mathematics simulating true `ClobClient` endpoints.
3. **`src/paper_trading/`**  
   Contains `multi_paper_trader.ts` and the PM2 ecosystem manager. Actively streams JSON payloads from the Live clob Websocket and parses the strategy mathematically to log exactly when simulated Arbitrage triggers fire, strictly preventing execution bounds from reaching the ClobClient order routers.

---

## 🛠️ Complete Strategy Index & Execution Map

This repository features **11 isolated quantitative algorithms**. Below is an exhaustive line-by-line breakdown of their logical flow and explicitly how you deploy them across your PM2 ecosystem.

### 1. The Apex: Time-Weighted Arbitrage Taker (`Btc5mFokArbitrageTaker.ts`)

**• What It Does:**  
Zero-Exposure, Zero-Directional Risk cross-spread Market Taker. It relies heavily on Fill-Or-Kill (FOK) order semantics. Rather than providing liquidity (which leads to Adverse Selection), it continuously scans for active discrepancies on both books. 

**• Logic Flow:**  
1. Subscribes concurrently to `$YES` and `$NO` best Asks on a 5-minute asset.
2. Implements the *Exponential Time-Decay Model*. A market starting at minute 1 demands pairs overlapping strictly at `<0.99`. By minute 4, algorithms widen out due to fear; the threshold shrinks deeply to `<0.94`.
3. If `Ask(YES) + Ask(NO) <= Dynamic Target`, it calculates integer sizes capping maximum expenditure to `$10`.
4. It issues parallel FOK requests.
5. If partial-fill slippage strikes, the `Panic Hedge` method immediately creates a blind market-order (IOC) across the spread to neutralize the floating limb and lock delta at exactly 0.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Taker_Arb" -- --strategy fok-arbitrage`

**• Paper Trading Equivalent:**  
Utilizes the multiplexer to simulate WebSocket triggers:
`pm2 start ecosystem.paper.config.cjs --only "Paper_Taker_Arbitrage"`

**• Backtest Command:**  
`node dist/backtesting/matrix_runner.js` *(Targeting TIME_WEIGHTED sweeps)*

---

### 2. Wide-Wick Scalper Maker (`Btc5mMarketMakerStrategy.ts`)

**• What It Does:**  
Protective Defensive Maker. In 5 minute markets, tight Limit posting acts as toxic liquidity grabbers for flash crashes. This strategy places drastically wide PEG limits far into the book.

**• Logic Flow:**  
1. Joins a fresh 5m market 120 seconds before standard volatility spikes.
2. Ignores actual current mid-prices entirely. Instead, it places a `BUY` limit on `$YES` at `0.26` and a `BUY` limit on `$NO` at `0.26`.
3. Assumes maximum $10 layout on both. Waits indefinitely.
4. If a volatility cascade blows through the Orderbook wiping out tight algos, this deep limit catches the plunging wick.
5. Auto-Settlement loop reclaims capital on contract validation.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Wide_Maker" -- --strategy wide-maker`

**• Paper Trading Equivalent:**  
`pm2 start ecosystem.paper.config.cjs --only "Paper_Maker_Wide25"`

---

### 3. Native Pair Arbitrage 15m (`Generic15mPairArbStrategy.ts`)

**• What It Does:**  
Original framework for the 15m timeframe focusing strictly on 0.99 boundary sum testing.

**• Logic Flow:**  
1. Determines true mid-prices and establishes a theoretical 0.98 cost threshold.
2. Loops every 2 seconds via REST arrays rather than raw Websockets. 
3. Submits sequential Limit orders aiming for instantaneous pairs. Slower execution limits than the 5m Apex strategy.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Arb_15m" -- --strategy true-arb`

---

### 4. Dynamic Inventory Skew (`Btc5mDynamicHedgeStrategy.ts`)

**• What It Does:**  
A variant based strictly on Avellaneda-Stoikov market-making principles attempting continuous active LOB pegging.

**• Logic Flow:**  
1. Posts at theoretical mid-point of the actual spread (e.g., 0.49 for YES, 0.49 for NO).
2. If YES fills immediately, the bot is now "Heavy YES Inventory" (Delta Long).
3. Drastically reduces the limit posting bid for YES to prevent acquiring more exposure.
4. Ramps aggressive Limit crossing on `$NO` up to 0.70 thresholds explicitly to close the floating pair exposure.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Dynamic" -- --strategy dynamic-hedge`

*(Note: Mathematical proofs on the CSV backtesting runner established that over 5m timeframes, this continuously loses capitalization relative to `FokArbitrage` due to execution latency gaps on Polymarket L2).*

---

### 5. Recursive Base Weighting (`Btc5mRecursiveDynamicHedgeStrategy.ts`)

**• What It Does:**  
An expansion of Dynamic Skew leveraging historical tick mapping to approximate recursive directional momentum arrays. 

**• Logic Flow:**  
1. Fetches arrays of previous 10 ticks prior to initializing orders.
2. If previous 10 ticks signify a micro-trend (Prices diving from 65k to 64.9k), it shifts core peg allocations prioritizing capital retention on the dominant momentum direction.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Recursive" -- --strategy recursive-dynamic`

---

### 6. Volatility Disabler (`Btc5mVolatilityStrategy.ts`)

**• What It Does:**  
A purely defensive Maker logic focusing strictly on noise suppression in extreme macroeconomic events.

**• Logic Flow:**  
1. Calculates exponential moving variance matching against the 5-minute ticks.
2. If standard deviation multiplier spikes higher than predefined $2\sigma$ safety parameters, it issues immediate recursive commands targeting `#cancelOrder` on all outstanding limit quotes to prevent bleeding.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Volatility" -- --strategy btc5m`

---

### 7. Core Wick Drift (`Btc5mWickDriftStrategy.ts`)

**• What It Does:**  
Momentum contrarian. Ignores normal trading.

**• Logic Flow:**  
1. Analyzes the market volume specifically identifying $2.00$c price displacement inside a strict 3-second block window.
2. Immediately fires opposing limit orders assuming aggressive momentum represents anomalous noise regression logic. (Contrarian).

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_WickDrift" -- --strategy wick-drift`

---

### 8. Strict Simple Hedger (`Btc5mFixedHedgeStrategy.ts`)

**• What It Does:**  
A fixed baseline comparative algorithm used primarily to calibrate slippage models against Advanced logic strings.

**• Logic Flow:**  
1. Posts limits. Never alters them. If the baseline execution fills, it simply waits out the contract loop regardless of PnL trajectory.

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_SimpleHedge" -- --strategy simple-hedge`

---

### 9. Noise Reversion Scanner (`Btc5mNoiseReversionStrategy.ts`)

**• What It Does:**  
Calculates local regression trends utilizing RSI-mimic logic over micro-price vectors. 

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_NoiseRev" -- --strategy reversion`

---

### 10. USA Macro Session Mean Reversion (`Btc15mExtremeMeanReversionStrategy.ts`)

**• What It Does:**  
Tuned explicitly for the intense volume profiles representing the 09:30 EST USA Macro session opens. 

**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_USA_Reversion" -- --strategy usa-session`

---

### 11. Generic 15m Baseline Engine (`Generic15mDipArbStrategy.ts`)
**• Live Execution Command:**  
`pm2 start dist/main.js --name "Live_Baseline" -- --strategy dip-arb`

---

## 🏗️ Managing PM2

### 💸 Simulating Core Paper Trading 
We built an explicit PM2 `ecosystem.paper.config.cjs` to continuously multiplex distinct algorithms across live websockets indefinitely, calculating $ execution bounds without burning Live API tokens.
You can rapidly boot multiple generic strategies evaluating simultaneously:

```bash
# Launch simultaneous Arbitrage Taker AND Maker Paper grids
pm2 start ecosystem.paper.config.cjs

# Check simultaneous evaluation logs
pm2 logs
```

To run a singular parameter script isolated manually:
```bash
node dist/paper_trading/multi_paper_trader.js "FOK_ARBITRAGE"
```

### Full Standalone Dashboard Monitoring
To track global unhedged proxy exposure, PnL ratios, and wallet distributions, invoke the isolated GUI loop logic explicitly:
```bash
node dist/main.js --dashboard
``` 

*(All strategies utilize standard configuration flags, wallet variables mapping to the Proxy Wallet configuration detailed in the `.env` constants, and execute standard automated redemptions recursively via `/scripts/redeem.js`).*
