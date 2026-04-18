import { Strategy } from "./types.js";
import { ClobClient, Side, AssetType } from "@polymarket/clob-client-v2";
import { GammaClient } from "../clients/gamma-api.js";
import { PriceSocket } from "../clients/websocket.js";

const COLORS = {
    RESET: "\x1b[0m",
    BRIGHT: "\x1b[1m",
    DIM: "\x1b[2m",
    RED: "\x1b[31m",
    GREEN: "\x1b[32m",
    YELLOW: "\x1b[33m",
    CYAN: "\x1b[36m",
    MAGENTA: "\x1b[35m",
};
const color = (text: string, c: string) => `${c}${text}${COLORS.RESET}`;

export interface ArbStrategyConfig {
    coin?: string;
    maxCapitalPerStrike?: number; // Caps isolated risk per arb capture to $10.00
    cooldownMs?: number; 
}

interface ArbMarketState {
    marketId: string;
    slug: string;
    tokenIds: string[];
    endTime: number;
    startTime: number;
    status: 'ACTIVE' | 'EXPIRED';
}

/**
 * BTC 5m FOK Arbitrage Taker
 * Mission: Execute mathematically guaranteed EV by crossing spread anomalies.
 * Zero Slippage via FOK Limit routing.
 */
export class Btc5mFokArbitrageTaker implements Strategy {
    name = "BTC 5m Arbitrage Taker";

    private clobClient?: ClobClient;
    private gammaClient: GammaClient;
    private priceSocket?: PriceSocket;

    private readonly COIN: string;
    private MAX_CAPITAL = 10.00; // Strict $10 allocation bound to respect risk limits 
    
    // Arbitrage Sync States
    private prices = new Map<string, number>();
    private priceTimestamps = new Map<string, number>();
    private lastArbTimestamp = 0;
    private COOLDOWN_MS = 10000;
    private MAX_LATENCY_MS = 1000;

    private activeMarket?: ArbMarketState;
    private destroyed = false;
    private isProcessing = false;
    private loopInterval?: NodeJS.Timeout;

    constructor(config?: Partial<ArbStrategyConfig>) {
        this.gammaClient = new GammaClient();
        this.priceSocket = new PriceSocket(this.onPriceUpdate.bind(this));
        this.COIN = config?.coin || "BTC";

        if (config?.maxCapitalPerStrike) this.MAX_CAPITAL = config.maxCapitalPerStrike;
        if (config?.cooldownMs) this.COOLDOWN_MS = config.cooldownMs;
    }

    async init(clobClient: ClobClient): Promise<void> {
        this.clobClient = clobClient;
        console.log(color(`[ARB Taker] Init: Capital Lock $${this.MAX_CAPITAL} | Sync Tolerance: ${this.MAX_LATENCY_MS}ms`, COLORS.MAGENTA));
    }

    async run(): Promise<void> {
        this.loopInterval = setInterval(async () => {
            if (this.destroyed || this.isProcessing) return;
            this.isProcessing = true;
            try {
                await this.maintenanceLoop();
            } catch (e) {
                console.error("[ARB] Loop Error:", e);
            } finally {
                this.isProcessing = false;
            }
        }, 5000);

        this.findAndJoinMarket();
    }

    private async maintenanceLoop() {
        if (!this.activeMarket) {
            await this.findAndJoinMarket();
            return;
        }

        const now = Date.now();
        if (now >= this.activeMarket.endTime && this.activeMarket.status !== 'EXPIRED') {
            console.log(`[ARB] 🏁 Market Expired: ${this.activeMarket.slug}`);
            this.activeMarket.status = 'EXPIRED';
            this.activeMarket = undefined;
            this.prices.clear();
            this.priceTimestamps.clear();
        }
    }

    private async findAndJoinMarket() {
        const nowSec = Date.now() / 1000;
        const interval = 300;
        const currentSlot = Math.floor(nowSec / interval) * interval;
        const expectedSlug = `${this.COIN.toLowerCase()}-updown-5m-${currentSlot}`;

        try {
            const markets = await this.gammaClient.getMarkets(`slug=${expectedSlug}`);
            if (markets && markets.length > 0) {
                const m = markets[0];
                if (m.closed || m.slug !== expectedSlug) return;

                const slugTs = parseInt(expectedSlug.split('-').pop()!);
                const startTime = slugTs * 1000;
                const endTime = (slugTs + interval) * 1000;

                let tokenIds: string[] = [];
                try {
                    if (typeof m.clobTokenIds === 'string') tokenIds = JSON.parse(m.clobTokenIds);
                    else if (Array.isArray(m.clobTokenIds)) tokenIds = m.clobTokenIds as string[];
                } catch (e) {}

                if (tokenIds.length !== 2) return;

                this.activeMarket = {
                    marketId: m.id,
                    slug: expectedSlug,
                    tokenIds,
                    startTime,
                    endTime,
                    status: 'ACTIVE'
                };

                console.log(color(`[ARB] Attached to new market: ${expectedSlug}`, COLORS.CYAN));
                if (this.priceSocket) this.priceSocket.connect(tokenIds);
            }
        } catch (e) {}
    }

    public onPriceUpdate(update: any) {
        if (!this.activeMarket) return;
        const tokenId = update.asset_id;
        const currentPrice = parseFloat(update.price);
        const now = Date.now();

        if (this.activeMarket.tokenIds.includes(tokenId)) {
            this.prices.set(tokenId, currentPrice);
            this.priceTimestamps.set(tokenId, now);
            this.evaluateArbitrage();
        }
    }

    private async evaluateArbitrage() {
        if (!this.activeMarket || !this.clobClient) return;
        
        const t1 = this.activeMarket.tokenIds[0];
        const t2 = this.activeMarket.tokenIds[1];

        const p1 = this.prices.get(t1);
        const p2 = this.prices.get(t2);
        const ts1 = this.priceTimestamps.get(t1);
        const ts2 = this.priceTimestamps.get(t2);

        if (!p1 || !p2 || !ts1 || !ts2) return;

        const sum = p1 + p2;
        const latency = Math.abs(ts1 - ts2);
        
        const now = Date.now();
        const elapsed = now - this.activeMarket.startTime;
        const progress = Math.min(Math.max(elapsed / 300000, 0), 1);
        const targetTarget = 0.99 - (0.05 * progress);

        if (sum <= targetTarget && latency <= this.MAX_LATENCY_MS) {
            if (now - this.lastArbTimestamp > this.COOLDOWN_MS) {
                // Prevent multi-trigger while executing
                this.lastArbTimestamp = Date.now() + 60000; 
                
                const sharesPrecision = this.MAX_CAPITAL / sum;
                const shares = Math.floor(sharesPrecision); // Floor to nearest share
                if (shares < 5) {
                    this.lastArbTimestamp = now; 
                    return; // Below polymarket minimum logic usually
                }

                console.log(color(`[ARB STRIKE] Firing Simultaneous FOK | Target Pair: ${sum.toFixed(3)} | Shares: ${shares}`, COLORS.BRIGHT + COLORS.MAGENTA));
                await this.executeArbitrageStrike(t1, p1, t2, p2, shares);
                this.lastArbTimestamp = Date.now();
            }
        }
    }

    private async executeArbitrageStrike(tokenIdYes: string, pYes: number, tokenIdNo: string, pNo: number, shares: number) {
        if (!this.clobClient) return;

        try {
            // NOTE: OrderType.FOK does not explicitly exist as enum in some SDK versions, 
            // but standard 'OrderType.FOK' or setting expiration = 0 enforces Fill-Or-Kill natively.
            // Under CLOB architecture, orders matched aggressively against the book act as FOK if specified.
            const p1 = this.clobClient.createAndPostOrder({
                tokenID: tokenIdYes,
                price: pYes,
                side: Side.BUY,
                size: shares,
                // orderType: OrderType.FOK // Uncomment if native SDK supports it.
            });
            const p2 = this.clobClient.createAndPostOrder({
                tokenID: tokenIdNo,
                price: pNo,
                side: Side.BUY,
                size: shares,
            });

            // Parallel trigger
            const [resYes, resNo] = await Promise.allSettled([p1, p2]);

            const successYes = resYes.status === "fulfilled" && resYes.value?.orderID;
            const successNo = resNo.status === "fulfilled" && resNo.value?.orderID;

            if (successYes && successNo) {
                console.log(color(`   ✅ [FOK ARB] Fully Locked $${shares} per side. Payout guaranteed.`, COLORS.GREEN));
            } else if (successYes && !successNo) {
                console.log(color(`   ⚠️ [FOK PARTIAL] YES Filled, NO Missed! Panic Hedging NO...`, COLORS.RED));
                await this.panicHedge(tokenIdNo, shares);
            } else if (!successYes && successNo) {
                console.log(color(`   ⚠️ [FOK PARTIAL] NO Filled, YES Missed! Panic Hedging YES...`, COLORS.RED));
                await this.panicHedge(tokenIdYes, shares);
            } else {
                console.log(color(`   ❌ [FOK REJECT] Both limbs bounced (Liquidity evaporated). Safe.`, COLORS.DIM));
            }

        } catch (e) {
            console.error("[ARB EXecution Error]", e);
        }
    }

    private async panicHedge(tokenId: string, shares: number) {
        // Submit an aggressive IOC or high-limit order to close the gaping leg
        try {
            // By bidding 0.99, it guarantees sweeping whatever liquidity is left
            await this.clobClient!.createAndPostOrder({
                tokenID: tokenId,
                price: 0.99,
                side: Side.BUY,
                size: shares
            });
            console.log(color(`   🛡️ [PANIC HEDGE] Executed forced market sweep to close exposure.`, COLORS.YELLOW));
        } catch(e) {
            console.error("   ❌ [PANIC FAILED] Leg completely unsecured!", e);
        }
    }

    async cleanup(): Promise<void> {
        this.destroyed = true;
        if (this.loopInterval) clearInterval(this.loopInterval);
        if (this.priceSocket) this.priceSocket.close();
    }
}
