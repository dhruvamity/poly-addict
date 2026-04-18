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
    
    const results = [];

    for (const file of files) {
        const filePath = path.join(DATA_DIR, file);
        const res = await engine.runOnFile(filePath);
        results.push(res);

        totalPnl += res.pnl;
        if (res.outcome === 'HEDGED') totalHedges++;
        else if (res.outcome === 'UNHEDGED_WIN') totalUnhedgedWins++;
        else if (res.outcome === 'UNHEDGED_LOSS') totalUnhedgedLosses++;
        else if (res.outcome === 'EXPIRED') totalExpired++;
    }

    const summary = {
        strategy: name,
        config,
        marketsTested: files.length,
        metrics: {
            netPnlPerShare: totalPnl.toFixed(4),
            totalHedges,
            totalUnhedgedWins,
            totalUnhedgedLosses,
            totalExpired,
            hedgeRate: ((totalHedges / files.length) * 100).toFixed(2) + '%'
        },
        results
    };

    const outPath = path.join(OUT_DIR, `${name}_results.json`);
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
    
    console.log(`\n============================`);
    console.log(`Strategy: ${name}`);
    console.log(`Net PnL (Shares): ${summary.metrics.netPnlPerShare}`);
    console.log(`Hedged: ${totalHedges} | Unhedged Win: ${totalUnhedgedWins} | Unhedged Loss: ${totalUnhedgedLosses} | Expired: ${totalExpired}`);
    console.log(`Hedge Rate: ${summary.metrics.hedgeRate}`);
    console.log(`============================\n`);
}

async function main() {
    if (!fs.existsSync(OUT_DIR)) {
        fs.mkdirSync(OUT_DIR, { recursive: true });
    }

    console.log("Starting Market Making Strategy Discovery Backtests...");

    // Test 1: Static Limits @ 0.40/0.40
    await runStrategy('STATIC_WIDE_40', {
        maxLoss: 1.0,
        feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.40,
        noTargetPrice: 0.40,
    });

    // Test 2: Static Limits @ 0.35/0.35
    await runStrategy('STATIC_WIDE_35', {
        maxLoss: 1.0,
        feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.35,
        noTargetPrice: 0.35,
    });

    // Test 3: Static Limits @ 0.30/0.30
    await runStrategy('STATIC_WIDE_30', {
        maxLoss: 1.0,
        feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.30,
        noTargetPrice: 0.30,
    });

    // Test 6: Static Limits @ 0.25/0.25
    await runStrategy('STATIC_WIDE_25', {
        maxLoss: 1.0,
        feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.25,
        noTargetPrice: 0.25,
    });

    // Test 7: Static Limits @ 0.20/0.20
    await runStrategy('STATIC_WIDE_20', {
        maxLoss: 1.0,
        feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.20,
        noTargetPrice: 0.20,
    });

    // Test 8: Static Limits @ 0.15/0.15
    await runStrategy('STATIC_WIDE_15', {
        maxLoss: 1.0,
        feeRate: 0,
        quoteStrategy: 'STATIC',
        yesTargetPrice: 0.15,
        noTargetPrice: 0.15,
    });
}

main().catch(console.error);
