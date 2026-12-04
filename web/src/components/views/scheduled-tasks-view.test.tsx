import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ScheduledTaskForm, ScheduledTasksView } from './scheduled-tasks-view'
import { PairingsView } from './pairings-view'
import { api } from '@/lib/api'
import type { AdminState, BotConfig, ScheduledTask } from '@/lib/types'
vi.mock('@/lib/api', () => ({ api: vi.fn() }))
const cloud: BotConfig = { id: 'cloud', name: '个人助手', platform: 'yunzhijia', yunzhijiaBotType: 'personal',
  botId: 'yzj:test', agentConfigId: 'agent', agentName: 'Agent', enabled: true, showThinking: true, groupSessionScope: 'chat', welcomeText: '', placeholder: '' }
const task: ScheduledTask = { id: 'task', name: '巡检', botConfigId: 'cloud', botName: '个人助手', agentName: 'Agent', prompt: '检查资源',
  schedule: { kind: 'daily', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] }, enabled: true, revision: 1,
  targetChatId: 'yzj-fixed:test', targetChatName: '云之家个人会话', bindCode: 'CODE', nextRunAt: 1796259600000,
  createdAt: 0, updatedAt: 0, lastRun: null }
const state: AdminState = { bots: [cloud, { ...cloud, id: 'wecom', name: '企微助手', platform: 'wecom' }], agents: [], connections: {},
  wmaCredentials: [], tencentCredentials: [], architectureWatches: [], alertIntegrations: [], alertJobs: [], scheduledTasks: [task] }
beforeEach(() => { vi.clearAllMocks(); vi.mocked(api).mockResolvedValue({ items: [], mode: 'push' }) })
async function choose(label: string, name: string) {
  fireEvent.click(screen.getByRole('combobox', { name: label }))
  const option = await screen.findByRole('option', { name })
  fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option)
}

it('creates a weekly cloud task with a persistent prompt and no binding step', async () => {
  const saved = vi.fn(), props = { state, onSaved: saved, onCancel: vi.fn() }
  const { rerender } = render(<ScheduledTaskForm {...props} />)
  fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '每日巡检' } })
  fireEvent.change(screen.getByLabelText('执行 Prompt'), { target: { value: '检查生产环境并总结' } })
  await choose('执行周期', '每周')
  fireEvent.change(screen.getByLabelText('执行时间（北京时间）'), { target: { value: '10:30' } })
  fireEvent.click(screen.getByRole('button', { name: '周六' }))
  rerender(<ScheduledTaskForm {...props} state={{ ...state }} />)
  expect((screen.getByLabelText('执行 Prompt') as HTMLTextAreaElement).value).toBe('检查生产环境并总结')
  expect(screen.getByText(/直接推送到该机器人的个人会话，无需绑定/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '保存任务' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const [path, options] = vi.mocked(api).mock.calls[0]
  expect(path).toBe('/api/admin/scheduled-tasks')
  expect(JSON.parse(String(options?.body))).toMatchObject({ botConfigId: 'cloud', prompt: '检查生产环境并总结', enabled: true, schedule: { kind: 'weekly', time: '10:30', days: [1, 2, 3, 4, 5, 6] } })
})

it('switches to WeCom with group guidance and keeps a failed edit intact', async () => {
  vi.mocked(api).mockRejectedValue(new Error('保存失败'))
  const saved = vi.fn()
  render(<ScheduledTaskForm record={task} state={state} onSaved={saved} onCancel={vi.fn()} />)
  await choose('执行 Bot', '企微助手 · 企业微信')
  await choose('执行周期', '固定间隔')
  fireEvent.change(screen.getByLabelText('间隔（分钟）'), { target: { value: '15' } })
  expect(screen.getByText(/保存后在目标企业微信群发送绑定指令/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '保存任务' }))
  expect((await screen.findByRole('alert')).textContent).toBe('保存失败')
  expect((screen.getByLabelText('间隔（分钟）') as HTMLInputElement).value).toBe('15')
  expect(saved).not.toHaveBeenCalled()
})

it('lists fixed targets, runs on demand, pauses and opens persisted execution history', async () => {
  vi.mocked(api).mockImplementation(async path => path.endsWith('/runs') ? { items: [{ id: 'run', source: 'manual', createdAt: 1796259600000, status: 'completed', answer: '检查成功', error: null }] } : {})
  const reload = vi.fn()
  render(<ScheduledTasksView state={state} reload={reload} />)
  expect(screen.getByText('固定地址，无需绑定')).toBeTruthy()
  expect(screen.queryByText(/bind-task/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '立即执行' }))
  await waitFor(() => expect(api).toHaveBeenCalledWith('/api/admin/scheduled-tasks/task/run', expect.objectContaining({ method: 'POST' })))
  await waitFor(() => expect(reload).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByRole('button', { name: '暂停' }))
  await waitFor(() => expect(api).toHaveBeenCalledWith('/api/admin/scheduled-tasks/task/pause', expect.anything()))
  fireEvent.click(screen.getByRole('button', { name: '记录' }))
  expect(await screen.findByText('检查成功')).toBeTruthy()
})

it('blocks overlapping manual runs and displays WeCom task binding instructions', () => {
  render(<ScheduledTasksView state={{ ...state, scheduledTasks: [
    { ...task, lastRun: { id: 'run', status: 'running', error: '', createdAt: 0, completedAt: null } },
    { ...task, id: 'wecom-task', name: '企微定时', botConfigId: 'wecom', targetChatId: '', targetChatName: '' },
  ] }} reload={vi.fn()} />)
  expect(screen.getAllByRole('button', { name: '立即执行' }).every(b => (b as HTMLButtonElement).disabled)).toBe(true)
  expect((screen.getByLabelText('企微定时绑定指令') as HTMLInputElement).value).toBe('/bind-task CODE')
})

it('tests cloud push only after the user presses the Bot test button', async () => {
  const reload = vi.fn()
  render(<PairingsView state={state} reload={reload} onEdit={vi.fn()} onSetupAgent={vi.fn()} />)
  expect(api).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '测试连接' })).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: /云之家/ }))
  fireEvent.click(screen.getByRole('button', { name: '测试推送' }))
  await waitFor(() => expect(api).toHaveBeenCalledWith('/api/admin/bots/cloud/test', expect.objectContaining({ method: 'POST' })))
  await waitFor(() => expect(reload).toHaveBeenCalledOnce())
})
