import { useId, useState } from 'react'
import { ExternalLink, Cloud } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { api } from '@/lib/api'
import { toastTask } from '@/lib/toast-task'
import type { AdminState, BotConfig } from '@/lib/types'

export function YunzhijiaBotForm({ record, state, onSaved, onCancel, formId, hideFooter = false }: {
  record?: BotConfig; state: AdminState | null; onSaved: () => Promise<void>; onCancel?: () => void
  formId?: string; hideFooter?: boolean
}) {
  const prefix = useId()
  // The dialog is keyed by record ID. Background state polling must not reset a draft.
  const [name, setName] = useState(record?.name ?? '')
  const [agentConfigId, setAgentConfigId] = useState(record?.agentConfigId ?? state?.agents[0]?.id ?? '')
  const [sendMsgUrl, setSendMsgUrl] = useState('')
  const [botType, setBotType] = useState<'personal' | 'group'>(record?.yunzhijiaBotType ?? 'personal')
  const [scope, setScope] = useState<'chat' | 'user'>(record?.groupSessionScope ?? 'chat')
  const [enabled, setEnabled] = useState(record?.enabled ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    setError('')
    if (!name.trim() || !agentConfigId || (!record && !sendMsgUrl.trim())) {
      setError('请填写名称、选择 Agent，并粘贴云之家机器人 Webhook 地址。'); return
    }
    setSaving(true)
    try {
      await toastTask(api(`/api/admin/bots${record ? `/${record.id}` : ''}`, {
        method: record ? 'PUT' : 'POST',
        body: JSON.stringify({ platform: 'yunzhijia', name, agentConfigId, sendMsgUrl,
          yunzhijiaBotType: botType, groupSessionScope: scope, enabled }),
      }), '正在保存云之家配对…', '云之家配对已保存，连接正在同步')
      await onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
    } finally { setSaving(false) }
  }

  return <form id={formId} onSubmit={submit} className="grid gap-5">
    <div className="rounded-xl border bg-muted/40 p-4 text-sm leading-6">
      <div className="mb-1 flex items-center gap-2 font-medium"><Cloud className="size-4" />连接云之家与 WMA Agent</div>
      <p className="text-muted-foreground">在云之家创建个人机器人，或在群管理中创建「对话机器人」，复制其 Webhook 地址后粘贴到下方。</p>
      <a href="https://www.yunzhijia.com/im/personalRobotCreate" target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline">前往云之家创建机器人<ExternalLink className="size-3.5" /></a>
    </div>
    <fieldset disabled={saving} className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
      <div className="grid gap-2"><Label htmlFor={`${prefix}-name`}>Bot 显示名称</Label>
        <Input id={`${prefix}-name`} required maxLength={100} placeholder="云之家运维助手" value={name} onChange={event => setName(event.target.value)} /></div>
      <div className="grid gap-2"><Label htmlFor={`${prefix}-agent`}>绑定 Agent</Label>
        <Select required value={agentConfigId} onValueChange={value => setAgentConfigId(value ?? '')}>
          <SelectTrigger id={`${prefix}-agent`}><SelectValue>{value => state?.agents.find(agent => agent.id === value)?.name ?? '请选择 Agent'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>{state?.agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}</SelectContent>
        </Select></div>
      <div className="grid gap-2 sm:col-span-2"><Label htmlFor={`${prefix}-url`}>云之家机器人 Webhook 地址</Label>
        <Input id={`${prefix}-url`} type="password" autoComplete="new-password" required={!record} maxLength={4000}
          placeholder={record ? '已配置，留空保留原地址' : '粘贴包含 yzjtoken 的完整 Webhook 地址'}
          value={sendMsgUrl} onChange={event => setSendMsgUrl(event.target.value)} aria-describedby={`${prefix}-url-help`} />
        <p id={`${prefix}-url-help`} className="text-xs leading-5 text-muted-foreground">{record?.sendUrlOrigin ? `已连接地址：${record.sendUrlOrigin}。` : ''}地址含机器人凭据，保存后不回显。保存后自动连接，无需公网回调地址。</p></div>
      <div className="grid gap-2"><Label htmlFor={`${prefix}-type`}>机器人类型</Label>
        <Select value={botType} onValueChange={value => setBotType(value === 'group' ? 'group' : 'personal')}>
          <SelectTrigger id={`${prefix}-type`}><SelectValue>{value => value === 'group' ? '群组对话机器人' : '个人机器人'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}><SelectItem value="personal">个人机器人</SelectItem><SelectItem value="group">群组对话机器人</SelectItem></SelectContent>
        </Select></div>
      {botType === 'group' ? <div className="grid gap-2"><Label htmlFor={`${prefix}-scope`}>群聊会话范围</Label>
        <Select value={scope} onValueChange={value => setScope(value === 'user' ? 'user' : 'chat')}>
          <SelectTrigger id={`${prefix}-scope`}><SelectValue>{value => value === 'user' ? '群内按用户隔离' : '整个群共用'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}><SelectItem value="chat">整个群共用</SelectItem><SelectItem value="user">群内按用户隔离</SelectItem></SelectContent>
        </Select></div> : <p className="self-end text-xs leading-6 text-muted-foreground">个人机器人按用户保留独立会话。</p>}
      <p className="text-xs leading-6 text-muted-foreground sm:col-span-2">收到问题后显示「思考中」，回复按完整段落陆续发送。Markdown 转为适合聊天阅读的文本，保留代码与链接；云之家当前采用多条消息分段输出。支持 /new 和 /stop；告警 RCA、架构值守和定时任务直接推送到固定会话，无需绑定；文件附件请使用企业微信或飞书 Bot。</p>
      <label className="flex items-center gap-2 text-sm font-medium sm:col-span-2"><Checkbox checked={enabled} onCheckedChange={value => setEnabled(value === true)} />启用该云之家 Bot</label>
    </fieldset>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!hideFooter && <div className="flex justify-end gap-2">
      {onCancel && <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>取消</Button>}
      <Button type="submit" disabled={saving || !state?.agents.length}>{saving ? '保存中…' : '保存配对'}</Button>
    </div>}
  </form>
}
