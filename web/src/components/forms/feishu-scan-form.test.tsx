import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FeishuScanForm } from './feishu-scan-form'
import { FeishuBotSetup } from './feishu-bot-setup'
import { api } from '@/lib/api'
import type { AdminState } from '@/lib/types'

vi.mock('@/lib/api', () => ({ api: vi.fn() }))
const state = { agents: [{ id: 'agent-1', name: 'SRE Agent' }] } as AdminState
const base = '/api/admin/feishu-pairing'
let status: string, createCount: number
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); status = 'pending'; createCount = 0
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === base) return { pairingId: `scan-${++createCount}`, authUrl: 'https://accounts.feishu.cn/confirm?ticket=test', expiresAt: Date.now() + 600000 }
    if (options?.method === 'DELETE' || path.endsWith('/complete')) return {}
    return { status, ...(status === 'paired' ? { botId: 'cli_1234567890abcdef', expiresAt: Date.now() + 600000 } : {}) }
  })
})
afterEach(() => { cleanup(); vi.useRealTimers() })
async function generate() { await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成二维码' })) }) }
async function poll() { await act(async () => { await vi.advanceTimersByTimeAsync(1500) }) }

it('creates a QR, polls until approved and saves an Agent pairing without browser credentials', async () => {
  const saved = vi.fn()
  render(<FeishuScanForm state={state} onSaved={saved} />)
  await generate()
  expect(screen.getByText('等待飞书扫码确认…')).toBeTruthy()
  expect(screen.getByTitle('飞书创建机器人二维码')).toBeTruthy()
  expect(api).toHaveBeenCalledWith(base, { method: 'POST', body: JSON.stringify({ name: 'SRE One 飞书助手' }) })
  status = 'paired'; await poll()
  expect(screen.getByText('飞书机器人已创建')).toBeTruthy()
  expect(screen.queryByTitle('飞书创建机器人二维码')).toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '完成配对' })) })
  expect(saved).toHaveBeenCalledOnce()
  const complete = vi.mocked(api).mock.calls.find(([path]) => path.endsWith('/complete'))!
  expect(JSON.parse(String(complete[1]?.body))).toEqual({ name: 'SRE One 飞书助手', agentConfigId: 'agent-1', groupSessionScope: 'chat', showThinking: true })
  expect(JSON.stringify(vi.mocked(api).mock.calls)).not.toContain('client_secret')
})

it('keeps drafts and active scan sessions across background state refreshes', async () => {
  const props = { state, onSaved: vi.fn() }, view = render(<FeishuScanForm {...props} />)
  fireEvent.change(screen.getByLabelText('Bot 显示名称'), { target: { value: '自定义名称' } })
  await generate(); view.rerender(<FeishuScanForm {...props} state={{ ...state }} />)
  expect((screen.getByLabelText('Bot 显示名称') as HTMLInputElement).value).toBe('自定义名称')
  expect(createCount).toBe(1); expect(screen.getByTitle('飞书创建机器人二维码')).toBeTruthy()
})

it('cancels the previous server session when regenerating or switching to manual binding', async () => {
  render(<FeishuBotSetup state={state} onSaved={vi.fn()} />); await generate()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新生成二维码' })) })
  expect(api).toHaveBeenCalledWith(`${base}/scan-1`, { method: 'DELETE', keepalive: true })
  expect(createCount).toBe(2)
  fireEvent.click(screen.getByRole('tab', { name: '手动绑定' }))
  expect(api).toHaveBeenCalledWith(`${base}/scan-2`, { method: 'DELETE', keepalive: true })
  expect(screen.getByLabelText('飞书 App ID')).toBeTruthy()
})

it('cancels sessions returned after the dialog has already closed', async () => {
  let resolve!: (value: unknown) => void
  vi.mocked(api).mockImplementation(path => path === base ? new Promise(done => { resolve = done }) : Promise.resolve({}))
  const view = render(<FeishuScanForm state={state} onSaved={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '生成二维码' })); view.unmount()
  await act(async () => { resolve({ pairingId: 'late', authUrl: 'https://accounts.feishu.cn/confirm', expiresAt: Date.now() + 600000 }) })
  expect(api).toHaveBeenCalledWith(`${base}/late`, { method: 'DELETE', keepalive: true })
})

it('expires the QR locally even when the status request is stuck', async () => {
  render(<FeishuScanForm state={state} onSaved={vi.fn()} />); await generate()
  vi.mocked(api).mockImplementation(() => new Promise(() => {}))
  await act(async () => { await vi.advanceTimersByTimeAsync(601000) })
  expect(screen.getByRole('button', { name: '重新生成二维码' })).toBeTruthy()
  expect(screen.queryByTitle('飞书创建机器人二维码')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('过期')
})

for (const terminal of ['denied', 'failed']) {
  it(`allows a new scan after ${terminal}`, async () => {
    render(<FeishuScanForm state={state} onSaved={vi.fn()} />); await generate()
    status = terminal; await poll()
    expect(screen.getByRole('button', { name: '重新生成二维码' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '完成配对' })).toBeNull()
  })
}

it('retries saving with the same approved session after a validation failure', async () => {
  const saved = vi.fn()
  render(<FeishuScanForm state={state} onSaved={saved} />); await generate()
  status = 'paired'; await poll()
  vi.mocked(api).mockRejectedValueOnce(new Error('Selected WMA Agent configuration not found'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '完成配对' })) })
  expect(screen.getByRole('alert').textContent).toContain('Agent')
  expect(saved).not.toHaveBeenCalled(); expect(screen.getByText('飞书机器人已创建')).toBeTruthy()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '完成配对' })) })
  expect(saved).toHaveBeenCalledOnce(); expect(createCount).toBe(1)
})

it('does not create a scan session before an Agent is available', () => {
  render(<FeishuScanForm state={{ ...state, agents: [] }} onSaved={vi.fn()} />)
  expect((screen.getByRole('button', { name: '生成二维码' }) as HTMLButtonElement).disabled).toBe(true)
  expect(api).not.toHaveBeenCalled()
})
