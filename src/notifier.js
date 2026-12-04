"use strict";

const clients = new Map();

function register(botConfigId, client) {
  clients.set(botConfigId, client);
}

function unregister(botConfigId, client) {
  if (!client || clients.get(botConfigId) === client) clients.delete(botConfigId);
}

function clientFor(botConfigId) {
  return clients.get(botConfigId);
}

async function replyStream(botConfigId, frame, streamId, content, finish, options) {
  const client = clientFor(botConfigId);
  if (!client?.isConnected) throw new Error("Bot long connection is not available");
  return options ? client.replyStream(frame, streamId, content, finish, options) : client.replyStream(frame, streamId, content, finish);
}

async function sendMessage(botConfigId, chatId, content, { plainText = false } = {}) {
  const client = clientFor(botConfigId);
  if (!client?.isConnected && !client?.canSendMessages) throw new Error("Bot long connection is not available");
  const response = await client.sendMessage(String(chatId), plainText ? { msgtype: "text", text: { content: String(content) } } : {
    msgtype: "markdown",
    markdown: { content: String(content) },
  });
  if (response?.errcode && Number(response.errcode) !== 0) {
    throw new Error(`WeCom proactive message failed: ${response.errmsg || response.errcode}`);
  }
  return response;
}

async function replyHtmlFile(botConfigId, frame, attachment, { signal } = {}) {
  return sendHtmlFile(botConfigId, attachment, (client, mediaId) => client.replyMedia(frame, "file", mediaId), signal);
}

async function sendHtmlFile(botConfigId, attachment, send, signal) {
  signal?.throwIfAborted();
  const client = clientFor(botConfigId);
  if (!client?.isConnected) throw new Error("WeCom Bot long connection is not available");
  if (!client.uploadMedia) throw new Error("此 Bot 不支持文件附件，请使用文本报告");
  const uploaded = await client.uploadMedia(attachment.buffer, { type: "file", filename: attachment.filename });
  if (!uploaded?.media_id) throw new Error("WeCom media upload did not return media_id");
  signal?.throwIfAborted();
  const response = await send(client, uploaded.media_id);
  const result = response?.body || response;
  if (result?.errcode && Number(result.errcode) !== 0) {
    throw new Error(`WeCom file reply failed: ${result.errmsg || result.errcode}`);
  }
  return response;
}

async function sendHtmlAttachment(botConfigId, chatId, attachment) {
  return sendHtmlFile(botConfigId, attachment, (client, mediaId) => client.sendMediaMessage(String(chatId), "file", mediaId));
}

module.exports = { clientFor, register, replyHtmlFile, replyStream, sendHtmlAttachment, sendMessage, unregister };
