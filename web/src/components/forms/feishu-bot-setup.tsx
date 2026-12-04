import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { FeishuBotForm } from './feishu-bot-form'
import { FeishuScanForm } from './feishu-scan-form'
import type { AdminState } from '@/lib/types'

export function FeishuBotSetup(props: {
  state: AdminState | null; onSaved: () => Promise<void>; onCancel?: () => void
  formId?: string; hideFooter?: boolean
}) {
  return <Tabs defaultValue="scan">
    <TabsList aria-label="飞书接入方式"><TabsTrigger value="scan">扫码创建</TabsTrigger><TabsTrigger value="manual">手动绑定</TabsTrigger></TabsList>
    <TabsContent value="scan"><FeishuScanForm {...props} /></TabsContent>
    <TabsContent value="manual"><FeishuBotForm {...props} /></TabsContent>
  </Tabs>
}
