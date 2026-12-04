import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { AlertDialogForm } from './alert-dialog'
import { api } from '@/lib/api'
import type { AdminState, BotConfig } from '@/lib/types'

vi.mock('@/lib/api', () => ({ api: vi.fn() }))
vi.mock('@/lib/toast-task', () => ({ toastTask: (task: Promise<unknown>) => task }))
const cloud: BotConfig = { id: 'cloud', name: '云之家助手', platform: 'yunzhijia', yunzhijiaBotType: 'personal',
  botId: 'yzj:test', agentConfigId: 'agent', agentName: 'SRE', enabled: true, showThinking: true,
  groupSessionScope: 'chat', welcomeText: '', placeholder: '' }
const state: AdminState = { bots: [cloud, { ...cloud, id: 'wecom', name: '企微助手', platform: 'wecom' }],
  agents: [], connections: {}, wmaCredentials: [], architectureWatches: [], alertIntegrations: [], alertJobs: [],
  tencentCredentials: [{ id: 'credential', name: '腾讯云', createdAt: '' }] }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api).mockImplementation(async path => path.includes('prompt-reference')
    ? { defaultTemplate: '诊断 {{alarm_content}}', variables: [], sourceNotes: {} } : { items: [] })
})
async function choose(label: string, name: RegExp) {
  fireEvent.click(screen.getByRole('combobox', { name: label }))
  const option = await screen.findByRole('option', { name })
  fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option)
}

it('offers both platforms, keeps a cloud selection across refresh and saves a personal-session RCA configuration', async () => {
  const saved = vi.fn(), props = { open: true, state, onSaved: saved, onOpenChange: vi.fn() }
  const { rerender } = render(<AlertDialogForm {...props} />)
  await choose('地域', /广州.*ap-guangzhou/)
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))
  fireEvent.click(screen.getByRole('radio', { name: /全部符合条件的策略/ }))
  fireEvent.click(screen.getByRole('button', { name: '下一步' }))
  const trigger = screen.getByRole('combobox', { name: '执行 Bot' })
  expect(trigger.textContent).toContain('云之家助手 · 云之家')
  fireEvent.click(trigger)
  await screen.findByRole('option', { name: '企微助手 · 企业微信' })
  fireEvent.focus(trigger)
  rerender(<AlertDialogForm {...props} state={{ ...state }} />)
  expect(screen.getByRole('listbox')).toBeTruthy()
  const option = screen.getByRole('option', { name: '云之家助手 · 云之家' })
  fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option)
  expect(screen.getByText(/云之家以文本发送完整 RCA 报告/)).toBeTruthy()
  expect(screen.getByText('直接推送到该机器人的个人会话，无需绑定。')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('配置名称'), { target: { value: '云之家 RCA' } })
  fireEvent.click(screen.getByRole('button', { name: '预览配置' }))
  expect(screen.getByText('云之家个人会话（固定地址）')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const save = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/admin/alerts' && options?.method === 'POST')
  expect(JSON.parse(String(save?.[1]?.body))).toMatchObject({ name: '云之家 RCA', botConfigId: 'cloud', policyScope: 'all' })
})
