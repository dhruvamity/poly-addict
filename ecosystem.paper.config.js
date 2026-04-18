module.exports = {
  apps: [
    {
      name: "Paper_Taker_Arbitrage",
      script: "dist/paper_trading/multi_paper_trader.js",
      args: "FOK_ARBITRAGE",
      watch: false,
      env: {
        NODE_ENV: "production",
      }
    },
    {
      name: "Paper_Maker_Wide25",
      script: "dist/paper_trading/multi_paper_trader.js",
      args: "MARKET_MAKER_WIDE",
      watch: false,
      env: {
        NODE_ENV: "production",
      }
    }
  ]
};
