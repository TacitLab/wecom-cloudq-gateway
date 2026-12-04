# 部署与使用指南

[← 返回项目首页](../README.md)

将企业微信智能机器人接入 WorkBuddy Managed Agents（WMA），在企业微信中与运维 Agent 持续对话，并将腾讯云告警自动交给 Agent 进行根因分析（RCA），向指定群推送诊断结果和 HTML 报告。

网关以单实例 Node.js 服务运行在 CVM 或 IDC，通过企业微信 WebSocket 长连接收发消息，通过腾讯云 API 3.0 和 ACP SSE 调用 WMA。配置、会话映射、任务和告警历史保存在本机 SQLite，管理台使用 React、TypeScript 和 shadcn/ui。

CloudQ 等诊断技能、工具和业务提示词由 WMA Agent 提供，需要在 WMA 侧配置；网关负责消息接入、会话管理、告警调度和结果交付。

## 主要能力

| 能力 | 当前支持 |
| --- | --- |
| Bot 与 Agent 管理 | 企业微信、云之家多组 Bot / WMA Agent；每个 Bot 绑定一个 Agent，同一 Agent 可供多个 Bot 复用；企微支持扫码创建，云之家支持 Webhook 地址配对 |
| 持续对话 | 单聊上下文复用、群聊共享或按用户隔离、流式回复、思考过程显示开关、`/new` 与 `/stop` 指令 |
| WMA 版本管理 | 跟随平台路由或固定可用版本；从指定源版本创建腾讯云凭证注入版，再显式选择并保存 |
| 告警自动 RCA | 轮询云产品监控、APM、CLS 告警；策略多选、事件去重、独立诊断会话、可编辑 Prompt |
| 结果交付 | 回复原对话，或主动推送到绑定群；支持 HTML 文件附件、告警推送失败重试和历史查看 |
| Web 管理台 | 首次配置向导、凭证管理、连接状态、告警群绑定、测试推送、立即轮询、暂停与手动重试 |

## 架构

```text
企业微信单聊 / 群聊
        │ WebSocket 长连接：接收消息、流式回复、主动推送
        ▼
┌──────────────────────────────────────────────┐
│ Node.js 网关                                 │
│ Bot 配对 · 会话队列 · 告警轮询 · HTML 附件交付 │
│ Web 管理台 / 管理 API / SQLite                │
└───────────────┬──────────────────┬───────────┘
                │                  │ 腾讯云 API：读取策略与告警历史
                │                  └── Monitor（云产品 / APM）、CLS
                │ 腾讯云 API 3.0 + ACP SSE
                ▼
       WMA 托管 Agent / Session
       CloudQ 等技能、工具与云资源访问
```

企业微信消息接入无需公网回调 URL，也不依赖 SCF 或 Redis。管理端口供管理员访问，Bot 和云 API 连接需要可用的出站网络。

<a id="deployment"></a>

## 快速部署

### 环境要求

- Docker 与 Docker Compose；直接运行时需要 Node.js **24+**。
- 一台可持久化存储、具有出站网络的 CVM / IDC 主机。
- 已创建并发布、开启公网 API 访问的 WMA Agent，以及具备相应权限且关联 WorkBuddy 企业身份的腾讯云 AK/SK。
- 企业微信智能机器人长连接接入权限；也可在管理台扫码创建机器人。

请使用**单实例**部署。同一个 Bot 同时只应有一条活动长连接，SQLite 数据目录必须可写且持久化。

### 使用 Git 与 Docker Compose

```bash
git clone --branch main https://cnb.woa.com/buddy-op/wecom-cloudq-gateway.git
cd wecom-cloudq-gateway
cp .env.example .env
# 编辑 .env，设置高强度 ADMIN_PASSWORD
./deploy.sh
```

部署成功后访问 `http://<主机内网 IP>:3000/admin`，使用 `.env` 中的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登录。首次进入按向导添加 WMA 凭证、Agent 和 Bot 配对。

后续在同一源码目录执行 `./deploy.sh` 即可更新。脚本从当前分支执行 `git pull --ff-only`，校验 Compose，重新构建并更新容器，再等待健康检查；检测到已跟踪文件有未提交修改时会停止，容器异常时输出最近日志。

也可直接管理容器：

```bash
docker compose up -d --build
docker compose logs -f gateway
docker compose ps
```

Compose 项目名仍为 `wecom-cloudagent`，镜像名和打包文件名保留历史命名，以便沿用现有部署。SQLite 存储在 `wecom-cloudagent_gateway-data` 卷中；迁移源码目录时保留 `.env` 和数据卷，**不要执行 `docker compose down -v`**。

默认映射主机 TCP 3000 端口。请通过安全组或防火墙将访问限制到可信内网；跨不可信网络访问管理台时使用 HTTPS 反向代理或 SSH 隧道。

### 直接运行

以下命令包含管理台构建，并显式加载 `.env`：

```bash
npm ci --omit=dev
npm run build:web
cp .env.example .env
# 编辑 .env，设置 ADMIN_PASSWORD，并将 SQLITE_PATH 改为 ./data/gateway.db
mkdir -p data
node --env-file=.env server.js
```

`npm start` 只执行 `node server.js`，适合由进程管理器或容器注入环境变量的场景，不会自动读取 `.env`。缺少 `web/dist` 时，管理台返回 503，需要先执行 `npm run build:web`。

<a id="bot-setup"></a>

## 首次接入 Bot

1. 在 WMA 侧准备可用 Agent、提示词和技能，发布版本并开启公网 API 访问。需要 CloudQ 诊断时，先确认该 Agent 的 CloudQ 技能与云资源权限可用。
2. 在「WMA 凭证设置」添加腾讯云 `SecretId` / `SecretKey`。默认 API 接入地域为 `ap-guangzhou`；「测试」只拉取可见 Agent，不创建会话。编辑时密钥留空表示保留原值。
3. 在「WMA Agent」选择凭证，从列表选择 Agent 并保存。高级配置可设置使用版本、调用超时和思考内容选项。
4. 在「Bot 配对 → 企业微信」选择 Agent，并选择接入方式：扫码创建新机器人，或手动填写已开启「使用长连接」的 Bot ID 和 Secret。
5. 保存后等待连接状态变为 `authenticated`，在企业微信发送「你好」，再追问「我刚才问了什么」，验证上下文复用。

扫码创建使用 `WECOM_PAIRING_SOURCE` 标识来源，未设置时回退为 `wecom_cli_external`；生产环境应向企业微信申请正式来源标识。Bot Secret 只保存在服务端，页面不回显明文。

### 对话与会话

| 操作 / 场景 | 行为 |
| --- | --- |
| 单聊 | 同一 Bot 与用户复用一个 WMA Session |
| 群聊默认模式 | 同一 Bot 与群共用一个 Session；可在 Bot 配置中改为按用户隔离 |
| `/new` | 后续对话使用新 Session |
| `/stop` | 取消当前任务并清空该会话排队消息，保留 Session 上下文 |
| Bot 换绑、Agent 配置或接入凭证变更 | 后续消息使用新的会话命名空间，避免复用旧配置的 Session |
| Session 已失效或归档 | 提示发送 `/new`，不会自动创建替代会话 |

群聊可在 @Bot 后发送网关指令。指令需完整匹配，普通句子中包含 `/new` 不会触发重置。同一会话的消息串行执行。

企业微信 Bot 配置中的「显示思考过程」默认开启。关闭后，普通对话和告警 RCA 只交付最终回复；普通对话处理中保留占位提示。

<a id="yunzhijia"></a>

### 接入云之家 Bot

1. 在云之家登录后，打开[个人机器人创建页](https://www.yunzhijia.com/im/personalRobotCreate)；群聊场景请由群管理员在群管理中创建**对话机器人**。复制机器人提供的完整 Webhook 发送地址，其中需包含 `yzjtoken`。
2. 在「Bot 配对 → 云之家」点击「新增云之家配对」，填写显示名称、选择已有 WMA Agent、粘贴 Webhook 地址，并选择与实际创建方式一致的机器人类型。
3. 个人机器人始终按用户隔离会话；群组对话机器人可选择整个群共享上下文或群内按用户隔离。每个群组机器人的 Webhook 对应其所在群，配对时不要混用不同群的地址。
4. 保存后等待「已连接」，在云之家中发送文本问题并追问上一轮内容。`/new` 创建新会话，`/stop` 停止当前任务及排队消息。修改绑定 Agent 后的新消息进入新 Agent。

连接采用云之家官方插件提供的 WebSocket 协议收取消息，通过 HTTPS 发送回复，**无需公网回调 URL**。主机需允许 Webhook 所在域名的 HTTPS / WSS 出站连接（443），其中长连接路径为 `/xuntong/websocket`。当前接受云之家官方域名 `yunzhijia.com`、`yunzhijia.cn`、`kdweibo.com`、`kdweibo.cn` 及其子域；自定义私有化域名尚未接入。

云之家 Webhook 地址作为凭据保存在服务端 SQLite 中，管理 API 和列表只返回域名与配置状态；编辑时留空保留原地址，填入新地址后重新建立连接。请勿将该地址提交到代码仓库。旧数据库会自动补充平台字段，原有企微配对及关联配置保持有效。

云之家通道收到问题后仅提示一次「思考中」，等待期间不重复发送状态或耗时通知。Agent 的公开进度说明和回复按完整段落陆续发送（约 1.5 秒合并一次更新），不会转发内部思考正文或工具参数。已发送的段落不会在完成时重复推送；`/stop` 会停止后续输出。已有云之家配对自动启用此行为，无需重建。

官方插件公开的发送接口为 `msgtype: 2` 文本消息，暂未确认原生 Markdown 或同一消息原地更新接口，因此采用**多条消息的分段输出**，并非同一气泡逐字刷新。Markdown 标题、列表、引用和表格转为可读文本，保留链接地址、代码内容与缩进；未闭合的代码块等内容会等到完整后发送。云之家支持告警 RCA 和架构值守推送，完整报告以可读文本分段交付；文件附件请使用企微或飞书应用机器人。普通通知型群 Webhook 不足以接收用户问题，必须使用支持双向通信的个人机器人或群组对话机器人。连接失败会自动退避重试；可在列表连接状态上查看错误，必要时编辑并替换 Webhook 地址。

在「告警 RCA」的执行 Bot 或「架构值守」的推送 Bot 中，可选择已启用并绑定 Agent 的云之家机器人。云之家 Webhook 已固定对应个人会话或单个群，保存设置后直接推送，无需发送绑定指令；原有云之家配置也自动采用此规则。更换 Bot 或 Webhook 后的新任务使用新地址，已排队的旧地址任务不会误投。云之家诊断直接交付完整文本，不生成 HTML 附件；值守事件、恢复通知和测试推送使用同一绑定目标。

协议来源：[金蝶官方接入说明](https://www.kingdee.com/resources/articles/1487206471671170113)、[云之家官方 OpenClaw 插件](https://github.com/kingdee/openclaw-yzj)。本项目直接适配消息协议，调用已有 WMA Agent，无需部署 OpenClaw。上线前需使用自己的云之家机器人验证收发、会话类型和权限；自动化测试使用协议样例与模拟连接，不向真实会话发送消息。

<a id="feishu"></a>

### 接入飞书 Bot

**扫码创建（推荐）**

1. 在「Bot 配对 → 飞书 → 新增配对」选择默认的「扫码创建」，填写显示名称、选择 WMA Agent，并点击「生成二维码」。首次配置向导也提供相同入口。
2. 使用中国版飞书「扫一扫」，在手机上确认创建应用机器人和所需权限。页面会自动获取扫码状态，无需复制 App ID 或 App Secret。
3. 页面显示「飞书机器人已创建」后，确认 Agent 和群聊会话范围，点击「完成配对」。保存后自动建立长连接；扫码成功后的配对会话保留 10 分钟。

二维码有效期以页面时间为准。过期、取消授权或连接失败后可以重新生成；切换到手动绑定或关闭弹窗会取消本地扫码会话。取消会话不会删除已在飞书确认创建的应用。保存失败可在有效期内修正 Agent 后重试，无需再次扫码；重复提交不会重复创建本地配对。

扫码采用官方 SDK 的 [`registerApp`](https://github.com/larksuite/node-sdk/blob/main/README.zh.md#一键创建应用)，设置为仅创建新应用，预填消息收发、文件资源权限和 `im.message.receive_v1` 事件，不申请用户身份权限。权限预填能否生效取决于飞书平台对该租户的支持，请以手机确认页为准。应用创建、权限审批和发布仍遵循所在企业规则；如无法收发，可按下方手动配置说明检查权限、可用范围和长连接订阅。

应用密钥仅在服务端短期保存，完成配对后写入 SQLite，不通过管理 API 返回。扫码会话过期或取消后清理内存凭据，服务重启后需重新扫码。运行主机还需能访问 `accounts.feishu.cn` 的 HTTPS 接口。

**手动绑定已有应用**

1. 打开[飞书开放平台开发者后台](https://open.feishu.cn/app)，创建**企业自建应用**，在「添加应用能力」中启用「机器人」，复制「凭证与基础信息」中的 **App ID** 和 **App Secret**。
2. 在「权限管理」开通以下应用身份权限，按实际使用场景申请：

   | 权限 | 用途 |
   | --- | --- |
   | `im:message.p2p_msg:readonly` | 接收用户发给机器人的单聊消息 |
   | `im:message.group_at_msg:readonly` | 接收群聊中 @当前机器人的消息 |
   | `im:message:send_as_bot` | 发送问答回复与告警、值守、定时任务通知 |
   | `im:resource` | 上传 HTML 报告附件，需要文件交付时开通 |

3. 在本项目「Bot 配对 → 飞书」新增配对，切换到「手动绑定」，填写名称、App ID、App Secret，选择 WMA Agent 和群聊会话范围。保存后网关自动连接；进入飞书「事件与回调」，选择「使用长连接接收事件」，添加 **接收消息 `im.message.receive_v1`** 事件。配置长连接时请保持网关运行。
4. 在「版本管理与发布」创建并发布版本，按企业流程完成权限审批，设置应用可用范围。单聊用户需要在可用范围内；群聊时把机器人加入目标群，并 **@机器人** 发送问题。
5. 在配对列表确认「已连接」后测试问答。列表的「测试连接」仅检查长连接状态，权限是否完整还需在飞书中验证实际收发和附件发送。

飞书采用官方 `@larksuiteoapi/node-sdk` 建立出站长连接，并通过 HTTPS API 发送回复；不需要公网 IP、回调地址或 Verification Token。运行主机需可访问 `open.feishu.cn` 及飞书下发的 WSS 地址。此入口支持中国版飞书企业自建应用，不支持群自定义机器人 Webhook 或 Lark 国际版。

单聊按用户隔离；群聊可选择整个群共用上下文或群内按用户隔离。仅处理用户消息，群内必须 @当前机器人，即使应用已获得读取全部群消息权限也不会自动回复其他消息。支持文本和富文本中的文字、链接；图片、语音和文件输入暂不解析。`/new` 创建新会话，`/stop` 停止当前任务及排队消息。消息按 `message_id` 去重。

收到问题后提示一次「思考中」，公开回复按完整段落陆续发送，Markdown 转为可读文本，长回复自动拆分，不会按企微消息长度截断。关闭「逐段发送回复进度」后只发送最终答案。此处为多条消息分段交付，不是同一气泡逐字更新。HTML 报告通过文件 API 上传并发送，需要 `im:resource` 权限。

告警 RCA、架构值守和定时任务均可选择飞书 Bot。保存后复制对应的 `/bind-alert ...`、`/bind-watch ...` 或 `/bind-task ...` 指令，在目标**飞书群** @该 Bot 并发送；单聊不支持绑定推送目标。绑定码必须属于当前接收 Bot。

App Secret 保存在服务端 SQLite 中，管理 API 不返回密钥。编辑时留空保留原密钥，填写新密钥后重新连接。一个 App ID 只能建立一个配对；更换 App ID 请新建配对，再重新绑定推送群。连接和发送失败会在界面显示经过脱敏的错误；SDK 自动重连，认证等终止错误每 30 秒重试。不要让其他服务以相同 App ID 同时建立长连接，以免消息被分配到另一客户端。

参考：[飞书官方长连接说明](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events)、[官方 Node SDK](https://github.com/larksuite/node-sdk)、[消息与资源权限](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN)。自动化测试使用事件样例和模拟 API；真实应用的权限、发布状态与网络仍需配置后联调。

<a id="wma-versions"></a>

## WMA 版本与运行时凭证

### 选择使用版本

在 Agent「高级配置 → 使用版本」选择一个可用版本，或选择「跟随 WMA 路由」。保存只验证并绑定所选版本，不会创建云端版本，也不会修改 WMA 共享流量路由。

固定版本时，聊天和告警会话创建请求显式携带 `VersionId`，发送消息前还会核对 Session 的实际版本；不匹配则停止使用。切换版本后，后续消息进入新会话。

### 创建凭证注入版

当 CloudQ、TencentCloudInfra 等技能需要从 Agent 运行环境读取腾讯云凭证时：

1. 在「腾讯云凭证」保存用于访问云资源的 AK/SK。
2. 打开 Agent 高级配置，**显式选择源版本**、腾讯云凭证和云资源地域。
3. 点击「创建凭证注入版」。网关通过 `CreateAgentVersionFromSource` 创建独立 PROD 版本，保留源版本的技能、工具及其他配置，向 Manifest 环境写入 `TENCENTCLOUD_SECRET_ID`、`TENCENTCLOUD_SECRET_KEY`、`TENCENTCLOUD_REGION`，并追加环境认证提示词。
4. 创建成功后点击「选择此注入版」，再点击「保存」，绑定才会生效。

创建版本与切换版本是两个独立操作。取消编辑不会删除已创建的云端版本；需要包含 WMA 控制台的新提示词时，应选取包含该修改的源版本。当前创建流程不支持仅通过 `system_prompt_file` 提供系统提示词的源版本，请先配置文本系统提示词。

凭证轮换不会自动更新云端版本。出现「凭证待同步」时，重新创建注入版、选择并保存。「跟随 WMA 路由」只解除本地版本绑定，已有云端版本及会话中的凭证仍需在 WMA 侧管理和轮换。

<a id="alert-rca"></a>

## 告警自动 RCA

每条新告警使用独立 WMA Session，执行 Agent 来自所选 Bot 当前的绑定，不占用员工聊天上下文。

### 配置步骤

1. 在「腾讯云凭证」添加用于读取告警的 AK/SK。
2. 在「告警 RCA」新增配置，依次完成「告警来源 → 监控范围 → 诊断与推送 → 确认配置」。选择来源、凭证、地域，以及指定策略（最多 100 个）或全部符合条件的策略；云产品监控和 APM 还可按策略类型过滤。
3. 选择执行 Bot，设置轮询间隔和自动轮询开关；RCA 使用该 Bot 绑定 Agent 的使用版本及运行环境。高级配置可调整首次回溯、重叠窗口、自定义 Prompt 和恢复状态。
4. 云之家保存后直接使用机器人的固定会话，无需绑定。企业微信需复制一次性绑定指令，例如 `/bind-alert A7K92F`，将所选 Bot 加入目标群，在群内 @Bot 后发送指令；绑定码必须属于该 Bot。
5. 在管理台执行「测试推送」确认结果送达，再执行「立即轮询」验证告警读取和诊断链路。

更换为其他企业微信 Bot 后需要重新绑定目标群；云之家自动使用新 Bot 的固定地址。「暂停」只停止后续自动轮询，已进入诊断或推送阶段的任务会继续完成。

### 支持的来源

| 告警来源 | 服务 | 使用的查询接口 |
| --- | --- | --- |
| 云产品监控（`MT_QCE`） | Monitor | `DescribeAlarmPolicies`、`DescribeAlarmHistories` |
| 应用性能监控 APM（`MT_TAW`） | Monitor | `DescribeAlarmPolicies`、`DescribeAlarmHistories`，按来源过滤 |
| 日志服务 CLS（`MT_CLS`） | CLS | `DescribeAlarms`、`DescribeAlertRecordHistory` |

查询凭证需具备相应读取权限。CLS 来源还需要 `cls:DescribeAlarms` 和 `cls:DescribeAlertRecordHistory`；通用凭证测试使用 Monitor 接口，CLS 权限应通过该来源的策略列表和立即轮询验证。

默认每 **60 秒**轮询，首次回溯 **10 分钟**，后续重叠查询 **5 分钟**。SQLite 按配置、告警事件 ID 和状态去重。修改来源、凭证、地域或策略范围后会重置轮询游标，重新按首次回溯窗口查询。

默认只处理 `ALARM`。高级配置可包含 `OK`，但告警历史按首次发生时间查询，持续很久才恢复的告警可能落在窗口外，因此当前轮询方式不保证完整恢复通知。历史记录也可能缺少完整阈值、APM 应用 ID 或 Trace ID，网关不会自动补全这些字段。

### Prompt 与诊断环境

「自定义诊断 Prompt」显示系统默认模板，可直接编辑或恢复默认。支持 `{{变量名}}` 替换，例如 `{{alarm_json}}`、`{{alarm_content}}`、`{{policy_name}}`、`{{region}}`；完整变量及来源差异见页面提示。模板不支持点路径表达式，来源缺失字段替换为空。

以下三种凭证用途独立：

| 配置位置 | 用途 |
| --- | --- |
| WMA 凭证设置 | 查询 Agent / 版本、创建托管会话、获取访问令牌 |
| 告警来源中的腾讯云凭证 | 读取 Monitor / CLS 策略与告警历史 |
| WMA 凭证注入版 | 供 Agent 内部技能访问待诊断云资源 |

告警 RCA 与架构值守 RCA 统一继承执行 Bot 所绑定 Agent 的使用版本及该版本的运行环境，不再单独选择诊断凭证，也不向 Prompt 追加 AK/SK。需要云资源访问凭证时，在 Agent 高级配置中创建并选择凭证注入版。未固定版本时沿用 WMA 路由。旧版 RCA 凭证覆盖引用在启动时清理，待处理任务也不再使用这些覆盖项；查询告警和架构图的凭证仍独立保留。

### 任务与重试

```text
queued → analyzing → delivery_pending → delivering → delivered
```

诊断失败标记为 `failed`，可在管理台手动重试；推送失败采用指数退避，最多尝试 5 次。服务重启后，正在诊断的告警任务标记失败，待推送结果和附件继续交付。已记录成功的附件与完整简报不会重新发送；分段简报在中途失败或发送成功但状态尚未落库时仍可能重复。

<a id="html-reports"></a>

## HTML 报告附件

在对话中要求「生成 HTML 周报，并以 HTML 附件发给我」，或在告警 Prompt 中要求「先输出简报，再输出完整 HTML 报告」。网关引导 Agent 输出完整源码，将其转为 UTF-8 `.html` 文件并上传企微临时素材，发送到原对话或绑定告警群，无需网页托管。

推荐的最终回复格式：

````text
```wecom-html filename="诊断报告.html"
<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>诊断报告</title></head>
<body>完整报告内容</body>
</html>
```
````

每轮最多 **5 个附件**，HTML 源码总计最多 **5 MiB**，并受模型输出长度限制。仅交付完整文档及正常结束任务的结果；CSS、JavaScript 应内嵌，沙箱本地图片等资源不会自动打包。要求交付 HTML 时也兼容标准 `html` 代码块，普通问答中的 HTML 示例保留为文本。

若 Agent 只回复路径或「已生成」，网关会在同一 Session 追加一次源码导出请求；仍无完整 HTML 时提示附件未发送，并将任务标记失败。告警附件持久化保存，推送失败或重启后可继续发送，随告警历史一起清理。升级前已完成且没有附件的旧任务不会自动补发，需手动重试。

当前尚未接入用户上传的文件和图片，也没有 Agent 交互式授权或追问界面；Agent 发起相应 ACP 请求时，网关返回取消结果。

<a id="env-network"></a>

## 环境变量与网络

运行配置见 [.env.example](../.env.example)。Bot、WMA 和云资源凭证通过管理台维护，不放在环境变量中。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP 服务监听地址 |
| `PORT` | `3000` | 容器内或直接运行时的监听端口；Compose 主机端口映射需另行修改 |
| `ADMIN_USERNAME` | `admin` | 管理台 Basic Auth 用户名 |
| `ADMIN_PASSWORD` | 必填 | 管理台密码，请替换示例值 |
| `SQLITE_PATH` | `./data/gateway.db` | 直接运行默认路径；示例环境和 Docker 使用 `/data/gateway.db` |
| `HTTP_BODY_LIMIT_BYTES` | `1048576` | 管理 API 请求体大小限制 |
| `WECOM_STREAM_MAX_BYTES` | `18000` | 单条企微流式内容截断上限 |
| `STREAM_FLUSH_INTERVAL_MS` | `500` | 流式内容刷新间隔 |
| `TASK_RETENTION_SECONDS` | `86400` | 已完成 / 失败聊天任务与幂等记录保留时间 |
| `ALERT_JOB_RETENTION_DAYS` | `30` | 已完成 / 失败告警历史保留天数 |
| `WECOM_PAIRING_SOURCE` | `wecom_cli_external` | 扫码创建机器人的来源标识 |

主机需具备正常 DNS，并允许以下出站访问：

| 地址 | 用途 |
| --- | --- |
| `wss://openws.work.weixin.qq.com:443` | 企业微信 Bot 长连接；私有部署可在 Bot 高级配置中指定地址 |
| `https://work.weixin.qq.com:443` | 扫码创建机器人 |
| `https://workbuddyenterprise.tencentcloudapi.com:443` | WMA 腾讯云 API 3.0 |
| WMA 返回的公网 ACP 地址，如 `*.ma.workbuddy.cn:443` | Agent 会话通信 |
| `https://monitor.tencentcloudapi.com:443` | 云产品监控 / APM 查询及通用凭证测试 |
| `https://advisor.tencentcloudapi.com:443` | 架构值守的架构图、原始 SVG 及容量监测结果读取 |
| `https://cls.tencentcloudapi.com:443` | CLS 告警策略与历史 |

Agent 内部技能访问云资源的网络由 WMA 运行环境提供，需要在 WMA 侧单独确认。

<a id="operations"></a>

## 数据、备份与升级

SQLite 使用 WAL 模式。Bot Secret、WMA AK/SK 和腾讯云 AK/SK **以明文保存在本机数据库**，管理 API 只返回掩码或配置状态。请限制数据库、数据卷和备份访问权限。`/admin` 与 `/api/admin/*` 使用 HTTP Basic Auth，普通 HTTP 不加密凭证和请求内容；`/healthz` 无需登录，仅用于数据库可用性与连接状态检查，不代表外部链路均可用。

凭证注入版会将真实 AK/SK 存入 WMA 云端版本环境；RCA 复用所选版本的环境，不通过诊断 Prompt 追加凭证。本地诊断记录、结果及日志会遮盖已知凭证，但不能控制云端会话和技能内部记录。请按 Agent 的使用范围分配权限并做好密钥轮换。

文件级备份可先停止网关，再复制数据卷中的数据库：

```bash
docker compose stop gateway
docker run --rm -v wecom-cloudagent_gateway-data:/data:ro -v "$PWD":/backup alpine \
  cp /data/gateway.db /backup/gateway-$(date +%F).db
docker compose start gateway
```

恢复时停止网关，将备份放回数据卷并确保运行用户可读写；数据库备份和原有 WAL / SHM 文件不能混用。重启会保留已保存的 Session 映射；未完成的普通聊天任务标记失败，不自动重放，用户可重新发送消息。网关不会自动销毁 WMA 托管会话，请在 WMA 侧管理其生命周期与费用。

### 从 CloudAgent 旧版升级

当前 `main` 为 WMA 版本，原 `main` 已保留在 `CloudAgent-version` 分支。升级前先备份数据库。

- WMA 凭证、Agent、会话和任务使用新的 `wma_*` 表；旧 CloudAgent 凭证、Agent 和会话不读取、不迁移。
- 首次启动保留 Bot ID、Secret、开关、会话设置以及告警配置和群绑定，但解除旧 Agent 绑定；旧 Agent 相关未完成告警标记失败。
- 重新录入 WMA AK/SK、选择 Agent，并编辑原 Bot 重新绑定。未绑定的 Bot 不建立长连接，关联告警跳过自动轮询；完成绑定后恢复。
- 无需重录 Bot 凭据或重新绑定原告警群。若旧版使用 SCF 回调，请停用原入口，避免重复接入。

Compose 项目名保留只解决数据卷复用，不代表旧版可以直接读取升级后的数据库；需要回滚时应同时恢复升级前的数据备份。

<a id="development"></a>

## 本地开发与验证

```bash
npm ci
npm --prefix web ci
cp .env.example .env
# 设置 ADMIN_PASSWORD；本地 SQLITE_PATH 使用 ./data/gateway.db
npm run dev
```

另开终端运行 `npm run dev:web`。Vite 管理台路径为 `/admin/`，`/api` 代理到 `http://localhost:3000`，本地后端请保持 3000 端口。先在 **Vite 同一地址**下打开 `/api/admin/state` 完成 Basic Auth，再访问 `/admin/`。前端细节见 [web/README.md](../web/README.md)。

```bash
npm test                       # 后端 Node.js 测试
npm --prefix web test           # 前端 Vitest 测试
npm --prefix web run lint       # 前端静态检查
npm --prefix web run build      # TypeScript 检查与生产构建
npm run package                # 构建前端并生成 dist/wecom-cloudagent-cvm.zip
```

打包前先安装根目录依赖。压缩包包含运行依赖与管理台构建产物，不包含 `.env` 或数据库。

<a id="code-map"></a>

## 代码导航

| 路径 | 职责 |
| --- | --- |
| [server.js](../server.js) | 管理台静态资源、管理 API、鉴权、健康检查与进程生命周期 |
| [web/src](../web/src) | React 管理台、配置向导与表单 |
| [src/bot-manager.js](../src/bot-manager.js)、[src/wecom-pairing.js](../src/wecom-pairing.js) | 多 Bot 连接、热同步与扫码配对 |
| [src/gateway.js](../src/gateway.js)、[src/scheduler.js](../src/scheduler.js)、[src/worker.js](../src/worker.js) | 消息接入、幂等、会话队列与流式回复 |
| [src/wma.js](../src/wma.js)、[src/agent.js](../src/agent.js)、[src/agent-config.js](../src/agent-config.js) | WMA API / ACP、回复处理、版本选择与凭证注入版 |
| [src/alert-poller.js](../src/alert-poller.js)、[src/alert-worker.js](../src/alert-worker.js) | 告警轮询、独立诊断与推送重试 |
| [src/monitor-client.js](../src/monitor-client.js)、[src/cls-client.js](../src/cls-client.js) | 腾讯云接口签名与 Monitor / CLS 查询 |
| [src/html-reply.js](../src/html-reply.js)、[src/notifier.js](../src/notifier.js) | HTML 源码提取、附件与消息交付 |
| [src/database.js](../src/database.js)、[src/registry.js](../src/registry.js)、[src/store.js](../src/store.js)、[src/alert-store.js](../src/alert-store.js) | 数据库、配置、会话、任务和告警持久化 |
| [test](../test) | 后端回归测试 |

连接异常时先检查管理台状态与 `docker compose logs -f gateway`。`disconnected_event` 通常表示同一 Bot 建立了另一条连接；未绑定 WMA Agent 时先完成绑定；WMA 调用失败时核对接入凭证、API 权限、版本状态与出站网络。不要将 Bot Secret、AK/SK、访问令牌或完整用户消息写入排障日志。

<a id="scheduled-tasks"></a>

## 定时任务

在「运维工作台 → 定时任务」新增任务，填写名称、选择已启用且绑定 WMA Agent 的 Bot、设置 Prompt 和执行计划。支持每隔 1–10080 分钟、每天指定时间、每周指定星期与时间，统一使用北京时间（Asia/Shanghai）。每轮独立创建 Agent 会话，继承所选 Agent 的版本与运行凭证。

云之家个人机器人和群机器人直接使用 Webhook 对应的固定会话，无需绑定。企业微信任务保存后，在目标群 @所选 Bot 并发送 `/bind-task 绑定码`，完成绑定后开始调度。切换为另一个企业微信 Bot 需要重新绑定。

任务列表支持立即执行、编辑、暂停/启用、执行记录和删除。暂停后停止自动触发和旧任务结果推送；已开始的 Agent 执行不会强制中断。立即执行可用于测试已暂停的任务。配置变更后旧任务结果不再推送。同一任务上一轮尚未完成时跳过本次触发；服务停机后恢复仅合并执行一次过期计划，不逐条补跑。调度检查间隔为 15 秒。网关须保持运行。

Agent 执行失败不会自动重新执行 Prompt；发送失败最多尝试 5 次，沿用已保存结果并从未发送的分段或附件继续。服务在 Agent 执行期间重启时，标记失败供手动检查，避免重复执行操作。执行历史保留 30 天，页面展示最近 50 次。云之家使用可读文本报告；企业微信沿用 Markdown 与 HTML 附件交付。

在「Bot 配对」点击云之家 Bot 的「测试推送」即可发送一条测试消息到固定会话；企业微信 Bot 提供「测试连接」，检查当前长连接是否可用。测试不调用 Agent。
