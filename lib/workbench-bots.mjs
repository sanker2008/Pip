import { randomUUID } from 'node:crypto';
import { HttpError } from './conversations.mjs';
import { avatarBackground } from '../web/avatar-catalog.js';
import { readPreset } from './avatar-assets.mjs';
import { botEngine } from './engines.mjs';
import { find, missing, open, stringField } from './workbench-state.mjs';

const botVersion = item => Number.isSafeInteger(item?.revision) && item.revision > 0 ? item.revision : 1;
const botTimestamp = item => String(item?.updatedAt || item?.deletedAt || item?.createdAt || '');
function compareBotVersion(a, b) {
  const revDiff = botVersion(a) - botVersion(b);
  if (revDiff !== 0) return revDiff;
  const timeA = botTimestamp(a);
  const timeB = botTimestamp(b);
  if (timeA !== timeB) return timeA < timeB ? -1 : 1;
  return Number(Boolean(a?.deletedAt)) - Number(Boolean(b?.deletedAt));
}

function botFields(data) {
  const engine = botEngine(data.engine);
  const skills = data.skills ?? [];
  if (!Array.isArray(skills) || skills.length > 80) throw new HttpError(400, '请选择有效的技能列表。');
  if (engine === 'antigravity' && (skills.length || data.model || data.effort)) {
    throw new HttpError(400, 'Antigravity 技能由本机配置管理，模型设置由会话提供。');
  }
  return {
    engine,
    name: stringField(data.name, 'Bot 名称', 100, true),
    model: stringField(data.model, '模型', 200),
    effort: stringField(data.effort, '推理等级', 64),
    instructions: stringField(data.instructions, '工作说明', 24000),
    skills: [...new Set(skills.map(skill => stringField(skill, '技能名称', 200, true)))],
  };
}

export class WorkbenchBots {
  constructor(store, imageStore, onBotChange) {
    this.store = store;
    this.imageStore = imageStore;
    this.onBotChange = onBotChange;
  }

  async request(method, id, data) {
    const creating = method === 'POST' && !id;
    const updating = method === 'PATCH' && id;
    const avatar = {};
    if ((creating || updating) && Object.hasOwn(data, 'avatarBackground')) {
      const value = data.avatarBackground;
      if (value !== null && !avatarBackground(value)) {
        throw new HttpError(400, '请选择预设背景或有效的 #RRGGBB 颜色。');
      }
      avatar.avatarBackground = value === null ? null : value.toLowerCase();
    }
    if ((creating || updating) && Object.hasOwn(data, 'avatar')) {
      const preset = await readPreset(data.avatar);
      const source = preset ?? data.avatar;
      avatar.avatarUrl = source === null ? null : await this.imageStore?.storeAvatar(source);
      avatar.avatarPreset = preset ? data.avatar : null;
      if (data.avatar !== null && !avatar.avatarUrl) {
        throw new HttpError(400, '请选择可读取且不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
      }
    }
    const result = this.store.save(state => {
      if (creating) {
        const stamp = this.store.stamp();
        const bot = { id: randomUUID(), createdAt: stamp, updatedAt: stamp, revision: 1, ...botFields(data), ...avatar };
        state.bots.push(bot);
        state.deletedBots = (state.deletedBots ?? []).filter(item => item.id !== bot.id);
        return bot;
      }
      const bot = find(state.bots, id);
      if (method === 'PATCH') {
        const fields = botFields({ ...bot, ...data });
        if (fields.model !== (bot.model || '') && !Object.hasOwn(data, 'effort')) fields.effort = '';
        if (fields.engine !== botEngine(bot.engine)) throw new HttpError(409, '要使用另一执行引擎，请创建新的 Bot。');
        return Object.assign(bot, fields, avatar, { updatedAt: this.store.stamp(), revision: botVersion(bot) + 1 });
      }
      if (method !== 'DELETE') throw missing();
      if (state.runs.some(run => run.botId === id && open(run))) throw new HttpError(409, '请先停止此 Bot 正在处理的任务。');
      const stamp = this.store.stamp();
      state.deletedBots = [
        ...(state.deletedBots ?? []).filter(item => item.id !== id),
        { id, deletedAt: stamp, updatedAt: stamp, revision: botVersion(bot) + 1 },
      ].slice(-2000);
      state.bots = state.bots.filter(item => item.id !== id);
      state.bindings = state.bindings.filter(item => item.botId !== id);
      state.tasks = state.tasks.filter(item => item.botId !== id);
      return null;
    });
    this.onBotChange?.();
    return result;
  }

  exportSyncBots() {
    return {
      bots: this.store.state.bots.map(bot => ({
        id: bot.id,
        engine: botEngine(bot.engine),
        name: bot.name,
        model: bot.model || '',
        effort: bot.effort || '',
        instructions: bot.instructions || '',
        skills: [...(bot.skills || [])],
        avatarUrl: bot.avatarUrl ?? null,
        avatarPreset: bot.avatarPreset ?? null,
        avatarBackground: bot.avatarBackground ?? null,
        createdAt: bot.createdAt,
        updatedAt: bot.updatedAt || bot.createdAt,
        revision: botVersion(bot),
      })),
      deletedBots: (this.store.state.deletedBots ?? []).map(item => ({
        id: item.id,
        deletedAt: item.deletedAt || item.updatedAt,
        updatedAt: item.updatedAt || item.deletedAt,
        revision: botVersion(item),
      })),
    };
  }

  async applySyncedBots(remoteBots, remoteDeletedBots, resolveAvatar) {
    const currentBots = new Map(this.store.state.bots.map(bot => [bot.id, bot]));
    const currentDeleted = new Map((this.store.state.deletedBots ?? []).map(item => [item.id, item]));
    const remoteTombstoneById = new Map();
    for (const rt of remoteDeletedBots) {
      if (!rt || typeof rt.id !== 'string' || !/^[\w-]{1,128}$/.test(rt.id)) continue;
      const prev = remoteTombstoneById.get(rt.id);
      if (!prev || compareBotVersion(rt, prev) > 0) remoteTombstoneById.set(rt.id, rt);
    }
    const resolvedAvatars = new Map();
    for (const rb of remoteBots) {
      if (!rb || typeof rb.id !== 'string' || !/^[\w-]{1,128}$/.test(rb.id)) continue;
      const rt = remoteTombstoneById.get(rb.id);
      if (rt && compareBotVersion(rt, rb) >= 0) continue;
      const lb = currentBots.get(rb.id);
      const localRec = lb || currentDeleted.get(rb.id);
      if (!localRec || compareBotVersion(rb, localRec) > 0) {
        const samePreset = Boolean(lb && rb.avatarPreset && lb.avatarPreset === rb.avatarPreset && lb.avatarUrl);
        const sameCustom = Boolean(lb && !rb.avatarPreset && rb.avatarHash && lb.avatarUrl?.startsWith('/api/images/' + rb.avatarHash + '.'));
        if (samePreset || sameCustom) {
          resolvedAvatars.set(rb.id, { avatarUrl: lb.avatarUrl, avatarPreset: lb.avatarPreset ?? null });
        } else {
          resolvedAvatars.set(rb.id, await resolveAvatar(rb));
        }
      }
    }

    const next = structuredClone(this.store.state);
    next.deletedBots ??= [];
    let changed = false;
    let added = 0;
    let updated = 0;
    let deleted = 0;
    const deferredDeletes = [];
    const activeById = new Map(next.bots.map(bot => [bot.id, bot]));
    const deletedById = new Map(next.deletedBots.map(item => [item.id, item]));

    for (const rb of remoteBots) {
      if (!rb || typeof rb.id !== 'string' || !/^[\w-]{1,128}$/.test(rb.id)) continue;
      const rt = remoteTombstoneById.get(rb.id);
      if (rt && compareBotVersion(rt, rb) >= 0) continue;
      const lb = activeById.get(rb.id);
      const lt = deletedById.get(rb.id);
      const localRec = lb || lt;
      if (localRec && compareBotVersion(rb, localRec) <= 0) continue;
      const avatarInfo = resolvedAvatars.get(rb.id) ?? { avatarUrl: null, avatarPreset: null };
      const bg = avatarBackground(rb.avatarBackground) || null;
      const createdAt = typeof rb.createdAt === 'string' && rb.createdAt ? rb.createdAt : this.store.stamp();
      const updatedAt = typeof rb.updatedAt === 'string' && rb.updatedAt ? rb.updatedAt : createdAt;
      const revision = botVersion(rb);
      if (lb) {
        const sameEngine = botEngine(lb.engine) === botEngine(rb.engine);
        // Older clients omit effort when syncing unrelated edits to a Bot.
        const sameModel = (lb.model || '') === (rb.model || '');
        const fields = botFields(sameEngine ? { ...rb, effort: rb.effort ?? (sameModel ? lb.effort : '') }
          : { ...rb, engine: lb.engine, model: lb.model, effort: lb.effort, skills: lb.skills });
        Object.assign(lb, fields, {
          avatarUrl: avatarInfo.avatarUrl ?? null,
          avatarPreset: avatarInfo.avatarPreset ?? null,
          avatarBackground: bg,
          updatedAt,
          revision,
        });
        updated++;
      } else {
        const fields = botFields(rb);
        const bot = {
          id: rb.id,
          createdAt,
          updatedAt,
          revision,
          ...fields,
          avatarUrl: avatarInfo.avatarUrl ?? null,
          avatarPreset: avatarInfo.avatarPreset ?? null,
          avatarBackground: bg,
        };
        next.bots.push(bot);
        activeById.set(bot.id, bot);
        if (lt) {
          next.deletedBots = next.deletedBots.filter(item => item.id !== rb.id);
          deletedById.delete(rb.id);
        }
        added++;
      }
      changed = true;
    }

    for (const rt of remoteTombstoneById.values()) {
      const lb = activeById.get(rt.id);
      const lt = deletedById.get(rt.id);
      if (!lb && !lt) {
        const entry = {
          id: rt.id,
          deletedAt: rt.deletedAt || rt.updatedAt || this.store.stamp(),
          updatedAt: rt.updatedAt || rt.deletedAt || this.store.stamp(),
          revision: botVersion(rt),
        };
        next.deletedBots.push(entry);
        deletedById.set(rt.id, entry);
        changed = true;
      } else if (lb && compareBotVersion(rt, lb) >= 0) {
        if (next.runs.some(run => run.botId === rt.id && open(run))) {
          deferredDeletes.push({
            id: rt.id,
            deletedAt: rt.deletedAt || rt.updatedAt || this.store.stamp(),
            updatedAt: rt.updatedAt || rt.deletedAt || this.store.stamp(),
            revision: botVersion(rt),
          });
        } else {
          next.bots = next.bots.filter(item => item.id !== rt.id);
          next.bindings = next.bindings.filter(item => item.botId !== rt.id);
          next.tasks = next.tasks.filter(item => item.botId !== rt.id);
          activeById.delete(rt.id);
          const entry = {
            id: rt.id,
            deletedAt: rt.deletedAt || rt.updatedAt || this.store.stamp(),
            updatedAt: rt.updatedAt || rt.deletedAt || this.store.stamp(),
            revision: botVersion(rt),
          };
          next.deletedBots = [...next.deletedBots.filter(item => item.id !== rt.id), entry];
          deletedById.set(rt.id, entry);
          changed = true;
          deleted++;
        }
      } else if (lt && compareBotVersion(rt, lt) > 0) {
        lt.deletedAt = rt.deletedAt || rt.updatedAt || lt.deletedAt;
        lt.updatedAt = rt.updatedAt || rt.deletedAt || lt.updatedAt;
        lt.revision = botVersion(rt);
        changed = true;
      }
    }

    if (next.deletedBots.length > 2000) {
      next.deletedBots = next.deletedBots
        .sort((a, b) => String(a.updatedAt || a.deletedAt || '').localeCompare(String(b.updatedAt || b.deletedAt || '')))
        .slice(-2000);
    }
    if (changed) this.store.commit(next);
    return { changed, added, updated, deleted, deferredDeletes };
  }
}
