'use strict';

// bridge.js
// Cross-Chain Bridge Module for Bradicoin Blockchain (v3)
// Website: https://www.bradichain.com
// Token Symbol: BRD (Bradicoin Native Token)
// Integrated Chains: Bitcoin (BTC), Ethereum (ETH), Solana (SOL),
//                    Polygon (MATIC), Binance BSC (BNB), Arbitrum (ARB)
//
// Requer Node 16.9+ (recomendado 18+) e axios.
//
// CONFIGURAÇÃO (variáveis de ambiente):
//   BRIDGE_BTC_ADDRESS, BRIDGE_ETH_ADDRESS, BRIDGE_BSC_ADDRESS,
//   BRIDGE_POLYGON_ADDRESS, BRIDGE_ARBITRUM_ADDRESS, BRIDGE_SOL_ADDRESS
//   ETH_RPC_URL (ou INFURA_API_KEY), BSC_RPC_URL, POLYGON_RPC_URL,
//   ARBITRUM_RPC_URL, SOLANA_RPC_URL, BTC_API_URL
//
// O módulo NÃO guarda chaves privadas. Pagamentos em outras redes (BRD → chain)
// são feitos por funções injetadas em options.payoutHandlers:
//   new CrossChainBridge(blockchain, {
//       payoutHandlers: { ethereum: async ({ swapId, toAddress, amount }) => txHash }
//   });
// Cada handler DEVE ser idempotente usando swapId (pode ser chamado de novo após falha).

const crypto = require('crypto');
const axios = require('axios');

const DAY_MS = 86_400_000;

const STATUS = Object.freeze({
    PENDING: 'pending',       // chain → BRD: aguardando depósito
    LOCKED: 'locked',         // BRD → chain: BRD travado, aguardando pagamento
    CONFIRMING: 'confirming', // chain → BRD: depósito informado, aguardando confirmações
    PROCESSING: 'processing', // crédito/pagamento em andamento
    COMPLETED: 'completed',
    CANCELLED: 'cancelled',
    FAILED: 'failed'          // requer revisão manual
});

const ACTIVE_STATUSES = new Set([
    STATUS.PENDING, STATUS.LOCKED, STATUS.CONFIRMING, STATUS.PROCESSING
]);

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX = /^0x[0-9a-fA-F]{64}$/;

// Validação de formato (não verifica checksum)
const ADDRESS_VALIDATORS = Object.freeze({
    bradicoin: (a) => /^Br[0-9a-fA-F]{38}$/.test(a),
    bitcoin: (a) => /^(bc1[02-9ac-hj-np-z]{11,87}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/i.test(a),
    ethereum: (a) => EVM_ADDRESS.test(a),
    bsc: (a) => EVM_ADDRESS.test(a),
    polygon: (a) => EVM_ADDRESS.test(a),
    arbitrum: (a) => EVM_ADDRESS.test(a),
    solana: (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)
});

const TX_VALIDATORS = Object.freeze({
    bitcoin: /^[0-9a-fA-F]{64}$/,
    ethereum: EVM_TX,
    bsc: EVM_TX,
    polygon: EVM_TX,
    arbitrum: EVM_TX,
    solana: /^[1-9A-HJ-NP-Za-km-z]{64,90}$/
});

const CHAIN_KIND = Object.freeze({
    bitcoin: 'utxo', ethereum: 'evm', bsc: 'evm', polygon: 'evm', arbitrum: 'evm', solana: 'solana'
});

const env = (name, fallback = '') => process.env[name] || fallback;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round8 = (n) => Math.round(n * 1e8) / 1e8;

function parseAmount(value, label = 'amount') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid ${label}`);
    }
    return round8(n);
}

// Converte um valor decimal (já arredondado a 8 casas) para unidades atômicas.
function toAtomic(amount, decimals) {
    const [int, frac = ''] = amount.toFixed(8).split('.');
    return BigInt(int + frac.padEnd(decimals, '0').slice(0, decimals));
}

function fromAtomic(value, decimals) {
    return Number(value) / 10 ** decimals;
}

function sameAddress(chain, a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (chain === 'solana') return a === b;
    if (chain === 'bitcoin') {
        return /^bc1/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;
    }
    return a.toLowerCase() === b.toLowerCase();
}

function permanentError(message) {
    const err = new Error(message);
    err.permanent = true;
    return err;
}

class CrossChainBridge {
    #locks = new Map();

    constructor(blockchain, options = {}) {
        if (!blockchain || typeof blockchain !== 'object') {
            throw new TypeError('CrossChainBridge: "blockchain" é obrigatório');
        }

        this.blockchain = blockchain;
        this.logger = options.logger ?? console;
        this.swaps = new Map();
        this.usedTxHashes = new Set(); // evita reutilizar o mesmo depósito em vários swaps
        this.payoutHandlers = { ...(options.payoutHandlers || {}) };
        this.onSwapChange = typeof options.onSwapChange === 'function' ? options.onSwapChange : null;
        this.swapTtlMs = options.swapTtlMs ?? DAY_MS;
        this.maxActiveSwapsPerAddress = options.maxActiveSwapsPerAddress ?? 10;
        this.http = axios.create({ timeout: options.httpTimeoutMs ?? 10_000, maxRedirects: 0 });

        const infuraKey = env('INFURA_API_KEY');

        // Bitcoin Configuration
        this.bitcoinConfig = {
            network: 'mainnet',
            mempoolUrl: env('BTC_API_URL', 'https://mempool.space/api'),
            minConfirmations: 6,
            feeRate: 10,
            bridgeAddress: env('BRIDGE_BTC_ADDRESS'),
            explorers: { mempool: 'https://mempool.space' }
        };

        // Ethereum Configuration
        this.ethereumConfig = {
            rpcUrl: env('ETH_RPC_URL', infuraKey ? `https://mainnet.infura.io/v3/${infuraKey}` : ''),
            bridgeContract: env('BRIDGE_ETH_ADDRESS'), // EOA ou contrato com receive()
            confirmations: 12,
            explorers: { etherscan: 'https://etherscan.io' }
        };

        // Solana Configuration
        // ATENÇÃO: o endereço do programa Wormhole NÃO é um endereço de depósito.
        // Enviar SOL para ele perde os fundos. Use uma carteira própria da bridge.
        this.solanaConfig = {
            rpcUrl: env('SOLANA_RPC_URL', 'https://api.mainnet-beta.solana.com'),
            bridgeAddress: env('BRIDGE_SOL_ADDRESS'),
            brdTokenMint: env('BRD_SOLANA_MINT'),
            confirmations: 32,
            explorers: { solscan: 'https://solscan.io' }
        };

        // Polygon Configuration
        this.polygonConfig = {
            rpcUrl: env('POLYGON_RPC_URL', 'https://polygon-rpc.com'),
            bridgeContract: env('BRIDGE_POLYGON_ADDRESS'),
            confirmations: 30,
            explorers: { polygonscan: 'https://polygonscan.com' }
        };

        // Binance BSC Configuration
        this.bscConfig = {
            rpcUrl: env('BSC_RPC_URL', 'https://bsc-dataseed.binance.org'),
            bridgeContract: env('BRIDGE_BSC_ADDRESS'),
            confirmations: 15,
            explorers: { bscscan: 'https://bscscan.com' }
        };

        // Arbitrum Configuration
        this.arbitrumConfig = {
            rpcUrl: env('ARBITRUM_RPC_URL', 'https://arb1.arbitrum.io/rpc'),
            bridgeContract: env('BRIDGE_ARBITRUM_ADDRESS'),
            confirmations: 20,
            explorers: { arbiscan: 'https://arbiscan.io' }
        };

        // ========== SUPPORTED CHAINS ==========
        this.supportedChains = {
            bitcoin: {
                id: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', icon: '🟠', enabled: true,
                decimals: 8, minAmount: 0.0001, maxAmount: 10, fee: 0.0005,
                confirmations: this.bitcoinConfig.minConfirmations, blockTime: 600,
                explorers: this.bitcoinConfig.explorers
            },
            ethereum: {
                id: 'ethereum', name: 'Ethereum', symbol: 'ETH', icon: '🔷', enabled: true,
                decimals: 18, minAmount: 0.01, maxAmount: 10000, fee: 0.001,
                confirmations: this.ethereumConfig.confirmations, blockTime: 12,
                explorers: this.ethereumConfig.explorers
            },
            bsc: {
                id: 'bsc', name: 'BNB Smart Chain', symbol: 'BNB', icon: '🟡', enabled: true,
                decimals: 18, minAmount: 0.01, maxAmount: 10000, fee: 0.0005,
                confirmations: this.bscConfig.confirmations, blockTime: 3,
                explorers: this.bscConfig.explorers
            },
            polygon: {
                id: 'polygon', name: 'Polygon', symbol: 'MATIC', icon: '🟣', enabled: true,
                decimals: 18, minAmount: 0.01, maxAmount: 10000, fee: 0.0005,
                confirmations: this.polygonConfig.confirmations, blockTime: 2,
                explorers: this.polygonConfig.explorers
            },
            // ARB é um token ERC-20, não a moeda nativa da Arbitrum (que é ETH).
            // A verificação de depósito aqui só cobre moeda nativa, então a Arbitrum
            // fica desativada até existir verificação de ERC-20.
            arbitrum: {
                id: 'arbitrum', name: 'Arbitrum', symbol: 'ARB', icon: '🔵', enabled: false,
                decimals: 18, minAmount: 0.01, maxAmount: 10000, fee: 0.0003,
                confirmations: this.arbitrumConfig.confirmations, blockTime: 0.25,
                explorers: this.arbitrumConfig.explorers
            },
            solana: {
                id: 'solana', name: 'Solana', symbol: 'SOL', icon: '🟢', enabled: true,
                decimals: 9, minAmount: 0.01, maxAmount: 100000, fee: 0.0001,
                confirmations: this.solanaConfig.confirmations, blockTime: 0.4,
                explorers: this.solanaConfig.explorers
            },
            bradicoin: {
                id: 'bradicoin', name: 'Bradicoin', symbol: 'BRD', icon: '🔴', enabled: true,
                decimals: 8, minAmount: 1, maxAmount: 1000000, fee: 0.001,
                confirmations: 10, blockTime: 60, isNative: true,
                website: 'https://www.bradichain.com',
                explorers: { main: 'https://explorer.bradichain.com' }
            }
        };

        // ========== BRADICOIN NETWORK CONFIGURATION ==========
        this.networkConfig = {
            name: 'Bradicoin',
            tokenSymbol: 'BRD',
            website: 'https://www.bradichain.com',
            apiEndpoint: 'https://api.bradichain.com',
            explorerUrl: 'https://explorer.bradichain.com',
            bridgeUrl: 'https://bridge.bradichain.com',
            version: '3.0.0'
        };

        // Bridge Fee Configuration
        this.fees = { standard: 0.001, fast: 0.002, instant: 0.005 };

        // 1 BRD = X unidades da moeda destino.
        // VALORES DE EXEMPLO FIXOS: troque por um oráculo/preço real antes de usar
        // com valor real (taxas fixas permitem arbitragem contra a bridge).
        this.conversionRates = {
            BRD_to_BTC: 0.000001,
            BRD_to_ETH: 0.000015,
            BRD_to_SOL: 0.0005,
            BRD_to_MATIC: 0.01,
            BRD_to_BNB: 0.00008,
            BRD_to_ARB: 0.00012
        };
    }

    // ========== INTERNOS ==========

    #log(message) {
        this.logger.log(`[Bradicoin Bridge] ${message}`);
    }

    #touch(swap) {
        if (!this.onSwapChange) return;
        try {
            Promise.resolve(this.onSwapChange({ ...swap })).catch((err) => {
                this.logger.error('[Bradicoin Bridge] onSwapChange falhou:', err?.message || err);
            });
        } catch (err) {
            this.logger.error('[Bradicoin Bridge] onSwapChange falhou:', err?.message || err);
        }
    }

    // Fila por chave: serializa operações de saldo do mesmo endereço.
    async #withLock(key, fn) {
        const previous = this.#locks.get(key) ?? Promise.resolve();
        let release;
        const next = new Promise((resolve) => { release = resolve; });
        const tail = previous.then(() => next);
        this.#locks.set(key, tail);
        await previous;
        try {
            return await fn();
        } finally {
            release();
            if (this.#locks.get(key) === tail) this.#locks.delete(key);
        }
    }

    #getChain(id) {
        return typeof id === 'string' && Object.hasOwn(this.supportedChains, id)
            ? this.supportedChains[id]
            : null;
    }

    #chainConfig(chain) {
        const map = {
            bitcoin: this.bitcoinConfig, ethereum: this.ethereumConfig, bsc: this.bscConfig,
            polygon: this.polygonConfig, arbitrum: this.arbitrumConfig, solana: this.solanaConfig
        };
        return Object.hasOwn(map, chain) ? map[chain] : null;
    }

    #depositAddress(chain) {
        const cfg = this.#chainConfig(chain);
        if (!cfg) return '';
        return cfg.bridgeAddress || cfg.bridgeContract || '';
    }

    #hasDepositAddress(chain) {
        const addr = this.#depositAddress(chain);
        return Boolean(addr) && ADDRESS_VALIDATORS[chain](addr);
    }

    #assertAddress(chain, address, label) {
        if (typeof address !== 'string' || !ADDRESS_VALIDATORS[chain]?.(address)) {
            throw new Error(`Invalid ${label} address for ${chain}`);
        }
    }

    #txKey(chain, txHash) {
        if (typeof txHash !== 'string' || !TX_VALIDATORS[chain]?.test(txHash)) {
            throw new Error(`Invalid ${chain} transaction hash`);
        }
        return `${chain}:${chain === 'solana' ? txHash : txHash.toLowerCase()}`;
    }

    #getRate(symbol) {
        const rate = this.conversionRates[`BRD_to_${symbol}`];
        if (!Number.isFinite(rate) || rate <= 0) {
            throw new Error(`Conversion rate for ${symbol} is not available`);
        }
        return rate;
    }

    #requireSwap(swapId) {
        const swap = typeof swapId === 'string' ? this.swaps.get(swapId) : null;
        if (!swap) throw new Error(`Swap ${swapId} not found`);
        return swap;
    }

    #assertSwapCapacity(address) {
        let active = 0;
        for (const swap of this.swaps.values()) {
            if (ACTIVE_STATUSES.has(swap.status) &&
                (swap.fromAddress === address || swap.toAddress === address)) {
                active++;
            }
        }
        if (active >= this.maxActiveSwapsPerAddress) {
            throw new Error('Too many active swaps for this address');
        }
    }

    #pollIntervalMs(chain) {
        const blockTime = this.supportedChains[chain]?.blockTime ?? 10;
        return Math.min(Math.max(blockTime * 1000, 2000), 30_000);
    }

    async #rpc(url, method, params = []) {
        if (!url) throw new Error(`RPC URL not configured for ${method}`);
        const { data } = await this.http.post(url, { jsonrpc: '2.0', id: 1, method, params });
        if (data?.error) throw new Error(`RPC ${method} failed: ${data.error.message}`);
        return data?.result;
    }

    #toResponse(swap, extra = {}) {
        return {
            success: true,
            swapId: swap.id,
            type: swap.type,
            fromChain: swap.fromChain,
            toChain: swap.toChain,
            fromAddress: swap.fromAddress,
            toAddress: swap.toAddress,
            amount: swap.amount,
            token: swap.token,
            targetToken: swap.targetToken,
            receiveAmount: swap.receiveAmount,
            fee: swap.fee,
            status: swap.status,
            conversionRate: swap.rate,
            estimatedTime: this.getEstimatedTime(swap.fromChain, swap.toChain),
            createdAt: new Date(swap.createdAt).toISOString(),
            expiresAt: new Date(swap.expiresAt).toISOString(),
            bridgeUrl: `${this.networkConfig.bridgeUrl}/swap/${swap.id}`,
            website: this.networkConfig.website,
            ...extra
        };
    }

    // ========== LEITURA DE REDES EXTERNAS ==========

    // Retorna { found, success, confirmations, senders[], received (BigInt, unidades atômicas) }
    async #inspectDeposit(chain, txHash) {
        const kind = CHAIN_KIND[chain];
        const cfg = this.#chainConfig(chain);
        const deposit = this.#depositAddress(chain);

        if (kind === 'utxo') {
            const base = cfg.mempoolUrl;
            let tx;
            try {
                ({ data: tx } = await this.http.get(`${base}/tx/${txHash}`));
            } catch (err) {
                if (err.response?.status === 404) return { found: false };
                throw err;
            }

            let confirmations = 0;
            if (tx.status?.confirmed) {
                // A API do mempool não retorna "confirmations": calcula pela altura do bloco.
                const { data: tip } = await this.http.get(`${base}/blocks/tip/height`);
                confirmations = Math.max(0, Number(tip) - Number(tx.status.block_height) + 1);
            }

            let received = 0n;
            for (const out of tx.vout || []) {
                if (sameAddress(chain, out.scriptpubkey_address, deposit)) received += BigInt(out.value);
            }
            const senders = (tx.vin || []).map((i) => i.prevout?.scriptpubkey_address).filter(Boolean);
            return { found: true, success: true, confirmations, senders, received };
        }

        if (kind === 'evm') {
            const tx = await this.#rpc(cfg.rpcUrl, 'eth_getTransactionByHash', [txHash]);
            if (!tx) return { found: false };
            if (!tx.blockNumber) {
                return { found: true, success: null, confirmations: 0, senders: [tx.from], received: 0n };
            }
            const receipt = await this.#rpc(cfg.rpcUrl, 'eth_getTransactionReceipt', [txHash]);
            if (!receipt) return { found: true, success: null, confirmations: 0, senders: [tx.from], received: 0n };

            const latest = BigInt(await this.#rpc(cfg.rpcUrl, 'eth_blockNumber'));
            const confirmations = Number(latest - BigInt(tx.blockNumber) + 1n);
            return {
                found: true,
                success: receipt.status === '0x1',
                confirmations: Math.max(0, confirmations),
                senders: [tx.from],
                received: sameAddress(chain, tx.to, deposit) ? BigInt(tx.value) : 0n
            };
        }

        // Solana
        const statuses = await this.#rpc(cfg.rpcUrl, 'getSignatureStatuses', [[txHash], { searchTransactionHistory: true }]);
        const status = statuses?.value?.[0];
        if (!status) return { found: false };

        const confirmations = status.confirmationStatus === 'finalized'
            ? Number.MAX_SAFE_INTEGER
            : (status.confirmations ?? 0);
        if (status.err) return { found: true, success: false, confirmations, senders: [], received: 0n };

        const tx = await this.#rpc(cfg.rpcUrl, 'getTransaction', [
            txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }
        ]);
        if (!tx) return { found: false };

        const keys = tx.transaction?.message?.accountKeys || [];
        const index = keys.findIndex((k) => k.pubkey === deposit);
        let received = 0n;
        if (index >= 0) {
            const delta = BigInt(tx.meta.postBalances[index]) - BigInt(tx.meta.preBalances[index]);
            received = delta > 0n ? delta : 0n;
        }
        const senders = keys.filter((k) => k.signer).map((k) => k.pubkey);
        return { found: true, success: true, confirmations, senders, received };
    }

    // Confere se o depósito corresponde ao swap. Erros com .permanent não adiantam tentar de novo.
    async #verifyDeposit(swap, txHash) {
        const chain = this.supportedChains[swap.fromChain];
        const info = await this.#inspectDeposit(swap.fromChain, txHash);

        if (!info.found) return { ok: false, confirmations: 0 };
        if (info.success === false) throw permanentError('Deposit transaction failed on-chain');
        if (info.success === null) return { ok: false, confirmations: 0 };

        if (info.received < toAtomic(swap.amount, chain.decimals)) {
            throw permanentError('Deposit to the bridge address is lower than the swap amount');
        }
        if (!info.senders.some((s) => sameAddress(swap.fromChain, s, swap.fromAddress))) {
            throw permanentError('Deposit was not sent from the swap source address');
        }

        return { ok: info.confirmations >= chain.confirmations, confirmations: info.confirmations };
    }

    // ========== BITCOIN INTEGRATION ==========

    async getBitcoinBalance(address) {
        this.#assertAddress('bitcoin', address, 'Bitcoin');
        // Erros de rede agora são propagados (antes retornavam saldo 0, o que mascarava falhas).
        const { data } = await this.http.get(`${this.bitcoinConfig.mempoolUrl}/address/${address}`);
        const balanceSat = data.chain_stats.funded_txo_sum - data.chain_stats.spent_txo_sum;
        return { address, balanceBTC: balanceSat / 1e8, symbol: 'BTC' };
    }

    async getBitcoinTransaction(txId) {
        this.#txKey('bitcoin', txId);
        const info = await this.#inspectDeposit('bitcoin', txId);
        if (!info.found) throw new Error(`Bitcoin transaction ${txId} not found`);
        return { txid: txId, confirmations: info.confirmations };
    }

    // ========== SALDOS EVM / SOLANA ==========

    async #getEvmBalance(chain, address) {
        this.#assertAddress(chain, address, this.supportedChains[chain].name);
        const hex = await this.#rpc(this.#chainConfig(chain).rpcUrl, 'eth_getBalance', [address, 'latest']);
        return fromAtomic(BigInt(hex), 18);
    }

    async getEthereumBalance(address) {
        return { address, balanceETH: await this.#getEvmBalance('ethereum', address), symbol: 'ETH' };
    }

    async getPolygonBalance(address) {
        return { address, balanceMATIC: await this.#getEvmBalance('polygon', address), symbol: 'MATIC' };
    }

    async getBscBalance(address) {
        return { address, balanceBNB: await this.#getEvmBalance('bsc', address), symbol: 'BNB' };
    }

    async getArbitrumBalance(address) {
        // Saldo da moeda nativa (ETH) na Arbitrum; ARB é um token ERC-20.
        return { address, balanceARB: await this.#getEvmBalance('arbitrum', address), symbol: 'ARB' };
    }

    async getSolanaBalance(address) {
        this.#assertAddress('solana', address, 'Solana');
        const result = await this.#rpc(this.solanaConfig.rpcUrl, 'getBalance', [address]);
        return { address, balanceSOL: fromAtomic(BigInt(result.value), 9), symbol: 'SOL' };
    }

    // ========== CONFIRMAÇÕES (bloqueantes, com timeout) ==========

    // Espera real por confirmações na rede de origem. Para uso em scripts/jobs;
    // as rotas HTTP devem usar confirmChainSwap (não bloqueante).
    async waitForConfirmations(chain, txHash, requiredConfirmations, { timeoutMs = 3_600_000, intervalMs } = {}) {
        if (!this.#getChain(chain) || chain === 'bradicoin') throw new Error(`Unsupported chain ${chain}`);
        this.#txKey(chain, txHash);

        const required = Number.isFinite(requiredConfirmations)
            ? requiredConfirmations
            : this.supportedChains[chain].confirmations;
        const interval = intervalMs ?? this.#pollIntervalMs(chain);
        const deadline = Date.now() + timeoutMs;

        for (;;) {
            try {
                const info = await this.#inspectDeposit(chain, txHash);
                if (info.found && info.success === false) throw permanentError('Transaction failed on-chain');
                const confirmations = info.found ? info.confirmations : 0;
                this.#log(`${this.supportedChains[chain].symbol} confirmations: ${Math.min(confirmations, required)}/${required}`);
                if (info.found && info.success && confirmations >= required) {
                    return { confirmed: true, confirmations };
                }
            } catch (err) {
                if (err.permanent) throw err;
                this.logger.warn(`[Bradicoin Bridge] ${chain} check failed: ${err.message}`);
            }
            if (Date.now() + interval > deadline) {
                throw new Error(`Timed out waiting for ${chain} confirmations`);
            }
            await sleep(interval);
        }
    }

    waitForBitcoinConfirmations(txId, required = 6) { return this.waitForConfirmations('bitcoin', txId, required); }
    waitForEthereumConfirmations(txId, required = 12) { return this.waitForConfirmations('ethereum', txId, required); }
    waitForSolanaConfirmations(txId, required = 32) { return this.waitForConfirmations('solana', txId, required); }
    waitForPolygonConfirmations(txId, required = 30) { return this.waitForConfirmations('polygon', txId, required); }
    waitForBscConfirmations(txId, required = 15) { return this.waitForConfirmations('bsc', txId, required); }
    waitForArbitrumConfirmations(txId, required = 20) { return this.waitForConfirmations('arbitrum', txId, required); }

    // ========== BRADICOIN (BRD) INTEGRATION ==========

    getBrdBalance(address) {
        return this.getBalance(address);
    }

    // Trava BRD verificando o saldo e debitando de forma atômica por endereço.
    async lockBrdTokens(address, amount) {
        this.#assertAddress('bradicoin', address, 'Bradicoin');
        const value = parseAmount(amount);

        return this.#withLock(`bal:${address}`, async () => {
            const balance = await this.getBalance(address);
            if (balance < value) {
                throw new Error(`Insufficient BRD balance. Required: ${value}, Available: ${balance}`);
            }
            await this.deductBalance(address, value);
            this.#log(`Locked ${value} BRD from ${address}`);
            return { success: true, lockedAmount: value };
        });
    }

    async releaseBrdTokens(address, amount) {
        this.#assertAddress('bradicoin', address, 'Bradicoin');
        const value = parseAmount(amount);

        return this.#withLock(`bal:${address}`, async () => {
            await this.addBalance(address, value);
            this.#log(`Released ${value} BRD to ${address}`);
            return { success: true, releasedAmount: value };
        });
    }

    // ========== BRD TO ANY CHAIN SWAP ==========

    async swapBrdToChain(fromChain, toChain, fromAddress, toAddress, amountBRD) {
        if (fromChain !== 'bradicoin') {
            throw new Error('From chain must be bradicoin for BRD swap');
        }

        const targetChain = this.#getChain(toChain);
        if (!targetChain || toChain === 'bradicoin' || !targetChain.enabled) {
            throw new Error(`Target chain ${toChain} is not supported or disabled`);
        }
        if (typeof this.payoutHandlers[toChain] !== 'function') {
            throw new Error(`Payouts to ${targetChain.name} are not available right now`);
        }

        const brd = this.supportedChains.bradicoin;
        const amount = parseAmount(amountBRD);
        if (amount < brd.minAmount) throw new Error(`Minimum amount is ${brd.minAmount} BRD`);
        if (amount > brd.maxAmount) throw new Error(`Maximum amount is ${brd.maxAmount} BRD`);

        this.#assertAddress('bradicoin', fromAddress, 'source');
        this.#assertAddress(toChain, toAddress, 'destination');
        this.#assertSwapCapacity(fromAddress);

        const rate = this.#getRate(targetChain.symbol);
        const fee = round8(amount * this.fees.standard);
        const receiveAmount = round8((amount - fee) * rate);
        if (receiveAmount <= 0) throw new Error('Amount is too small to be converted');

        // Debita antes de registrar; se falhar (saldo insuficiente), nenhum swap é criado.
        await this.lockBrdTokens(fromAddress, amount);

        const now = Date.now();
        const swap = {
            id: this.generateSwapId(),
            type: `brd_to_${toChain}`,
            fromChain: 'bradicoin',
            toChain,
            fromAddress,
            toAddress,
            amount,
            token: 'BRD',
            targetToken: targetChain.symbol,
            receiveAmount,
            rate,
            fee,
            status: STATUS.LOCKED,
            createdAt: now,
            lockedAt: now,
            expiresAt: now + this.swapTtlMs,
            network: this.networkConfig.name
        };
        this.swaps.set(swap.id, swap);
        this.#touch(swap);

        this.#log(`Swap initiated: ${amount} BRD → ${receiveAmount} ${targetChain.symbol}`);
        return this.#toResponse(swap);
    }

    // OPERAÇÃO ADMINISTRATIVA: proteja a rota que chama este método (admin/operador).
    async executeBrdSwap(swapId) {
        const swap = this.#requireSwap(swapId);

        if (swap.fromChain !== 'bradicoin' || swap.status !== STATUS.LOCKED) {
            throw new Error(`Swap cannot be executed (status: ${swap.status})`);
        }
        if (Date.now() > swap.expiresAt) {
            throw new Error('Swap has expired; cancel it to refund the locked BRD');
        }
        const payout = this.payoutHandlers[swap.toChain];
        if (typeof payout !== 'function') {
            throw new Error(`Payout handler not configured for ${swap.toChain}`);
        }

        swap.status = STATUS.PROCESSING; // impede execução concorrente
        this.#touch(swap);

        let payoutTxHash;
        try {
            const result = await payout({
                swapId: swap.id,
                toChain: swap.toChain,
                toAddress: swap.toAddress,
                amount: swap.receiveAmount,
                token: swap.targetToken
            });
            payoutTxHash = typeof result === 'string' ? result : result?.txHash;
            if (!payoutTxHash) throw new Error('Payout handler did not return a transaction hash');
        } catch (err) {
            swap.status = STATUS.LOCKED;
            swap.lastError = err.message;
            this.#touch(swap);
            throw err;
        }

        swap.status = STATUS.COMPLETED;
        swap.completedAt = Date.now();
        swap.payoutTxHash = payoutTxHash;
        this.#touch(swap);

        this.#log(`Swap ${swap.id} executed`);
        return {
            success: true,
            swapId: swap.id,
            status: swap.status,
            amountSent: swap.receiveAmount,
            tokenSent: swap.targetToken,
            sentTo: swap.toAddress,
            payoutTxHash,
            completedAt: new Date(swap.completedAt).toISOString(),
            explorerUrl: `${this.networkConfig.explorerUrl}/swap/${swap.id}`
        };
    }

    // ========== ANY CHAIN TO BRD SWAP ==========

    async swapChainToBrd(fromChain, toChain, fromAddress, toAddress, amount) {
        if (toChain !== 'bradicoin') {
            throw new Error('To chain must be bradicoin for BRD swap');
        }

        const source = this.#getChain(fromChain);
        if (!source || fromChain === 'bradicoin' || !source.enabled) {
            throw new Error(`Source chain ${fromChain} is not supported or disabled`);
        }

        // Nunca instrui o usuário a depositar em um endereço não configurado.
        if (!this.#hasDepositAddress(fromChain)) {
            throw new Error(`Deposits from ${source.name} are not available right now`);
        }
        const depositAddress = this.#depositAddress(fromChain);

        const value = parseAmount(amount);
        if (value < source.minAmount) throw new Error(`Minimum amount for ${source.name} is ${source.minAmount} ${source.symbol}`);
        if (value > source.maxAmount) throw new Error(`Maximum amount for ${source.name} is ${source.maxAmount} ${source.symbol}`);

        this.#assertAddress(fromChain, fromAddress, 'source');
        this.#assertAddress('bradicoin', toAddress, 'destination');
        this.#assertSwapCapacity(toAddress);

        const rate = this.#getRate(source.symbol);
        const fee = round8(value * this.fees.standard);
        const receiveAmount = round8((value - fee) / rate);
        if (receiveAmount <= 0) throw new Error('Amount is too small to be converted');

        const now = Date.now();
        const swap = {
            id: this.generateSwapId(),
            type: `${fromChain}_to_brd`,
            fromChain,
            toChain: 'bradicoin',
            fromAddress,
            toAddress,
            amount: value,
            token: source.symbol,
            targetToken: 'BRD',
            receiveAmount,
            rate,
            fee,
            status: STATUS.PENDING,
            createdAt: now,
            expiresAt: now + this.swapTtlMs,
            network: this.networkConfig.name
        };
        this.swaps.set(swap.id, swap);
        this.#touch(swap);

        this.#log(`Swap initiated: ${value} ${source.symbol} → ${receiveAmount} BRD`);

        return this.#toResponse(swap, {
            depositAddress,
            instructions: [
                `Send exactly ${value} ${source.symbol} to: ${depositAddress}`,
                `The transaction must be sent from ${fromAddress}`,
                `Required confirmations: ${source.confirmations}`,
                'After sending, submit the transaction hash to confirm the swap'
            ]
        });
    }

    // Não bloqueante e idempotente: registra o txHash na primeira chamada e
    // reavalia o depósito a cada nova chamada até atingir as confirmações.
    async confirmChainSwap(swapId, txHash) {
        const swap = this.#requireSwap(swapId);

        if (swap.toChain !== 'bradicoin' || swap.fromChain === 'bradicoin') {
            throw new Error('Swap is not a chain → BRD swap');
        }

        if (swap.status === STATUS.PENDING) {
            if (Date.now() > swap.expiresAt) throw new Error('Swap has expired');

            const key = this.#txKey(swap.fromChain, txHash);
            if (this.usedTxHashes.has(key)) throw new Error('Transaction hash already used');

            this.usedTxHashes.add(key);
            swap.txHash = txHash;
            swap.txKey = key;
            swap.status = STATUS.CONFIRMING;
            swap.confirmedAt = Date.now();
            this.#touch(swap);
        } else if (swap.status === STATUS.CONFIRMING) {
            if (txHash && txHash !== swap.txHash) {
                throw new Error('A different transaction is already being confirmed for this swap');
            }
        } else if (swap.status === STATUS.COMPLETED) {
            return this.#confirmResponse(swap);
        } else {
            throw new Error(`Swap cannot be confirmed (status: ${swap.status})`);
        }

        let result;
        try {
            result = await this.#verifyDeposit(swap, swap.txHash);
        } catch (err) {
            if (err.permanent && swap.status === STATUS.CONFIRMING) {
                // Depósito inválido: libera o hash e volta para "pending".
                this.usedTxHashes.delete(swap.txKey);
                swap.txHash = null;
                swap.txKey = null;
                swap.status = STATUS.PENDING;
                this.#touch(swap);
            }
            throw err; // erros transitórios mantêm "confirming"; basta chamar de novo
        }

        if (!result.ok) {
            return this.#confirmResponse(swap, { confirmations: result.confirmations });
        }

        // Duas chamadas simultâneas: só a primeira passa daqui (sem await entre o if e a atribuição).
        if (swap.status !== STATUS.CONFIRMING) return this.#confirmResponse(swap);
        swap.status = STATUS.PROCESSING;
        this.#touch(swap);

        try {
            await this.releaseBrdTokens(swap.toAddress, swap.receiveAmount);
        } catch (err) {
            // Não se sabe se o crédito ocorreu: exige revisão manual (hash permanece bloqueado).
            swap.status = STATUS.FAILED;
            swap.lastError = err.message;
            this.#touch(swap);
            this.logger.error(`[Bradicoin Bridge] Swap ${swap.id} FAILED while crediting BRD: ${err.message}`);
            throw err;
        }

        swap.status = STATUS.COMPLETED;
        swap.completedAt = Date.now();
        this.#touch(swap);

        this.#log(`Swap ${swap.id} COMPLETED`);
        return this.#confirmResponse(swap, { confirmations: result.confirmations });
    }

    #confirmResponse(swap, extra = {}) {
        const required = this.supportedChains[swap.fromChain]?.confirmations ?? null;
        return {
            success: true,
            swapId: swap.id,
            txHash: swap.txHash || null,
            amount: swap.amount,
            receivedAmountBRD: swap.receiveAmount,
            status: swap.status,
            requiredConfirmations: required,
            ...(extra.confirmations !== undefined && {
                confirmations: Math.min(extra.confirmations, required ?? extra.confirmations)
            }),
            completedAt: swap.completedAt ? new Date(swap.completedAt).toISOString() : null,
            explorerUrl: `${this.networkConfig.explorerUrl}/swap/${swap.id}`
        };
    }

    // Para rodar em intervalo (ex.: setInterval): reavalia depósitos em "confirming".
    async processPendingDeposits() {
        let completed = 0;
        for (const swap of [...this.swaps.values()]) {
            if (swap.status !== STATUS.CONFIRMING) continue;
            try {
                const res = await this.confirmChainSwap(swap.id, swap.txHash);
                if (res.status === STATUS.COMPLETED) completed++;
            } catch (err) {
                this.logger.warn(`[Bradicoin Bridge] Swap ${swap.id}: ${err.message}`);
            }
        }
        return { completed };
    }

    // ========== GENERIC SWAP METHOD ==========

    async initiateSwap(fromChain, toChain, fromAddress, toAddress, amount) {
        if (fromChain === 'bradicoin' && toChain !== 'bradicoin') {
            return this.swapBrdToChain(fromChain, toChain, fromAddress, toAddress, amount);
        }
        if (fromChain !== 'bradicoin' && toChain === 'bradicoin') {
            return this.swapChainToBrd(fromChain, toChain, fromAddress, toAddress, amount);
        }
        throw new Error(`Invalid swap pair: ${fromChain} → ${toChain}. Use BRD as intermediary.`);
    }

    generateSwapId() {
        let id;
        do {
            id = `BRD_SWAP_${crypto.randomBytes(12).toString('hex')}`;
        } while (this.swaps.has(id));
        return id;
    }

    getEstimatedTime(fromChain, toChain) {
        const times = {
            bitcoin: '30-60 minutes',
            ethereum: '5-15 minutes',
            bsc: '2-5 minutes',
            polygon: '5-10 minutes',
            arbitrum: '2-8 minutes',
            solana: '30 seconds',
            bradicoin: '1-2 minutes'
        };
        const pick = (chain) => (Object.hasOwn(times, chain) ? times[chain] : '5-10 minutes');

        if (fromChain === 'bradicoin') return `~${pick(toChain)} total`;
        if (toChain === 'bradicoin') return `~${pick(fromChain)} total (including confirmations)`;
        return `${pick(fromChain)} + ${pick(toChain)}`;
    }

    // ========== GET SWAP STATUS ==========

    getSwapStatus(swapId) {
        const swap = this.#requireSwap(swapId);
        const source = this.supportedChains[swap.fromChain];
        const target = this.supportedChains[swap.toChain];
        const iso = (ts) => (ts ? new Date(ts).toISOString() : null);

        return {
            swapId: swap.id,
            type: swap.type,
            fromChain: { id: swap.fromChain, name: source?.name || swap.fromChain, symbol: source?.symbol || swap.token },
            toChain: { id: swap.toChain, name: target?.name || swap.toChain, symbol: target?.symbol || swap.targetToken },
            fromAddress: swap.fromAddress,
            toAddress: swap.toAddress,
            amount: swap.amount,
            receiveAmount: swap.receiveAmount,
            fee: swap.fee,
            status: swap.status,
            createdAt: iso(swap.createdAt),
            lockedAt: iso(swap.lockedAt),
            confirmedAt: iso(swap.confirmedAt),
            completedAt: iso(swap.completedAt),
            expiresAt: iso(swap.expiresAt),
            txHash: swap.txHash || null,
            payoutTxHash: swap.payoutTxHash || null,
            bridgeUrl: `${this.networkConfig.bridgeUrl}/swap/${swap.id}`,
            website: this.networkConfig.website
        };
    }

    // ========== BRIDGE STATISTICS ==========

    getBridgeStats() {
        const all = Array.from(this.swaps.values());
        const completed = all.filter((s) => s.status === STATUS.COMPLETED);
        const pending = all.filter((s) => ACTIVE_STATUSES.has(s.status));

        // Todos os volumes em BRD (antes somava moedas diferentes na mesma conta).
        const brdSide = (s) => (s.token === 'BRD' ? s.amount : s.receiveAmount);

        const volumeByChain = {};
        let totalVolumeBRD = 0;
        for (const swap of completed) {
            const chain = swap.fromChain === 'bradicoin' ? swap.toChain : swap.fromChain;
            const volume = brdSide(swap);
            totalVolumeBRD += volume;
            volumeByChain[chain] = (volumeByChain[chain] || 0) + volume;
        }

        return {
            network: this.networkConfig.name,
            tokenSymbol: this.networkConfig.tokenSymbol,
            website: this.networkConfig.website,
            totalSwaps: this.swaps.size,
            completedSwaps: completed.length,
            pendingSwaps: pending.length,
            totalVolumeBRD: round8(totalVolumeBRD),
            volumeByChain,
            supportedChains: Object.values(this.supportedChains).map((c) => ({
                id: c.id, name: c.name, symbol: c.symbol, enabled: c.enabled
            })),
            bridgeUrl: this.networkConfig.bridgeUrl,
            lastUpdated: new Date().toISOString()
        };
    }

    getSupportedChains() {
        const chains = Object.values(this.supportedChains).map((c) => ({
            id: c.id,
            name: c.name,
            symbol: c.symbol,
            icon: c.icon,
            enabled: c.enabled,
            minAmount: c.minAmount,
            maxAmount: c.maxAmount,
            fee: c.fee,
            confirmations: c.confirmations,
            blockTime: c.blockTime,
            depositsAvailable: c.isNative ? true : c.enabled && this.#hasDepositAddress(c.id),
            payoutsAvailable: c.isNative ? true : c.enabled && typeof this.payoutHandlers[c.id] === 'function'
        }));

        return {
            chains,
            count: chains.length,
            nativeToken: this.networkConfig.tokenSymbol,
            bridgeUrl: this.networkConfig.bridgeUrl,
            website: this.networkConfig.website
        };
    }

    getBridgeRates(fromChain, toChain, amount) {
        const source = this.#getChain(fromChain);
        const target = this.#getChain(toChain);
        if (!source || !target) throw new Error('Unsupported chain');

        const isBrdToChain = fromChain === 'bradicoin' && toChain !== 'bradicoin';
        const isChainToBrd = fromChain !== 'bradicoin' && toChain === 'bradicoin';
        if (!isBrdToChain && !isChainToBrd) {
            throw new Error(`Invalid swap pair: ${fromChain} → ${toChain}. Use BRD as intermediary.`);
        }

        const value = parseAmount(amount);
        const fee = round8(value * this.fees.standard);
        const receiveAmount = round8(value - fee);

        const rate = this.#getRate(isBrdToChain ? target.symbol : source.symbol);
        const conversionRate = isBrdToChain ? rate : 1 / rate;

        return {
            fromChain: { id: fromChain, name: source.name, symbol: source.symbol },
            toChain: { id: toChain, name: target.name, symbol: target.symbol },
            amount: value,
            amountSymbol: source.symbol,
            fee,
            feePercentage: this.fees.standard * 100,
            receiveAmount,
            receiveAmountConverted: round8(receiveAmount * conversionRate),
            receiveSymbol: target.symbol,
            conversionRate,
            estimatedTime: this.getEstimatedTime(fromChain, toChain),
            network: this.networkConfig.name,
            website: this.networkConfig.website,
            bridgeUrl: this.networkConfig.bridgeUrl
        };
    }

    // Exponha esta rota apenas ao dono do endereço (autenticação na API).
    getUserBridgeHistory(address) {
        if (typeof address !== 'string' || !address) throw new Error('Invalid address');

        const swaps = [];
        let totalBridgedBRD = 0;

        for (const swap of this.swaps.values()) {
            if (swap.fromAddress !== address && swap.toAddress !== address) continue;

            swaps.push({
                swapId: swap.id,
                type: swap.type,
                fromChain: swap.fromChain,
                toChain: swap.toChain,
                amount: swap.amount,
                amountSymbol: swap.token,
                receiveAmount: swap.receiveAmount,
                receiveSymbol: swap.targetToken || 'BRD',
                status: swap.status,
                createdAt: new Date(swap.createdAt).toISOString(),
                completedAt: swap.completedAt ? new Date(swap.completedAt).toISOString() : null,
                bridgeUrl: `${this.networkConfig.bridgeUrl}/swap/${swap.id}`
            });

            // Só swaps concluídos contam como volume efetivamente transferido.
            if (swap.status === STATUS.COMPLETED) {
                totalBridgedBRD += swap.token === 'BRD' ? swap.amount : swap.receiveAmount;
            }
        }

        return {
            address,
            swaps,
            count: swaps.length,
            totalBridgedBRD: round8(totalBridgedBRD),
            network: this.networkConfig.name,
            website: this.networkConfig.website
        };
    }

    // ========== ADAPTADOR DA BLOCKCHAIN ==========
    // A blockchain precisa expor getBalance, deductBalance e addBalance
    // (podem ser síncronos ou async). Se faltar algum, as operações falham
    // em vez de fingir que funcionaram.

    async getBalance(address) {
        if (typeof this.blockchain.getBalance !== 'function') {
            throw new Error('Blockchain adapter does not implement getBalance');
        }
        const balance = Number(await this.blockchain.getBalance(address));
        if (!Number.isFinite(balance)) throw new Error('Invalid balance returned by blockchain');
        return balance;
    }

    async deductBalance(address, amount) {
        if (typeof this.blockchain.deductBalance !== 'function') {
            throw new Error('Blockchain adapter does not implement deductBalance');
        }
        const result = await this.blockchain.deductBalance(address, amount);
        if (result === false) throw new Error('Blockchain rejected the balance deduction');
        return result;
    }

    async addBalance(address, amount) {
        if (typeof this.blockchain.addBalance !== 'function') {
            throw new Error('Blockchain adapter does not implement addBalance');
        }
        const result = await this.blockchain.addBalance(address, amount);
        if (result === false) throw new Error('Blockchain rejected the balance credit');
        return result;
    }

    // ========== EXPIRAÇÃO / MANUTENÇÃO ==========

    async cancelExpiredSwap(swapId) {
        const swap = this.#requireSwap(swapId);

        if (swap.status !== STATUS.PENDING && swap.status !== STATUS.LOCKED) {
            throw new Error(`Cannot cancel swap with status: ${swap.status}`);
        }
        if (Date.now() < swap.expiresAt) {
            throw new Error('Swap has not expired yet');
        }

        const needsRefund = swap.status === STATUS.LOCKED && swap.fromChain === 'bradicoin';
        const previousStatus = swap.status;

        swap.status = STATUS.PROCESSING; // impede reembolso duplicado ou execução simultânea
        this.#touch(swap);

        if (needsRefund) {
            try {
                await this.releaseBrdTokens(swap.fromAddress, swap.amount);
            } catch (err) {
                swap.status = previousStatus;
                this.#touch(swap);
                throw err;
            }
        }

        swap.status = STATUS.CANCELLED;
        swap.cancelledAt = Date.now();
        this.#touch(swap);

        return {
            success: true,
            swapId,
            status: STATUS.CANCELLED,
            refundAmount: needsRefund ? swap.amount : 0,
            refundToken: needsRefund ? swap.token : null,
            refundedTo: needsRefund ? swap.fromAddress : null
        };
    }

    // Cancela (e reembolsa) todos os swaps vencidos. Agende com setInterval.
    async expireStaleSwaps() {
        let cancelled = 0;
        for (const swap of [...this.swaps.values()]) {
            if ((swap.status === STATUS.PENDING || swap.status === STATUS.LOCKED) && Date.now() >= swap.expiresAt) {
                try {
                    await this.cancelExpiredSwap(swap.id);
                    cancelled++;
                } catch (err) {
                    this.logger.warn(`[Bradicoin Bridge] Could not cancel ${swap.id}: ${err.message}`);
                }
            }
        }
        return { cancelled };
    }

    // Remove swaps finalizados antigos. Os hashes usados são mantidos (proteção contra replay).
    pruneSwaps(maxAgeMs = 30 * DAY_MS) {
        const cutoff = Date.now() - maxAgeMs;
        let removed = 0;
        for (const [id, swap] of this.swaps) {
            if (!ACTIVE_STATUSES.has(swap.status) && swap.status !== STATUS.FAILED && swap.createdAt < cutoff) {
                this.swaps.delete(id);
                removed++;
            }
        }
        return { removed };
    }

    // ========== PERSISTÊNCIA ==========
    // Os swaps ficam em memória: grave exportState() (ou use onSwapChange) num banco
    // e restaure com loadState() ao iniciar, senão BRD travado se perde num restart.

    exportState() {
        return {
            swaps: Array.from(this.swaps.values()),
            usedTxHashes: Array.from(this.usedTxHashes)
        };
    }

    loadState(state) {
        if (!state || !Array.isArray(state.swaps)) throw new Error('Invalid bridge state');
        for (const swap of state.swaps) {
            if (swap && typeof swap.id === 'string') this.swaps.set(swap.id, swap);
        }
        for (const key of state.usedTxHashes || []) this.usedTxHashes.add(key);
        for (const swap of this.swaps.values()) {
            if (swap.txKey) this.usedTxHashes.add(swap.txKey);
        }
    }

    setConversionRates(rates) {
        for (const [key, value] of Object.entries(rates || {})) {
            if (!/^BRD_to_[A-Z]+$/.test(key) || !Number.isFinite(value) || value <= 0) {
                throw new Error(`Invalid conversion rate: ${key}`);
            }
            this.conversionRates[key] = value;
        }
    }
}

CrossChainBridge.STATUS = STATUS;

module.exports = CrossChainBridge;
