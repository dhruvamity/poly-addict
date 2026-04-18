import { Strategy } from "./types.js";
import { ClobClient, Side, AssetType } from "@polymarket/clob-client-v2";
import { GammaClient } from "../clients/gamma-api.js";
import { PriceSocket } from "../clients/websocket.js";
import { PnlManager } from "../lib/pnlManager.js";
import { redeemPositions } from "../scripts/redeem.js";

const COLORS = {
    RESET: "\x1b[0m",
    BRIGHT: "\x1b[1m",
    DIM: "\x1b[2m",
    RED: "\x1b[31m",
    GREEN: "\x1b[32m",
    YELLOW: "\x1b[33m",
    BLUE: "\x1b[34m",
    MAGENTA: "\x1b[35m",
    CYAN: "\x1b[36m",
    WHITE: "\x1b[37m",
};

function color(text: string, colorCode: string): string {
    return `${colorCode}${text}${COLORS.RESET}`;
}

export interface MMStrategyConfig {
    coin?: string;
    tradeSizeUsd?: number;
    shares?: number;
    // We discovered via rigorous backtesting over March 30-31 order flow that 
    // naive tight pegging suffers lethal adverse selection in 5m BTC markets. 
    // Extreme wide static limits (e.g. 0.25) preserve capital exceptionally well while snagging wicks.
    spreadPeg?: number; 
    cooldownMinutes?: number;
}

interface MarketState {
    marketId: string;
    slug: string;
    tokenIds: string[];
    endTime: number;
    startTime: number;
    prices: Map<string, number>;
    status: 'ACTIVE' | 'EXPIRED';
    
    yesOrderId?: string;
    noOrderId?: string;
    yesFilled: boolean;
    noFilled: boolean;
    ordersPlaced: boolean;
    targetShares: number;
    pegPrice: number;
}

/**
 * BTC 5m Wide Market Maker
 * Mission: Generate massive volume with minute profit capital efficiency.
 * Loops on current ET time btc up down 5min markets.
 * Executed by placing very wide limits simultaneously to grab rapid volatility spikes safely.
 */
export class Btc5mMarketMakerStrategy implements Strategy {
    name = "BTC 5m Wicked Market Maker";

    private clobClient?: ClobClient;
    private gammaClient: GammaClient;
    private priceSocket?: PriceSocket;
    private pnlManager: PnlManager;

    private readonly MAX_CONCURRENT = 1;
    private tradeSizeUsd = 20;
    private tradeShares = 0;
    private pegPrice = 0.26; // Optimized sweet spot for capital preservation & maker fills
    
    private lastCheckFillsTs = 0;
    private COOLDOWN_MS = 10 * 60 * 1000;
    private readonly COIN: string;

    private activeMarkets = new Map<string, MarketState>();
    private cooldownUntil: number | null = null;
    private destroyed = false;
    private isProcessing = false;
    private loopInterval?: NodeJS.Timeout;

    constructor(config?: Partial<MMStrategyConfig>) {
        this.gammaClient = new GammaClient();
        this.priceSocket = new PriceSocket(this.onPriceUpdate.bind(this));
        this.pnlManager = new PnlManager();
        this.COIN = config?.coin || "BTC";

        if (config?.tradeSizeUsd) this.tradeSizeUsd = config.tradeSizeUsd;
        if (config?.shares) this.tradeShares = config.shares;
        if (config?.spreadPeg) this.pegPrice = config.spreadPeg;
        if (config?.cooldownMinutes) this.COOLDOWN_MS = config.cooldownMinutes * 60 * 1000;
    }

    async init(clobClient: ClobClient): Promise<void> {
        this.clobClient = clobClient;
        const sizeDesc = this.tradeShares > 0 ? `${this.tradeShares} shares` : `$${this.tradeSizeUsd}/side`;
        console.log(`[MM Bot] Init: Max ${this.MAX_CONCURRENT} mkt, ${sizeDesc} | Peg Price: ${this.pegPrice}c`);
    }

    async run(): Promise<void> {
        console.log(color("🔄 Performing initial Auto-Redeem...", COLORS.CYAN));
        try {
            await redeemPositions();
            console.log(color("✅ Initial Auto-Redeem Complete.", COLORS.GREEN));
        } catch (e: any) { }

        this.loopInterval = setInterval(async () => {
            if (this.destroyed || this.isProcessing) return;
            this.isProcessing = true;
            try {
                await this.maintenanceLoop();
            } catch (e) {
                console.error("[MM Bot] Loop Error:", e);
            } finally {
                this.isProcessing = false;
            }
        }, 5000);

        this.findAndJoinMarket();
    }

    private async maintenanceLoop() {
        const now = Date.now();

        if (this.cooldownUntil && now < this.cooldownUntil) {
            const left = Math.ceil((this.cooldownUntil - now) / 1000);
            if (left % 30 === 0) console.log(`[MM Bot] Cooling down... ${left}s remaining.`);
            return;
        } else if (this.cooldownUntil && now >= this.cooldownUntil) {
            this.cooldownUntil = null;
        }

        let minTimeLeft = Infinity;
        for (const [marketId, state] of this.activeMarkets.entries()) {
            if (now >= state.endTime && state.status !== 'EXPIRED') {
                state.status = 'EXPIRED';
                this.handleMarketExpiry(state).then(() => {
                    this.activeMarkets.delete(marketId);
                });
                continue;
            }

            if (state.status === 'ACTIVE') {
                const timeLeft = Math.max(0, (state.endTime - now) / 1000);
                if (timeLeft < minTimeLeft) minTimeLeft = timeLeft;
            }

            if (state.ordersPlaced && state.status === 'ACTIVE') {
                await this.checkFills(state);
            }
        }

        const activeCount = Array.from(this.activeMarkets.values()).filter(m => m.status === 'ACTIVE').length;
        if (!this.cooldownUntil && (activeCount === 0 || (activeCount === 1 && minTimeLeft < 60))) {
            await this.findAndJoinMarket();
        }

        this.logStatus();
    }

    private async checkFills(state: MarketState) {
        if (!this.clobClient) return;

        const now = Date.now();
        if (now - this.lastCheckFillsTs < 3000) return;
        this.lastCheckFillsTs = now;

        const promises = [];

        if (state.yesOrderId && !state.yesFilled) {
            promises.push((async () => {
                try {
                    const order = await this.clobClient!.getOrder(state.yesOrderId!);
                    // @ts-ignore
                    if (order && (order.status === "MATCHED" || order.status === "FILLED" || parseFloat(order.size_matched) >= state.targetShares)) {
                        state.yesFilled = true;
                        console.log(color(`[MM Bot] 🌊 YES Leg Filled matching wick!`, COLORS.BRIGHT + COLORS.GREEN));
                    }
                } catch (e: any) { }
            })());
        }

        if (state.noOrderId && !state.noFilled) {
            promises.push((async () => {
                try {
                    const order = await this.clobClient!.getOrder(state.noOrderId!);
                    // @ts-ignore
                    if (order && (order.status === "MATCHED" || order.status === "FILLED" || parseFloat(order.size_matched) >= state.targetShares)) {
                        state.noFilled = true;
                        console.log(color(`[MM Bot] 🌊 NO Leg Filled matching wick!`, COLORS.BRIGHT + COLORS.GREEN));
                    }
                } catch (e: any) { }
            })());
        }

        if (promises.length > 0) {
            await Promise.allSettled(promises);
        }
    }

    private async handleMarketExpiry(state: MarketState) {
        console.log(`[MM Bot] 🏁 Market Expired: ${state.slug}`);

        if (state.yesOrderId && !state.yesFilled) await this.cancelOrder(state.yesOrderId);
        if (state.noOrderId && !state.noFilled) await this.cancelOrder(state.noOrderId);

        let result = "NEUTRAL";
        if (state.yesFilled && state.noFilled) {
            result = "SUCCESS_FULLY_HEDGED";
            const profit = (state.targetShares * (1.0 - (state.pegPrice * 2)));
            this.pnlManager.closeCycle(state.marketId, 'WIN', profit);
        } else if (state.yesFilled || state.noFilled) {
            result = "UNHEDGED_EXPOSURE";
            // Wait for resolution to clear correct PNL
            this.pnlManager.closeCycle(state.marketId, 'LOSS', -(state.targetShares * state.pegPrice));
        } else {
            this.pnlManager.closeCycle(state.marketId, 'EXPIRED', 0);
        }
        console.log(`[MM Bot] Outcome: ${result}`);

        try { await redeemPositions(); } catch (e) { }
    }

    private async findAndJoinMarket() {
        if (this.cooldownUntil) return;
        const activeCount = Array.from(this.activeMarkets.values()).filter(m => m.status === 'ACTIVE').length;
        if (activeCount >= this.MAX_CONCURRENT + 1) return;

        const nowSec = Date.now() / 1000;
        const interval = 300;
        const currentSlot = Math.floor(nowSec / interval) * interval;

        // Loop ahead to secure latest optimal market slot based on ET time constraints
        for (let i = 0; i < 3; i++) {
            const startTimestamp = currentSlot + (i * interval);
            const expectedSlug = `${this.COIN.toLowerCase()}-updown-5m-${startTimestamp}`;

            if (Array.from(this.activeMarkets.values()).some(m => m.slug === expectedSlug)) continue;

            try {
                const markets = await this.gammaClient.getMarkets(`slug=${expectedSlug}`);
                if (markets && markets.length > 0) {
                    const m = markets[0];
                    if (m.closed || m.slug !== expectedSlug) continue;

                    const slugTs = parseInt(expectedSlug.split('-').pop()!);
                    const startTime = slugTs * 1000;
                    const endTime = (slugTs + interval) * 1000;
                    const now = Date.now();
                    const timeLeftMs = endTime - now;

                    // Ensure there's adequate runway to rest our limits inside the book before volatility hits
                    if (timeLeftMs < 200000) continue; 

                    await this.joinMarket(m, startTime, endTime);
                    break;
                }
            } catch (e) { }
        }
    }

    private async joinMarket(market: any, startTime: number, endTime: number) {
        let tokenIds: string[] = [];
        try {
            if (typeof market.clobTokenIds === 'string') tokenIds = JSON.parse(market.clobTokenIds);
            else if (Array.isArray(market.clobTokenIds)) tokenIds = market.clobTokenIds as string[];
        } catch (e) { }

        if (tokenIds.length !== 2) return;

        const state: MarketState = {
            marketId: market.id,
            slug: market.slug,
            tokenIds,
            endTime,
            yesFilled: false,
            noFilled: false,
            ordersPlaced: false,
            startTime,
            prices: new Map(),
            status: 'ACTIVE',
            targetShares: 0,
            pegPrice: this.pegPrice
        };

        this.activeMarkets.set(market.id, state);
        if (this.priceSocket) this.priceSocket.connect(tokenIds);

        state.targetShares = this.tradeShares > 0 ? this.tradeShares : Math.floor(this.tradeSizeUsd / state.pegPrice);
        state.targetShares = Math.max(5, state.targetShares);

        await this.placeDualOrders(state);
    }

    private async getEffectiveBalance(): Promise<number> {
        if (!this.clobClient) return 0;
        try {
            const res = await this.clobClient.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
            return parseFloat((res as any).balance || "0") / 1e6;
        } catch (e) { return 0; }
    }

    private async placeDualOrders(state: MarketState) {
        if (!this.clobClient) return;

        let size = state.targetShares;
        const requiredUsd = size * state.pegPrice;

        const balance = await this.getEffectiveBalance();
        if (requiredUsd > balance) {
            size = Math.floor((balance * 0.95) / state.pegPrice);
            if (size <= 0) return;
            state.targetShares = size;
        }

        console.log(color(`[MM Bot] 🎯 Anchoring Liquidity for ${state.slug}: YES/NO @ ${state.pegPrice} (Sz: ${size})`, COLORS.CYAN));

        try {
            const yesOrder = await this.clobClient.createAndPostOrder({
                tokenID: state.tokenIds[0],
                price: state.pegPrice,
                side: Side.BUY,
                size: size
            }, { tickSize: "0.01" });
            if (yesOrder?.orderID) {
                state.yesOrderId = yesOrder.orderID;
                this.pnlManager.startCycle(this.COIN, state.marketId, state.slug);
            }
        } catch (e) { }

        try {
            const noOrder = await this.clobClient.createAndPostOrder({
                tokenID: state.tokenIds[1],
                price: state.pegPrice,
                side: Side.BUY,
                size: size
            }, { tickSize: "0.01" });
            if (noOrder?.orderID) {
                state.noOrderId = noOrder.orderID;
                if (!state.yesOrderId) this.pnlManager.startCycle(this.COIN, state.marketId, state.slug);
            }
        } catch (e) { }

        if (state.yesOrderId || state.noOrderId) {
            this.pnlManager.updateCycleCost(state.marketId, state.yesOrderId ? size * state.pegPrice : 0, state.noOrderId ? size * state.pegPrice : 0);
        }
        state.ordersPlaced = true;
    }

    private async cancelOrder(orderId: string) {
        if (!this.clobClient) return;
        try { await this.clobClient.cancelOrder({ orderID: orderId }); } catch (e) { }
    }

    public onPriceUpdate(update: any) {
        const tokenId = update.asset_id;
        const currentPrice = parseFloat(update.price);

        for (const state of this.activeMarkets.values()) {
            if (state.tokenIds.includes(tokenId)) {
                state.prices.set(tokenId, currentPrice);
                break;
            }
        }
    }

    private logStatus() {
        if (this.activeMarkets.size === 0) return;
        for (const state of this.activeMarkets.values()) {
            const now = Date.now();
            let timeStr = "";

            if (now < state.startTime) {
                timeStr = `Starts: ${Math.ceil((state.startTime - now) / 1000)}s`;
            } else {
                const endsIn = Math.max(0, Math.ceil((state.endTime - now) / 1000));
                timeStr = `Ends: ${Math.floor(endsIn / 60)}m ${endsIn % 60}s`;
            }

            const p1Val = state.prices.get(state.tokenIds[0]);
            const p2Val = state.prices.get(state.tokenIds[1]);
            const p1 = p1Val ? p1Val.toFixed(2) : "?.??";
            const p2 = p2Val ? p2Val.toFixed(2) : "?.??";

            const yStatus = state.yesFilled ? color("✅", COLORS.GREEN) : color("⏳", COLORS.YELLOW);
            const nStatus = state.noFilled ? color("✅", COLORS.GREEN) : color("⏳", COLORS.YELLOW);
            
            console.log(`[LIQ PROV] ${timeStr.padEnd(12)} | Px: ${p1}/${p2} | [Y:${yStatus} N:${nStatus}] ${color(state.slug, COLORS.DIM + COLORS.WHITE)}`);
        }
    }

    async cleanup(): Promise<void> {
        this.destroyed = true;
        if (this.loopInterval) clearInterval(this.loopInterval);
        if (this.priceSocket) this.priceSocket.close();
        for (const state of this.activeMarkets.values()) {
            await this.handleMarketExpiry(state);
        }
    }
}
