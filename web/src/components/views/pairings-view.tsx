import { toast } from 'sonner'
import { matchesSearch, botConnectionState } from '@/lib/list-filters'
import { useState } from 'react'
import { Plus, MessagesSquare, Cloud, Send } from 'lucide-react'
import { EmptyState, ListToolbar, NoResults, FilterPills } from '@/components/list-toolbar'
import { ConfirmButton } from '@/components/confirm-button'
import { PanelCard } from '@/components/panel-card'
import { BotStatusBadge } from '@/components/status-badges'
import { TableSkeleton } from '@/components/table-skeleton'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { api } from '@/lib/api'
import { toastTask } from '@/lib/toast-task'
import { botPlatformLabel } from '@/lib/bot-channel'
import type { AdminState, BotPlatform } from '@/lib/types'

export function PairingsView({
  state,
  reload,
  onEdit,
  onSetupAgent,
}: {
  state: AdminState | null
  reload: () => Promise<void>
  onSetupAgent: () => void
  onEdit: (id?: string, platform?: BotPlatform) => void
}) {
  const [query, setQuery] = useState('')
  const [testing, setTesting] = useState<string | null>(null)
  const [filter, setFilter] = useState('all')
  const [platform, setPlatform] = useState<BotPlatform>('wecom')
  const bots = (state?.bots ?? []).filter(bot => (bot.platform ?? 'wecom') === platform)
  const items = bots.filter(b => matchesSearch(query, b.name, b.botId, b.agentName, b.sendUrlOrigin) && (filter === 'all' || botConnectionState(b, state?.connections[b.id]) === filter))
  const label = botPlatformLabel(platform)

  async function testBot(id: string) {
    setTesting(id)
    try {
      const result = await api<{ mode: string }>(`/api/admin/bots/${id}/test`, { method: 'POST', body: '{}' })
      toast.success(result.mode === 'push' ? '测试消息已发送，请在云之家查看' : 'Bot 长连接正常')
      await reload()
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)) }
    finally { setTesting(null) }
  }

  async function removeBot(id: string) {
    try {
      await toastTask(api(`/api/admin/bots/${id}`, { method: 'DELETE' }), '删除中…', 'Bot 配对已删除')
      await reload()
    } catch {
      // 错误已由 toastTask 提示
    }
  }

  return (
    <Tabs value={platform} onValueChange={value => { setPlatform(value === 'feishu' ? 'feishu' : value === 'yunzhijia' ? 'yunzhijia' : 'wecom'); setQuery(''); setFilter('all') }}>
      <TabsList aria-label="机器人平台" className="h-11">
        <TabsTrigger value="wecom"><MessagesSquare />企业微信<span className="ml-1 text-xs opacity-70">{state?.bots.filter(bot => (bot.platform ?? 'wecom') === 'wecom').length ?? 0}</span></TabsTrigger>
        <TabsTrigger value="yunzhijia"><Cloud />云之家<span className="ml-1 text-xs opacity-70">{state?.bots.filter(bot => bot.platform === 'yunzhijia').length ?? 0}</span></TabsTrigger>
        <TabsTrigger value="feishu"><Send />飞书<span className="ml-1 text-xs opacity-70">{state?.bots.filter(bot => bot.platform === 'feishu').length ?? 0}</span></TabsTrigger>
      </TabsList>
      <TabsContent key={platform} value={platform}>
    <PanelCard
      title={`${label} Bot 配对列表`}
      hint="每个 Bot 只能选择一个 Agent；修改配对后，新消息自动进入新 Agent。"
      toolbar={state && bots.length > 0 && <ListToolbar query={query} onQueryChange={setQuery} placeholder="搜索 Bot 名称、ID 或 Agent" count={items.length} total={bots.length}><FilterPills value={filter} onChange={setFilter} options={[{value:'all',label:'全部'}, {value:'online',label:'在线'}, {value:'attention',label:'待处理'}, {value:'disabled',label:'已停用'}]} /></ListToolbar>}
      action={(!state || bots.length > 0) && <Button disabled={!state} onClick={() => onEdit(undefined, platform)}><Plus />新增配对</Button>}
    >
      {!state ? (
        <TableSkeleton />
      ) : bots.length === 0 ? (
        <EmptyState icon={platform === 'feishu' ? Send : platform === 'yunzhijia' ? Cloud : MessagesSquare} title={`还没有${label} Bot 配对`} description={platform === 'feishu' ? '用飞书扫码创建机器人并绑定 WMA Agent，也可手动填写已有应用凭据。' : platform === 'yunzhijia' ? '粘贴云之家对话机器人的 Webhook 地址，绑定已有 WMA Agent，即可在云之家发起文本对话。' : '先连接一个 WMA Agent，再创建 Bot 配对，让团队可以在企业微信中直接发起运维对话。'} action={<Button onClick={state.agents.length ? () => onEdit(undefined, platform) : onSetupAgent}><Plus />{state.agents.length ? `新增${label}配对` : '先连接 Agent'}</Button>} />
      ) : items.length === 0 ? <NoResults onReset={() => { setQuery(''); setFilter('all') }} /> : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Bot</TableHead>
              <TableHead>唯一绑定</TableHead>
              <TableHead>长连接</TableHead>
              <TableHead>会话范围</TableHead>
              <TableHead>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((b) => (
              <TableRow key={b.id}>
                <TableCell>
                  <div className="font-medium">{b.name}</div>
                  <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs">
                    {b.platform === 'yunzhijia' ? b.sendUrlOrigin : b.botId}
                  </code>
                </TableCell>
                <TableCell>{b.agentName || '待绑定 WMA Agent'}</TableCell>
                <TableCell>
                  <BotStatusBadge bot={b} connection={state.connections[b.id]} />
                </TableCell>
                <TableCell>{b.platform === 'yunzhijia' && b.yunzhijiaBotType !== 'group' ? '个人 · 按用户' : b.groupSessionScope === 'user' ? '群聊 · 按用户' : '整个群'}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => onEdit(b.id, platform)}>
                      编辑
                    </Button>
                    <Button variant="outline" size="sm" disabled={!b.enabled || testing !== null} onClick={() => void testBot(b.id)}>
                      {testing === b.id ? '测试中…' : b.platform === 'yunzhijia' ? '测试推送' : '测试连接'}
                    </Button>
                    <ConfirmButton
                      trigger={
                        <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive">
                          删除
                        </Button>
                      }
                      title="确认删除这个 Bot 配对？"
                      description="删除后该 Bot 的长连接会断开。"
                      onConfirm={() => removeBot(b.id)}
                    />
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </PanelCard>
      </TabsContent>
    </Tabs>
  )
}
