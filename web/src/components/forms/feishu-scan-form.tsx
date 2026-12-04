import { useEffect, useId, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { ExternalLink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { api } from '@/lib/api'
import type { AdminState } from '@/lib/types'

type ScanSession = { pairingId: string; authUrl: string; expiresAt: number }
type ScanStatus = 'pending' | 'paired' | 'expired' | 'denied' | 'failed' | 'completed'
type ScanResult = { status: ScanStatus; botId?: string; message?: string; expiresAt?: number }

function cancelSession(id: string) {
  void api(`/api/admin/feishu-pairing/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {})
}

export function FeishuScanForm({ state, onSaved, onCancel, formId, hideFooter = false }: {
  state: AdminState | null; onSaved: () => Promise<void>; onCancel?: () => void
  formId?: string; hideFooter?: boolean
}) {
  const prefix = useId()
  const [name, setName] = useState('SRE One 飞书助手')
  const [agentId, setAgentId] = useState(state?.agents[0]?.id ?? '')
  const [scope, setScope] = useState<'chat' | 'user'>('chat')
  const [showThinking, setShowThinking] = useState(true)
  const [session, setSession] = useState<ScanSession | null>(null)
  const [status, setStatus] = useState<ScanStatus>('pending')
  const [botId, setBotId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sessionId = useRef<string | null>(null)
  const version = useRef(0)
  const mounted = useRef(false)
  const working = useRef(false)
  const selectedAgent = agentId || state?.agents[0]?.id || ''
  const retryable = ['expired', 'denied', 'failed'].includes(status)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // This is a request counter, not a DOM ref; invalidate its latest value.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      version.current++
      if (sessionId.current) cancelSession(sessionId.current)
      sessionId.current = null
    }
  }, [])

  useEffect(() => {
    if (!session || !['pending', 'paired'].includes(status)) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const controller = new AbortController()
    const expires = setTimeout(() => {
      if (active) { setStatus('expired'); setError('二维码或配对会话已过期，请重新生成。') }
    }, Math.max(0, session.expiresAt - Date.now()))
    async function poll() {
      try {
        const result = await api<ScanResult>(`/api/admin/feishu-pairing/${session!.pairingId}`, { signal: controller.signal })
        if (!active) return
        if (result.status !== 'pending') {
          setStatus(result.status)
          setBotId(result.botId ?? '')
          setError(result.message ?? '')
          if (result.expiresAt) setSession(value => value ? { ...value, expiresAt: result.expiresAt! } : value)
          return
        }
        setError('')
      } catch {
        if (!active) return
        setError('暂时无法获取扫码状态，正在自动重试。')
      }
      if (active) timer = setTimeout(() => void poll(), 2000)
    }
    if (status === 'pending') timer = setTimeout(() => void poll(), 1500)
    return () => { active = false; controller.abort(); clearTimeout(timer); clearTimeout(expires) }
  }, [session, status])

  async function generate() {
    if (working.current) return
    if (!name.trim() || !selectedAgent) { setError('请填写名称并选择绑定 Agent。'); return }
    working.current = true
    const currentVersion = ++version.current
    if (sessionId.current) cancelSession(sessionId.current)
    sessionId.current = null
    setSession(null); setBotId(''); setStatus('pending'); setError(''); setBusy(true)
    try {
      const created = await api<ScanSession>('/api/admin/feishu-pairing', { method: 'POST', body: JSON.stringify({ name: name.trim() }) })
      if (!mounted.current || currentVersion !== version.current) { cancelSession(created.pairingId); return }
      sessionId.current = created.pairingId
      setSession(created)
    } catch (cause) {
      if (mounted.current && currentVersion === version.current) setError(cause instanceof Error ? cause.message : '二维码生成失败，请重试。')
    } finally {
      working.current = false
      if (mounted.current && currentVersion === version.current) setBusy(false)
    }
  }

  async function complete() {
    if (!session || working.current) return
    if (!name.trim() || !selectedAgent) { setError('请填写名称并选择绑定 Agent。'); return }
    working.current = true
    setBusy(true); setError('')
    try {
      await api(`/api/admin/feishu-pairing/${session.pairingId}/complete`, { method: 'POST',
        body: JSON.stringify({ name: name.trim(), agentConfigId: selectedAgent, groupSessionScope: scope, showThinking }) })
      if (!mounted.current) return
      setStatus('completed')
      await onSaved()
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '配对保存失败，请重试。')
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return <form id={formId} className="grid gap-5" onSubmit={event => {
    event.preventDefault()
    if (!session || retryable) void generate()
    else if (status === 'paired' || status === 'completed') void complete()
    else setError('请先使用飞书扫码，并在手机上确认创建机器人。')
  }}>
    <p className="text-sm leading-6 text-muted-foreground">使用飞书扫一扫，在手机上确认创建应用机器人后，点击「完成配对」连接 Agent，无需复制 App ID 和 App Secret。</p>
    <fieldset disabled={busy} className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
      <div className="grid gap-2"><Label htmlFor={`${prefix}-name`}>Bot 显示名称</Label><Input id={`${prefix}-name`} required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></div>
      <div className="grid gap-2"><Label htmlFor={`${prefix}-agent`}>绑定 Agent</Label>
        <Select required value={selectedAgent} onValueChange={value => setAgentId(value ?? '')}>
          <SelectTrigger id={`${prefix}-agent`}><SelectValue>{value => state?.agents.find(agent => agent.id === value)?.name ?? '请选择 Agent'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>{state?.agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}</SelectContent>
        </Select></div>
      <div className="grid gap-2"><Label htmlFor={`${prefix}-scope`}>群聊会话范围</Label>
        <Select value={scope} onValueChange={value => setScope(value === 'user' ? 'user' : 'chat')}>
          <SelectTrigger id={`${prefix}-scope`}><SelectValue>{value => value === 'user' ? '群内按用户隔离' : '整个群共用'}</SelectValue></SelectTrigger>
          <SelectContent alignItemWithTrigger={false}><SelectItem value="chat">整个群共用</SelectItem><SelectItem value="user">群内按用户隔离</SelectItem></SelectContent>
        </Select></div>
      <label className="flex items-center gap-2 text-sm font-medium"><Checkbox checked={showThinking} onCheckedChange={value => setShowThinking(value === true)} />逐段发送回复进度</label>
    </fieldset>
    <div className="rounded-xl border p-5" aria-live="polite">
      {!session || retryable ? <div className="flex flex-col items-center gap-3 text-center text-sm text-muted-foreground">
        <p>{status === 'expired' ? '二维码已过期，请重新生成。' : status === 'denied' ? '已取消授权，可以重新扫码。' : status === 'failed' ? '扫码创建未完成，请重试或使用手动绑定。' : '生成二维码后，使用中国版飞书扫码创建机器人。'}</p>
        <Button type="button" disabled={busy || !state?.agents.length} onClick={() => void generate()}>{busy ? '生成中…' : session ? '重新生成二维码' : '生成二维码'}</Button>
      </div> : status === 'pending' ? <div className="flex flex-col items-center gap-4 sm:flex-row">
        <div className="shrink-0 rounded-lg bg-white p-2"><QRCodeSVG value={session.authUrl} size={224} marginSize={4} title="飞书创建机器人二维码" /></div>
        <div className="grid gap-2 text-sm"><p className="font-medium">等待飞书扫码确认…</p>
          <p className="text-muted-foreground">在手机上确认创建机器人和所需权限。二维码有效至 {new Date(session.expiresAt).toLocaleTimeString('zh-CN')}。</p>
          <a href={session.authUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline">打开飞书授权页面<ExternalLink className="size-3.5" /></a>
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" disabled={busy} onClick={() => void generate()}>重新生成二维码</Button>
        </div>
      </div> : <div className="grid gap-2 text-sm"><p className="font-medium text-green-600">{status === 'completed' ? '飞书配对已保存' : '飞书机器人已创建'}</p>
        {botId && <code className="break-all font-mono text-xs">{botId}</code>}
        <p className="text-muted-foreground">确认名称和 Agent 后完成配对。应用密钥由服务端自动保存。</p></div>}
    </div>
    <p className="text-xs leading-6 text-muted-foreground">扫码页会申请机器人收发消息和报告附件权限。创建与发布遵循所在企业的审批规则；若连接后无法收发，请检查应用可用范围、消息权限及长连接事件订阅。需要绑定已有应用时，请切换「手动绑定」。</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!hideFooter && <div className="flex justify-end gap-2">
      {onCancel && <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>取消</Button>}
      {['paired', 'completed'].includes(status) && <Button type="submit" disabled={busy || !state?.agents.length}>{busy ? '配对中…' : '完成配对'}</Button>}
    </div>}
  </form>
}
