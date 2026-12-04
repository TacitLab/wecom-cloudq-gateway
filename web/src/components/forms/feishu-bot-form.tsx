import { useId, useState } from 'react'
import { ExternalLink, Send } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { api } from '@/lib/api'
import { toastTask } from '@/lib/toast-task'
import type { AdminState, BotConfig } from '@/lib/types'

export function FeishuBotForm({ record, state, onSaved, onCancel, formId, hideFooter = false }: {
  record?: BotConfig; state: AdminState | null; onSaved: () => Promise<void>; onCancel?: () => void
  formId?: string; hideFooter?: boolean
}) {
  const prefix = useId()
  const [name, setName] = useState(record?.name ?? '')
  const [agentConfigId, setAgentConfigId] = useState(record?.agentConfigId ?? state?.agents[0]?.id ?? '')
  const [appId, setAppId] = useState(record?.botId ?? '')
  const [secret, setSecret] = useState('')
  const [scope, setScope] = useState<'chat' | 'user'>(record?.groupSessionScope ?? 'chat')
  const [enabled, setEnabled] = useState(record?.enabled ?? true)
  const [showThinking, setShowThinking] = useState(record?.showThinking ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    setError('')
    if (!name.trim() || !agentConfigId || !appId.trim() || (!record && !secret.trim())) {
      setError('请填写名称、选择 Agent，并填写飞书 App ID 和 App Secret。'); return
    }
    setSaving(true)
    try {
      await toastTask(api(`/api/admin/bots${record ? `/${record.id}` : ''}`, {
        method: record ? 'PUT' : 'POST',
        body: JSON.stringify({ platform: 'feishu', name, agentConfigId, botId: appId.trim(), secret,
          groupSessionScope: scope, enabled, showThinking }),
      }), '正在保存飞书配对…', '飞书配对已保存，连接正在同步')
      await onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
    } finally { setSaving(false) }
  }

  return <form id={formId} onSubmit={submit} className="grid gap-5">
    <div className="rounded-xl border bg-muted/40 p-4 text-sm leading-6">
      <div className="mb-1 flex items-center gap-2 font-medium"><Send className="size-4" />连接飞书与 WMA Agent</div>
      <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
        <li>在飞书开放平台创建「企业自建应用」，添加机器人能力，复制 App ID 和 App Secret。</li>
        <li>开通读取单聊消息、接收群聊 @机器人消息、以应用身份发消息权限；发送报告附件还需开通上传文件资源权限。</li>
        <li>在此保存配对，连接成功后，在飞书「事件与回调」中选择「使用长连接接收事件」，添加「接收消息」事件。</li>
        <li>创建并发布应用版本，将需要使用机器人的成员加入应用可用范围；群聊使用时将机器人加入群。</li>
      </ol>
      <a href="https://open.feishu.cn/app" target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline">前往飞书开放平台<ExternalLink className="size-3.5" /></a>
    </div>
    <fieldset disabled={saving} className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
      <div className="grid gap-2"><Label htmlFor={`${prefix}-name`}>Bot 显示名称</Label>
        <Input id={`${prefix}-name`} required maxLength={100} placeholder="飞书运维助手" value={name} onChange={event => setName(event.target.value)} /></div>
      <div className="grid gap-2"><Label htmlFor={`${prefix}-agent`}>绑定 Agent</Label>
        <Select required value={agentConfigId} onValueChange={value => setAgentConfigId(value ?? '')}>
          <SelectTrigger id={`${prefix}-agent`}><SelectValue>{value => state?.agents.find(agent => agent.id === value)?.name ?? '请选择 Agent'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>{state?.agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}</SelectContent>
        </Select></div>
      <div className="grid gap-2 sm:col-span-2"><Label htmlFor={`${prefix}-app`}>飞书 App ID</Label>
        <Input id={`${prefix}-app`} required readOnly={Boolean(record)} pattern="cli_[0-9a-fA-F]{16}" maxLength={200} placeholder="cli_…" value={appId} onChange={event => setAppId(event.target.value)} />
        {record && <p className="text-xs text-muted-foreground">更换应用请新增配对，并重新绑定推送群。</p>}</div>
      <div className="grid gap-2 sm:col-span-2"><Label htmlFor={`${prefix}-secret`}>飞书 App Secret</Label>
        <Input id={`${prefix}-secret`} type="password" autoComplete="new-password" required={!record} maxLength={2000}
          placeholder={record ? '已配置，留空保留原密钥' : '粘贴应用的 App Secret'} value={secret} onChange={event => setSecret(event.target.value)} />
        <p className="text-xs leading-5 text-muted-foreground">密钥保存后不回显。通过飞书官方长连接接收消息，无需公网回调地址。此处连接应用机器人，不使用群自定义机器人的 Webhook。</p></div>
      <div className="grid gap-2 sm:col-span-2"><Label htmlFor={`${prefix}-scope`}>群聊会话范围</Label>
        <Select value={scope} onValueChange={value => setScope(value === 'user' ? 'user' : 'chat')}>
          <SelectTrigger id={`${prefix}-scope`}><SelectValue>{value => value === 'user' ? '群内按用户隔离' : '整个群共用'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}><SelectItem value="chat">整个群共用</SelectItem><SelectItem value="user">群内按用户隔离</SelectItem></SelectContent>
        </Select></div>
      <p className="text-xs leading-6 text-muted-foreground sm:col-span-2">支持单聊和群聊 @机器人、文本和富文本中的文字，以及 /new、/stop。回复按段落发送，支持 HTML 报告附件。告警 RCA、架构值守和定时任务需在目标飞书群 @机器人并发送绑定指令。</p>
      <label className="flex items-center gap-2 text-sm font-medium"><Checkbox checked={showThinking} onCheckedChange={value => setShowThinking(value === true)} />逐段发送回复进度</label>
      <label className="flex items-center gap-2 text-sm font-medium"><Checkbox checked={enabled} onCheckedChange={value => setEnabled(value === true)} />启用该飞书 Bot</label>
    </fieldset>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!hideFooter && <div className="flex justify-end gap-2">
      {onCancel && <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>取消</Button>}
      <Button type="submit" disabled={saving || !state?.agents.length}>{saving ? '保存中…' : '保存配对'}</Button>
    </div>}
  </form>
}
