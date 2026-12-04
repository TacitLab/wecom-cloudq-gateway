import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { FeishuBotForm } from '@/components/forms/feishu-bot-form'
import { BotDialog } from '@/components/dialogs/bot-dialog'
import { PairingsView } from '@/components/views/pairings-view'
import { OnboardingPage } from '@/components/views/onboarding-view'
import { api } from '@/lib/api'
import { botLabel, botTargetLabel, botBindingHint } from '@/lib/bot-channel'
import type { AdminState, BotConfig } from '@/lib/types'

vi.mock('@/lib/api', () => ({ api: vi.fn() }))
vi.mock('@/lib/toast-task', () => ({ toastTask: (task: Promise<unknown>) => task }))
const bot: BotConfig = { id: 'feishu-bot', name: '飞书助手', botId: 'cli_1234567890abcdef', platform: 'feishu', agentConfigId: 'agent', agentName: 'SRE Agent',
  enabled: true, showThinking: true, groupSessionScope: 'chat', welcomeText: '', placeholder: '' }
const state: AdminState = { bots: [bot, { ...bot, platform: 'wecom', id: 'wecom-bot', name: '企微助手' }],
  agents: [{ id: 'agent', name: 'SRE Agent', agentId: 'remote-agent', credentialConfigId: 'key', credentialName: 'key', controlTimeoutMs: 1000,
    promptTimeoutMs: 1000, includeThinking: false, revision: 1, runtimeCredentialId: null, runtimeCredentialName: null,
    runtimeRegion: null, wmaVersionId: null, wmaVersionName: null, runtimeCredentialOutdated: false }],
  connections: { 'feishu-bot': { status: 'authenticated' } }, wmaCredentials: [], tencentCredentials: [], architectureWatches: [], alertIntegrations: [], alertJobs: [] }
beforeEach(() => { vi.clearAllMocks(); vi.mocked(api).mockResolvedValue({}) })

it('keeps Feishu out of the WeCom count and carries its platform into create/edit actions', () => {
  const edit = vi.fn()
  render(<PairingsView state={state} onEdit={edit} onSetupAgent={vi.fn()} reload={vi.fn()} />)
  expect(screen.getByRole('tab', { name: /企业微信/ }).textContent).toBe('企业微信1')
  expect(screen.queryByText('飞书助手')).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: /飞书/ }))
  expect(screen.getByText('飞书助手')).toBeTruthy()
  expect(screen.queryByText('企微助手')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '新增配对' }))
  expect(edit).toHaveBeenLastCalledWith(undefined, 'feishu')
  fireEvent.click(screen.getByRole('button', { name: '编辑' }))
  expect(edit).toHaveBeenLastCalledWith('feishu-bot', 'feishu')
})

it('defaults to Feishu scan creation and retains manual credential binding', () => {
  render(<BotDialog open state={state} platform="feishu" onSaved={vi.fn()} onOpenChange={vi.fn()} />)
  expect(screen.getByRole('heading', { name: '新增飞书 Bot 配对' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '生成二维码' })).toBeTruthy()
  expect(screen.queryByLabelText('飞书 App ID')).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: '手动绑定' }))
  expect(screen.getByLabelText('飞书 App ID')).toBeTruthy()
  expect(screen.getByLabelText('飞书 App Secret').getAttribute('type')).toBe('password')
})

it('saves application credentials, the selected group scope and the Agent', async () => {
  const saved = vi.fn()
  render(<FeishuBotForm state={state} onSaved={saved} />)
  fireEvent.change(screen.getByLabelText('Bot 显示名称'), { target: { value: '巡检助手' } })
  fireEvent.change(screen.getByLabelText('飞书 App ID'), { target: { value: bot.botId } })
  fireEvent.change(screen.getByLabelText('飞书 App Secret'), { target: { value: 'app-secret' } })
  fireEvent.click(screen.getByRole('combobox', { name: '群聊会话范围' }))
  const option = await screen.findByRole('option', { name: '群内按用户隔离' })
  fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option)
  fireEvent.click(screen.getByRole('button', { name: '保存配对' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const [path, init] = vi.mocked(api).mock.calls[0]
  expect(path).toBe('/api/admin/bots'); expect(init?.method).toBe('POST')
  expect(JSON.parse(String(init?.body))).toEqual({ platform: 'feishu', name: '巡检助手', agentConfigId: 'agent', botId: bot.botId,
    secret: 'app-secret', groupSessionScope: 'user', enabled: true, showThinking: true })
})

it('retains edits across background polling and preserves the saved secret with an empty field', async () => {
  const saved = vi.fn(), { rerender } = render(<FeishuBotForm record={{ ...bot }} state={state} onSaved={saved} />)
  fireEvent.change(screen.getByLabelText('Bot 显示名称'), { target: { value: '改过的名称' } })
  fireEvent.click(screen.getByRole('checkbox', { name: '启用该飞书 Bot' }))
  rerender(<FeishuBotForm record={{ ...bot }} state={{ ...state }} onSaved={saved} />)
  expect((screen.getByLabelText('飞书 App ID') as HTMLInputElement).readOnly).toBe(true)
  expect((screen.getByLabelText('飞书 App Secret') as HTMLInputElement).value).toBe('')
  fireEvent.click(screen.getByRole('button', { name: '保存配对' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const [path, init] = vi.mocked(api).mock.calls[0]
  expect(path).toBe('/api/admin/bots/feishu-bot'); expect(init?.method).toBe('PUT')
  expect(JSON.parse(String(init?.body))).toMatchObject({ name: '改过的名称', secret: '', enabled: false })
})

it('shows save errors and leaves the pairing form open for correction', async () => {
  const saved = vi.fn()
  vi.mocked(api).mockRejectedValue(new Error('Invalid 飞书应用已配对'))
  render(<FeishuBotForm record={bot} state={state} onSaved={saved} />)
  fireEvent.click(screen.getByRole('button', { name: '保存配对' }))
  expect((await screen.findByRole('alert')).textContent).toContain('飞书应用已配对')
  expect(saved).not.toHaveBeenCalled()
})

it('offers Feishu in the first-run wizard with the shared submit button', () => {
  render(<OnboardingPage state={{ ...state, bots: [] }} onSaved={vi.fn()} onExit={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /创建 Bot 配对/ }))
  fireEvent.click(screen.getByRole('tab', { name: '飞书' }))
  expect(screen.getByRole('button', { name: '生成二维码' }).closest('form')?.id).toBe('wizard-step-form')
  fireEvent.click(screen.getByRole('tab', { name: '手动绑定' }))
  expect(screen.getByLabelText('飞书 App ID').closest('form')?.id).toBe('wizard-step-form')
  expect(screen.getByRole('button', { name: /完成配置/ }).getAttribute('form')).toBe('wizard-step-form')
})

it('uses Feishu group binding labels in alert, duty and scheduled task selectors', () => {
  expect(botLabel(bot)).toBe('飞书助手 · 飞书')
  expect(botTargetLabel(bot)).toBe('飞书群')
  expect(botBindingHint(bot)).toContain('目标飞书群')
})
