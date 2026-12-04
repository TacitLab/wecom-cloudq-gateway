"use strict";

const { AgentAdapter, finalizeAgentText, isConversationUnavailable } = require("./agent");
const notifier = require("./notifier");
const registry = require("./registry");
const store = require("./store");
const taskControl = require("./task-control");
const { runtimeConfig } = require("./config");
const { safeError, truncateUtf8 } = require("./utils");

const adapters = new Map();

function adapterFor(agent, { sensitive = false } = {}) {
  const key = `${agent.id}:${agent.revision}${sensitive ? ":sensitive" : ""}`;
  if (!adapters.has(key)) adapters.set(key, new AgentAdapter({
    ...agent, agentName: agent.name,
  }));
  return adapters.get(key);
}

function failureMessage(error) {
  if (isConversationUnavailable(error)) return "当前会话已过期或不可用，请发送 /new 创建新会话。";
  return "处理失败，请稍后重试。发送 /new 可以重新开始会话。";
}

async function sendUpdate(task, content, finish, options) {
  const limit = runtimeConfig().streamMaxBytes;
  const answer = ["yunzhijia", "feishu"].includes(registry.getBot(task.botConfigId)?.platform) ? content : truncateUtf8(content, limit);
  store.updateTask(task.id, { answer });
  return notifier.replyStream(task.botConfigId, task.frame, task.streamId, answer, finish, options);
}

function cloudUpdates(task, options) {
  let latest = "", flushed = "";
  let pending, closed = false;
  const flush = () => {
    if (closed || pending || options.signal?.aborted) return;
    pending = (async () => {
      if (latest !== flushed) {
        const snapshot = latest;
        await sendUpdate(task, snapshot, false, options);
        flushed = snapshot;
      }
    })().catch(error => {
      if (!options.signal?.aborted) console.error("bot_progress_failed", { taskId: task.id, message: safeError(error) });
    }).finally(() => { pending = null; });
  };
  const timer = setInterval(flush, 1500);
  timer.unref?.();
  return {
    push(content) { latest = content; if (!flushed) queueMicrotask(flush); },
    async close() { closed = true; clearInterval(timer); await pending; },
  };
}

async function handleTask(task, options = {}) {
  const bot = registry.getBot(task.botConfigId);
  const agent = registry.getAgent(task.agentConfigId, { secrets: true });
  if (!bot || !agent) throw new Error("Bot-Agent pairing was removed before the task started");
  const updates = ["yunzhijia", "feishu"].includes(bot.platform) ? cloudUpdates(task, options) : null;
  try { return await runTask(task, options, bot, agent, updates); }
  finally { await updates?.close(); }
}

async function runTask(task, options, bot, agent, updates) {
  const adapter = adapterFor(agent);
  const route = { botConfigId: bot.id, agentConfigId: agent.id, agentRevision: agent.revision };

  if (task.command === "new") {
    const created = await adapter.createConversation(`${task.conversationKey}:${Date.now()}`, options);
    store.setConversation(task.conversationKey, route, created);
    const answer = "新会话已创建。接下来的消息会使用新的上下文。";
    await updates?.close();
    await sendUpdate(task, answer, true, updates ? options : undefined);
    store.updateTask(task.id, { status: "completed", sessionId: created.sessionId });
    store.redactTask(task.id);
    return;
  }

  let conversation = store.conversation(task.conversationKey);
  if (!conversation) {
    conversation = await adapter.createConversation(`${task.conversationKey}:${Date.now()}`, options);
    store.setConversation(task.conversationKey, route, conversation);
  }

  let answer = "";
  let lastFlushAt = 0;
  let sendChain = Promise.resolve();
  let response;
  try {
    const content = bot.platform === "yunzhijia"
      ? `${task.content}\n\n[回复渠道说明：本次通过云之家文本消息分段交付。请用简短段落和清晰列表，适时提供简洁的执行进度说明；此渠道不支持文件附件，不要声称已发送文件。]`
      : task.content;
    response = await adapter.sendMessage(conversation, content, (delta) => {
      answer += delta;
      if (updates) { if (bot.showThinking !== false) updates.push(answer); return; }
      const now = Date.now();
      if (bot.showThinking !== false && now - lastFlushAt >= runtimeConfig().streamFlushIntervalMs) {
        lastFlushAt = now;
        const snapshot = answer;
        sendChain = sendChain.then(() => sendUpdate(task, snapshot, false)).catch((error) => {
          console.error("wecom_stream_update_failed", { taskId: task.id, message: safeError(error) });
        });
      }
    }, { ...options, showThinking: bot.showThinking, htmlAttachments: bot.platform !== "yunzhijia",
      messagePrefix: updates ? "" : undefined });
  } finally {
    await sendChain;
    await updates?.close();
  }

  options.signal?.throwIfAborted();
  const deliveryNotes = [...(response?.warnings || [])];
  let deliveryError;
  if (response?.attachments?.length && response.stopReason !== "end_turn") {
    deliveryNotes.push("Agent 未正常完成，HTML 附件未发送。请重新生成。");
    deliveryError = "HTML generation did not complete";
  } else {
    for (const attachment of response?.attachments || []) {
      try {
        await notifier.replyHtmlFile(task.botConfigId, task.frame, attachment, options);
        deliveryNotes.push(`📎 已发送附件：${attachment.filename}`);
      } catch (error) {
        options.signal?.throwIfAborted();
        deliveryError = safeError(error);
        console.error("wecom_html_delivery_failed", { taskId: task.id, message: deliveryError });
        deliveryNotes.push(`HTML 附件「${attachment.filename}」发送失败，请重试。`);
        break;
      }
    }
  }
  const fallback = deliveryError || response?.warnings?.length ? "任务已结束。" : "任务已完成。";
  const output = [answer || fallback, ...deliveryNotes].join("\n\n");
  const finalAnswer = updates ? output : finalizeAgentText(output);
  await sendUpdate(task, finalAnswer, true, updates ? options : undefined);
  store.updateTask(task.id, {
    status: deliveryError || response?.warnings?.length ? "failed" : "completed",
    answer: finalAnswer,
    sessionId: conversation.sessionId,
    error: deliveryError || response?.warnings?.join(" ") || (response?.stopReason ? `stopReason=${response.stopReason}` : null),
  });
  store.redactTask(task.id);
}

async function processConversation(conversationKey) {
  let processed = 0;
  while (true) {
    const task = store.nextTask(conversationKey);
    if (!task) break;
    processed += 1;
    const control = taskControl.begin(conversationKey, task.id);
    try {
      await handleTask(task, { signal: control.signal });
    } catch (error) {
      const cancelled = control.signal.aborted;
      const answer = cancelled ? "⏹️ 当前任务已停止。" : failureMessage(error);
      console.error("wma_task_failed", {
        conversationKey,
        taskId: task.id,
        message: cancelled ? "Cancelled by user" : safeError(error),
      });
      store.updateTask(task.id, {
        status: cancelled ? "cancelled" : "failed",
        answer,
        error: cancelled ? "Cancelled by user" : safeError(error).slice(0, 500),
      });
      store.redactTask(task.id);
      await notifier.replyStream(task.botConfigId, task.frame, task.streamId, answer, true).catch(() => {});
    } finally {
      taskControl.finish(conversationKey, task.id);
    }
  }
  return { processed };
}

module.exports = { adapterFor, failureMessage, handleTask, processConversation };
