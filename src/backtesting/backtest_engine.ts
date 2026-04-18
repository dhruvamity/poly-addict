import fs from 'fs';
import path from 'path';
import readline from 'readline';

interface TickEvent {
    timestamp: number;
    isoTime: string;
    tokenId: string;
    side: 'YES' | 'NO';
    price: number;
}

interface BacktestConfig {
    maxLoss: number;
    feeRate: number; // e.g., 0.0
    quoteStrategy: 'STATIC' | 'DYNAMIC_HEDGE' | 'TIME_DECAY' | 'EWMA_VOLATILITY' | 'TREND_SKEW' | 'STOP_LOSS' | 'INVENTORY_SKEW' | 'FOK_ARBITRAGE_TAKER' | 'BOLLINGER_ARBITRAGE' | 'SNIPER_MOMENTUM_TAKER' | 'TIME_WEIGHTED_ARBITRAGE';
    yesTargetPrice?: number;
    noTargetPrice?: number;
    targetPairCost?: number;
    hedgeTimeoutMs?: number;
    // New parameters
    haltQuotingSeconds?: number; // TIME_DECAY
    volMultiplier?: number; // EWMA_VOLATILITY
    trendThreshold?: number; // TREND_SKEW
    stopLossDrop?: number; // STOP_LOSS
    inventorySkewCents?: number; // INVENTORY_SKEW
    
    arbMaxLatencyMs?: number; // FOK requirement
}

interface BacktestResult {
    slug: string;
    trades: {
        side: string;
        price: number;
        time: number;
        reason: string;
    }[];
    positions: {
        yesFilled: boolean;
        noFilled: boolean;
    };
    pnl: number;
    volume: number;
    outcome: string; // 'HEDGED', 'UNHEDGED_WIN', 'UNHEDGED_LOSS', 'EXPIRED'
    arbCaptures?: number;
}

export class BacktestEngine {
    private config: BacktestConfig;

    constructor(config: BacktestConfig) {
        this.config = config;
    }

    public async runOnFile(filePath: string): Promise<BacktestResult> {
        return new Promise((resolve, reject) => {
            const stream = fs.createReadStream(filePath);
            const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

            let isFirstLine = true;
            let slug = path.basename(filePath, '.csv');
            const marketStartTs = parseInt(slug.split('-').pop()!) * 1000;
            const marketEndTs = marketStartTs + 300000;

            // Strategy State
            let yesFilled = false;
            let noFilled = false;
            let yesFillPrice = 0;
            let noFillPrice = 0;
            let trades: any[] = [];
            
            // FOK Arbs state
            let arbCaptures = 0;
            let lastArbTimestamp = 0;
            let totalArbCost = 0;
            
            // Limit Orders State
            let yesLimit = this.config.yesTargetPrice || 0.49;
            let noLimit = this.config.noTargetPrice || 0.49;
            let initialYesLimit = yesLimit;
            let initialNoLimit = noLimit;

            // Tracking market
            let latestYesPrice = 0.50;
            let latestNoPrice = 0.50;
            let latestYesTime = 0;
            let latestNoTime = 0;
            let legInTime = 0;
            
            // Advanced Indicators
            let yesPrices: number[] = [];
            let noPrices: number[] = [];
            
            rl.on('line', (line) => {
                if (isFirstLine) { isFirstLine = false; return; }

                const parts = line.split(',');
                if (parts.length < 5) return;
                
                const timestamp = parseInt(parts[0]);
                const side = parts[3] as 'YES' | 'NO';
                const price = parseFloat(parts[4]);

                // Update market state
                if (side === 'YES') {
                    latestYesPrice = price;
                    latestYesTime = timestamp;
                    yesPrices.push(price);
                    if (yesPrices.length > 10) yesPrices.shift();
                } else if (side === 'NO') {
                    latestNoPrice = price;
                    latestNoTime = timestamp;
                    noPrices.push(price);
                    if (noPrices.length > 10) noPrices.shift();
                }

                // --- 0. ACTIVE MARKET TAKING (FOK ARBITRAGE) ---
                if (['FOK_ARBITRAGE_TAKER', 'BOLLINGER_ARBITRAGE', 'SNIPER_MOMENTUM_TAKER', 'TIME_WEIGHTED_ARBITRAGE'].includes(this.config.quoteStrategy)) {
                    const currentSum = latestYesPrice + latestNoPrice;
                    const latency = Math.abs(latestYesTime - latestNoTime);
                    const maxLatency = this.config.arbMaxLatencyMs || 5000;
                    
                    let isTriggered = false;
                    let executionCost = currentSum;

                    // Condition logic per strategy
                    if (this.config.quoteStrategy === 'FOK_ARBITRAGE_TAKER') {
                        if (currentSum <= (this.config.targetPairCost || 0.99) && latency <= maxLatency) {
                            isTriggered = true;
                        }
                    } 
                    else if (this.config.quoteStrategy === 'BOLLINGER_ARBITRAGE') {
                        if ((this as any).sumHistory === undefined) (this as any).sumHistory = [];
                        const sumHistory: number[] = (this as any).sumHistory;
                        sumHistory.push(currentSum);
                        if (sumHistory.length > 20) sumHistory.shift();

                        if (sumHistory.length === 20 && latency <= maxLatency) {
                            const mean = sumHistory.reduce((a, b) => a + b, 0) / 20;
                            const std = Math.sqrt(sumHistory.reduce((sq, n) => sq + Math.pow(n - mean, 2), 0) / 20);
                            const zScore = 2.0; // Fixed Z-score threshold
                            // If the current sum is significantly below its normal historical resting spread
                            if (currentSum <= mean - (zScore * std) && currentSum <= 1.00) {
                                isTriggered = true;
                            }
                        }
                    } 
                    else if (this.config.quoteStrategy === 'SNIPER_MOMENTUM_TAKER') {
                        if (yesPrices.length === 10 && noPrices.length === 10 && latency <= maxLatency) {
                            const yChange = yesPrices[9] - yesPrices[0];
                            const nChange = noPrices[9] - noPrices[0];
                            const momentumSpike = 0.04; // 4-cent jump over 10 ticks
                            // If YES jumps wildly, NO should drop wildly. But if NO hasn't dropped yet (spread sum is low)
                            if ((yChange > momentumSpike || nChange > momentumSpike) && currentSum <= 0.99) {
                                isTriggered = true;
                            }
                        }
                    } 
                    else if (this.config.quoteStrategy === 'TIME_WEIGHTED_ARBITRAGE') {
                        const elapsedMs = timestamp - marketStartTs;
                        const progress = Math.min(Math.max(elapsedMs / 300000, 0), 1);
                        // Start at 0.99 tolerance, shrink down to 0.94 tolerance at expiry
                        const dynamicTarget = 0.99 - (progress * 0.05); 
                        if (currentSum <= dynamicTarget && latency <= maxLatency) {
                            isTriggered = true;
                        }
                    }

                    // Execute Arbitrage
                    if (isTriggered) {
                        if (timestamp - lastArbTimestamp > 10000) { // 10 second resting period
                            arbCaptures++;
                            totalArbCost += currentSum;
                            lastArbTimestamp = timestamp;
                            trades.push({ side: 'YES', price: latestYesPrice, time: timestamp, reason: `${this.config.quoteStrategy}_STRIKE` });
                            trades.push({ side: 'NO', price: latestNoPrice, time: timestamp, reason: `${this.config.quoteStrategy}_STRIKE` });
                        }
                    }
                    if (this.config.quoteStrategy !== 'FOK_ARBITRAGE_TAKER') {
                        // For these mixed taking strategies, we return early as they don't use LOB.
                        return; 
                    } else {
                        return;
                    }
                }

                // 1. TIME_DECAY: Halt new entries if too close to expiry
                let haltTrading = false;
                if (this.config.quoteStrategy === 'TIME_DECAY') {
                    if (timestamp >= marketEndTs - (this.config.haltQuotingSeconds || 60) * 1000) {
                        haltTrading = true;
                    }
                }

                // 2. EWMA_VOLATILITY: Dynamically adjust spreads based on variance
                if (this.config.quoteStrategy === 'EWMA_VOLATILITY') {
                    const getVol = (prices: number[]) => {
                        if (prices.length < 5) return 0;
                        const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
                        return Math.sqrt(prices.reduce((sq, n) => sq + Math.pow(n - mean, 2), 0) / prices.length);
                    };
                    const yVol = getVol(yesPrices);
                    const nVol = getVol(noPrices);
                    const avgVol = (yVol + nVol) / 2; // Estimate of chop
                    
                    // Widen limit (lower the buy price so spread increases by 2 * volMultiplier)
                    const reduction = avgVol * (this.config.volMultiplier || 1.0);
                    yesLimit = initialYesLimit - reduction;
                    noLimit = initialNoLimit - reduction;
                }

                // 3. TREND_SKEW: Disable bids if market is trending aggressively against us
                let yesTrendSafe = true;
                let noTrendSafe = true;
                if (this.config.quoteStrategy === 'TREND_SKEW' && yesPrices.length === 10 && noPrices.length === 10) {
                    const yChange = yesPrices[9] - yesPrices[0];
                    const nChange = noPrices[9] - noPrices[0];
                    const thresh = this.config.trendThreshold || 0.05;
                    // If YES is plunging, do not buy YES
                    if (yChange < -thresh) yesTrendSafe = false;
                    // If NO is plunging, do not buy NO
                    if (nChange < -thresh) noTrendSafe = false;
                }

                // Match engine
                if (!haltTrading && !yesFilled && side === 'YES' && latestYesPrice <= yesLimit && yesTrendSafe) {
                    yesFilled = true;
                    yesFillPrice = yesLimit;
                    legInTime = timestamp;
                    trades.push({ side: 'YES', price: yesLimit, time: timestamp, reason: 'ENTRY' });
                }
                
                if (!haltTrading && !noFilled && side === 'NO' && latestNoPrice <= noLimit && noTrendSafe) {
                    noFilled = true;
                    noFillPrice = noLimit;
                    legInTime = timestamp;
                    trades.push({ side: 'NO', price: noLimit, time: timestamp, reason: 'ENTRY' });
                }

                // 4. STOP_LOSS
                if (this.config.quoteStrategy === 'STOP_LOSS') {
                    if (yesFilled && !noFilled && timestamp - legInTime > (this.config.hedgeTimeoutMs || 5000)) {
                        const drop = yesFillPrice - latestYesPrice;
                        if (drop > (this.config.stopLossDrop || 0.10)) {
                            // Panic hedge NOW and take the loss
                            noFilled = true;
                            noFillPrice = latestNoPrice;
                            trades.push({ side: 'NO', price: latestNoPrice, time: timestamp, reason: 'STOP_LOSS_PANIC' });
                        }
                    } else if (!yesFilled && noFilled && timestamp - legInTime > (this.config.hedgeTimeoutMs || 5000)) {
                        const drop = noFillPrice - latestNoPrice;
                        if (drop > (this.config.stopLossDrop || 0.10)) {
                            yesFilled = true;
                            yesFillPrice = latestYesPrice;
                            trades.push({ side: 'YES', price: latestYesPrice, time: timestamp, reason: 'STOP_LOSS_PANIC' });
                        }
                    }
                }

                // 5. INVENTORY_SKEW (Avellaneda-Stoikov adaptation)
                if (this.config.quoteStrategy === 'INVENTORY_SKEW' && (yesFilled !== noFilled)) {
                    if (yesFilled && !noFilled) {
                        // Inventory = Long YES. We MUST buy NO. Raise NO limit significantly.
                        noLimit = initialNoLimit + (this.config.inventorySkewCents || 0.08); 
                        if (side === 'NO' && latestNoPrice <= noLimit) {
                            noFilled = true;
                            noFillPrice = noLimit;
                            trades.push({ side: 'NO', price: noLimit, time: timestamp, reason: 'INVENTORY_SKEW_HEDGE' });
                        }
                    } else if (noFilled && !yesFilled) {
                        yesLimit = initialYesLimit + (this.config.inventorySkewCents || 0.08);
                        if (side === 'YES' && latestYesPrice <= yesLimit) {
                            yesFilled = true;
                            yesFillPrice = yesLimit;
                            trades.push({ side: 'YES', price: yesLimit, time: timestamp, reason: 'INVENTORY_SKEW_HEDGE' });
                        }
                    }
                }

                // Normal DYNAMIC_HEDGE fallback if we didn't use INVENTORY_SKEW
                if (["STATIC", "DYNAMIC_HEDGE"].includes(this.config.quoteStrategy)) {
                    if (yesFilled && !noFilled) {
                        const targetNo = (this.config.targetPairCost || 0.99) - yesFillPrice;
                        if (side === 'NO' && latestNoPrice <= targetNo) {
                            noFilled = true;
                            noFillPrice = targetNo;
                            trades.push({ side: 'NO', price: targetNo, time: timestamp, reason: 'HEDGE_TARGET' });
                        } else if (this.config.hedgeTimeoutMs && timestamp - legInTime > this.config.hedgeTimeoutMs) {
                            noFilled = true;
                            noFillPrice = latestNoPrice;
                            trades.push({ side: 'NO', price: latestNoPrice, time: timestamp, reason: 'TIMEOUT_HEDGE' });
                        }
                    } else if (!yesFilled && noFilled) {
                        const targetYes = (this.config.targetPairCost || 0.99) - noFillPrice;
                        if (side === 'YES' && latestYesPrice <= targetYes) {
                            yesFilled = true;
                            yesFillPrice = targetYes;
                            trades.push({ side: 'YES', price: targetYes, time: timestamp, reason: 'HEDGE_TARGET' });
                        } else if (this.config.hedgeTimeoutMs && timestamp - legInTime > this.config.hedgeTimeoutMs) {
                            yesFilled = true;
                            yesFillPrice = latestYesPrice;
                            trades.push({ side: 'YES', price: latestYesPrice, time: timestamp, reason: 'TIMEOUT_HEDGE' });
                        }
                    }
                }
            });

            rl.on('close', () => {
                const capital = 20.00; // $20 allocation per market

                // --- Calculate PNL for FOK_ARBITRAGE & ADVANCED TAKERS ---
                if (['FOK_ARBITRAGE_TAKER', 'BOLLINGER_ARBITRAGE', 'SNIPER_MOMENTUM_TAKER', 'TIME_WEIGHTED_ARBITRAGE'].includes(this.config.quoteStrategy)) {
                    let outcome = 'NO_ARBITRAGE_FOUND';
                    let pnl = 0;
                    let volume = 0;
                    if (arbCaptures > 0) {
                        outcome = 'ARBITRAGED';
                        // For each capture, assume we deploy $20.00 / totalArbCost to buy N shares of YES and N shares of NO.
                        // totalArbCost is the sum of fractions per strike. But let's assume we deploy the full $20
                        // on the FIRST arbitrage capture for simplicity, or spread it?
                        // Let's execute $20.00 on EVERY capture since they are separate trades over the 5m loop.
                        let totalDollarProfit = 0;
                        let executedVolume = 0;
                        
                        // We will simulate each capture. Since we didn't save historical sums, we will use totalArbCost / arbCaptures as average.
                        const avgPairCost = totalArbCost / arbCaptures;
                        
                        for (let i = 0; i < arbCaptures; i++) {
                            const sharesHeld = capital / avgPairCost; // risk-free shares bought
                            const payout = sharesHeld * 1.0; 
                            totalDollarProfit += (payout - capital);
                            executedVolume += capital;
                        }
                        
                        pnl = totalDollarProfit;
                        volume = executedVolume;
                    }
                    return resolve({
                        slug, trades, positions: { yesFilled: false, noFilled: false },
                        pnl, volume, outcome, arbCaptures
                    });
                }

                // --- Calculate PNL for LOB STRATEGIES ---
                let outcome = 'EXPIRED';
                let pnl = 0;
                let volume = 0;

                // Terminal value at the end of the file. 
                // We'll guess the terminal state by whichever last passed 0.80+ or ended at 0.5+ if it's undecided.
                let resolvedSide = 'UNKNOWN';
                if (latestYesPrice > 0.8) resolvedSide = 'YES';
                else if (latestNoPrice > 0.8) resolvedSide = 'NO';

                if (resolvedSide === 'UNKNOWN') {
                    if (latestYesPrice > latestNoPrice) resolvedSide = 'YES';
                    else resolvedSide = 'NO';
                }
                const yesWon = (resolvedSide === 'YES');

                if (yesFilled && noFilled) {
                    outcome = 'HEDGED';
                    // We placed $10 (half capital) on YES side limit and $10 on NO side limit.
                    const halfCap = capital / 2;
                    const yesShares = halfCap / yesFillPrice;
                    const noShares = halfCap / noFillPrice;
                    const payout = yesWon ? yesShares * 1.0 : noShares * 1.0;
                    // Total cost is $20.00 (since both filled)
                    pnl = payout - capital;
                    volume = capital;
                } else if (yesFilled && !noFilled) {
                    const halfCap = capital / 2;
                    const yesShares = halfCap / yesFillPrice;
                    pnl = yesWon ? (yesShares * 1.0 - halfCap) : -halfCap;
                    outcome = yesWon ? 'UNHEDGED_WIN' : 'UNHEDGED_LOSS';
                    volume = halfCap;
                } else if (!yesFilled && noFilled) {
                    const halfCap = capital / 2;
                    const noShares = halfCap / noFillPrice;
                    pnl = !yesWon ? (noShares * 1.0 - halfCap) : -halfCap;
                    outcome = !yesWon ? 'UNHEDGED_WIN' : 'UNHEDGED_LOSS';
                    volume = halfCap;
                } else {
                    outcome = 'EXPIRED'; // No trades filled
                    pnl = 0;
                }

                resolve({
                    slug,
                    trades,
                    positions: { yesFilled, noFilled },
                    pnl,
                    volume,
                    outcome
                });
            });

            stream.on('error', (err) => reject(err));
        });
    }
}
