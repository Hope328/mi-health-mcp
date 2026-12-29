# mi-health-mcp

## 项目简介

mi-health-mcp 通过已鉴权的 MCP 接口读取登录账号本人的睡眠、心率和步数，按布里斯班当地日期查询。Worker 运行在 Cloudflare，沿用原有 KV 绑定和 MCP 接口。本项目基于 [Misty02600/mi-fitness-python](https://github.com/Misty02600/mi-fitness-python) 的接口逆向成果改写为 Cloudflare Worker + MCP 服务，感谢上游。

## 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wusaki0723/mi-health-mcp)

部署流程要求绑定 Cloudflare KV。如果按钮流程提示创建或选择 KV namespace，请按引导完成，并确保绑定名为 `MI_HEALTH_KV`。

### 按钮不灵时的手动部署

需要 Node.js 20 或更高版本，以及一个 Cloudflare 账号。

```bash
git clone https://github.com/wusaki0723/mi-health-mcp.git
cd mi-health-mcp
npm install
npx wrangler login
npx wrangler kv namespace create MI_HEALTH_KV
```

将命令输出的 namespace ID 填入 `wrangler.toml`，替换 `your-kv-namespace-id`。然后设置访问令牌并部署：

```bash
npx wrangler secret put AUTH_TOKEN
npx wrangler deploy
```

`AUTH_TOKEN` 的值请使用自己生成的长随机串，不要写进源码、`wrangler.toml` 或 Git。

## 部署后配置

1. 创建 KV namespace：

   ```bash
   npx wrangler kv namespace create MI_HEALTH_KV
   ```

2. 将命令输出的 namespace ID 填入 `wrangler.toml` 的 `[[kv_namespaces]]`，替换 `your-kv-namespace-id`，然后重新部署。通过一键部署时，也可以在按钮流程中按引导创建并绑定 KV。
3. 交互式设置 MCP 鉴权令牌。令牌请自行生成一个长随机串：

   ```bash
   npx wrangler secret put AUTH_TOKEN
   ```

4. 配置有变化时重新部署：

   ```bash
   npx wrangler deploy
   ```

KV binding 名必须保持为 `MI_HEALTH_KV`。

## 客户端配置

在 RikkaHub 中打开「设置 > MCP > 新建连接 > Streamable HTTP」，填写：

- URL：`https://<你的域名>/mcp`
- 自定义 Header：`Authorization: Bearer <你的 token>`

其中 `<你的 token>` 必须与部署时设置的 `AUTH_TOKEN` 完全一致。

## 登录状态与故障处理

先通过已鉴权的 MCP 客户端调用 `health_auth_status`。该工具只读本地记录，不向小米发起登录或健康数据请求。`valid` 只表示本地记录完整且未标记过期。只有成功读取本人数据才能验证连接。检查 `health_steps` 和 `health_sleep` 时可分别传入 `{"days":2}`。服务不查询亲友列表，不从其他账号补数据。

| 返回值 | 含义 |
| --- | --- |
| `expired` 且 `expiry_source=stored_state` | 原有登录记录已标记过期 |
| `expired` 且 `expiry_source=local_marker` | 当前版本的凭证有独立的本地过期标记 |
| `access_denied` | 本次请求被拒绝，停止读取，保留原状态 |
| `rate_limited` | 请求受限，停止读取，不自动重试 |
| `upstream_error` | 服务返回异常，不依据消息中的关键词判定凭证过期 |

两种过期状态都会阻止后续读取，仅凭标记无法追溯历史错误。不要清除标记或手动更改有效性。旧的凭证记录保留，当前已验证版本优先。仅在账号本人明确请求时使用已有登录工具，禁止自动发码或自动重试。不要把登录链接、二维码、令牌或原始日志发送给第三方。

## 本地验证

使用 Node.js 20 或更高版本运行 `npm test`。测试仅使用内存 KV 和模拟响应，不需要真实账号或 Worker 密钥。

## 许可证

本项目采用 [GNU General Public License v3.0](LICENSE)（GPL-3.0），与上游 [Misty02600/mi-fitness-python](https://github.com/Misty02600/mi-fitness-python) 的许可证保持一致。
