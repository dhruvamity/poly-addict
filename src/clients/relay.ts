import { RelayClient, RelayerTxType } from '@polymarket/builder-relayer-client';
import { BuilderConfig } from '@polymarket/builder-signing-sdk';
import { CONFIG } from './config.js';
import { ethers, Wallet } from 'ethers';

/**
 * createRelayClient
 * Factory function for creating a RelayClient instance from the official 
 * Polymarket Builder SDK.
 */
export function createRelayClient(): RelayClient {
    const provider = new ethers.providers.JsonRpcProvider(CONFIG.RPC_URLS[0] || CONFIG.RPC_URL);
    const wallet = new Wallet(CONFIG.PRIVATE_KEY, provider);
    
    // Initialize Official Builder Relayer Client Config
    const builderConfig = new BuilderConfig({
        localBuilderCreds: {
            key: CONFIG.POLY_BUILDER_API_KEY,
            secret: CONFIG.POLY_BUILDER_SECRET,
            passphrase: CONFIG.POLY_BUILDER_PASSPHRASE
        }
    });

    return new RelayClient(
        "https://relayer-v2.polymarket.com",
        CONFIG.CHAIN_ID,
        wallet,
        builderConfig,
        RelayerTxType.SAFE
    );
}
