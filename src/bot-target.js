"use strict";

// Cloud robot Webhooks already identify their personal conversation or group.
// Include the endpoint identity in queued work to reject stale credential changes.
function fixedTarget(bot) {
  if (bot?.platform !== "yunzhijia") return null;
  return { id: `yzj-fixed:${bot.botId}:${bot.yunzhijiaBotType || "personal"}`,
    name: `${bot.yunzhijiaBotType === "group" ? "云之家固定群聊" : "云之家个人会话"} · ${bot.name}` };
}

module.exports = { fixedTarget };
