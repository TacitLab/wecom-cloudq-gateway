import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { BotForm } from '@/components/forms/bot-form'
import { BotScanForm } from '@/components/forms/bot-scan-form'
import { YunzhijiaBotForm } from '@/components/forms/yunzhijia-bot-form'
import { FeishuBotForm } from '@/components/forms/feishu-bot-form'
import { FeishuBotSetup } from '@/components/forms/feishu-bot-setup'
import { botPlatformLabel } from '@/lib/bot-channel'
import type { AdminState, BotConfig, BotPlatform } from '@/lib/types'

export function BotDialog({
  open,
  record,
  state,
  onOpenChange,
  onSaved,
  platform = 'wecom',
}: {
  open: boolean
  record?: BotConfig
  state: AdminState | null
  onOpenChange: (open: boolean) => void
  onSaved: () => Promise<void>
  platform?: BotPlatform
}) {
  const selectedPlatform = record?.platform ?? platform
  const isYunzhijia = selectedPlatform === 'yunzhijia'
  const isWecom = selectedPlatform === 'wecom'
  const saved = async () => {
    onOpenChange(false)
    await onSaved()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{record ? '编辑' : '新增'}{botPlatformLabel(selectedPlatform)} Bot 配对</DialogTitle>
          <DialogDescription>将机器人绑定到一个 WMA Agent，保存后查看连接状态。</DialogDescription>
        </DialogHeader>
        {open && isYunzhijia && <YunzhijiaBotForm key={record?.id ?? 'new-yunzhijia'} record={record} state={state} onCancel={() => onOpenChange(false)} onSaved={saved} />}
        {open && selectedPlatform === 'feishu' && (record
          ? <FeishuBotForm key={record.id} record={record} state={state} onCancel={() => onOpenChange(false)} onSaved={saved} />
          : <FeishuBotSetup state={state} onCancel={() => onOpenChange(false)} onSaved={saved} />)}
        {open && record && isWecom && (
          <BotForm
            key={record.id}
            record={record}
            state={state}
            onCancel={() => onOpenChange(false)}
            onSaved={saved}
          />
        )}
        {open && !record && isWecom && (
          <Tabs defaultValue="scan">
            <TabsList>
              <TabsTrigger value="scan">扫码创建</TabsTrigger>
              <TabsTrigger value="manual">绑定已有机器人</TabsTrigger>
            </TabsList>
            <TabsContent value="scan">
              <BotScanForm state={state} onCancel={() => onOpenChange(false)} onSaved={saved} />
            </TabsContent>
            <TabsContent value="manual">
              <BotForm
                key="new"
                state={state}
                onCancel={() => onOpenChange(false)}
                onSaved={saved}
              />
            </TabsContent>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  )
}
