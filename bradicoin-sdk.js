// bradicoin-sdk.js
// ============================================
// Bradicoin SDK — v2.1
// ============================================
// Changelog v2.1:
//   + PaymentsClient (createPayment / getPayment) — Developer API
//   + AppsClient     (register / list / rotate / revoke)
//   + Constructor aceita apiKey (pk_live_...) além de authToken (JWT)
//   + Default apiUrl = https://bradicoin-api.onrender.com
// ============================================

const crypto = require('crypto');

// ============================================
// ERROS
// ============================================
class BradicoinError extends Error {
    constructor(message, code, details) {
        super(message);
        this.name = 'BradicoinError';
        this.code = code || 'UNKNOWN';
        this.details = details || null;
    }
}

// ============================================
// HTTP CLIENT
// ============================================
class HttpClient {
    constructor({ apiUrl, timeout = 30_000, headers = {} }) {
        if (!apiUrl) throw new Error('apiUrl obrigatório');
        this.apiUrl = apiUrl.replace(/\/$/, '');
        this.timeout = timeout;
        this.headers = {
            'Content-Type': 'application/json',
            'User-Agent': 'Bradicoin-SDK/2.1',
            ...headers
        };
        this.authToken = null;
    }

    setAuthToken(token) {
        this.authToken = token;
    }

    clearAuthToken() {
        this.authToken = null;
    }

    async request(method, path, { body = null, query = null, headers = {} } = {}) {
        let url = `${this.apiUrl}${path}`;

        if (query) {
            const qs = new URLSearchParams(
                Object.entries(query).filter(([, v]) => v !== undefined && v !== null)
            ).toString();
            if (qs) url += `?${qs}`;
        }

        const reqHeaders = { ...this.headers, ...headers };
        if (this.authToken) {
            reqHeaders['Authorization'] = `Bearer ${this.authToken}`;
        }

        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), this.timeout) : null;

        try {
            const res = await fetch(url, {
                method,
                headers: reqHeaders,
                body: body ? JSON.stringify(body) : undefined,
                signal: controller?.signal
            });

            const text = await res.text();
            let data;
            try {
                data = text ? JSON.parse(text) : {};
            } catch (_) {
                data = { raw: text };
            }

            if (!res.ok) {
                throw new BradicoinError(
                    data.error || data.message || `HTTP ${res.status}`,
                    data.code || `HTTP_${res.status}`,
                    data
                );
            }

            return data;
        } catch (e) {
            if (e.name === 'AbortError') {
                throw new BradicoinError('Timeout na requisição', 'TIMEOUT');
            }
            if (e instanceof BradicoinError) throw e;
            throw new BradicoinError(e.message, 'NETWORK_ERROR');
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    get(path, opts)    { return this.request('GET', path, opts); }
    post(path, opts)   { return this.request('POST', path, opts); }
    put(path, opts)    { return this.request('PUT', path, opts); }
    del(path, opts)    { return this.request('DELETE', path, opts); }
}

// ============================================
// WALLET (mantido)
// ============================================
class WalletClient {
    constructor(http) {
        this.http = http;
    }

    async getBalance(address) {
        const { data } = await this.http.get(`/api/v1/wallet/${address}/balance`);
        return data;
    }

    async getInfo(address) {
        const { data } = await this.http.get(`/api/v1/wallet/${address}`);
        return data;
    }

    async getHistory(address, { limit = 50, offset = 0 } = {}) {
        const { data } = await this.http.get(`/api/v1/wallet/${address}/history`, {
            query: { limit, offset }
        });
        return data;
    }

    async getStats() {
        const { data } = await this.http.get('/api/v1/wallet/stats');
        return data;
    }

    create() {
        const secp256k1 = require('@noble/secp256k1');
        const { keccak_256 } = require('@noble/hashes/sha3');
        const { bytesToHex } = require('@noble/hashes/utils');

        const privateKey = bytesToHex(secp256k1.utils.randomPrivateKey());
        const publicKey = bytesToHex(secp256k1.getPublicKey(privateKey, true));

        const pubKeyBytes = Buffer.from(publicKey, 'hex');
        const hash = keccak_256(pubKeyBytes);
        const addressBytes = hash.slice(-19);
        const address = 'Br' + bytesToHex(addressBytes).toLowerCase();

        return {
            address,
            publicKey,
            privateKey,
            warning: 'GUARDE A PRIVATE KEY! Ela nunca sai do seu dispositivo.'
        };
    }

    sign(message, privateKey) {
        const secp256k1 = require('@noble/secp256k1');
        const { sha256 } = require('@noble/hashes/sha2');
        const { utf8ToBytes } = require('@noble/hashes/utils');

        const msgBytes = typeof message === 'string' ? utf8ToBytes(message) : message;
        const hash = sha256(msgBytes);

        const pk = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
        const sig = secp256k1.sign(hash, pk);

        return sig.toCompactHex ? sig.toCompactHex() : Buffer.from(sig).toString('hex');
    }

    verify(message, signature, publicKey) {
        try {
            const secp256k1 = require('@noble/secp256k1');
            const { sha256 } = require('@noble/hashes/sha2');
            const { utf8ToBytes, hexToBytes } = require('@noble/hashes/utils');

            const msgBytes = typeof message === 'string' ? utf8ToBytes(message) : message;
            const hash = sha256(msgBytes);

            return secp256k1.verify(hexToBytes(signature), hash, publicKey);
        } catch (_) {
            return false;
        }
    }
}

// ============================================
// TRANSACTIONS (mantido)
// ============================================
class TransactionClient {
    constructor(http) {
        this.http = http;
    }

    async get(txHash) {
        const { data } = await this.http.get(`/api/v1/transaction/${txHash}`);
        return data;
    }

    async submit(signedTx) {
        return this.http.post('/api/v1/transaction/submit', { body: signedTx });
    }

    async getStats() {
        const { data } = await this.http.get('/api/v1/transaction/stats');
        return data;
    }
}

// ============================================
// 🆕 APPS — Developer API
// ============================================
class AppsClient {
    constructor(http) {
        this.http = http;
    }

    /**
     * Registra um app e devolve as chaves.
     * ⚠️ O `apiSecret` e o `webhookSecret` só aparecem UMA vez.
     */
    async register({ name, email, webhookUrl } = {}) {
        return this.http.post('/api/v1/apps', {
            body: { name, email, webhookUrl }
        });
    }

    /**
     * Lista apps. Sem `email` retorna todos (útil no painel admin).
     */
    async list({ email } = {}) {
        return this.http.get('/api/v1/apps', { query: { email } });
    }

    // ============ ADMIN ============
    async listAdmin() {
        return this.http.get('/api/v1/admin/apps');
    }

    async rotateSecret(appId) {
        return this.http.post(`/api/v1/admin/apps/${appId}/rotate`);
    }

    async revoke(appId) {
        return this.http.del(`/api/v1/admin/apps/${appId}`);
    }
}

// ============================================
// 🆕 PAYMENTS — Cobranças para lojas
// ============================================
class PaymentsClient {
    constructor(http) {
        this.http = http;
    }

    /**
     * Cria uma cobrança.
     * Requer que o SDK esteja autenticado com apiKey (pk_live_...) OU authToken (JWT).
     *
     * @example
     *   const sdk = new Bradicoin({ apiKey: 'pk_live_...' });
     *   const { data } = await sdk.payments.create({
     *     amount: '10',
     *     toAddress: 'BrXXXX',
     *     orderId: 'pedido-123',
     *     callbackUrl: 'https://minhaloja.com/webhook'
     *   });
     */
    async create({ amount, toAddress, callbackUrl, orderId, currency } = {}) {
        return this.http.post('/api/v1/payments', {
            body: { amount, toAddress, callbackUrl, orderId, currency }
        });
    }

    /**
     * Consulta o status de uma cobrança.
     */
    async get(paymentId) {
        return this.http.get(`/api/v1/payments/${paymentId}`);
    }

    /**
     * Aguarda um pagamento virar `confirmed` (polling).
     * @param {string} paymentId
     * @param {Object} [opts]
     * @param {number} [opts.pollIntervalMs=5000]
     * @param {number} [opts.timeoutMs=1800000] 30min
     * @param {Function} [opts.onUpdate]
     */
    async waitForConfirmation(paymentId, {
        pollIntervalMs = 5000,
        timeoutMs = 30 * 60 * 1000,
        onUpdate = () => {}
    } = {}) {
        const start = Date.now();
        let last = null;

        while (Date.now() - start < timeoutMs) {
            const res = await this.get(paymentId);
            const payment = res.data;

            if (payment.status !== last) {
                onUpdate(payment);
                last = payment.status;
            }

            if (payment.status === 'confirmed') return payment;
            if (payment.status === 'expired' || payment.status === 'failed') {
                throw new BradicoinError(`Pagamento ${payment.status}`, 'PAYMENT_' + payment.status.toUpperCase());
            }

            await new Promise(r => setTimeout(r, pollIntervalMs));
        }

        throw new BradicoinError('Timeout aguardando confirmação', 'PAYMENT_TIMEOUT');
    }
}

// ============================================
// ATOMIC SWAP (mantido — não mexi)
// ============================================
class AtomicSwapClient {
    constructor(http) {
        this.http = http;
        this.basePath = '/api/atomic-swap';
    }

    async listChains() { const { chains } = await this.http.get(`${this.basePath}/chains`); return chains; }
    async getConfig()  { const { config } = await this.http.get(`${this.basePath}/config`); return config; }
    async getStats()   { const { stats } = await this.http.get(`${this.basePath}/stats`); return stats; }

    generateSecret() {
        const secret = crypto.randomBytes(32).toString('hex');
        const { sha256 } = require('@noble/hashes/sha2');
        const { bytesToHex, utf8ToBytes } = require('@noble/hashes/utils');
        const hashlock = bytesToHex(sha256(utf8ToBytes(secret)));
        return { secret, hashlock };
    }

    hashSecret(secret) {
        const { sha256 } = require('@noble/hashes/sha2');
        const { bytesToHex, utf8ToBytes } = require('@noble/hashes/utils');
        return bytesToHex(sha256(utf8ToBytes(secret)));
    }

    verifySecret(secret, hashlock) {
        try { return this.hashSecret(secret).toLowerCase() === hashlock.toLowerCase(); }
        catch (_) { return false; }
    }

    async generateSecretRemote() { return this.http.post(`${this.basePath}/secret/generate`); }

    async lockHtlc({ sender, receiver, amount, hashlock, timelock, swapId }) {
        return this.http.post(`${this.basePath}/htlc/lock`, {
            body: { sender, receiver, amount, hashlock, timelock, swapId }
        });
    }
    async claimHtlc({ htlcId, preimage, claimer }) {
        return this.http.post(`${this.basePath}/htlc/claim`, { body: { htlcId, preimage, claimer } });
    }
    async refundHtlc({ htlcId, refunder }) {
        return this.http.post(`${this.basePath}/htlc/refund`, { body: { htlcId, refunder } });
    }
    async getHtlc(htlcId) { const { htlc } = await this.http.get(`${this.basePath}/htlc/${htlcId}`); return htlc; }
    async listHtlcs({ address, status, chain, limit = 50, offset = 0 } = {}) {
        return this.http.get(`${this.basePath}/htlc`, { query: { address, status, chain, limit, offset } });
    }

    async createOrder({ makerAddress, fromChain, toChain, fromAmount, toAmount, fromToken, toToken, timelockMaker, expiresInSeconds }) {
        return this.http.post(`${this.basePath}/order`, {
            body: { makerAddress, fromChain, toChain, fromAmount, toAmount, fromToken, toToken, timelockMaker, expiresInSeconds }
        });
    }
    async acceptOrder({ swapId, takerAddress }) {
        const { order } = await this.http.post(`${this.basePath}/order/accept`, { body: { swapId, takerAddress } });
        return order;
    }
    async makerLock({ swapId, makerAddress }) {
        return this.http.post(`${this.basePath}/order/maker-lock`, { body: { swapId, makerAddress } });
    }
    async takerLock({ swapId, takerAddress }) {
        return this.http.post(`${this.basePath}/order/taker-lock`, { body: { swapId, takerAddress } });
    }
    async revealPreimage({ swapId, makerAddress, secret }) {
        return this.http.post(`${this.basePath}/order/reveal`, { body: { swapId, makerAddress, secret } });
    }
    async takerClaim({ swapId, takerAddress }) {
        return this.http.post(`${this.basePath}/order/taker-claim`, { body: { swapId, takerAddress } });
    }
    async refundOrder({ swapId, caller }) {
        return this.http.post(`${this.basePath}/order/refund`, { body: { swapId, caller } });
    }
    async cancelOrder({ swapId, makerAddress }) {
        const { order } = await this.http.post(`${this.basePath}/order/cancel`, { body: { swapId, makerAddress } });
        return order;
    }
    async getOrder(swapId) { const { order } = await this.http.get(`${this.basePath}/order/${swapId}`); return order; }
    async listOrders({ status, fromChain, toChain, address, limit = 50, offset = 0 } = {}) {
        return this.http.get(`${this.basePath}/order`, { query: { status, fromChain, toChain, address, limit, offset } });
    }
    async getHistory({ address, limit = 50, offset = 0 }) {
        return this.http.get(`${this.basePath}/history`, { query: { address, limit, offset } });
    }

    async getOrderBookPairs() { const { pairs } = await this.http.get(`${this.basePath}/orderbook/pairs`); return pairs; }
    async getOrderBookStats() { const { stats } = await this.http.get(`${this.basePath}/orderbook/stats`); return stats; }
    async listOrderBookOrders() { const { orders } = await this.http.get(`${this.basePath}/orderbook/orders`); return orders; }
    async searchOrderBook({ fromChain, fromToken, toChain, toToken, maxResults = 20 }) {
        const { orders } = await this.http.post(`${this.basePath}/orderbook/search`, {
            body: { fromChain, fromToken, toChain, toToken, maxResults }
        });
        return orders;
    }
    async getGossipStats() { const { stats } = await this.http.get(`${this.basePath}/gossip/stats`); return stats; }
    async findMatches({ fromChain, fromToken, toChain, toToken, amountIn, maxResults = 10 }) {
        const { matches } = await this.http.post(`${this.basePath}/match/find`, {
            body: { fromChain, fromToken, toChain, toToken, amountIn, maxResults }
        });
        return matches;
    }
    async getTopPairs(limit = 20) {
        const { pairs } = await this.http.post(`${this.basePath}/match/top-pairs`, { body: { limit } });
        return pairs;
    }
    async publishOrder(opts) {
        return this.http.post(`${this.basePath}/order/publish`, { body: opts });
    }

    async runMakerFlow({ makerAddress, fromChain, toChain, fromAmount, toAmount, fromToken, toToken, pollIntervalMs = 10_000, timeoutMs = 60 * 60 * 1000, onProgress = () => {} }) {
        const start = Date.now();
        const log = (step, data) => onProgress({ step, data, elapsed: Date.now() - start });

        log('creating_order');
        const created = await this.createOrder({ makerAddress, fromChain, toChain, fromAmount, toAmount, fromToken, toToken });
        const { order, secret } = created;
        log('order_created', { swapId: order.swapId });

        log('waiting_taker');
        let currentOrder;
        while (Date.now() - start < timeoutMs) {
            currentOrder = await this.getOrder(order.swapId);
            if (currentOrder.status === 'matched') break;
            if (currentOrder.status === 'cancelled' || currentOrder.status === 'expired') {
                throw new BradicoinError(`Ordem ${currentOrder.status}`, 'ORDER_CLOSED');
            }
            await new Promise(r => setTimeout(r, pollIntervalMs));
        }
        log('taker_matched', { taker: currentOrder.taker.address });

        log('locking_funds');
        const lockResult = await this.makerLock({ swapId: order.swapId, makerAddress });
        log('funds_locked', lockResult);

        log('waiting_taker_lock');
        while (Date.now() - start < timeoutMs) {
            currentOrder = await this.getOrder(order.swapId);
            if (currentOrder.status === 'taker_locked') break;
            if (currentOrder.status === 'refunded') {
                throw new BradicoinError('Taker não travou a tempo', 'TAKER_TIMEOUT');
            }
            await new Promise(r => setTimeout(r, pollIntervalMs));
        }
        log('taker_locked');

        log('revealing_preimage');
        const revealResult = await this.revealPreimage({ swapId: order.swapId, makerAddress, secret });
        log('preimage_revealed', revealResult);

        log('waiting_completion');
        while (Date.now() - start < timeoutMs) {
            currentOrder = await this.getOrder(order.swapId);
            if (currentOrder.status === 'completed') break;
            await new Promise(r => setTimeout(r, pollIntervalMs));
        }
        log('completed');

        return { swapId: order.swapId, status: 'completed', finalOrder: currentOrder };
    }

    async runTakerFlow({ takerAddress, fromChain, fromToken, toChain, toToken, amountIn, minRate = null, pollIntervalMs = 10_000, timeoutMs = 60 * 60 * 1000, onProgress = () => {} }) {
        const start = Date.now();
        const log = (step, data) => onProgress({ step, data, elapsed: Date.now() - start });

        log('searching_orders');
        const matches = await this.findMatches({ fromChain, fromToken, toChain, toToken, amountIn, maxResults: 5 });
        if (matches.length === 0) throw new BradicoinError('Nenhuma ordem compatível encontrada', 'NO_MATCHES');

        let best = matches[0];
        if (minRate) {
            best = matches.find(m => m.effectiveRate >= minRate);
            if (!best) throw new BradicoinError(`Nenhuma ordem com rate >= ${minRate}`, 'NO_MATCHES');
        }
        log('match_found', { swapId: best.swapId, rate: best.effectiveRate });

        log('accepting_order');
        await this.acceptOrder({ swapId: best.swapId, takerAddress });
        log('order_accepted');

        log('waiting_maker_lock');
        let currentOrder;
        while (Date.now() - start < timeoutMs) {
            currentOrder = await this.getOrder(best.swapId);
            if (currentOrder.status === 'maker_locked') break;
            if (currentOrder.status === 'cancelled' || currentOrder.status === 'refunded') {
                throw new BradicoinError('Maker não travou', 'MAKER_TIMEOUT');
            }
            await new Promise(r => setTimeout(r, pollIntervalMs));
        }
        log('maker_locked');

        log('locking_funds');
        await this.takerLock({ swapId: best.swapId, takerAddress });
        log('funds_locked');

        log('waiting_preimage');
        while (Date.now() - start < timeoutMs) {
            currentOrder = await this.getOrder(best.swapId);
            if (currentOrder.preimage) break;
            await new Promise(r => setTimeout(r, pollIntervalMs));
        }
        log('preimage_revealed');

        log('claiming');
        const claimResult = await this.takerClaim({ swapId: best.swapId, takerAddress });
        log('completed');

        return { swapId: best.swapId, status: 'completed', claim: claimResult };
    }

    async watchOrder(swapId, { pollIntervalMs = 10_000, timeoutMs = 24 * 60 * 60 * 1000, onUpdate = () => {} } = {}) {
        const start = Date.now();
        let last = null;
        while (Date.now() - start < timeoutMs) {
            const order = await this.getOrder(swapId);
            if (JSON.stringify(order) !== JSON.stringify(last)) {
                onUpdate(order);
                last = order;
            }
            if (['completed', 'refunded', 'cancelled', 'expired'].includes(order.status)) return order;
            await new Promise(r => setTimeout(r, pollIntervalMs));
        }
        throw new BradicoinError('Timeout monitorando ordem', 'WATCH_TIMEOUT');
    }
}

// ============================================
// CLIENTE PRINCIPAL
// ============================================
class Bradicoin {
    /**
     * @param {Object} opts
     * @param {string} [opts.apiUrl='https://bradicoin-api.onrender.com']
     * @param {string} [opts.apiKey]      - pk_live_... (Developer API — lojas)
     * @param {string} [opts.authToken]   - JWT (usuários da wallet)
     * @param {number} [opts.timeout=30000]
     * @param {Object} [opts.headers]
     */
    constructor({ apiUrl = 'https://bradicoin-api.onrender.com', timeout = 30_000, headers = {}, apiKey = null, authToken = null } = {}) {
        this.http = new HttpClient({ apiUrl, timeout, headers });

        // Prioridade: apiKey > authToken
        if (apiKey) this.http.setAuthToken(apiKey);
        else if (authToken) this.http.setAuthToken(authToken);

        // Sub-clientes
        this.wallet       = new WalletClient(this.http);
        this.transactions = new TransactionClient(this.http);
        this.atomicSwap   = new AtomicSwapClient(this.http);
        this.apps         = new AppsClient(this.http);         // 🆕
        this.payments     = new PaymentsClient(this.http);     // 🆕
    }

    setApiKey(key)          { this.http.setAuthToken(key); }
    setAuthToken(token)     { this.http.setAuthToken(token); }
    clearAuthToken()        { this.http.clearAuthToken(); }

    // ============================================
    // HEALTH / STATS
    // ============================================
    async health()         { return this.http.get('/health'); }
    async healthDetailed() { return this.http.get('/health/detailed'); }
    async version()        { return this.http.get('/api/version').catch(() => ({ version: 'unknown' })); }

    async networkStats()   { const { data } = await this.http.get('/api/explorer/stats'); return data; }
    async recentTransactions(limit = 20) {
        const { data } = await this.http.get('/api/explorer/transactions', { query: { limit } });
        return data;
    }
    async listValidators() { const { data } = await this.http.get('/api/validator/list'); return data; }
}

// ============================================
// EXPORTS
// ============================================
module.exports = Bradicoin;
module.exports.Bradicoin        = Bradicoin;
module.exports.BradicoinError   = BradicoinError;
module.exports.HttpClient       = HttpClient;
module.exports.AtomicSwapClient = AtomicSwapClient;
module.exports.WalletClient     = WalletClient;
module.exports.TransactionClient= TransactionClient;
module.exports.AppsClient       = AppsClient;       // 🆕
module.exports.PaymentsClient   = PaymentsClient;   // 🆕
