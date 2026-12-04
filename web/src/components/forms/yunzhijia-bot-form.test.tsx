import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { YunzhijiaBotForm } from '@/components/forms/yunzhijia-bot-form'
import { BotDialog } from '@/components/dialogs/bot-dialog'
import { PairingsView } from '@/components/views/pairings-view'
import { api } from '@/lib/api'
import type { AdminState, BotConfig } from '@/lib/types'

vi.mock('@/lib/api', () => ({ api: vi.fn() }))
vi.mock('@/lib/toast-task', () => ({ toastTask: (task: Promise<unknown>) => task }))
const bot: BotConfig = { id: 'cloud-bot', name: '云之家助手', botId: 'yzj:opaque-id', platform: 'yunzhijia', agentConfigId: 'agent', agentName: 'SRE Agent',
  enabled: true, showThinking: false, groupSessionScope: 'chat', yunzhijiaBotType: 'personal', sendUrlConfigured: true,
  sendUrlOrigin: 'https://www.yunzhijia.com', welcomeText: '', placeholder: '' }
const state: AdminState = { bots: [bot, { ...bot, platform: 'wecom', id: 'wecom-bot', name: '企微助手' }],
  agents: [{ id: 'agent', name: 'SRE Agent', agentId: 'remote-agent', credentialConfigId: 'key', credentialName: 'key', controlTimeoutMs: 1000,
    promptTimeoutMs: 1000, includeThinking: false, revision: 1, runtimeCredentialId: null, runtimeCredentialName: null,
    runtimeRegion: null, wmaVersionId: null, wmaVersionName: null, runtimeCredentialOutdated: false }],
  connections: { 'cloud-bot': { status: 'authenticated' } }, wmaCredentials: [], tencentCredentials: [], architectureWatches: [], alertIntegrations: [], alertJobs: [] }
beforeEach(() => { vi.clearAllMocks(); vi.mocked(api).mockResolvedValue({}) })

async function choose(label: string, optionName: string) {
  fireEvent.click(screen.getByRole('combobox', { name: label }))
  const option = await screen.findByRole('option', { name: optionName })
  fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option)
}

it('switches platform lists and carries the platform into new and edit actions', () => {
  const edit = vi.fn()
  render(<PairingsView state={state} onEdit={edit} onSetupAgent={vi.fn()} reload={vi.fn()} />)
  expect(screen.getByText('企微助手')).toBeTruthy()
  expect(screen.queryByText('云之家助手')).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: /云之家/ }))
  expect(screen.getByText('云之家助手')).toBeTruthy()
  expect(screen.queryByText('企微助手')).toBeNull()
  expect(screen.getByText('已连接')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '新增配对' }))
  expect(edit).toHaveBeenLastCalledWith(undefined, 'yunzhijia')
  fireEvent.click(screen.getByRole('button', { name: '编辑' }))
  expect(edit).toHaveBeenLastCalledWith('cloud-bot', 'yunzhijia')
})

it('opens a cloud form for a cloud pairing and retains WeCom scan and manual choices', () => {
  const props = { open: true, state, onSaved: vi.fn(), onOpenChange: vi.fn() }
  const { rerender } = render(<BotDialog {...props} platform="yunzhijia" />)
  expect(screen.getByRole('heading', { name: '新增云之家 Bot 配对' })).toBeTruthy()
  expect(screen.getByLabelText('云之家机器人 Webhook 地址')).toBeTruthy()
  expect(screen.queryByRole('tab', { name: '扫码创建' })).toBeNull()
  rerender(<BotDialog {...props} platform="wecom" />)
  expect(screen.getByRole('tab', { name: '扫码创建' })).toBeTruthy()
  expect(screen.getByRole('tab', { name: '绑定已有机器人' })).toBeTruthy()
})

it('creates a group pairing with a selected conversation scope and no WeCom credentials', async () => {
  const saved = vi.fn()
  render(<YunzhijiaBotForm state={state} onSaved={saved} />)
  fireEvent.change(screen.getByLabelText('Bot 显示名称'), { target: { value: '运维群助手' } })
  fireEvent.change(screen.getByLabelText('云之家机器人 Webhook 地址'), { target: { value: 'https://www.yunzhijia.com/robot/send?yzjtoken=test' } })
  await choose('机器人类型', '群组对话机器人')
  await choose('群聊会话范围', '群内按用户隔离')
  fireEvent.click(screen.getByRole('button', { name: '保存配对' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const [path, init] = vi.mocked(api).mock.calls[0]
  expect(path).toBe('/api/admin/bots'); expect(init?.method).toBe('POST')
  expect(JSON.parse(String(init?.body))).toEqual({ platform: 'yunzhijia', name: '运维群助手', agentConfigId: 'agent',
    sendMsgUrl: 'https://www.yunzhijia.com/robot/send?yzjtoken=test', yunzhijiaBotType: 'group', groupSessionScope: 'user', enabled: true })
})

it('keeps edits across polling and sends a blank URL to retain the saved credential', async () => {
  const saved = vi.fn(), { rerender } = render(<YunzhijiaBotForm record={{ ...bot }} state={state} onSaved={saved} />)
  fireEvent.change(screen.getByLabelText('Bot 显示名称'), { target: { value: '改过的名称' } })
  fireEvent.click(screen.getByRole('checkbox', { name: '启用该云之家 Bot' }))
  rerender(<YunzhijiaBotForm record={{ ...bot }} state={{ ...state }} onSaved={saved} />)
  expect((screen.getByLabelText('Bot 显示名称') as HTMLInputElement).value).toBe('改过的名称')
  expect((screen.getByLabelText('云之家机器人 Webhook 地址') as HTMLInputElement).value).toBe('')
  fireEvent.click(screen.getByRole('button', { name: '保存配对' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const [path, init] = vi.mocked(api).mock.calls[0]
  expect(path).toBe('/api/admin/bots/cloud-bot'); expect(init?.method).toBe('PUT')
  expect(JSON.parse(String(init?.body))).toMatchObject({ name: '改过的名称', sendMsgUrl: '', enabled: false })
})

it('keeps the form open with an error when saving fails', async () => {
  const saved = vi.fn()
  vi.mocked(api).mockRejectedValue(new Error('Invalid 云之家 Webhook 地址'))
  render(<YunzhijiaBotForm record={bot} state={state} onSaved={saved} />)
  fireEvent.click(screen.getByRole('button', { name: '保存配对' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Invalid 云之家 Webhook 地址')
  expect(saved).not.toHaveBeenCalled()
  expect((screen.getByRole('button', { name: '保存配对' }) as HTMLButtonElement).disabled).toBe(false)
})

it('keeps the dropdown open on trigger focus and background refresh, with Chinese labels', async () => {
  const props = { open: true, state, platform: 'yunzhijia' as const, onSaved: vi.fn(), onOpenChange: vi.fn() }
  const { rerender } = render(<BotDialog {...props} />)
  const trigger = screen.getByRole('combobox', { name: '机器人类型' })
  expect(trigger.textContent).toContain('个人机器人')
  fireEvent.click(trigger)
  await screen.findByRole('option', { name: '群组对话机器人' })
  fireEvent.focus(trigger)
  rerender(<BotDialog {...props} state={{ ...state }} />)
  expect(screen.getByRole('listbox')).toBeTruthy()
  const option = screen.getByRole('option', { name: '群组对话机器人' })
  fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option)
  await waitFor(() => expect(trigger.textContent).toContain('群组对话机器人'))
  expect(screen.getByRole('combobox', { name: '群聊会话范围' }).textContent).toContain('整个群共用')
})
