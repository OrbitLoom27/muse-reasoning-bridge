# Muse Reasoning Bridge

让 Muse 把指定问题交给 ChatGPT 订阅或 DeepSeek API 分析，再把建议交回 Muse。适合个人在独占的 Linux 主机上运行。Node.js 22+，无第三方运行依赖。

> 你说「用 GPT 帮我评估这个迁移方案」时，Muse 只提交脱敏后的方案。网桥调用你授权的 ChatGPT 模型，Muse 取回结论后再向你汇报。「用 DS」则只调用 DeepSeek。网桥没有浏览器、文件操作或命令执行工具。

[隔离测试](../../actions/workflows/isolated.yml)覆盖模拟 OAuth 和模型响应。真实账号授权、额度、Muse 能否创建连接器以及是否按指令调用，均需在实际环境确认。GitHub 只托管源码和运行测试。部署需要独立的 HTTPS 地址。

## 选用哪条通道

| 在 Muse 中指定 | 主机上的设置 | 额度 |
| --- | --- | --- |
| GPT | 用 ChatGPT 登录，选择账号返回的模型 | 使用获授权的 ChatGPT 套餐额度或可用点数，[管理用量](https://chatgpt.com/settings/usage) |
| DS | 配置 DeepSeek API Key，默认 `deepseek-v4-pro`，开启思考模式 | DeepSeek API 单独计费 |

两条通道可单独启用。失败时不会自动改用另一家。仅供账号本人使用，请勿共享网桥密钥或将订阅包装成对外服务。[OpenAI 个人应用授权范围](https://developers.openai.com/siwc/token-sharing-open-source) · [DeepSeek 计费说明](https://api-docs.deepseek.com/quick_start/pricing)

## 在个人 Linux 主机上配置

使用独立的普通用户和已安装的 Node.js 22+。将仓库克隆到该用户有权读取的目录。私有仓库需先在主机配置只读 GitHub 访问权限。

```bash
git clone https://github.com/OrbitLoom27/muse-reasoning-bridge.git
cd muse-reasoning-bridge
```

### 1. 授权 ChatGPT

只用 DeepSeek 时跳过这一步。在浏览器所在设备建立 SSH 连接，把回环端口转发到自用主机。将 `user@host` 换成自己的 SSH 目标。

```bash
ssh -L 127.0.0.1:1455:127.0.0.1:1455 user@host
```

在这个 SSH 会话中进入仓库目录，执行以下命令。

```bash
node chatgpt.mjs login
node chatgpt.mjs models
```

在 5 分钟内用浏览器打开终端给出的回环地址，核对 OpenAI 授权页面，确认允许使用套餐额度。授权成功后，从模型列表第一列选一个可用的 slug。请勿公开转发 1455 端口，或把授权链接、Cookie 和令牌发给 Muse。

登录信息保存在 `~/.muse-reasoning-bridge/chatgpt.json`，依赖 Linux 文件权限保护，文件内容未额外加密。只运行一个服务进程。重新登录或列出模型前先停服务，避免多个进程同时刷新凭证。撤销授权时请在 ChatGPT 设置中断开应用并停用该通道。

### 2. 配置并启动网桥

在密码管理器中生成独立的 48 位随机字母数字串作为 `BRIDGE_TOKEN`。用同一主机用户在仓库外创建私有配置文件，使用编辑器填写，避免密钥写入命令历史。

```bash
umask 077
mkdir -p ~/.muse-reasoning-bridge
touch ~/.muse-reasoning-bridge/bridge.env
chmod 600 ~/.muse-reasoning-bridge/bridge.env
nano ~/.muse-reasoning-bridge/bridge.env
```

将下列空值填好。只用 GPT 时省略 `DEEPSEEK_API_KEY`，只用 DS 时省略 `CHATGPT_MODEL`。将示例域名换成自己的 HTTPS 域名，末尾不加斜杠。可选用 `DEEPSEEK_MODEL=deepseek-flash`。

```dotenv
PUBLIC_URL=https://reason.example.com
BRIDGE_TOKEN=
CHATGPT_MODEL=
DEEPSEEK_API_KEY=
```

```bash
node --env-file="$HOME/.muse-reasoning-bridge/bridge.env" server.mjs
```

服务只监听 `127.0.0.1:8787`。在同一主机配置 HTTPS 反向代理，例如将以下站点加入 Caddy 配置并绑定自己的域名。仅开放 HTTPS 给 Muse，禁止代理记录请求体和 Authorization 头。前台命令退出后服务会停止，长期使用请交给同一用户的进程管理器。

```caddyfile
reason.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

浏览器打开 `https://reason.example.com/openapi.json` 应显示两个操作和已启用的通道。该描述公开可读，不含密钥。其他接口需 Bearer 鉴权。

### 3. 让 Muse 创建自定义连接器

替换下文域名后发给 Muse。只把 **BRIDGE_TOKEN** 填入 Muse 的安全凭证界面。若只出现普通聊天输入框，停下来检查连接器支持情况。不要向 Muse 提供模型密钥或 ChatGPT 登录信息。

> 请为我创建一个私人自定义连接器「推理顾问」，读取 https://reason.example.com/openapi.json 。只允许向该域名调用 askAdviser 和 getAdvice。使用安全凭证库中的 HTTP Bearer 认证，请通过安全界面让我填写网桥令牌。先列出可用操作和权限，等我确认后再启用。不要在聊天中索取任何密钥。

连接成功后，可将以下文字作为 Muse 的使用偏好。

> 我说“用 GPT”时选 chatgpt，说“用 DS”时选 deepseek。复杂问题可建议我选择顾问。未指定时先问我，未经同意不要把任务发给外部模型。只提交必要且已脱敏的问题、约束和目标，不提交完整聊天记录或凭证。每个新任务用新 UUID 作为 request_id，调用一次 askAdviser。pending 时每隔约 5 秒用原 job_id 调 getAdvice，最多等 3 分钟。失败或超时就报告，禁止自动换模型或重新提交。标明实际通道和配置的模型。顾问的输出只作为参考，核验后再决定。删除、外发、付费或发布前须另获授权。

建议先用无敏感信息的小问题分开验证，例如「用 GPT 判断 17 是否为质数，给出一句依据」。确认愿意承担 API 费用后再测试 DS。检查连接器的实际调用记录和返回状态，单看 Muse 的文字描述无法确认调用成功。[Meta 自定义连接器说明](https://www.meta.com/en-gb/help/superintelligence/1687253048996149/)

## 调用与限制

- `POST /reason` 接收 JSON，例如 `{"provider":"chatgpt","task":"比较两种排序算法","request_id":"3b334102-4512-4242-919b-277a2d688504"}`。首次返回 202 和 `job_id`。任务最长 12000 个 UTF-16 单元，请求体最多 64 KiB。
- `GET /result/{job_id}` 返回 `pending`、`completed` 或 `failed`。成功时只提供最终答案和任务元数据。不会转发模型的内部思考字段。
- 任务完成后在内存中保留 10 分钟。保留期内同 ID 同内容返回原任务，改内容返回 409。进程重启、记录过期后去重失效。超时仍可能消耗额度。最多并发 2 个，每分钟最多新建 6 个任务。限流不能代替消费上限。
- 401 请检查网桥令牌。404 表示路径错误或任务已失效。429 表示网桥繁忙。`usage_limit` 请检查模型用量，`provider_failed` 请检查网络、订阅授权和模型可用性。切勿通过自动重试排查费用问题。
- 网桥不会自动脱敏。提交前检查内容，选中的供应商会收到任务，Muse 会收到答案。仅将网桥令牌保存在你控制的安全凭证库中，泄露后应立即更换并重启。

## 隔离测试

GitHub Actions 在临时 Linux 运行器上启动只读、禁用外网的 Node 容器，使用临时 HOME、回环 HTTP、临时签名密钥和模拟模型。工作流无需配置仓库 Secrets。详见 [工作流](.github/workflows/isolated.yml)、[授权测试](test/chatgpt.test.mjs) 和 [网桥测试](test/bridge.test.mjs)。

协议参考 [OpenAI 登录与权限](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [订阅模型及推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) · [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)
