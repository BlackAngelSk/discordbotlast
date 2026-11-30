/**
 * API Key Manager
 * Manages API keys for the public REST API.
 * Keys are stored in data/apiKeys.json.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEYS_FILE = path.join(__dirname, '..', 'data', 'apiKeys.json');

/** @param {string} key */
function hashKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/** @param {string} key */
function previewKey(key) {
  return `${key.slice(0, 12)}...${key.slice(-4)}`;
}

class ApiKeyManager {
  /** @param {string} [keysFile] override for tests */
  constructor(keysFile = KEYS_FILE) {
    /** @type {string} */
    this.keysFile = keysFile;
    /** @type {Map<string, { keyHash: string, preview: string, name: string, guildIds: string[], scopes: string[], createdAt: string, lastUsedAt: string|null, requestCount: number }>} */
    this.keys = new Map();
    this.load();
  }

  load() {
    let migrated = false;
    try {
      if (fs.existsSync(this.keysFile)) {
        const raw = JSON.parse(fs.readFileSync(this.keysFile, 'utf8'));
        for (const entry of Object.values(raw)) {
          // Legacy files stored the key itself. Hash it in place and drop it:
          // a leaked data/apiKeys.json must not hand out working keys.
          let keyHash = entry.keyHash || null;
          let preview = entry.preview || null;
          if (!keyHash && typeof entry.key === 'string') {
            keyHash = hashKey(entry.key);
            preview = previewKey(entry.key);
            migrated = true;
          }
          if (!keyHash) continue;
          this.keys.set(keyHash, {
            keyHash,
            preview: preview || 'dbot_********',
            name: entry.name || 'Unnamed',
            guildIds: Array.isArray(entry.guildIds) ? entry.guildIds : [],
            scopes: Array.isArray(entry.scopes) ? entry.scopes : ['read'],
            createdAt: entry.createdAt || new Date().toISOString(),
            lastUsedAt: entry.lastUsedAt || null,
            requestCount: entry.requestCount || 0,
          });
        }
      }
    } catch (err) {
      console.error('Failed to load API keys:', err.message);
    }
    if (migrated) this.save();
  }

  save() {
    try {
      const dir = path.dirname(this.keysFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const obj = {};
      for (const [keyHash, value] of this.keys) {
        obj[keyHash] = value;
      }
      fs.writeFileSync(this.keysFile, JSON.stringify(obj, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save API keys:', err.message);
    }
  }

  /**
   * Generate a new API key. The plaintext key is returned once and never stored.
   */
  generateKey(name, guildIds = [], scopes = ['read']) {
    const key = `dbot_${crypto.randomBytes(32).toString('hex')}`;
    const keyHash = hashKey(key);
    const entry = {
      keyHash,
      preview: previewKey(key),
      name: name || 'Unnamed',
      guildIds: Array.isArray(guildIds) ? guildIds : [],
      scopes: Array.isArray(scopes) ? scopes : ['read'],
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      requestCount: 0,
    };
    this.keys.set(keyHash, entry);
    this.save();
    return { ...entry, key };
  }

  /**
   * Validate an API key and return its data, or null if invalid.
   */
  validate(key) {
    if (!key || typeof key !== 'string') return null;
    const entry = this.keys.get(hashKey(key));
    if (!entry) return null;
    return entry;
  }

  /**
   * Record a usage hit for the key.
   */
  recordUsage(key) {
    const entry = this.keys.get(hashKey(key));
    if (entry) {
      entry.lastUsedAt = new Date().toISOString();
      entry.requestCount++;
      // Don't save on every request for performance; periodic saves handled externally
    }
  }

  /**
   * Check if a key has access to a given scope.
   */
  hasScope(keyData, scope) {
    if (!keyData || !Array.isArray(keyData.scopes)) return false;
    return keyData.scopes.includes(scope) || keyData.scopes.includes('admin');
  }

  /**
   * Check if a key has access to a given guild.
   */
  hasGuildAccess(keyData, guildId) {
    if (!keyData) return false;
    // Empty guildIds means access to all guilds the bot is in
    if (keyData.guildIds.length === 0) return true;
    return keyData.guildIds.includes(guildId);
  }

  /**
   * Revoke an API key.
   */
  revoke(key) {
    const deleted = this.keys.delete(hashKey(key));
    if (deleted) this.save();
    return deleted;
  }

  /**
   * List all keys (without the full key value for security).
   */
  listKeys() {
    return Array.from(this.keys.values()).map((entry) => ({
      name: entry.name,
      keyPreview: entry.preview,
      guildIds: entry.guildIds,
      scopes: entry.scopes,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      requestCount: entry.requestCount,
    }));
  }
}

module.exports = new ApiKeyManager();
module.exports.ApiKeyManager = ApiKeyManager;
