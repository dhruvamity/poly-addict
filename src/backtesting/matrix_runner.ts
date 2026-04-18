import fs from 'fs';
import path from 'path';
import { BacktestEngine } from './backtest_engine.js';

const DATA_DIR = path.resolve(process.cwd(), 'data/30th to 31st March Price Logs');
const OUT_DIR = path.resolve(process.cwd(), 'data-filtered');

async function runStrategy(name: string, config: any) {
    const files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.csv'));
    const engine = new BacktestEngine(config);

    let totalPnl = 0;
    let totalHedges = 0;
    let totalUnhedgedLosses = 0;
    let totalUnhedgedWins = 0;
    let totalExpired = 0;
    
    // We only process first 130 to keep it uniform
    for (const file of files) {
        const filePath = path.join(DATA_DIR, file);
        const res = await engine.runOnFile(filePath);

        totalPnl += res.pnl;
        if (res.outcome === 'HEDGED') totalHedges++;
        else if (res.outcome === 'UNHEDGED_WIN') totalUnhedgedWins++;
        else if (res.outcome === 'UNHEDGED_LOSS') totalUnhedgedLosses++;
        else if (res.outcome === 'EXPIRED') totalExpired++;
    }

    const summary = {
        strategy: name,
        config,
        metrics: {
            netPnlPerShare: totalPnl.toFixed(4),
            totalHedges,
            totalUnhedgedWins,
            totalUnhedgedLosses,
            totalExpired,
            hedgeRate: ((totalHedges / files.length) * 100).toFixed(2) + '%'
        }
    };

    console.log(`\n============================`);
    console.log(`[ALGO SKEW] Strategy: ${name}`);
    console.log(`Net PnL (Shares): ${summary.metrics.netPnlPerShare}`);
    console.log(`Hedged: ${totalHedges} | Unhedged Win: ${totalUnhedgedWins} | Unhedged Loss: ${totalUnhedgedLosses} | Expired: ${totalExpired}`);
    console.log(`Hedge Rate: ${summary.metrics.hedgeRate}`);
    console.log(`============================\n`);
    
    return summary;
}

async function main() {
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

    console.log("🔥 Starting Advanced MM Algorithmic Matrix Runner 🔥");

    // 0. RESTING LOB STRATEGIES
    await runStrategy('STATIC_WIDE_25', {
        maxLoss: 1.0, feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.25, noTargetPrice: 0.25
    });

    await runStrategy('DYNAMIC_HEDGE_0.85', {
        maxLoss: 1.0, feeRate: 0,
        quoteStrategy: 'DYNAMIC_HEDGE',
        yesTargetPrice: 0.45, noTargetPrice: 0.45,
        targetPairCost: 0.85,
        hedgeTimeoutMs: 15000
    });

    // 1. BOLLINGER_ARBITRAGE
    await runStrategy('BOL_ARB_1000MS', {
        maxLoss: 1.0, feeRate: 0,
        quoteStrategy: 'BOLLINGER_ARBITRAGE',
        arbMaxLatencyMs: 1000
    });

    // 2. SNIPER_MOMENTUM_TAKER
    await runStrategy('MOMENTUM_TAKE_1000MS', {
        maxLoss: 1.0, feeRate: 0,
        quoteStrategy: 'SNIPER_MOMENTUM_TAKER',
        arbMaxLatencyMs: 1000
    });

    // 3. TIME_WEIGHTED_ARBITRAGE
    await runStrategy('TIME_DECAY_ARB_1000MS', {
        maxLoss: 1.0, feeRate: 0,
        quoteStrategy: 'TIME_WEIGHTED_ARBITRAGE',
        arbMaxLatencyMs: 1000
    });

    // 4. FLASH TAKING (Pure latency check on simple 0.98 spread target)
    await runStrategy('FOK_ARB_0.98_100MS', {
        maxLoss: 1.0, feeRate: 0,
        quoteStrategy: 'FOK_ARBITRAGE_TAKER',
        targetPairCost: 0.98,
        arbMaxLatencyMs: 100
    });

}

main().catch(console.error);
