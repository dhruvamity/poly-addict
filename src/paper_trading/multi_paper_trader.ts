import fs from 'fs';
import path from 'path';
import { GammaClient } from '../clients/gamma-api.js';
import { PriceSocket } from '../clients/websocket.js';

const COLORS = {
    RESET: "\x1b[0m",
    BRIGHT: "\x1b[1m",
    CYAN: "\x1b[36m",
    MAGENTA: "\x1b[35m",
    GREEN: "\x1b[32m",
    YELLOW: "\x1b[33m",
    RED: "\x1b[31m",
    DIM: "\x1b[2m",
};
const color = (text: string, c: string) => `${c}${text}${COLORS.RESET}`;

// Setup Data Directory
const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}
const LOG_FILE = path.join(DATA_DIR, 'paper_metrics.json');

function logMetric(metrics: any) {
    try {
        let currentArray = [];
        if (fs.existsSync(LOG_FILE)) {
            const data = fs.readFileSync(LOG_FILE, 'utf-8');
            if (data) currentArray = JSON.parse(data);
        }
        currentArray.push({
            ...metrics,
            datetime: new Date().toISOString()
        });
        fs.writeFileSync(LOG_FILE, JSON.stringify(currentArray, null, 2));
    } catch (e) {
        console.error("Failed to append paper metrics to file", e);
    }
}

// Fetch arg from CLI
const targetStrategy = process.argv[2] || 'FOK_ARBITRAGE';
const MAX_CAPITAL_LOCK = 20.00; // Rigid limit ensuring equality

abstract class PaperStrategy {
    abstract name: string;
    protected currentSlug: string = "";

    setSlug(slug: string) {
        this.currentSlug = slug;
    }

    abstract onPriceUpdate(prices: Map<string, number>, timestamps: Map<string, number>, t1: string, t2: string, marketAgeMs: number): void;
    // Settle is called when the market rolls over, resolving unhedged LOB risk.
    abstract settleMarket(prices: Map<string, number>, t1: string, t2: string): void;
}

/**
 * Strategy 1: FOK Time-Weighted Arbitrage
 */
class PaperFokArbitrage extends PaperStrategy {
    name = "FOK_ARBITRAGE";
    private lastArbTimestamp = 0;
    private maxLatency = 1000;
    private capitalLock = MAX_CAPITAL_LOCK;
    private captures = 0;
    private sessionPnl = 0;

    onPriceUpdate(prices: Map<string, number>, timestamps: Map<string, number>, t1: string, t2: string, marketAgeMs: number) {
        const p1 = prices.get(t1);
        const p2 = prices.get(t2);
        const ts1 = timestamps.get(t1);
        const ts2 = timestamps.get(t2);

        if (!p1 || !p2 || !ts1 || !ts2) return;

        const sum = p1 + p2;
        const latency = Math.abs(ts1 - ts2);
        const progress = Math.min(Math.max(marketAgeMs / 300000, 0), 1);
        const dynamicTarget = 0.99 - (0.05 * progress);

        if (sum <= dynamicTarget && latency <= this.maxLatency) {
            const now = Date.now();
            if (now - this.lastArbTimestamp > 10000) {
                this.lastArbTimestamp = now;
                const shares = this.capitalLock / sum;
                const profit = (shares * 1.0) - this.capitalLock;

                this.captures++;
                this.sessionPnl += profit;

                console.log(color(`[PAPER ARB EXECUTED] YES: ${p1} | NO: ${p2} | Sum: ${sum.toFixed(3)} | Latency: ${latency}ms`, COLORS.BRIGHT + COLORS.GREEN));
                console.log(color(`   -> Simulated Buying: ${shares.toFixed(2)} shares / side`, COLORS.GREEN));
                console.log(color(`   -> Profit: +$${profit.toFixed(3)}\n`, COLORS.YELLOW));

                // Instantly write to metrics
                logMetric({
                    strategy: this.name,
                    slug: this.currentSlug,
                    state: "INSTANT_STRIKE",
                    capitalAllocated: this.capitalLock,
                    pnlUsd: profit,
                    details: `Strike @ Sum ${sum.toFixed(3)} (P1=${p1}, P2=${p2})`
                });
            }
        }
    }

    settleMarket(prices: Map<string, number>, t1: string, t2: string): void {
        console.log(color(`🏁 Market Ended: ${this.currentSlug} | Total ARB PnL: $${this.sessionPnl.toFixed(2)}`, COLORS.CYAN));
        // Reset state for next market
        this.captures = 0;
        this.sessionPnl = 0;
    }
}

/**
 * Strategy 2: LOB Wide Peg Market Maker
 */
class PaperLobMaker extends PaperStrategy {
    name = "MARKET_MAKER_WIDE";
    private yesFilled = false;
    private noFilled = false;
    private peg = 0.25;
    private halfCap = MAX_CAPITAL_LOCK / 2;

    onPriceUpdate(prices: Map<string, number>, timestamps: Map<string, number>, t1: string, t2: string, marketAgeMs: number) {
        const p1 = prices.get(t1);
        const p2 = prices.get(t2);
        if (!p1 || !p2) return;

        if (!this.yesFilled && p1 <= this.peg) {
            this.yesFilled = true;
            console.log(color(`[PAPER LOB] 📉 YES Limit Wick filled at ${this.peg}`, COLORS.GREEN));
        }
        if (!this.noFilled && p2 <= this.peg) {
            this.noFilled = true;
            console.log(color(`[PAPER LOB] 📉 NO Limit Wick filled at ${this.peg}`, COLORS.GREEN));
        }
    }

    settleMarket(prices: Map<string, number>, t1: string, t2: string): void {
        const p1 = prices.get(t1) || 0.50; // default assumption
        const p2 = prices.get(t2) || 0.50;

        let profit = 0;
        let capitalSpent = 0;
        let stateDetail = "EXPIRED";

        // Guess winner
        let resolvedSide = 'UNKNOWN';
        if (p1 > 0.8) resolvedSide = 'YES';
        else if (p2 > 0.8) resolvedSide = 'NO';
        
        if (resolvedSide === 'UNKNOWN') {
             resolvedSide = p1 > p2 ? 'YES' : 'NO';
        }
        const yesWon = (resolvedSide === 'YES');

        if (this.yesFilled && this.noFilled) {
            stateDetail = "HEDGED";
            capitalSpent = MAX_CAPITAL_LOCK;
            const sharesOut = yesWon ? (this.halfCap / this.peg) : (this.halfCap / this.peg);
            profit = (sharesOut * 1.0) - MAX_CAPITAL_LOCK;
        } else if (this.yesFilled && !this.noFilled) {
            capitalSpent = this.halfCap;
            const sharesOut = this.halfCap / this.peg;
            profit = yesWon ? (sharesOut * 1.0 - this.halfCap) : -this.halfCap;
            stateDetail = yesWon ? "UNHEDGED_WIN" : "UNHEDGED_LOSS";
        } else if (!this.yesFilled && this.noFilled) {
            capitalSpent = this.halfCap;
            const sharesOut = this.halfCap / this.peg;
            profit = !yesWon ? (sharesOut * 1.0 - this.halfCap) : -this.halfCap;
            stateDetail = !yesWon ? "UNHEDGED_WIN" : "UNHEDGED_LOSS";
        }

        console.log(color(`🏁 Market Ended: ${this.currentSlug} | State: ${stateDetail}`, COLORS.CYAN));
        if (stateDetail !== "EXPIRED") {
             console.log(color(`   -> Terminal LOB Result: ${profit >= 0 ? '+' : '-'}$${Math.abs(profit).toFixed(2)}`, COLORS.YELLOW));
             
             logMetric({
                 strategy: this.name,
                 slug: this.currentSlug,
                 state: stateDetail,
                 capitalAllocated: capitalSpent,
                 pnlUsd: profit,
                 details: `Peg @ ${this.peg} (Terminal: Y=${p1.toFixed(2)}, N=${p2.toFixed(2)})`
             });
        }

        // Reset
        this.yesFilled = false;
        this.noFilled = false;
    }
}


class LivePaperHarness {
    private gamma = new GammaClient();
    private priceSocket?: PriceSocket;
    private marketHash = '';
    private activeTokenIds: string[] = [];
    private marketStartTime = 0;
    
    private prices = new Map<string, number>();
    private priceTimestamps = new Map<string, number>();

    private strategy: PaperStrategy;

    constructor(strategyType: string) {
        if (strategyType === 'FOK_ARBITRAGE') this.strategy = new PaperFokArbitrage();
        else if (strategyType === 'MARKET_MAKER_WIDE') this.strategy = new PaperLobMaker();
        else this.strategy = new PaperFokArbitrage();
    }

    async start() {
        console.log(color(`🟢 Launching Persistent Live Paper Harness for [${this.strategy.name}]`, COLORS.BRIGHT + COLORS.MAGENTA));
        this.priceSocket = new PriceSocket(this.onPriceUpdate.bind(this));
        
        setInterval(() => this.findActiveMarket(), 5000);
        this.findActiveMarket();
    }

    private async findActiveMarket() {
        const nowSec = Date.now() / 1000;
        const interval = 300;
        const currentSlot = Math.floor(nowSec / interval) * interval;
        const expectedSlug = `btc-updown-5m-${currentSlot}`;

        if (this.marketHash === expectedSlug) return;

        try {
            const markets = await this.gamma.getMarkets(`slug=${expectedSlug}`);
            if (markets && markets.length > 0 && !markets[0].closed) {
                const m = markets[0];
                let tokenIds: string[] = [];
                if (typeof m.clobTokenIds === 'string') tokenIds = JSON.parse(m.clobTokenIds);
                else if (Array.isArray(m.clobTokenIds)) tokenIds = m.clobTokenIds as string[];

                if (tokenIds.length !== 2) return;

                // Process Settlement for leaving market BEFORE updating Hash
                if (this.marketHash !== "") {
                    // Safe guard: only invoke settle on genuine rotation
                    if (this.activeTokenIds.length === 2) {
                        this.strategy.settleMarket(this.prices, this.activeTokenIds[0], this.activeTokenIds[1]);
                    }
                }

                this.marketHash = expectedSlug;
                this.activeTokenIds = tokenIds;
                this.marketStartTime = currentSlot * 1000;
                this.prices.clear();
                this.priceTimestamps.clear();

                this.strategy.setSlug(this.marketHash);

                console.log(color(`[${this.strategy.name}] Attached to Market: ${expectedSlug}`, COLORS.CYAN));
                this.priceSocket!.connect(tokenIds);
            }
        } catch (e) { }
    }

    private onPriceUpdate(update: any) {
        const tokenId = update.asset_id;
        const currentPrice = parseFloat(update.price);
        const now = Date.now();

        if (this.activeTokenIds.includes(tokenId)) {
            this.prices.set(tokenId, currentPrice);
            this.priceTimestamps.set(tokenId, now);
            
            if (this.activeTokenIds.length === 2) {
                this.strategy.onPriceUpdate(
                    this.prices,
                    this.priceTimestamps,
                    this.activeTokenIds[0],
                    this.activeTokenIds[1],
                    now - this.marketStartTime
                );
            }
        }
    }
}

new LivePaperHarness(targetStrategy).start();
