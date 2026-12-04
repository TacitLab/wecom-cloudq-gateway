import type { BotConfig, BotPlatform } from './types'

export function botPlatformLabel(platform?: BotPlatform) {
  return platform === 'feishu' ? '飞书' : platform === 'yunzhijia' ? '云之家' : '企业微信'
}

export function botLabel(bot: BotConfig) {
  return `${bot.name} · ${botPlatformLabel(bot.platform)}`
}

export function botTargetLabel(bot?: BotConfig) {
  return bot?.platform === 'yunzhijia'
    ? bot.yunzhijiaBotType === 'group' ? '云之家群聊' : '云之家个人会话'
    : bot?.platform === 'feishu' ? '飞书群' : '企业微信群'
}

export function botBindingHint(bot?: BotConfig) {
  return bot?.platform === 'yunzhijia'
    ? bot.yunzhijiaBotType === 'group' ? '直接推送到该机器人的固定群聊，无需绑定。' : '直接推送到该机器人的个人会话，无需绑定。'
    : `将所选 Bot 加入目标${botTargetLabel(bot)}，@Bot 并发送绑定指令。`
}
