"use strict";

const crypto = require('node:crypto');
const { db } = require('./database');
const registry = require('./registry');
const { fixedTarget } = require('./bot-target');

const OFFSET = 8 * 3600000;
const ACTIVE = "('queued','running','delivery_pending')";
function validateSchedule(input) {
  if (!input || !['interval', 'daily', 'weekly'].includes(input.kind)) throw new Error('Invalid 定时周期');
  if (input.kind === 'interval') {
    const everyMinutes = Number(input.everyMinutes);
    if (!Number.isSafeInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 10080) throw new Error('Invalid 执行间隔：1–10080 分钟');
    return { kind: 'interval', everyMinutes, timezone: 'Asia/Shanghai' };
  }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time || '')) throw new Error('Invalid 执行时间');
  const days = input.kind === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : input.days;
  if (!Array.isArray(days) || !days.length || days.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('Invalid 执行星期');
  return { kind: input.kind, time: input.time, days: [...new Set(days)].sort(), timezone: 'Asia/Shanghai' };
}
function nextOccurrence(input, after = Date.now()) {
  const schedule = validateSchedule(input);
  if (schedule.kind === 'interval') return after + schedule.everyMinutes * 60000;
  const local = new Date(after + OFFSET);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - OFFSET;
  const minutes = Number(schedule.time.slice(0, 2)) * 60 + Number(schedule.time.slice(3));
  for (let day = 0; day <= 7; day++) {
    const candidate = midnight + day * 86400000 + minutes * 60000;
    if (candidate > after && schedule.days.includes(new Date(candidate + OFFSET).getUTCDay())) return candidate;
  }
  throw new Error('Invalid 执行时间');
}
function fromRow(row) {
  if (!row) return undefined;
  const bot = registry.getBot(row.bot_config_id), target = fixedTarget(bot);
  const last = db().prepare('SELECT id,status,error,created_at,completed_at FROM scheduled_runs WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(row.id);
  return { id: row.id, name: row.name, botConfigId: row.bot_config_id, botName: bot?.name || '', agentName: bot?.agentName || '',
    prompt: row.prompt, schedule: JSON.parse(row.schedule_json), enabled: Boolean(row.enabled), revision: row.revision,
    targetChatId: target?.id || row.target_chat_id || '', targetChatName: target?.name || row.target_chat_name || '',
    bindCode: row.bind_code, nextRunAt: row.next_run_at, createdAt: row.created_at, updatedAt: row.updated_at,
    lastRun: last ? { id: last.id, status: last.status, error: last.error || '', createdAt: last.created_at, completedAt: last.completed_at } : null };
}
function list() { return db().prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC,rowid DESC').all().map(fromRow); }
function get(id) { return fromRow(db().prepare('SELECT * FROM scheduled_tasks WHERE id=?').get(id)); }
function required(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${label}，长度需为 1–${max}`);
  return value.trim();
}
function save(input, id, now = Date.now()) {
  const previous = id ? get(id) : null;
  if (id && !previous) throw new Error('Scheduled task not found');
  const name = required(input.name, '任务名称', 100), prompt = required(input.prompt, 'Prompt', 20000);
  const bot = registry.getBot(input.botConfigId);
  if (!bot?.enabled || !bot.agentConfigId) throw new Error('Invalid 请选择已启用且绑定 Agent 的 Bot');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('Invalid 启用状态');
  const schedule = validateSchedule(input.schedule), changedBot = previous?.botConfigId !== bot.id;
  const taskId = id || crypto.randomUUID();
  db().prepare(`INSERT INTO scheduled_tasks(id,name,bot_config_id,prompt,schedule_json,enabled,target_chat_id,target_chat_name,bind_code,next_run_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,bot_config_id=excluded.bot_config_id,prompt=excluded.prompt,
    schedule_json=excluded.schedule_json,enabled=excluded.enabled,target_chat_id=excluded.target_chat_id,target_chat_name=excluded.target_chat_name,
    bind_code=excluded.bind_code,next_run_at=excluded.next_run_at,revision=revision+1,updated_at=excluded.updated_at`)
    .run(taskId, name, bot.id, prompt, JSON.stringify(schedule), input.enabled === false ? 0 : 1,
      changedBot ? null : previous.targetChatId || null, changedBot ? null : previous.targetChatName || null,
      changedBot ? crypto.randomBytes(8).toString('hex').toUpperCase() : previous.bindCode, nextOccurrence(schedule, now), now, now);
  cancelPending(taskId);
  return get(taskId);
}
function cancelPending(id) {
  // A running Agent is allowed to finish, but its stale result will not be sent.
  db().prepare("UPDATE scheduled_runs SET status='cancelled',completed_at=?,error='任务配置已变更' WHERE task_id=? AND status IN ('queued','delivery_pending')").run(Date.now(), id);
}
function setEnabled(id, enabled, now = Date.now()) {
  const task = get(id);
  if (!task) throw new Error('Scheduled task not found');
  if (enabled && !registry.getBot(task.botConfigId)?.enabled) throw new Error('Invalid 请先启用所选 Bot');
  db().prepare('UPDATE scheduled_tasks SET enabled=?,next_run_at=?,revision=revision+1,updated_at=? WHERE id=?')
    .run(enabled ? 1 : 0, nextOccurrence(task.schedule, now), now, id);
  cancelPending(id); return get(id);
}
function remove(id) {
  if (!db().prepare('DELETE FROM scheduled_tasks WHERE id=?').run(id).changes) throw new Error('Scheduled task not found');
}
function bindChat(code, botId, chatId) {
  const row = db().prepare('SELECT * FROM scheduled_tasks WHERE bind_code=?').get(String(code).toUpperCase());
  if (!row || row.bot_config_id !== botId) throw new Error('Invalid 定时任务绑定码或 Bot 不匹配');
  db().prepare('UPDATE scheduled_tasks SET target_chat_id=?,target_chat_name=?,bind_code=?,revision=revision+1,updated_at=? WHERE id=?')
    .run(chatId, `群聊 ${String(chatId).slice(-8)}`, crypto.randomBytes(8).toString('hex').toUpperCase(), Date.now(), row.id);
  cancelPending(row.id); return get(row.id);
}
function unbind(id) {
  if (!get(id)) throw new Error('Scheduled task not found');
  db().prepare('UPDATE scheduled_tasks SET target_chat_id=NULL,target_chat_name=NULL,enabled=0,revision=revision+1,bind_code=?,updated_at=? WHERE id=?')
    .run(crypto.randomBytes(8).toString('hex').toUpperCase(), Date.now(), id);
  cancelPending(id); return get(id);
}
function enqueue(id, source = 'manual', now = Date.now()) {
  const task = get(id), pair = task && registry.pairForBot(task.botConfigId);
  if (!task) throw new Error('Scheduled task not found');
  if (!pair?.bot.enabled) throw new Error('Invalid Bot 或绑定的 Agent 不可用');
  if (!task.targetChatId) throw new Error(`Invalid 请先绑定${pair.bot.platform === 'feishu' ? '飞书' : '企业微信'}推送群`);
  if (db().prepare(`SELECT 1 FROM scheduled_runs WHERE task_id=? AND status IN ${ACTIVE}`).get(id)) throw new Error('Invalid 上一次任务尚未完成');
  const runId = crypto.randomUUID(), destination = { revision: task.revision, botConfigId: task.botConfigId, chatId: task.targetChatId, pairKey: pair.pairKey };
  db().prepare('INSERT INTO scheduled_runs(id,task_id,source,scheduled_at,destination_json,created_at) VALUES(?,?,?,?,?,?)')
    .run(runId, id, source, source === 'schedule' ? task.nextRunAt : now, JSON.stringify(destination), now);
  return run(runId);
}
function enqueueDue(now = Date.now()) {
  const ids = [];
  for (const task of list().filter(t => t.enabled && t.targetChatId && t.nextRunAt <= now)) {
    db().exec('BEGIN IMMEDIATE');
    try {
      // Overdue slots coalesce to one execution; a busy task skips this slot.
      if (registry.pairForBot(task.botConfigId)?.bot.enabled && !db().prepare(`SELECT 1 FROM scheduled_runs WHERE task_id=? AND status IN ${ACTIVE}`).get(task.id)) {
        ids.push(enqueue(task.id, 'schedule', now).id);
      }
      db().prepare('UPDATE scheduled_tasks SET next_run_at=? WHERE id=?').run(nextOccurrence(task.schedule, now), task.id);
      db().exec('COMMIT');
    } catch (error) { db().exec('ROLLBACK'); throw error; }
  }
  return ids;
}
function run(id) { return db().prepare('SELECT * FROM scheduled_runs WHERE id=?').get(id); }
function history(id) {
  if (!get(id)) throw new Error('Scheduled task not found');
  return db().prepare('SELECT id,source,scheduled_at AS scheduledAt,status,answer,error,started_at AS startedAt,completed_at AS completedAt,created_at AS createdAt FROM scheduled_runs WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50').all(id);
}
function current(row) {
  const task = get(row.task_id), target = JSON.parse(row.destination_json), pair = task && registry.pairForBot(task.botConfigId);
  if (task && pair?.bot.enabled && task.revision === target.revision && task.botConfigId === target.botConfigId
    && task.targetChatId === target.chatId && pair.pairKey === target.pairKey && (row.source !== 'schedule' || task.enabled)) return { task, pair, target };
  db().prepare("UPDATE scheduled_runs SET status='cancelled',completed_at=?,error='任务、Bot 或 Agent 配置已变更' WHERE id=?").run(Date.now(), row.id);
  return null;
}
function recoverInterrupted() {
  db().prepare("UPDATE scheduled_runs SET status='failed',completed_at=?,error='服务在执行期间重启，请检查结果后手动执行' WHERE status='running'").run(Date.now());
}
function cleanup(now = Date.now()) {
  db().prepare("DELETE FROM scheduled_runs WHERE completed_at IS NOT NULL AND created_at<?").run(now - 30 * 86400000);
}
module.exports = { validateSchedule, nextOccurrence, list, get, save, setEnabled, remove, bindChat, unbind, enqueue, enqueueDue, run, history, current, recoverInterrupted, cleanup };
