'use strict';

// hash.js - Cryptographic hash functions for Bradicoin (v2)
// Place this file in the project root
//
// Requer Node 16.9+ (recomendado 18+).
//
// MUDANÇA IMPORTANTE: strings agora são sempre UTF-8, a menos que você indique
// outra codificação no parâmetro `inputEncoding` (ex.: 'hex'). Antes, qualquer
// string que "parecesse hex" (ex.: "1234", "cafe") era decodificada como bytes,
// o que gerava hashes diferentes do esperado. Se algum código seu depende do
// comportamento antigo, use: new HashManager({ legacyHexInput: true }).

const crypto = require('crypto');
const { promisify } = require('util');

const pbkdf2Async = promisify(crypto.pbkdf2);

const OUTPUT_ENCODINGS = new Set(['hex', 'base64', 'base64url', 'buffer']);
const INPUT_ENCODINGS = new Set(['utf8', 'hex', 'base64', 'base64url']);
const PBKDF2_DIGESTS = new Set(['sha256', 'sha512']);
const MAX_PBKDF2_ITERATIONS = 10_000_000;
const MAX_PBKDF2_KEY_LENGTH = 1024;
const DEFAULT_PBKDF2_ITERATIONS = 210_000; // OWASP (PBKDF2-HMAC-SHA512)

const HASH_LENGTHS = Object.freeze({
    sha256: 32,
    sha512: 64,
    ripemd160: 20,
    hash160: 20,
    hash256: 32,
    'hmac-sha256': 32,
    'hmac-sha512': 64
});

// Lista de métodos permitidos em verifyHash (evita chamar métodos arbitrários via this[nome]).
const VERIFIABLE_ALGORITHMS = Object.freeze({
    sha256: 'sha256',
    sha512: 'sha512',
    ripemd160: 'ripemd160',
    hash160: 'hash160',
    hash256: 'hash256'
});

// ---------- Helpers ----------

function hexToBuffer(str) {
    if (typeof str !== 'string') throw new TypeError('Hex input must be a string');
    const clean = /^0x/i.test(str) ? str.slice(2) : str;
    if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
        throw new TypeError('Invalid hex string');
    }
    return Buffer.from(clean, 'hex');
}

// Serialização JSON canônica: chaves ordenadas, sem espaços, valores inválidos rejeitados.
// JSON.stringify depende da ordem de inserção das chaves, então o mesmo objeto
// montado em ordem diferente gerava hashes diferentes.
function canonicalize(value, seen = new WeakSet()) {
    if (value === null) return 'null';

    switch (typeof value) {
        case 'string':
            return JSON.stringify(value);
        case 'number':
            if (!Number.isFinite(value)) throw new TypeError('Cannot serialize a non-finite number');
            return JSON.stringify(value);
        case 'boolean':
            return value ? 'true' : 'false';
        case 'bigint':
            return JSON.stringify(value.toString());
        case 'undefined':
        case 'function':
        case 'symbol':
            return undefined;
        default:
            break;
    }

    if (typeof value.toJSON === 'function') return canonicalize(value.toJSON(), seen);
    if (seen.has(value)) throw new TypeError('Cannot serialize a circular structure');

    seen.add(value);
    let out;
    if (Array.isArray(value)) {
        out = `[${value.map((item) => canonicalize(item, seen) ?? 'null').join(',')}]`;
    } else {
        const parts = [];
        for (const key of Object.keys(value).sort()) {
            const serialized = canonicalize(value[key], seen);
            if (serialized !== undefined) parts.push(`${JSON.stringify(key)}:${serialized}`);
        }
        out = `{${parts.join(',')}}`;
    }
    seen.delete(value);
    return out;
}

/**
 * HashManager class for Bradicoin
 * Provides all cryptographic hash functions needed for the wallet
 */
class HashManager {
    constructor(options = {}) {
        this.legacyHexInput = options.legacyHexInput === true;
        this.supportedAlgorithms = Object.freeze({
            SHA256: 'sha256',
            SHA512: 'sha512',
            RIPEMD160: 'ripemd160',
            HASH160: 'hash160', // Custom: SHA-256 + RIPEMD-160
            HASH256: 'hash256', // Custom: Double SHA-256
            HMAC_SHA256: 'hmac-sha256',
            HMAC_SHA512: 'hmac-sha512'
        });
    }

    // ========================================
    // 1. BASIC HASH FUNCTIONS
    // ========================================

    /**
     * SHA-256 hash
     * @param {Buffer|Uint8Array|string} data - Data to hash (strings are UTF-8 unless inputEncoding says otherwise)
     * @param {string} encoding - Output encoding ('hex', 'base64', 'base64url', 'buffer')
     * @param {string} inputEncoding - How to read string input ('utf8', 'hex', 'base64', 'base64url')
     * @returns {string|Buffer} - Hashed data
     */
    sha256(data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('SHA-256', encoding, () =>
            this._hash('sha256', this._toBuffer(data, inputEncoding)));
    }

    /**
     * SHA-512 hash
     */
    sha512(data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('SHA-512', encoding, () =>
            this._hash('sha512', this._toBuffer(data, inputEncoding)));
    }

    /**
     * RIPEMD-160 hash
     * (Em algumas builds do Node/OpenSSL 3 o RIPEMD-160 pode não estar disponível;
     * use selfTest() na inicialização para detectar isso.)
     */
    ripemd160(data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('RIPEMD-160', encoding, () =>
            this._hash('ripemd160', this._toBuffer(data, inputEncoding)));
    }

    // ========================================
    // 2. COMPOSITE HASH FUNCTIONS
    // ========================================

    /**
     * HASH160 = RIPEMD-160(SHA-256(data))
     * Used for Bitcoin/Bradicoin address generation
     * @returns {string|Buffer} - 20-byte hash
     */
    hash160(data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('HASH160', encoding, () => {
            const sha = this._hash('sha256', this._toBuffer(data, inputEncoding));
            return this._hash('ripemd160', sha);
        });
    }

    /**
     * HASH256 = SHA-256(SHA-256(data))
     * Used for checksums and transaction hashing
     * @returns {string|Buffer} - 32-byte hash
     */
    hash256(data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('HASH256', encoding, () => {
            const first = this._hash('sha256', this._toBuffer(data, inputEncoding));
            return this._hash('sha256', first);
        });
    }

    /**
     * HASH160 returning a Buffer (convenience method)
     */
    hash160Buffer(data, inputEncoding = 'utf8') {
        return this.hash160(data, 'buffer', inputEncoding);
    }

    /**
     * HASH256 returning a Buffer (convenience method)
     */
    hash256Buffer(data, inputEncoding = 'utf8') {
        return this.hash256(data, 'buffer', inputEncoding);
    }

    // ========================================
    // 3. HMAC FUNCTIONS
    // ========================================

    /**
     * HMAC-SHA256
     * @param {Buffer|string} key - Secret key
     * @param {Buffer|string} data - Data to authenticate
     * @param {string} encoding - Output encoding
     * @param {string} inputEncoding - How to read string key and data
     */
    hmacSha256(key, data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('HMAC-SHA256', encoding, () =>
            this._hmac('sha256', key, data, inputEncoding));
    }

    /**
     * HMAC-SHA512
     */
    hmacSha512(key, data, encoding = 'hex', inputEncoding = 'utf8') {
        return this._run('HMAC-SHA512', encoding, () =>
            this._hmac('sha512', key, data, inputEncoding));
    }

    // ========================================
    // 4. PBKDF2 FUNCTIONS
    // ========================================

    /**
     * PBKDF2 key derivation.
     * O padrão de iterações agora é 210000 (seguro para senhas). Para BIP39 use
     * bip39Seed(), que fixa 2048 iterações como manda o padrão.
     * Esta versão é síncrona e bloqueia o event loop; em servidores prefira pbkdf2Async().
     */
    pbkdf2(password, salt, iterations = DEFAULT_PBKDF2_ITERATIONS, keyLength = 64, digest = 'sha512', encoding = 'hex') {
        return this._run('PBKDF2', encoding, () => {
            const params = this._pbkdf2Params(password, salt, iterations, keyLength, digest);
            return crypto.pbkdf2Sync(params.password, params.salt, params.iterations, params.keyLength, params.digest);
        });
    }

    /**
     * PBKDF2 assíncrono (não bloqueia o event loop)
     */
    async pbkdf2Async(password, salt, iterations = DEFAULT_PBKDF2_ITERATIONS, keyLength = 64, digest = 'sha512', encoding = 'hex') {
        try {
            const params = this._pbkdf2Params(password, salt, iterations, keyLength, digest);
            const derived = await pbkdf2Async(params.password, params.salt, params.iterations, params.keyLength, params.digest);
            return this._formatOutput(derived, encoding);
        } catch (error) {
            throw new Error(`PBKDF2 failed: ${error.message}`, { cause: error });
        }
    }

    /**
     * BIP39 mnemonic → seed (2048 iterações, HMAC-SHA512, 64 bytes).
     * Mnemônico e passphrase são normalizados em NFKD, como exige o BIP39
     * (sem isso, passphrases com acentos geram seeds diferentes de outras carteiras).
     */
    bip39Seed(mnemonic, passphrase = '', encoding = 'hex') {
        const { phrase, salt } = this._bip39Inputs(mnemonic, passphrase);
        return this.pbkdf2(phrase, salt, 2048, 64, 'sha512', encoding);
    }

    async bip39SeedAsync(mnemonic, passphrase = '', encoding = 'hex') {
        const { phrase, salt } = this._bip39Inputs(mnemonic, passphrase);
        return this.pbkdf2Async(phrase, salt, 2048, 64, 'sha512', encoding);
    }

    // ========================================
    // 5. UTILITY FUNCTIONS
    // ========================================

    /**
     * Convert input to Buffer
     * @private
     */
    _toBuffer(data, inputEncoding = 'utf8') {
        if (!INPUT_ENCODINGS.has(inputEncoding)) {
            throw new TypeError(`Unsupported input encoding: ${inputEncoding}`);
        }

        if (Buffer.isBuffer(data)) return data;
        if (data instanceof Uint8Array) {
            return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        }
        if (data instanceof ArrayBuffer) return Buffer.from(data);

        if (typeof data === 'string') {
            if (inputEncoding === 'hex') return hexToBuffer(data);
            if (inputEncoding === 'utf8') {
                if (this.legacyHexInput && data.length > 0 && data.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(data)) {
                    return Buffer.from(data, 'hex');
                }
                return Buffer.from(data, 'utf8');
            }
            return Buffer.from(data, inputEncoding);
        }

        if (typeof data === 'number') {
            if (!Number.isFinite(data)) throw new TypeError('Cannot hash a non-finite number');
            return Buffer.from(String(data), 'utf8');
        }
        if (typeof data === 'bigint' || typeof data === 'boolean') {
            return Buffer.from(String(data), 'utf8');
        }

        throw new TypeError('Unsupported data type for hashing');
    }

    /**
     * Format output based on encoding
     * @private
     */
    _formatOutput(buffer, encoding) {
        if (!OUTPUT_ENCODINGS.has(encoding)) {
            throw new TypeError(`Unsupported encoding: ${encoding}`);
        }
        return encoding === 'buffer' ? buffer : buffer.toString(encoding);
    }

    /** @private */
    _hash(algorithm, buffer) {
        return crypto.createHash(algorithm).update(buffer).digest();
    }

    /** @private */
    _hmac(algorithm, key, data, inputEncoding) {
        return crypto
            .createHmac(algorithm, this._toBuffer(key, inputEncoding))
            .update(this._toBuffer(data, inputEncoding))
            .digest();
    }

    /**
     * Executa a operação e padroniza o erro (preservando a causa original).
     * @private
     */
    _run(label, encoding, fn) {
        if (!OUTPUT_ENCODINGS.has(encoding)) {
            throw new TypeError(`Unsupported encoding: ${encoding}`);
        }
        try {
            return this._formatOutput(fn(), encoding);
        } catch (error) {
            throw new Error(`${label} failed: ${error.message}`, { cause: error });
        }
    }

    /** @private */
    _kdfInput(value, label) {
        if (typeof value === 'string') return Buffer.from(value, 'utf8');
        if (Buffer.isBuffer(value)) return value;
        if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        throw new TypeError(`${label} must be a string or Buffer`);
    }

    /** @private */
    _pbkdf2Params(password, salt, iterations, keyLength, digest) {
        if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
            throw new RangeError(`iterations must be an integer between 1 and ${MAX_PBKDF2_ITERATIONS}`);
        }
        if (!Number.isInteger(keyLength) || keyLength < 1 || keyLength > MAX_PBKDF2_KEY_LENGTH) {
            throw new RangeError(`keyLength must be an integer between 1 and ${MAX_PBKDF2_KEY_LENGTH}`);
        }
        if (!PBKDF2_DIGESTS.has(digest)) {
            throw new TypeError(`Unsupported PBKDF2 digest: ${digest}`);
        }
        return {
            password: this._kdfInput(password, 'password'),
            salt: this._kdfInput(salt, 'salt'),
            iterations,
            keyLength,
            digest
        };
    }

    /** @private */
    _bip39Inputs(mnemonic, passphrase) {
        if (typeof mnemonic !== 'string' || mnemonic.trim() === '') {
            throw new TypeError('Mnemonic must be a non-empty string');
        }
        if (typeof passphrase !== 'string') {
            throw new TypeError('Passphrase must be a string');
        }
        const phrase = mnemonic.normalize('NFKD').trim().split(/\s+/).join(' ');
        return { phrase, salt: `mnemonic${passphrase.normalize('NFKD')}` };
    }

    /** Valor de comparação: strings são digests em hex. @private */
    _digestInput(value) {
        return typeof value === 'string' ? hexToBuffer(value) : this._toBuffer(value);
    }

    /**
     * Compare two hash values securely (timing-safe).
     * Strings são interpretadas como hex (digests); Buffers são usados como estão.
     * @returns {boolean} - True if equal
     */
    secureCompare(a, b) {
        try {
            const aBuffer = this._digestInput(a);
            const bBuffer = this._digestInput(b);
            if (aBuffer.length !== bBuffer.length) return false;
            return crypto.timingSafeEqual(aBuffer, bBuffer);
        } catch {
            return false;
        }
    }

    /**
     * Verify if a hash matches the expected value
     * @param {Buffer|string} data - Original data
     * @param {Buffer|string} expectedHash - Expected digest (hex string or Buffer)
     * @param {string} algorithm - 'sha256' | 'sha512' | 'ripemd160' | 'hash160' | 'hash256'
     * @param {string} inputEncoding - How to read `data` when it is a string
     * @returns {boolean} - True if hash matches
     */
    verifyHash(data, expectedHash, algorithm = 'sha256', inputEncoding = 'utf8') {
        try {
            const key = String(algorithm).toLowerCase();
            if (!Object.hasOwn(VERIFIABLE_ALGORITHMS, key)) return false;

            const calculated = this[VERIFIABLE_ALGORITHMS[key]](data, 'buffer', inputEncoding);
            return this.secureCompare(calculated, expectedHash);
        } catch {
            return false;
        }
    }

    // ========================================
    // 6. HASH FUNCTIONS FOR TRANSACTIONS
    // ========================================

    /**
     * Hash a transaction (HASH256 sobre JSON canônico).
     * @param {Object} transaction - Transaction data
     * @param {string} encoding - Output encoding
     * @param {Object} [options]
     * @param {boolean} [options.canonical=true] - false = JSON.stringify antigo (depende da ordem das chaves)
     * @param {string[]} [options.excludeFields=[]] - campos de topo ignorados (ex.: ['signature'] para o hash de assinatura)
     * @returns {string|Buffer} - Transaction hash
     */
    hashTransaction(transaction, encoding = 'hex', options = {}) {
        try {
            return this._hashObject(transaction, encoding, options);
        } catch (error) {
            throw new Error(`Transaction hashing failed: ${error.message}`, { cause: error });
        }
    }

    /**
     * Generate transaction ID (TXID)
     */
    generateTxId(transaction, encoding = 'hex', options = {}) {
        return this.hashTransaction(transaction, encoding, options);
    }

    /** @private */
    _hashObject(value, encoding, { canonical = true, excludeFields = [] } = {}) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new TypeError('Expected a plain object');
        }

        let target = value;
        if (excludeFields.length > 0) {
            target = { ...value };
            for (const field of excludeFields) delete target[field];
        }

        const serialized = canonical ? canonicalize(target) : JSON.stringify(target);
        if (typeof serialized !== 'string') throw new TypeError('Object cannot be serialized');

        // Buffer explícito: o texto nunca é reinterpretado como hex.
        return this.hash256(Buffer.from(serialized, 'utf8'), encoding);
    }

    // ========================================
    // 7. HASH FUNCTIONS FOR WALLETS
    // ========================================

    /**
     * Generate address hash from public key (HASH160)
     * @param {Buffer|string} publicKey - Public key (strings são hex por padrão)
     * @param {string} encoding - Output encoding
     * @param {string} inputEncoding - How to read a string public key
     * @returns {string|Buffer} - 20-byte hash
     */
    addressHash(publicKey, encoding = 'hex', inputEncoding = 'hex') {
        return this.hash160(publicKey, encoding, inputEncoding);
    }

    /**
     * Generate checksum for address (primeiros 4 bytes do HASH256)
     * @param {Buffer|string} payload - Payload (version + hash); strings são hex por padrão
     * @param {string} encoding - Output encoding
     * @param {string} inputEncoding - How to read a string payload
     * @returns {string|Buffer} - 4-byte checksum
     */
    checksumHash(payload, encoding = 'hex', inputEncoding = 'hex') {
        const hash = this.hash256(payload, 'buffer', inputEncoding);
        return this._formatOutput(hash.subarray(0, 4), encoding);
    }

    // ========================================
    // 8. HASH FUNCTIONS FOR BLOCKS
    // ========================================

    /**
     * Hash a block header (HASH256 sobre JSON canônico)
     * @param {Object} header - Block header data
     * @param {string} encoding - Output encoding
     * @param {Object} [options] - Mesmas opções de hashTransaction
     */
    hashBlockHeader(header, encoding = 'hex', options = {}) {
        try {
            return this._hashObject(header, encoding, options);
        } catch (error) {
            throw new Error(`Block header hashing failed: ${error.message}`, { cause: error });
        }
    }

    /**
     * Generate Merkle root from transactions
     * @param {Array<Object|Buffer|string>} transactions - Objetos de transação, ou hashes de 32 bytes (Buffer ou hex)
     * @param {string} encoding - Output encoding
     * @param {Object} [options]
     * @param {boolean} [options.rejectDuplicates=true] - Rejeita folhas repetidas. Como o último nó é
     *        duplicado em árvores ímpares, [a,b,c] e [a,b,c,c] geram a mesma raiz (CVE-2012-2459).
     * @returns {string|Buffer} - Merkle root hash
     */
    merkleRoot(transactions, encoding = 'hex', options = {}) {
        const { rejectDuplicates = true } = options;

        try {
            if (transactions === null || transactions === undefined || transactions.length === 0) {
                return this._formatOutput(Buffer.alloc(32), encoding);
            }
            if (!Array.isArray(transactions)) {
                throw new TypeError('Transactions must be an array');
            }

            let hashes = transactions.map((tx) => this._merkleLeaf(tx));

            if (rejectDuplicates) {
                const seen = new Set();
                for (const leaf of hashes) {
                    const key = leaf.toString('hex');
                    if (seen.has(key)) throw new Error('Duplicate transaction in Merkle tree');
                    seen.add(key);
                }
            }

            while (hashes.length > 1) {
                if (hashes.length % 2 !== 0) {
                    hashes.push(hashes[hashes.length - 1]);
                }
                const next = [];
                for (let i = 0; i < hashes.length; i += 2) {
                    next.push(this.hash256(Buffer.concat([hashes[i], hashes[i + 1]]), 'buffer'));
                }
                hashes = next;
            }

            return this._formatOutput(hashes[0], encoding);
        } catch (error) {
            throw new Error(`Merkle root generation failed: ${error.message}`, { cause: error });
        }
    }

    /** @private */
    _merkleLeaf(tx) {
        // Buffers vêm primeiro: antes, `typeof buffer === 'object'` fazia o Buffer
        // ser tratado como objeto de transação e serializado como JSON.
        if (Buffer.isBuffer(tx) || tx instanceof Uint8Array) {
            const buffer = this._toBuffer(tx);
            if (buffer.length !== 32) throw new TypeError('Merkle leaf hash must be 32 bytes');
            return buffer;
        }
        if (typeof tx === 'string') {
            const buffer = hexToBuffer(tx);
            if (buffer.length !== 32) throw new TypeError('Merkle leaf hash must be 32 bytes');
            return buffer;
        }
        if (tx !== null && typeof tx === 'object' && !Array.isArray(tx)) {
            return this.hashTransaction(tx, 'buffer');
        }
        throw new TypeError('Invalid Merkle leaf');
    }

    // ========================================
    // 9. FORMAT CONVERSION HELPERS
    // ========================================

    /**
     * Check if a string is valid hex (even length, at least one byte)
     */
    isHex(str) {
        return typeof str === 'string' && str.length > 0 && str.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(str);
    }

    /**
     * Get hash length in bytes for a given algorithm (0 if unknown)
     */
    getHashLength(algorithm) {
        if (typeof algorithm !== 'string') return 0;
        const key = algorithm.toLowerCase();
        return Object.hasOwn(HASH_LENGTHS, key) ? HASH_LENGTHS[key] : 0;
    }

    // ========================================
    // 10. SELF TEST
    // ========================================

    /**
     * Confere as funções contra vetores de teste conhecidos. Chame na inicialização
     * do servidor: detecta, por exemplo, um OpenSSL sem RIPEMD-160.
     * @returns {{ ok: boolean, failures: string[] }}
     */
    selfTest() {
        const failures = [];
        const check = (name, fn, expected) => {
            try {
                if (fn() !== expected) failures.push(`${name}: unexpected result`);
            } catch (error) {
                failures.push(`${name}: ${error.message}`);
            }
        };
        const abc = Buffer.from('abc', 'utf8');

        check('sha256', () => this.sha256(abc),
            'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
        check('sha512', () => this.sha512(abc),
            'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f');
        check('ripemd160', () => this.ripemd160(abc),
            '8eb208f7e05d987a9b044a8e98c6b087f15a0bfc');
        check('hmac-sha256', () => this.hmacSha256(
            Buffer.from('Jefe', 'utf8'), Buffer.from('what do ya want for nothing?', 'utf8')),
        '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');

        return { ok: failures.length === 0, failures };
    }
}

// Serialização canônica disponível para outros módulos
HashManager.canonicalize = canonicalize;

// Export class for use in the API
module.exports = HashManager;
