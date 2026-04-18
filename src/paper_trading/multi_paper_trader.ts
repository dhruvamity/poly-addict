import { GammaClient } from '../clients/gamma-api.js';
import { PriceSocket } from '../clients/websocket.js';

const COLORS = {
    RESET: "\x1b[0m",
    BRIGHT: "\x1b[1m",
    CYAN: "\x1b[36m",
    MAGENTA: "\x1b[35m",
    GREEN: "\x1b[32m",
    YELLOW: "\x1b[33m",
    RED: "\x1b[31m"
};
const color = (text: string, c: string) => `${c}${text}${COLORS.RESET}`;

// Fetch arg from CLI
const targetStrategy = process.argv[2] || 'FOK_ARBITRAGE';

abstract class PaperStrategy {
    abstract name: string;
    abstract onPriceUpdate(prices: Map<string, number>, timestamps: Map<string, number>, t1: string, t2: string, marketAgeMs: number): void;
}

/**
 * Strategy 1: FOK Time-Weighted Arbitrage
 */
class PaperFokArbitrage extends PaperStrategy {
    name = "FOK_ARBITRAGE";
    private lastArbTimestamp = 0;
    private maxLatency = 1000;
    private capitalLock = 20.00;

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

                console.log(color(`[PAPER ARB EXECUTED] YES: ${p1} | NO: ${p2} | Sum: ${sum.toFixed(3)} | Latency: ${latency}ms`, COLORS.BRIGHT + COLORS.GREEN));
                console.log(color(`   -> Simulated Buying: ${shares.toFixed(2)} shares / side`, COLORS.GREEN));
                console.log(color(`   -> Profit: $${profit.toFixed(3)}\n`, COLORS.YELLOW));
            }
        }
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

    onPriceUpdate(prices: Map<string, number>, timestamps: Map<string, number>, t1: string, t2: string, marketAgeMs: number) {
        const p1 = prices.get(t1);
        const p2 = prices.get(t2);
        if (!p1 || !p2) return;

        // Reset state on new 5m window
        if (marketAgeMs < 1000 && (this.yesFilled || this.noFilled)) {
            console.log(color(`[PAPER LOB] Market Reset. Calculating prev lifecycle...`, COLORS.CYAN));
            this.yesFilled = false;
            this.noFilled = false;
        }

        if (!this.yesFilled && p1 <= this.peg) {
            this.yesFilled = true;
            console.log(color(`[PAPER LOB] 📉 YES Limit Wick filled at ${this.peg}`, COLORS.GREEN));
        }
        if (!this.noFilled && p2 <= this.peg) {
            this.noFilled = true;
            console.log(color(`[PAPER LOB] 📉 NO Limit Wick filled at ${this.peg}`, COLORS.GREEN));
        }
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
        else this.strategy = new PaperFokArbitrage(); // fallback
    }

    async start() {
        console.log(color(`🟢 Launching Live Paper Harness for [${this.strategy.name}]`, COLORS.BRIGHT + COLORS.MAGENTA));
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

                this.marketHash = expectedSlug;
                this.activeTokenIds = tokenIds;
                this.marketStartTime = currentSlot * 1000;
                this.prices.clear();
                this.priceTimestamps.clear();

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
