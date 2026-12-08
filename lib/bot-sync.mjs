import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { avatarPresets } from '../web/avatar-presets.js';
import { HttpError } from './conversations.mjs';
import { writeState } from './service-control.mjs';

const keyPattern = /^pip-sync-v1-([A-Za-z0-9_-]{43})$/;
const salt = Buffer.from('pip-bot-sync-v1');
const avatarUrlPattern = /^\/api\/images\/([a-f0-9]{64}\.(?:webp|png|jpeg))$/;
const maxGunzipBytes = 16 * 1024 * 1024;
const maxAvatarSyncBytes = 512 * 1024;

function defaultState() {
  return {
    version: 1,
    enabled: false,
    key: '',
    lastVersion: 0,
    lastSyncedDigest: '',
    lastSyncedAt: null,
    lastSummary: null,
    lastError: '',
    deferredTombstones: [],
  };
}

function loadState(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || raw.version !== 1 || typeof raw.enabled !== 'boolean') {
      throw new Error('Bot 同步状态文件格式无效。');
    }
    return { ...defaultState(), ...raw, deferredTombstones: Array.isArray(raw.deferredTombstones) ? raw.deferredTombstones : [] };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return defaultState();
  }
}

export function generateSyncKey() {
  return 'pip-sync-v1-' + randomBytes(32).toString('base64url');
}

export function parseSyncKey(input) {
  if (typeof input !== 'string') throw new HttpError(400, '请输入有效的同步密钥。');
  const trimmed = input.trim();
  const match = keyPattern.exec(trimmed);
  if (!match) throw new HttpError(400, '同步密钥格式无效，应为 pip-sync-v1- 开头的密钥。');
  const master = Buffer.from(match[1], 'base64url');
  if (master.length !== 32 || master.toString('base64url') !== match[1]) {
    throw new HttpError(400, '同步密钥格式无效。');
  }
  const vaultId = Buffer.from(hkdfSync('sha256', master, salt, Buffer.from('vault-id'), 32)).toString('hex');
  const authToken = Buffer.from(hkdfSync('sha256', master, salt, Buffer.from('auth-token'), 32)).toString('hex');
  const encKey = Buffer.from(hkdfSync('sha256', master, salt, Buffer.from('encryption-key'), 32));
  return { key: trimmed, vaultId, authToken, encKey };
}

export function encryptVaultPayload(payload, derived) {
  const aad = Buffer.from('pip-bot-sync:v1:' + derived.vaultId);
  const iv = randomBytes(12);
  const compressed = gzipSync(Buffer.from(JSON.stringify(payload)));
  const cipher = createCipheriv('aes-256-gcm', derived.encKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptVaultPayload(envelope, derived) {
  if (!envelope || typeof envelope !== 'object' ||
      typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ciphertext !== 'string') {
    throw new HttpError(400, '云端同步包格式无效。');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || !ciphertext.length) {
    throw new HttpError(400, '云端同步包校验失败。');
  }
  let parsed;
  try {
    const aad = Buffer.from('pip-bot-sync:v1:' + derived.vaultId);
    const decipher = createDecipheriv('aes-256-gcm', derived.encKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const plain = gunzipSync(compressed, { maxOutputLength: maxGunzipBytes });
    parsed = JSON.parse(plain.toString('utf8'));
  } catch {
    throw new HttpError(400, '无法解密云端同步数据，请确认同步密钥是否正确。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      parsed.format !== 'pip-bot-sync' || parsed.version !== 1 ||
      !Array.isArray(parsed.bots) || !Array.isArray(parsed.deletedBots) ||
      !parsed.generalMemories || typeof parsed.generalMemories !== 'object' || Array.isArray(parsed.generalMemories) ||
      !parsed.avatars || typeof parsed.avatars !== 'object' || Array.isArray(parsed.avatars)) {
    throw new HttpError(400, '云端同步数据结构无效。');
  }
  return parsed;
}

function canonicalDigest(snapshot) {
  const bots = [...snapshot.bots].sort((a, b) => a.id.localeCompare(b.id));
  const deletedBots = [...snapshot.deletedBots].sort((a, b) => a.id.localeCompare(b.id));
  const generalMemories = {};
  for (const botId of Object.keys(snapshot.generalMemories).sort()) {
    generalMemories[botId] = [...snapshot.generalMemories[botId]].sort((a, b) => a.id.localeCompare(b.id));
  }
  const avatars = {};
  for (const hash of Object.keys(snapshot.avatars).sort()) {
    avatars[hash] = snapshot.avatars[hash];
  }
  return createHash('sha256')
    .update(JSON.stringify({ format: snapshot.format, version: snapshot.version, bots, deletedBots, generalMemories, avatars }))
    .digest('hex');
}

function memoryCount(generalMemories) {
  return Object.values(generalMemories).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
}

export class BotSync {
  #file;
  #workbench;
  #memory;
  #imageStore;
  #getRelayOrigin;
  #fetch;
  #now;
  #pollIntervalMs;
  #debounceMs;
  #state;
  #pollTimer;
  #debounceTimer;
  #initialTimer;
  #inflight = null;
  #pendingBackground = false;
  #generation = 0;
  #closed = false;

  constructor({ file, workbench, memory, imageStore, getRelayOrigin, fetchImpl = fetch, now = Date.now, pollIntervalMs = 60_000, debounceMs = 2_000 }) {
    this.#file = file;
    this.#workbench = workbench;
    this.#memory = memory;
    this.#imageStore = imageStore;
    this.#getRelayOrigin = getRelayOrigin;
    this.#fetch = fetchImpl;
    this.#now = now;
    this.#pollIntervalMs = pollIntervalMs;
    this.#debounceMs = debounceMs;
    this.#state = loadState(file);
  }

  #stamp() {
    return new Date(this.#now()).toISOString();
  }

  #save(next) {
    writeState(this.#file, next);
    this.#state = next;
  }

  #relay() {
    return (this.#getRelayOrigin?.() || '').trim();
  }

  #derived() {
    if (!this.#state.enabled || !this.#state.key) return null;
    try { return parseSyncKey(this.#state.key); }
    catch { return null; }
  }

  start() {
    if (this.#closed || this.#pollTimer) return;
    this.#pollTimer = setInterval(() => {
      if (this.#state.enabled && this.#relay()) {
        void this.syncNow({ background: true });
      }
    }, this.#pollIntervalMs);
    this.#pollTimer.unref();
    if (this.#state.enabled && this.#relay()) {
      this.#initialTimer = setTimeout(() => {
        if (!this.#closed && this.#state.enabled && this.#relay()) {
          void this.syncNow({ background: true });
        }
      }, 1500);
      this.#initialTimer.unref();
    }
  }

  close() {
    this.#closed = true;
    clearInterval(this.#pollTimer);
    clearTimeout(this.#debounceTimer);
    clearTimeout(this.#initialTimer);
    this.#pollTimer = undefined;
    this.#debounceTimer = undefined;
    this.#initialTimer = undefined;
  }

  onRelayChanged() {
    if (this.#closed || !this.#state.enabled || !this.#relay()) return;
    this.schedulePush();
  }

  schedulePush() {
    if (this.#closed || !this.#state.enabled || !this.#relay()) return;
    if (this.#inflight) {
      this.#pendingBackground = true;
      return;
    }
    clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      if (!this.#closed && this.#state.enabled && this.#relay()) {
        void this.syncNow({ background: true });
      }
    }, this.#debounceMs);
    this.#debounceTimer.unref();
  }

  status() {
    const relay = this.#relay();
    const derived = this.#derived();
    return {
      relayConfigured: Boolean(relay),
      relayOrigin: relay,
      enabled: Boolean(this.#state.enabled && derived),
      vaultId: derived ? derived.vaultId.slice(0, 8) : '',
      syncing: Boolean(this.#inflight),
      lastVersion: this.#state.lastVersion || 0,
      lastSyncedAt: this.#state.lastSyncedAt || null,
      lastSummary: this.#state.lastSummary || null,
      lastError: this.#state.lastError || '',
    };
  }

  revealKey() {
    if (!this.#state.enabled || !this.#state.key) throw new HttpError(404, '尚未开启 Bot 同步。');
    return { key: this.#state.key };
  }

  async create() {
    if (!this.#relay()) throw new HttpError(400, '请先在「连接」设置中配置 HTTPS 中继地址。');
    clearTimeout(this.#debounceTimer);
    const key = generateSyncKey();
    this.#generation++;
    this.#save({ ...defaultState(), enabled: true, key });
    await this.syncNow();
    return { ...this.status(), key };
  }

  async join(rawKey) {
    if (!this.#relay()) throw new HttpError(400, '请先在「连接」设置中配置 HTTPS 中继地址。');
    clearTimeout(this.#debounceTimer);
    const parsed = parseSyncKey(rawKey);
    this.#generation++;
    this.#save({ ...defaultState(), enabled: true, key: parsed.key });
    await this.syncNow();
    return this.status();
  }

  disable() {
    clearTimeout(this.#debounceTimer);
    clearTimeout(this.#initialTimer);
    this.#pendingBackground = false;
    this.#generation++;
    this.#save(defaultState());
    return this.status();
  }

  async buildLocalSnapshot(deferredTombstones = new Map()) {
    const { bots: rawBots, deletedBots: rawDeleted } = this.#workbench.exportSyncBots();
    const avatars = {};
    const bots = [];
    const generalMemories = {};
    const deletedMap = new Map(rawDeleted.map(item => [item.id, item]));

    for (const [id, tombstone] of deferredTombstones.entries()) {
      const localBot = rawBots.find(bot => bot.id === id);
      const localEditedNewer = localBot && (
        (localBot.revision || 1) > (tombstone.revision || 1) ||
        ((localBot.revision || 1) === (tombstone.revision || 1) && String(localBot.updatedAt || '') > String(tombstone.updatedAt || tombstone.deletedAt || ''))
      );
      if (!localEditedNewer) deletedMap.set(id, tombstone);
    }

    for (const bot of rawBots) {
      if (deletedMap.has(bot.id)) continue;
      let avatarHash = null;
      if (!bot.avatarPreset && typeof bot.avatarUrl === 'string') {
        const match = avatarUrlPattern.exec(bot.avatarUrl);
        if (match) {
          const image = await this.#imageStore?.read(match[1]).catch(() => null);
          if (image?.bytes?.length && image.bytes.length <= maxAvatarSyncBytes) {
            avatarHash = createHash('sha256').update(image.bytes).digest('hex');
            avatars[avatarHash] = { mime: image.type, data: image.bytes.toString('base64') };
          }
        }
      }
      bots.push({
        id: bot.id,
        engine: bot.engine,
        name: bot.name,
        model: bot.model || '',
        effort: bot.effort || '',
        instructions: bot.instructions || '',
        skills: [...(bot.skills || [])],
        avatarPreset: bot.avatarPreset ?? null,
        avatarHash,
        avatarBackground: bot.avatarBackground ?? null,
        createdAt: bot.createdAt,
        updatedAt: bot.updatedAt || bot.createdAt,
        revision: bot.revision || 1,
      });
      generalMemories[bot.id] = this.#memory.exportGeneral(bot.id).sort((a, b) => a.id.localeCompare(b.id));
    }

    bots.sort((a, b) => a.id.localeCompare(b.id));
    const deletedBots = [...deletedMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    return {
      format: 'pip-bot-sync',
      version: 1,
      exportedAt: this.#stamp(),
      bots,
      deletedBots,
      generalMemories,
      avatars,
    };
  }

  async #resolveAvatar(rb, remoteAvatars) {
    if (rb.avatarPreset) {
      const preset = avatarPresets.find(item => item.path === rb.avatarPreset);
      if (preset) {
        const bytes = await readFile(new URL('../web/' + preset.path, import.meta.url)).catch(() => null);
        if (bytes) {
          const avatarUrl = await this.#imageStore?.storeAvatar('data:image/png;base64,' + bytes.toString('base64'));
          if (avatarUrl) return { avatarUrl, avatarPreset: preset.path };
        }
      }
      return { avatarUrl: null, avatarPreset: null };
    }
    if (rb.avatarHash && remoteAvatars?.[rb.avatarHash]) {
      const asset = remoteAvatars[rb.avatarHash];
      if (asset && typeof asset.mime === 'string' && typeof asset.data === 'string') {
        const bytes = Buffer.from(asset.data, 'base64');
        const actualHash = createHash('sha256').update(bytes).digest('hex');
        if (actualHash === rb.avatarHash) {
          const avatarUrl = await this.#imageStore?.storeSyncedAvatar(bytes, asset.mime);
          if (avatarUrl) return { avatarUrl, avatarPreset: null };
        }
      }
    }
    return { avatarUrl: null, avatarPreset: null };
  }

  async #relayFetch(url, options) {
    let response;
    try {
      response = await this.#fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new HttpError(502, '无法连接中继服务器，请检查网络和中继配置。');
    }
    if (response.headers.get('x-pip-sync') !== '1') {
      throw new HttpError(502, '当前中继服务版本较旧，尚未支持 Bot 同步，请升级自建中继后再试。');
    }
    return response;
  }

  async #applyRemote(remoteSnapshot, deferredTombstones) {
    const botResult = await this.#workbench.applySyncedBots(
      remoteSnapshot.bots,
      remoteSnapshot.deletedBots,
      rb => this.#resolveAvatar(rb, remoteSnapshot.avatars),
    );
    const nextDeferred = new Map();
    for (const item of botResult.deferredDeletes) nextDeferred.set(item.id, item);

    const activeIds = new Set(this.#workbench.exportSyncBots().bots.map(bot => bot.id));
    for (const [botId, entries] of Object.entries(remoteSnapshot.generalMemories)) {
      if (!activeIds.has(botId) || nextDeferred.has(botId)) continue;
      this.#memory.mergeGeneral(botId, entries);
    }
    for (const key of [...deferredTombstones.keys()]) {
      if (!nextDeferred.has(key)) deferredTombstones.delete(key);
    }
    for (const [key, value] of nextDeferred.entries()) deferredTombstones.set(key, value);
  }

  async syncNow({ background = false } = {}) {
    if (this.#closed) return this.status();
    if (this.#inflight) {
      if (background) {
        this.#pendingBackground = true;
        return this.status();
      }
      await this.#inflight.catch(() => {});
      if (this.#closed || !this.#state.enabled) return this.status();
      this.#pendingBackground = false;
      return this.syncNow({ background: false });
    }

    const generation = this.#generation;
    const run = this.#executeSync(generation, background);
    this.#inflight = run;
    try {
      return await run;
    } finally {
      if (this.#inflight === run) this.#inflight = null;
      if (this.#pendingBackground && !this.#closed && this.#state.enabled && this.#relay()) {
        this.#pendingBackground = false;
        this.schedulePush();
      }
    }
  }

  async #executeSync(generation, background) {
    clearTimeout(this.#debounceTimer);
    this.#debounceTimer = undefined;
    const relay = this.#relay();
    if (!relay) throw new HttpError(400, '请先配置 HTTPS 中继地址。');
    const derived = this.#derived();
    if (!derived) throw new HttpError(400, '尚未启用 Bot 同步。');

    const syncUrl = relay + '/link/sync/' + derived.vaultId;
    const authHeader = { authorization: 'Bearer ' + derived.authToken };
    const deferredTombstones = new Map((this.#state.deferredTombstones ?? []).map(item => [item.id, item]));

    try {
      if (deferredTombstones.size > 0) {
        const retryResult = await this.#workbench.applySyncedBots([], [...deferredTombstones.values()], () => ({ avatarUrl: null, avatarPreset: null }));
        deferredTombstones.clear();
        for (const item of retryResult.deferredDeletes) deferredTombstones.set(item.id, item);
      }

      const local0 = await this.buildLocalSnapshot(deferredTombstones);
      const localDigest0 = canonicalDigest(local0);

      const getHeaders = { ...authHeader };
      if (this.#state.lastVersion > 0) {
        getHeaders['if-none-match'] = '"' + this.#state.lastVersion + '"';
      }
      const getRes = await this.#relayFetch(syncUrl, { method: 'GET', headers: getHeaders });
      if (generation !== this.#generation || this.#closed) return this.status();

      let remoteVersion = 0;
      let remoteSnapshot = null;
      if (getRes.status === 401) {
        throw new HttpError(401, '同步密钥无效或与云端不匹配。');
      } else if (getRes.status === 304) {
        if (localDigest0 === this.#state.lastSyncedDigest && deferredTombstones.size === (this.#state.deferredTombstones?.length ?? 0)) {
          this.#save({ ...this.#state, lastSyncedAt: this.#stamp(), lastError: '', deferredTombstones: [...deferredTombstones.values()] });
          return this.status();
        }
        remoteVersion = this.#state.lastVersion;
      } else if (getRes.status === 404) {
        remoteVersion = 0;
      } else if (getRes.ok) {
        const body = await getRes.json().catch(() => null);
        remoteSnapshot = decryptVaultPayload(body, derived);
        remoteVersion = body.version;
      } else {
        const body = await getRes.json().catch(() => null);
        throw new HttpError(getRes.status, body?.error || '读取云端同步仓失败。');
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        if (generation !== this.#generation || this.#closed) return this.status();
        if (remoteSnapshot) {
          await this.#applyRemote(remoteSnapshot, deferredTombstones);
        }
        if (generation !== this.#generation || this.#closed) return this.status();

        const local1 = await this.buildLocalSnapshot(deferredTombstones);
        const digest1 = canonicalDigest(local1);
        const summary = { bots: local1.bots.length, memories: memoryCount(local1.generalMemories) };

        if (remoteSnapshot && remoteVersion > 0 && digest1 === canonicalDigest(remoteSnapshot)) {
          this.#save({
            ...this.#state,
            lastVersion: remoteVersion,
            lastSyncedDigest: digest1,
            lastSyncedAt: this.#stamp(),
            lastSummary: summary,
            lastError: '',
            deferredTombstones: [...deferredTombstones.values()],
          });
          return this.status();
        }

        const encrypted = encryptVaultPayload(local1, derived);
        const putRes = await this.#relayFetch(syncUrl, {
          method: 'PUT',
          headers: { ...authHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ baseVersion: remoteVersion, ...encrypted }),
        });
        if (generation !== this.#generation || this.#closed) return this.status();

        const putBody = await putRes.json().catch(() => null);
        if (putRes.status === 409) {
          if (putBody?.version > 0 && putBody.ciphertext) {
            remoteSnapshot = decryptVaultPayload(putBody, derived);
            remoteVersion = putBody.version;
            continue;
          }
          remoteSnapshot = null;
          remoteVersion = 0;
          continue;
        }
        if (putRes.status === 401) throw new HttpError(401, '同步密钥无效或与云端不匹配。');
        if (!putRes.ok) throw new HttpError(putRes.status, putBody?.error || '上传同步数据失败。');

        this.#save({
          ...this.#state,
          lastVersion: putBody.version,
          lastSyncedDigest: digest1,
          lastSyncedAt: putBody.updatedAt || this.#stamp(),
          lastSummary: summary,
          lastError: '',
          deferredTombstones: [...deferredTombstones.values()],
        });
        return this.status();
      }
      throw new HttpError(409, '同步冲突次数过多，请稍后重试。');
    } catch (error) {
      if (generation === this.#generation && !this.#closed) {
        const message = error?.message || '同步失败。';
        this.#save({ ...this.#state, lastError: message });
      }
      if (background) {
        console.error('Bot 同步失败', error?.message ?? error);
        return this.status();
      }
      throw error;
    }
  }
}
