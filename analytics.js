'use strict';

// analytics.js
// Blockchain Analytics Module for Bradicoin API (v2)
//
// Compatível com a versão anterior: mesmos métodos públicos e mesmo formato
// de retorno. Requer Node 16.9+ (recomendado 18+).

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_ADDRESS_LENGTH = 128;

const DEFAULT_OPTIONS = Object.freeze({
    maxValueHistory: 1000,
    maxBlockTimeHistory: 100,
    maxSizeHistory: 1000,
    maxGasHistory: 1000,
    maxAddresses: 50_000,      // limite de endereços rastreados em memória
    retainDailyDays: 90,       // dias mantidos em dailyTransactions / dailyActiveAddresses
    retainHourlyHours: 72,     // horas mantidas em hourlyTransactions
    retainWeeks: 52,           // semanas mantidas em weeklyVolume
    staleBlockMs: 60_000,      // alerta se ficar mais que isso sem bloco novo
    highPendingThreshold: 100, // alerta de transações pendentes
    chainValidityTtlMs: 30_000 // cache do resultado de isChainValid()
});

const ADDRESS_SORTERS = Object.freeze({
    sent: (a, b) => b.sent - a.sent,
    received: (a, b) => b.received - a.received,
    total: (a, b) => (b.sent + b.received) - (a.sent + a.received),
    volume: (a, b) => (b.totalSent + b.totalReceived) - (a.totalSent + a.totalReceived)
});

const SEVERITY = Object.freeze(['healthy', 'warning', 'critical']);

// ---------- Helpers ----------

// Objeto sem protótipo: chaves vindas de usuário (ex.: endereços) como
// "__proto__" ou "constructor" não conseguem corromper o objeto.
const dict = () => Object.create(null);

const toFiniteNumber = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

// Converte parâmetros (muitas vezes strings de query) em inteiros seguros.
const clampInt = (value, fallback, min, max) => {
    const n = Math.trunc(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max);
};

// Todas as chaves de tempo usam UTC, de forma consistente.
const dayKey = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 10);   // YYYY-MM-DD
const hourKey = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 13);  // YYYY-MM-DDTHH

// Semana ISO 8601 (UTC), com zero à esquerda para ordenar corretamente.
function isoWeekKey(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return null;
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dayNum = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - dayNum);
    const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
    const week = Math.ceil(((t - yearStart) / DAY_MS + 1) / 7);
    return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function pushCapped(array, item, max) {
    array.push(item);
    if (array.length > max) array.splice(0, array.length - max);
}

function createEmptyMetrics() {
    return {
        dailyTransactions: dict(),
        hourlyTransactions: dict(),
        blockTimeHistory: [],
        transactionValueHistory: [],
        addressActivity: dict(),
        popularContracts: dict(), // reservado para uso futuro
        gasPriceHistory: [],
        dailyActiveAddresses: dict(),
        weeklyVolume: dict(),
        transactionSizeHistory: [],
        totals: { transactions: 0, volume: 0 } // acumulado desde o início/reset
    };
}

class BlockchainAnalytics {
    #options;
    #lastPrune = 0;
    #addressCount = 0;
    #txCountCache = { signature: null, value: 0 };
    #validity = { value: true, checkedAt: 0 };

    constructor(blockchain, options = {}) {
        if (!blockchain || typeof blockchain !== 'object') {
            throw new TypeError('BlockchainAnalytics: "blockchain" é obrigatório');
        }
        this.blockchain = blockchain;
        this.#options = { ...DEFAULT_OPTIONS, ...options };
        this.startTime = Date.now();
        this.metrics = createEmptyMetrics();
    }

    // ---------- Internos ----------

    #getChain() {
        const chain = this.blockchain?.chain;
        return Array.isArray(chain) ? chain : [];
    }

    #blockTimestamp(block) {
        const raw = block?.timestamp;
        if (raw === undefined || raw === null) return null;
        const ts = typeof raw === 'number' ? raw : Date.parse(raw);
        return Number.isFinite(ts) ? ts : null;
    }

    // Conta transações da chain com cache (evita percorrer a chain inteira a cada chamada).
    #countChainTransactions() {
        const chain = this.#getChain();
        const last = chain[chain.length - 1];
        const signature = `${chain.length}:${last?.hash ?? ''}`;
        if (this.#txCountCache.signature === signature) return this.#txCountCache.value;

        const value = chain.reduce((sum, block) => sum + (block?.transactions?.length || 0), 0);
        this.#txCountCache = { signature, value };
        return value;
    }

    // isChainValid() é O(n): resultado fica em cache por alguns segundos.
    // Se a função for assíncrona, o valor é atualizado em segundo plano.
    #getChainValidity() {
        const fn = this.blockchain?.isChainValid;
        if (typeof fn !== 'function') return true;

        const now = Date.now();
        if (now - this.#validity.checkedAt < this.#options.chainValidityTtlMs) {
            return this.#validity.value;
        }
        this.#validity.checkedAt = now;

        try {
            const result = fn.call(this.blockchain);
            if (result && typeof result.then === 'function') {
                result
                    .then((v) => { this.#validity.value = Boolean(v); })
                    .catch((err) => {
                        console.error('[Analytics] Erro em isChainValid:', err?.message || err);
                        this.#validity.value = false;
                    });
            } else {
                this.#validity.value = Boolean(result);
            }
        } catch (err) {
            console.error('[Analytics] Erro em isChainValid:', err?.message || err);
            this.#validity.value = false;
        }
        return this.#validity.value;
    }

    #normalizeAddress(address) {
        if (typeof address !== 'string') return null;
        const trimmed = address.trim();
        if (!trimmed || trimmed === 'system' || trimmed.length > MAX_ADDRESS_LENGTH) return null;
        return trimmed;
    }

    // Remove dados antigos para a memória não crescer sem limite.
    #prune(now) {
        if (now - this.#lastPrune < 10 * 60_000) return;
        this.#lastPrune = now;

        const { retainDailyDays, retainHourlyHours, retainWeeks } = this.#options;
        const m = this.metrics;

        const dayCutoff = dayKey(now - retainDailyDays * DAY_MS);
        for (const key of Object.keys(m.dailyTransactions)) {
            if (key < dayCutoff) delete m.dailyTransactions[key];
        }
        for (const key of Object.keys(m.dailyActiveAddresses)) {
            if (key < dayCutoff) delete m.dailyActiveAddresses[key];
        }

        const hourCutoff = hourKey(now - retainHourlyHours * HOUR_MS);
        for (const key of Object.keys(m.hourlyTransactions)) {
            if (key < hourCutoff) delete m.hourlyTransactions[key];
        }

        const weekKeys = Object.keys(m.weeklyVolume).sort();
        for (const key of weekKeys.slice(0, Math.max(0, weekKeys.length - retainWeeks))) {
            delete m.weeklyVolume[key];
        }
    }

    // Mantém no máximo `maxAddresses` endereços, descartando os menos recentes.
    #evictAddressesIfNeeded() {
        const max = this.#options.maxAddresses;
        if (this.#addressCount <= Math.ceil(max * 1.1)) return;

        const entries = Object.entries(this.metrics.addressActivity)
            .sort((a, b) => a[1].lastActive - b[1].lastActive);
        const toRemove = entries.length - max;
        for (let i = 0; i < toRemove; i++) {
            delete this.metrics.addressActivity[entries[i][0]];
        }
        this.#addressCount = entries.length - Math.max(0, toRemove);
    }

    // ---------- Registro de métricas ----------

    // Record a new transaction in metrics. Retorna true se foi registrada.
    recordTransaction(transaction) {
        if (!transaction || typeof transaction !== 'object') return false;

        const amount = toFiniteNumber(transaction.amount);
        if (amount === null || amount < 0) return false;

        const now = Date.now();
        const date = dayKey(now);
        const hour = hourKey(now);
        const from = this.#normalizeAddress(transaction.fromAddress);
        const to = this.#normalizeAddress(transaction.toAddress);
        const m = this.metrics;

        m.dailyTransactions[date] = (m.dailyTransactions[date] || 0) + 1;
        m.hourlyTransactions[hour] = (m.hourlyTransactions[hour] || 0) + 1;

        // Endereços ativos do dia
        if (!m.dailyActiveAddresses[date]) m.dailyActiveAddresses[date] = new Set();
        if (from) m.dailyActiveAddresses[date].add(from);
        if (to) m.dailyActiveAddresses[date].add(to);

        // Totais por endereço
        this.updateAddressActivity(from, 'sent', amount);
        this.updateAddressActivity(to, 'received', amount);

        // Histórico de valores (últimas N transações)
        pushCapped(m.transactionValueHistory, {
            amount,
            timestamp: now,
            transactionId: transaction.id ?? transaction.hash ?? null
        }, this.#options.maxValueHistory);

        // Totais acumulados (não dependem do limite do histórico)
        m.totals.transactions += 1;
        m.totals.volume += amount;

        // Volume semanal
        const weekKey = isoWeekKey(now);
        m.weeklyVolume[weekKey] = (m.weeklyVolume[weekKey] || 0) + amount;

        this.#prune(now);
        return true;
    }

    // Record block mining time
    recordBlockTime(blockIndex, miningTimeMs) {
        const timeMs = toFiniteNumber(miningTimeMs);
        if (timeMs === null || timeMs < 0) return false;

        pushCapped(this.metrics.blockTimeHistory, {
            blockIndex,
            timestamp: Date.now(),
            timeMs
        }, this.#options.maxBlockTimeHistory);
        return true;
    }

    // Record transaction size (number of inputs/outputs)
    recordTransactionSize(transactionId, size) {
        const n = toFiniteNumber(size);
        if (n === null || n < 0) return false;

        pushCapped(this.metrics.transactionSizeHistory, {
            transactionId,
            size: n,
            timestamp: Date.now()
        }, this.#options.maxSizeHistory);
        return true;
    }

    // Record gas price for transaction
    recordGasPrice(gasPrice, transactionId) {
        const price = toFiniteNumber(gasPrice);
        if (price === null || price < 0) return false;

        pushCapped(this.metrics.gasPriceHistory, {
            gasPrice: price,
            transactionId,
            timestamp: Date.now()
        }, this.#options.maxGasHistory);
        return true;
    }

    // Update address activity tracking
    updateAddressActivity(address, type, amount) {
        const addr = this.#normalizeAddress(address);
        const value = toFiniteNumber(amount);
        if (!addr || value === null) return;

        const activity = this.metrics.addressActivity;
        const now = Date.now();

        if (!activity[addr]) {
            activity[addr] = {
                sent: 0,
                received: 0,
                totalSent: 0,
                totalReceived: 0,
                lastActive: now,
                firstSeen: now
            };
            this.#addressCount++;
        }

        const entry = activity[addr];
        if (type === 'sent') {
            entry.sent++;
            entry.totalSent += value;
        } else {
            entry.received++;
            entry.totalReceived += value;
        }
        entry.lastActive = now;

        this.#evictAddressesIfNeeded();
    }

    // Get week key from date (ISO 8601, UTC)
    getWeekKey(date) {
        const ts = date instanceof Date ? date.getTime() : new Date(date).getTime();
        return isoWeekKey(ts);
    }

    // ---------- Consultas ----------

    // Get general blockchain statistics
    getGeneralStats() {
        const chain = this.#getChain();
        const uptime = Date.now() - this.startTime;

        return {
            uptime,
            uptimeHuman: this.formatUptime(uptime),
            totalBlocks: chain.length,
            totalTransactions: this.#countChainTransactions(),
            uniqueAddresses: this.#addressCount,
            averageBlockTime: this.getAverageBlockTime(),
            transactionsPerSecond: this.getTransactionsPerSecond(),
            networkHealth: this.checkNetworkHealth(),
            totalVolume: this.getTotalVolume(),
            averageTransactionValue: this.getAverageTransactionValue(),
            lastUpdated: new Date().toISOString()
        };
    }

    // Format uptime in human readable format
    formatUptime(ms) {
        const safeMs = Math.max(0, Number(ms) || 0);
        const seconds = Math.floor(safeMs / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);
        const days = Math.floor(hours / 24);

        if (days > 0) return `${days}d ${hours % 24}h`;
        if (hours > 0) return `${hours}h ${minutes % 60}m`;
        if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
        return `${seconds}s`;
    }

    // Get average block time
    getAverageBlockTime() {
        const history = this.metrics.blockTimeHistory;
        if (history.length === 0) return 0;
        const sum = history.reduce((acc, curr) => acc + curr.timeMs, 0);
        return Math.round(sum / history.length);
    }

    // Transações por segundo desde que este processo iniciou.
    // (Antes contava a chain inteira, inclusive blocos anteriores ao restart,
    // o que inflava o resultado.)
    getTransactionsPerSecond() {
        const uptimeSeconds = (Date.now() - this.startTime) / 1000;
        if (uptimeSeconds <= 0) return 0;

        const chain = this.#getChain();
        let count = 0;
        for (let i = chain.length - 1; i >= 0; i--) {
            const ts = this.#blockTimestamp(chain[i]);
            if (ts === null) continue;
            if (ts < this.startTime) break;
            count += chain[i]?.transactions?.length || 0;
        }
        return count / uptimeSeconds;
    }

    // Check network health status
    checkNetworkHealth() {
        const chain = this.#getChain();
        const isValid = this.#getChainValidity();
        const lastTs = this.#blockTimestamp(chain[chain.length - 1]) ?? this.startTime;
        const timeSinceLastBlock = Math.max(0, Date.now() - lastTs);
        const pendingCount = this.blockchain?.pendingTransactions?.length || 0;

        let level = 0; // 0 healthy, 1 warning, 2 critical
        const issues = [];

        if (!isValid) {
            level = Math.max(level, 2);
            issues.push('Blockchain validation failed');
        }
        if (timeSinceLastBlock > this.#options.staleBlockMs) {
            level = Math.max(level, 1);
            issues.push(`No new blocks for over ${Math.round(this.#options.staleBlockMs / 1000)} seconds`);
        }
        if (pendingCount > this.#options.highPendingThreshold) {
            level = Math.max(level, 1);
            issues.push(`High pending transactions: ${pendingCount}`);
        }

        return {
            status: SEVERITY[level],
            isChainValid: isValid,
            timeSinceLastBlock,
            pendingTransactions: pendingCount,
            issues
        };
    }

    // Volume total registrado desde o início/reset
    getTotalVolume() {
        return this.metrics.totals.volume;
    }

    // Valor médio por transação registrada
    getAverageTransactionValue() {
        const { transactions, volume } = this.metrics.totals;
        return transactions > 0 ? volume / transactions : 0;
    }

    // Get top addresses by activity
    getTopAddresses(limit = 10, sortBy = 'total') {
        const n = clampInt(limit, 10, 1, 100);
        const sorter = typeof sortBy === 'string' && Object.hasOwn(ADDRESS_SORTERS, sortBy)
            ? ADDRESS_SORTERS[sortBy]
            : ADDRESS_SORTERS.total;

        return Object.entries(this.metrics.addressActivity)
            .map(([address, stats]) => ({ address, ...stats }))
            .sort(sorter)
            .slice(0, n)
            .map((s) => ({
                address: s.address,
                sent: s.sent,
                received: s.received,
                totalTransactions: s.sent + s.received,
                totalSent: s.totalSent,
                totalReceived: s.totalReceived,
                totalVolume: s.totalSent + s.totalReceived,
                lastActive: new Date(s.lastActive).toISOString(),
                firstSeen: new Date(s.firstSeen).toISOString()
            }));
    }

    // Get daily activity for last N days (UTC)
    getDailyActivity(days = 7) {
        const n = clampInt(days, 7, 1, this.#options.retainDailyDays);
        const now = Date.now();
        const result = [];

        for (let i = n - 1; i >= 0; i--) {
            const date = dayKey(now - i * DAY_MS);
            result.push({
                date,
                transactions: this.metrics.dailyTransactions[date] || 0,
                activeAddresses: this.metrics.dailyActiveAddresses[date]?.size || 0
            });
        }
        return result;
    }

    // Get hourly activity for last 24 hours (UTC)
    getHourlyActivity() {
        const now = Date.now();
        const result = [];

        for (let i = 23; i >= 0; i--) {
            const ts = now - i * HOUR_MS;
            const d = new Date(ts);
            result.push({
                hour: d.getUTCHours(),
                date: dayKey(ts),
                transactions: this.metrics.hourlyTransactions[hourKey(ts)] || 0
            });
        }
        return result;
    }

    // Get weekly volume data (semanas mais recentes primeiro)
    getWeeklyVolume(weeks = 8) {
        const n = clampInt(weeks, 8, 1, this.#options.retainWeeks);
        return Object.keys(this.metrics.weeklyVolume)
            .sort()
            .reverse()
            .slice(0, n)
            .map((week) => ({ week, volume: this.metrics.weeklyVolume[week] }));
    }

    // Get block time history
    getBlockTimeHistory(limit = 20) {
        // slice(-0) devolveria o array inteiro; por isso o clamp mínimo de 1.
        const n = clampInt(limit, 20, 1, this.#options.maxBlockTimeHistory);
        return this.metrics.blockTimeHistory.slice(-n);
    }

    // Distribuição dos valores (últimas N transações registradas)
    getTransactionValueDistribution() {
        const distribution = {
            '0-10': 0,
            '10-100': 0,
            '100-1000': 0,
            '1000-10000': 0,
            '10000+': 0
        };

        for (const { amount } of this.metrics.transactionValueHistory) {
            if (amount < 10) distribution['0-10']++;
            else if (amount < 100) distribution['10-100']++;
            else if (amount < 1000) distribution['100-1000']++;
            else if (amount < 10000) distribution['1000-10000']++;
            else distribution['10000+']++;
        }
        return distribution;
    }

    // Get gas price statistics
    getGasPriceStats() {
        const history = this.metrics.gasPriceHistory;
        if (history.length === 0) {
            return { average: 0, min: 0, max: 0, count: 0, lastPrice: null };
        }

        // reduce em vez de Math.min(...array): sem risco de estourar a pilha
        let sum = 0;
        let min = Infinity;
        let max = -Infinity;
        for (const { gasPrice } of history) {
            sum += gasPrice;
            if (gasPrice < min) min = gasPrice;
            if (gasPrice > max) max = gasPrice;
        }

        return {
            average: sum / history.length,
            min,
            max,
            count: history.length,
            lastPrice: history[history.length - 1].gasPrice
        };
    }

    // Get complete analytics report
    getFullReport() {
        return {
            generatedAt: new Date().toISOString(),
            general: this.getGeneralStats(),
            topAddresses: this.getTopAddresses(10),
            dailyActivity: this.getDailyActivity(7),
            hourlyActivity: this.getHourlyActivity(),
            weeklyVolume: this.getWeeklyVolume(8),
            blockTimeHistory: this.getBlockTimeHistory(20),
            transactionDistribution: this.getTransactionValueDistribution(),
            gasPriceStats: this.getGasPriceStats(),
            averageTransactionValue: this.getAverageTransactionValue(),
            totalVolume: this.getTotalVolume()
        };
    }

    // Export metrics to JSON
    exportMetrics() {
        return JSON.stringify(this.getFullReport(), null, 2);
    }

    // Export raw metrics data
    exportRawMetrics() {
        // Sets não serializam em JSON: converte para arrays
        const exportData = {
            ...this.metrics,
            dailyActiveAddresses: Object.fromEntries(
                Object.entries(this.metrics.dailyActiveAddresses)
                    .map(([key, set]) => [key, Array.from(set)])
            )
        };
        return JSON.stringify(exportData, null, 2);
    }

    // Reset all metrics
    resetMetrics() {
        this.startTime = Date.now();
        this.metrics = createEmptyMetrics();
        this.#addressCount = 0;
        this.#lastPrune = 0;
        this.#txCountCache = { signature: null, value: 0 };
        console.log('[Analytics] All metrics have been reset');
    }

    // Get simple dashboard data (lightweight)
    getDashboardData() {
        const chain = this.#getChain();
        const lastBlock = chain[chain.length - 1];
        const lastTs = this.#blockTimestamp(lastBlock);
        const today = dayKey();
        const health = this.checkNetworkHealth();

        return {
            network: {
                height: chain.length,
                lastBlockHash: lastBlock?.hash || null,
                lastBlockTime: lastTs !== null ? new Date(lastTs).toISOString() : null,
                pendingTransactions: health.pendingTransactions
            },
            transactions: {
                total: this.#countChainTransactions(),
                today: this.metrics.dailyTransactions[today] || 0,
                averageValue: this.getAverageTransactionValue()
            },
            addresses: {
                total: this.#addressCount,
                activeToday: this.metrics.dailyActiveAddresses[today]?.size || 0
            },
            performance: {
                averageBlockTimeMs: this.getAverageBlockTime(),
                transactionsPerSecond: this.getTransactionsPerSecond(),
                networkHealth: health.status
            }
        };
    }
}

module.exports = BlockchainAnalytics;
