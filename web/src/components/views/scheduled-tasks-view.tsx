import { useEffect, useState } from 'react'
import { Clock, Plus, Play, History } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { botLabel, botBindingHint, botTargetLabel } from '@/lib/bot-channel'
import { copyText } from '@/lib/clipboard'
import type { AdminState, ScheduledTask, ScheduledRun, TaskSchedule } from '@/lib/types'
import { PanelCard } from '@/components/panel-card'
import { ConfirmButton } from '@/components/confirm-button'
import { EmptyState, ListToolbar, NoResults } from '@/components/list-toolbar'
import { StatusBadge } from '@/components/status-badges'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Table, TableHead, TableHeader, TableRow, TableBody, TableCell } from '@/components/ui/table'

const weekdays = ['日', '一', '二', '三', '四', '五', '六']
const statuses: Record<string, string> = { queued: '排队中', running: '执行中', delivery_pending: '等待推送', completed: '已完成', failed: '失败', cancelled: '已取消' }
const active = (task: ScheduledTask) => ['queued', 'running', 'delivery_pending'].includes(task.lastRun?.status ?? '')
function time(value?: number | null) { return value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—' }
export function scheduleLabel(schedule: TaskSchedule) {
  return schedule.kind === 'interval' ? `每 ${schedule.everyMinutes} 分钟` : schedule.kind === 'daily' ? `每天 ${schedule.time}` : `每周${schedule.days.map(d => weekdays[d]).join('、')} ${schedule.time}`
}

export function ScheduledTaskForm({ record, state, onSaved, onCancel }: {
  record?: ScheduledTask; state: AdminState; onSaved: () => Promise<void>; onCancel: () => void
}) {
  const [name, setName] = useState(record?.name ?? '')
  const [botId, setBotId] = useState(record?.botConfigId ?? state.bots.find(b => b.enabled && b.agentConfigId)?.id ?? '')
  const [prompt, setPrompt] = useState(record?.prompt ?? '')
  const [schedule, setSchedule] = useState<TaskSchedule>(record?.schedule ?? { kind: 'daily', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] })
  const [enabled, setEnabled] = useState(record?.enabled ?? true)
  const [saving, setSaving] = useState(false), [error, setError] = useState('')
  const bot = state.bots.find(b => b.id === botId), cloud = bot?.platform === 'yunzhijia'
  return <form className="grid gap-5" onSubmit={async e => {
    e.preventDefault(); setSaving(true); setError('')
    try {
      await api(`/api/admin/scheduled-tasks${record ? `/${record.id}` : ''}`, { method: record ? 'PUT' : 'POST',
        body: JSON.stringify({ name, botConfigId: botId, prompt, schedule, enabled }) })
      toast.success(cloud ? '任务已保存，将推送到机器人的固定会话' : '任务已保存，请确认推送群已绑定')
      await onSaved()
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }}>
    <fieldset disabled={saving} className="grid gap-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-2"><Label htmlFor="task-name">任务名称</Label><Input id="task-name" required maxLength={100} value={name} placeholder="每日资源巡检" onChange={e => setName(e.target.value)} /></div>
        <div className="grid gap-2"><Label htmlFor="task-bot">执行 Bot</Label>
          <Select value={botId} onValueChange={v => setBotId(v ?? '')}>
            <SelectTrigger id="task-bot"><SelectValue>{bot ? botLabel(bot) : '请选择 Bot'}</SelectValue></SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>{state.bots.filter(b => b.enabled && b.agentConfigId).map(b => <SelectItem key={b.id} value={b.id}>{botLabel(b)}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </div>
      <div className="rounded-lg border bg-muted/30 p-3 text-sm">
        <p>{cloud ? `直接推送到${bot?.yunzhijiaBotType === 'group' ? '该机器人的固定群聊' : '该机器人的个人会话'}，无需绑定。` : record?.targetChatId && record.botConfigId === botId ? `推送到 ${record.targetChatName}` : `保存后在目标${botTargetLabel(bot)}发送绑定指令，再开始定时推送。`}</p>
        <p className="mt-1 text-xs text-muted-foreground">执行 Agent：{bot?.agentName || '请先配置 Bot 与 Agent 配对'}。每次执行使用独立会话。</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-2"><Label htmlFor="task-frequency">执行周期</Label>
          <Select value={schedule.kind} onValueChange={value => setSchedule(value === 'interval' ? { kind: 'interval', everyMinutes: 60 } : { kind: value === 'weekly' ? 'weekly' : 'daily', time: '09:00', days: value === 'weekly' ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6] })}>
            <SelectTrigger id="task-frequency"><SelectValue>{schedule.kind === 'interval' ? '固定间隔' : schedule.kind === 'weekly' ? '每周' : '每天'}</SelectValue></SelectTrigger>
            <SelectContent alignItemWithTrigger={false}><SelectItem value="daily">每天</SelectItem><SelectItem value="weekly">每周</SelectItem><SelectItem value="interval">固定间隔</SelectItem></SelectContent>
          </Select>
        </div>
        <div className="grid gap-2">{schedule.kind === 'interval' ? <><Label htmlFor="task-interval">间隔（分钟）</Label><Input id="task-interval" type="number" min={1} max={10080} required value={schedule.everyMinutes} onChange={e => setSchedule({ kind: 'interval', everyMinutes: Number(e.target.value) })} /></>
          : <><Label htmlFor="task-time">执行时间（北京时间）</Label><Input id="task-time" type="time" required value={schedule.time} onChange={e => setSchedule({ ...schedule, time: e.target.value })} /></>}</div>
      </div>
      {schedule.kind === 'weekly' && <div className="grid gap-2"><Label>执行星期</Label><div className="flex flex-wrap gap-2">{weekdays.map((day, index) => <Button type="button" key={day} variant={schedule.days.includes(index) ? 'default' : 'outline'} aria-pressed={schedule.days.includes(index)} onClick={() => setSchedule({ ...schedule, days: schedule.days.includes(index) ? schedule.days.filter(d => d !== index) : [...schedule.days, index].sort() })}>周{day}</Button>)}</div></div>}
      <div className="grid gap-2"><Label htmlFor="task-prompt">执行 Prompt</Label><Textarea id="task-prompt" required maxLength={20000} className="min-h-40 max-h-72 resize-y [field-sizing:fixed]" value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="检查生产环境资源健康状态，汇总异常、证据和建议，并给出简洁报告。" /></div>
      <label className="flex items-center gap-2"><Checkbox checked={enabled} onCheckedChange={v => setEnabled(v === true)} />启用定时执行</label>
      <p className="text-xs leading-6 text-muted-foreground">统一使用北京时间（Asia/Shanghai）。上一轮未完成时跳过本次触发；服务停机期间错过的时间合并执行一次，不连续补跑。执行历史保留 30 天。</p>
    </fieldset>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <DialogFooter><Button type="button" variant="outline" disabled={saving} onClick={onCancel}>取消</Button><Button type="submit" disabled={saving || !botId || (schedule.kind === 'weekly' && !schedule.days.length)}>{saving ? '保存中…' : '保存任务'}</Button></DialogFooter>
  </form>
}

export function ScheduledTasksView({ state, reload }: { state: AdminState | null; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState<ScheduledTask | 'new' | null>(null), [query, setQuery] = useState('')
  const [historyId, setHistoryId] = useState<string | null>(null), [runs, setRuns] = useState<ScheduledRun[]>([]), [historyError, setHistoryError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const tasks = state?.scheduledTasks ?? [], items = tasks.filter(t => `${t.name} ${t.botName} ${t.prompt}`.toLowerCase().includes(query.toLowerCase()))
  useEffect(() => {
    if (!historyId) return
    let disposed = false
    api<{ items: ScheduledRun[] }>(`/api/admin/scheduled-tasks/${historyId}/runs`).then(result => { if (!disposed) { setRuns(result.items); setHistoryError('') } })
      .catch(e => { if (!disposed) setHistoryError(e.message) })
    return () => { disposed = true }
  }, [historyId, state?.scheduledTasks])
  async function action(id: string, action: string, success: string) {
    setBusy(id)
    try { await api(`/api/admin/scheduled-tasks/${id}${action ? `/${action}` : ''}`, { method: action ? 'POST' : 'DELETE', body: '{}' }); toast.success(success); await reload() }
    catch (e) { toast.error(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(null) }
  }
  return <>
    <PanelCard title="定时任务列表" hint="选择 Bot 与 Prompt，让 Agent 按计划执行并推送结果。" action={<Button disabled={!state} onClick={() => {
      if (!state?.bots.some(b => b.enabled && b.agentConfigId)) { toast.error('请先创建并启用 Bot–Agent 配对'); return }
      setEditing('new')
    }}><Plus />新增任务</Button>}>
      <ListToolbar query={query} onQueryChange={setQuery} placeholder="搜索任务、Bot 或 Prompt" count={items.length} total={tasks.length} />
      {!state ? <p className="p-6 text-muted-foreground">加载中…</p> : !tasks.length ? <EmptyState icon={Clock} title="安排你的第一个定时任务" description="每日巡检、周报汇总或定期检查，把重复工作交给 Agent。" /> : !items.length ? <NoResults onReset={() => setQuery('')} /> : <Table>
        <TableHeader><TableRow><TableHead>任务 / Bot</TableHead><TableHead>执行计划</TableHead><TableHead>推送目标</TableHead><TableHead>最近执行</TableHead><TableHead>操作</TableHead></TableRow></TableHeader>
        <TableBody>{items.map(task => {
          const bot = state.bots.find(b => b.id === task.botConfigId), cloud = bot?.platform === 'yunzhijia'
          return <TableRow key={task.id}>
            <TableCell><p className="font-medium">{task.name}</p><p className="mt-1 text-xs text-muted-foreground">{bot ? botLabel(bot) : task.botName} → {task.agentName}</p><p className="mt-1 max-w-64 truncate text-xs text-muted-foreground" title={task.prompt}>{task.prompt}</p></TableCell>
            <TableCell><p>{scheduleLabel(task.schedule)}</p><div className="my-1"><StatusBadge tone={task.enabled && task.targetChatId ? 'success' : 'warning'}>{!task.enabled ? '已暂停' : task.targetChatId ? '已启用' : '等待绑定'}</StatusBadge></div><p className="text-xs text-muted-foreground">{task.enabled && task.targetChatId ? `下次：${time(task.nextRunAt)}` : '—'}</p></TableCell>
            <TableCell><p className="max-w-56 break-words text-sm">{task.targetChatName || `等待绑定${botTargetLabel(bot)}`}</p>{cloud ? <p className="text-xs text-muted-foreground">固定地址，无需绑定</p> : !task.targetChatId && <div className="mt-2 max-w-64"><p className="mb-1 text-xs text-muted-foreground">{botBindingHint(bot)}</p><Input readOnly aria-label={`${task.name}绑定指令`} value={`/bind-task ${task.bindCode}`} onFocus={e => e.target.select()} /><Button size="xs" variant="ghost" onClick={async () => { if (await copyText(`/bind-task ${task.bindCode}`)) toast.success('绑定指令已复制'); else toast.info('请手动复制绑定指令') }}>复制指令</Button></div>}</TableCell>
            <TableCell><span>{task.lastRun ? statuses[task.lastRun.status] || task.lastRun.status : '尚未执行'}</span><p className="mt-1 text-xs text-muted-foreground">{time(task.lastRun?.createdAt)}</p>{task.lastRun?.error && <p className="mt-1 max-w-60 break-words text-xs text-destructive">{task.lastRun.error}</p>}</TableCell>
            <TableCell><div className="flex max-w-72 flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={busy === task.id || active(task) || !task.targetChatId || !bot?.enabled} onClick={() => void action(task.id, 'run', '已加入执行队列，结果将通过 Bot 推送')}><Play />立即执行</Button>
              <Button size="sm" variant="outline" onClick={() => setEditing(task)}>编辑</Button>
              <Button size="sm" variant="ghost" onClick={() => { setRuns([]); setHistoryError(''); setHistoryId(task.id) }}><History />记录</Button>
              <Button size="sm" variant="ghost" disabled={busy === task.id} onClick={() => void action(task.id, task.enabled ? 'pause' : 'resume', task.enabled ? '定时任务已暂停' : '定时任务已启用')}>{task.enabled ? '暂停' : '启用'}</Button>
              {!cloud && task.targetChatId && <Button size="sm" variant="ghost" disabled={busy === task.id} onClick={() => void action(task.id, 'unbind', '已解绑并暂停任务')}>解绑</Button>}
              <ConfirmButton trigger={<Button size="sm" variant="ghost" disabled={busy === task.id}>删除</Button>} title="删除定时任务及执行记录？" onConfirm={() => action(task.id, '', '任务已删除')} />
            </div></TableCell>
          </TableRow>
        })}</TableBody>
      </Table>}
    </PanelCard>
    <Dialog open={!!editing} onOpenChange={open => { if (!open) setEditing(null) }}><DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>{editing === 'new' ? '新增定时任务' : '编辑定时任务'}</DialogTitle><DialogDescription>设置执行计划，由所选 Bot 绑定的 Agent 自动执行 Prompt。</DialogDescription></DialogHeader>
      {editing && state && <ScheduledTaskForm key={editing === 'new' ? 'new' : editing.id} record={editing === 'new' ? undefined : editing} state={state} onCancel={() => setEditing(null)} onSaved={async () => { setEditing(null); await reload() }} />}
    </DialogContent></Dialog>
    <Dialog open={!!historyId} onOpenChange={open => { if (!open) setHistoryId(null) }}><DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
      <DialogHeader><DialogTitle>任务执行记录</DialogTitle><DialogDescription>{tasks.find(t => t.id === historyId)?.name} · 最近 50 次，时间为北京时间</DialogDescription></DialogHeader>
      {historyError && <p role="alert" className="text-destructive">{historyError}</p>}
      {!runs.length && !historyError && <p className="text-muted-foreground">暂无执行记录。</p>}
      {runs.map(run => <details key={run.id} className="rounded-lg border p-3"><summary className="cursor-pointer text-sm">{time(run.createdAt)} · {run.source === 'manual' ? '手动执行' : '定时执行'} · {statuses[run.status] || run.status}</summary>
        <p className="mt-2 text-xs text-muted-foreground">开始：{time(run.startedAt)} · 结束：{time(run.completedAt)}</p>
        {run.error && <p className="mt-2 text-sm text-destructive">{run.error}</p>}<pre className="mt-3 whitespace-pre-wrap break-words font-sans text-sm leading-6">{run.answer || '暂无结果'}</pre>
      </details>)}
    </DialogContent></Dialog>
  </>
}
