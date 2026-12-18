import { randomUUID } from 'node:crypto';
import { HttpError } from './conversations.mjs';
import { imageCount } from './images.mjs';
import { find, newRun, open, stringField } from './workbench-state.mjs';

const swarmCommand = /^\/swarm(?:\s|$)/;
export const nativeRoomSwarm = run => !run.review && (!run.roomStage || run.roomStage === 'swarm') &&
  run.engine === 'antigravity' && swarmCommand.test(run.prompt);

function roomActions(text, key, eligibleIds) {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  let actions;
  try { actions = JSON.parse(fenced?.[1] ?? text)?.[key]; } catch { return null; }
  if (!Array.isArray(actions) || !actions.length || actions.length > eligibleIds.length) return null;
  const remaining = new Set(eligibleIds);
  const validated = [];
  for (const action of actions) {
    const task = typeof action?.task === 'string' ? action.task.trim() : '';
    if (!task || task.length > 4000 || !remaining.delete(action?.botId)) return null;
    validated.push({ botId: action.botId, task });
  }
  return validated;
}

export class WorkbenchRooms {
  constructor(store, imageStore, target) {
    this.store = store;
    this.imageStore = imageStore;
    this.target = target;
  }

  remove(id) {
    return this.store.save(state => {
      const room = find(state.rooms, id);
      if (state.runs.some(run => run.roomId === room.id && open(run))) {
        throw new HttpError(409, '请等本对话中的任务结束，或先停止执行。');
      }
      state.rooms = state.rooms.filter(item => item.id !== room.id);
      state.bindings = state.bindings.filter(item => item.roomId !== room.id);
      state.runs = state.runs.filter(item => item.roomId !== room.id);
      return { ok: true };
    });
  }

  post(id, data) {
    return this.store.save(state => {
      if (!id) {
        if (!Array.isArray(data.botIds) || !data.botIds.length) throw new HttpError(400, '请选择伙伴。');
        const botIds = [...new Set(data.botIds)];
        botIds.forEach(botId => find(state.bots, botId));
        const room = { id: randomUUID(), title: stringField(data.title, '对话名称', 120, true), botIds, messages: [] };
        state.rooms.push(room);
        return room;
      }
      const room = find(state.rooms, id);
      const clientId = stringField(data.clientId, '消息编号', 100, true);
      const existing = room.messages.find(message => message.id === clientId);
      if (existing) return existing;
      const rawImages = data.images ?? [];
      if (!Array.isArray(rawImages) || rawImages.length > imageCount) {
        throw new HttpError(400, '每条消息最多发送 ' + imageCount + ' 张图片。');
      }
      const attachments = rawImages.map(url => {
        const stored = this.imageStore?.store(url);
        if (!stored) throw new HttpError(400, '请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
        return { src: stored.src };
      });
      const prompt = stringField(data.text ?? '', '消息', 24000, false);
      if (!prompt && !attachments.length) throw new HttpError(400, '请输入消息或添加图片。');
      const recipients = data.botId ? [data.botId] : room.botIds.filter(botId => state.bots.some(bot => bot.id === botId));
      if (!recipients.length || recipients.some(botId => !room.botIds.includes(botId))) throw new HttpError(400, '请选择本群中的伙伴。');
      const coordination = data.coordination === true;
      if (coordination && (data.botId || recipients.length < 2 || !prompt || swarmCommand.test(prompt))) {
        throw new HttpError(400, '协作分工需要至少两位群成员和一条任务说明。使用 /swarm 时请选择一位 Antigravity 伙伴。');
      }
      const swarm = swarmCommand.test(prompt) && recipients.some(id => find(state.bots, id).engine === 'antigravity');
      if (swarm) {
        if (recipients.length > 1) throw new HttpError(400, '请在收件人中选择一位 Antigravity 伙伴执行 /swarm。');
        if (prompt === '/swarm') throw new HttpError(400, '请在 /swarm 后输入任务。');
      }
      const createdAt = this.store.stamp();
      const message = {
        id: clientId, text: prompt, createdAt, recipients,
        ...(coordination ? { coordinatorId: recipients[0] } : {}),
        ...(attachments.length ? { images: attachments } : {}),
      };
      room.messages.push(message);
      if (coordination) {
        this.#enqueueRoomRun(state, id, message, message.coordinatorId, { roomStage: 'planning' });
      } else {
        for (const botId of recipients) this.#enqueueRoomRun(state, id, message, botId, { roomStage: swarm ? 'swarm' : undefined });
        if (recipients.length > 1) this.#enqueueRoomRun(state, id, message, recipients[0], { review: true });
      }
      return message;
    });
  }

  #enqueueRoomRun(state, roomId, message, botId, { roomStage, review = false, prompt = message.text } = {}) {
    const title = (message.text || ('发送了 ' + message.images.length + ' 张图片')).slice(0, 100);
    const run = newRun({ ...this.target({ botId }), title, prompt }, this.store.stamp());
    state.runs.push({
      ...run, roomId, messageId: message.id, review, speaker: find(state.bots, botId).name,
      ...(roomStage ? { roomStage } : {}),
      ...(message.images?.length ? { images: message.images } : {}),
    });
  }

  advance(state, run) {
    const room = find(state.rooms, run.roomId);
    const message = find(room.messages, run.messageId);
    const planning = run.roomStage === 'planning';
    const key = planning ? 'assignments' : 'questions';
    const eligibleIds = planning ? message.recipients : state.runs
      .filter(member => member.roomId === room.id && member.messageId === message.id && member.roomStage === 'work')
      .map(member => member.botId);
    const actions = roomActions(run.result, key, eligibleIds.filter(id => state.bots.some(bot => bot.id === id)));
    if (!actions) {
      if (planning) Object.assign(run, { status: 'failed', result: '', error: '协调 Bot 未给出有效分工。请补充任务目标后重试。' });
      return;
    }
    run.result = actions.map(({ botId, task }) => find(state.bots, botId).name + '：' + task).join('\n');
    for (const { botId, task } of actions) {
      this.#enqueueRoomRun(state, room.id, message, botId, { roomStage: planning ? 'work' : 'question', prompt: task });
    }
    this.#enqueueRoomRun(state, room.id, message, message.coordinatorId, { roomStage: planning ? 'review' : 'summary', review: true });
  }

  prompt(run, threadId) {
    const room = find(this.store.state.rooms, run.roomId);
    const swarm = nativeRoomSwarm(run);
    const previous = this.store.state.runs.findLast(item => item.roomId === room.id && item.threadId === threadId && item.status === 'completed');
    if (room.botIds.length === 1) {
      if (previous) return run.prompt;
      const currentIndex = room.messages.findIndex(message => message.id === run.messageId);
      const priorMessages = currentIndex > 0 ? room.messages.slice(0, currentIndex) : [];
      const history = [];
      for (const message of priorMessages) {
        if (message.text) history.push('用户：' + message.text);
        else if (message.images?.length) history.push('用户：［发送了 ' + message.images.length + ' 张图片］');
        for (const reply of this.store.state.runs.filter(r => r.roomId === room.id && r.messageId === message.id && !open(r))) {
          history.push(reply.speaker + '：' + (reply.result || ('［未完成：' + (reply.error || reply.status) + '］')));
        }
      }
      if (!history.length) return run.prompt;
      const transcript = '历史对话记录（前序由其他会话或引擎执行，供接续参考）：\n' + history.join('\n').slice(-28000);
      return swarm ? run.prompt + '\n\n' + transcript : transcript + '\n\n本轮用户消息：' + run.prompt;
    }
    const history = [];
    // The native thread already has earlier dispatches. Replay the boundary
    // message as peers may have replied after this Bot finished its last turn.
    const start = previous ? Math.max(0, room.messages.findIndex(message => message.id === previous.messageId)) : 0;
    for (const message of room.messages.slice(start)) {
      const current = message.id === run.messageId;
      if (swarm && current) break;
      // Ordinary and planning turns include the full current request below.
      if (!current || ['work', 'question', 'review', 'summary'].includes(run.roomStage)) history.push('用户：' + message.text);
      if (message.id === run.messageId && !run.review && run.roomStage !== 'question') break;
      for (const reply of this.store.state.runs.filter(r => r.roomId === room.id && r.messageId === message.id && !open(r))) {
        history.push(reply.speaker + '：' + (reply.result || reply.error || reply.status));
      }
      if (message.id === run.messageId) break;
    }
    const members = room.botIds.map(id => this.store.state.bots.find(bot => bot.id === id)?.name).filter(Boolean);
    const instruction = run.review ? '结合伙伴刚才的实际回复，回应分歧并给用户汇总进展、结果与待办。请勿重复执行工作。' :
      '按用户的分工和你的职责回应，只执行自己的部分。需要讨论时直接向群里提出意见。';
    const speaker = '群聊成员：' + members.join('、') + '。你是' + run.speaker + '。';
    const transcript = history.length ? '\n群聊记录：\n' + history.join('\n').slice(-28000) : '';
    const context = speaker + transcript;
    if (run.roomStage === 'planning') {
      const message = find(room.messages, run.messageId);
      const roster = this.store.state.bots.filter(bot => message.recipients.includes(bot.id))
        .map(bot => ({ botId: bot.id, name: bot.name, role: (bot.instructions ?? '').slice(0, 600) }));
      return context + '\n当前目标：' + run.prompt + '\n可分派成员：' + JSON.stringify(roster) +
        '\n你负责协调。请按用户明确指定的分工及成员职责，将目标拆成尽量可独立并行的任务，' +
        '只给确实需要参与的人派活。每位成员最多一项，可以给自己分配一项。此轮只分工，不执行。' +
        '只返回 JSON 对象，格式为 {"assignments":[{"botId":"成员的完整 ID","task":"具体任务和预期结果"}]}。';
    }
    if (run.roomStage === 'review') {
      return context + '\n' + instruction + '如果有具体分歧或缺项且能由已分工成员补齐，' +
        '只返回 {"questions":[{"botId":"成员的完整 ID","task":"需要补充的问题"}]}，每人最多一问。' +
        '不用追问时直接写给用户的汇报。成员 ID：' + JSON.stringify(this.store.state.runs
          .filter(member => member.roomId === room.id && member.messageId === run.messageId && member.roomStage === 'work')
          .map(member => ({ botId: member.botId, name: member.speaker })));
    }
    if (run.roomStage === 'summary') return context + '\n' + instruction + '把本轮追问后的结果纳入最终汇报，说明仍缺少的内容。';
    if (run.roomStage === 'work' || run.roomStage === 'question') {
      return context + '\n只处理分给你的任务，并在群里回报结果或阻碍。\n本轮分给你的任务：' + run.prompt;
    }
    const ordinary = speaker + instruction + transcript;
    return swarm ? run.prompt + '\n\n' + ordinary : ordinary + '\n本轮用户消息：' + run.prompt;
  }
}
