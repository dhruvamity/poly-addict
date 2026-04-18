import { ethers } from 'ethers';
import { CONFIG } from './src/clients/config.js';

const USDC_CONTRACT = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const USDC_ABI = ['function balanceOf(address) view returns (uint256)'];

async function test() {
    const provider = new ethers.providers.JsonRpcProvider(CONFIG.RPC_URLS[0]);
    const txHash = '0x561a5e41d99e42638fbb1d63587b98a60cfa40f0c87f4c9802b2481d71829cdb';
    
    console.log(`Checking transaction ${txHash}...`);
    const receipt = await provider.getTransactionReceipt(txHash);
    if (receipt) {
        console.log(`Status: ${receipt.status === 1 ? 'SUCCESS' : 'FAILED'}`);
        console.log(`Gas Used: ${receipt.gasUsed.toString()}`);
    } else {
        console.log('Transaction not found yet.');
    }

    const usdc = new ethers.Contract(USDC_CONTRACT, USDC_ABI, provider);
    const proxy = '0xa00708d4feaa369cee0b67e996f3c05c76abbb99';
    const bal = await usdc.balanceOf(proxy);
    console.log(`Proxy USDC.e Balance: ${ethers.utils.formatUnits(bal, 6)}`);
}

test().catch(console.error);
