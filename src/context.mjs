// src/context.mjs —— DuMate 共享常量
// 所有厂商字面量集中于此。无真实凭证。

/** 供应商 id：agent 里用 `dumate/<model>` 选模型 */
export const PROVIDER = "dumate"

/** 卡片显示名 */
export const PROVIDER_NAME = "百度搭子 DuMate"

/** 模型网关（OpenAI 兼容） */
export const GATEWAY_BASE = "https://dumate-svc.baidu.com/gateway/apis/v1"

/** BCE 控制台 API */
export const CONSOLE_BASE = "https://console.bce.baidu.com"

/** 备用 token 发行 host（仅网络错误/5xx 切换） */
export const WEB_BASES = ["https://dumate.baidu.com", "https://www.dumate.cn"]

/** 客户端版本号（console 头 dumate-version，抓包原样） */
export const CLIENT_VERSION = "1.0.100"

/** 完整构建版本（网关 UA） */
export const APP_VERSION = "1.0.100.585"

/** 发行渠道号（X-Dumate-Channel） */
export const CHANNEL = "1064598n"

/** 桌面客户端 UA（console API 用） */
export const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) qianfan-desktop-app/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36"

/** DuMate 品牌 UA（图片下载等渲染栈用） */
export const DUMATE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36"

/** 网关 UA（GET /models 用） */
export const GATEWAY_UA = "DumateApp/1.0.100.585"

/** 聊天 UA（POST /chat/completions 用，抓包原样） */
export const CHAT_UA =
  "Go-http-client/1.1 ai-sdk/provider-utils/3.0.20 runtime/bun/1.3.14 DumateApp/1.0.100.585"

/** API 形状 */
export const SDK = "@ai-sdk/openai-compatible"

/** 图标（64x64 PNG，两处一致：auth.icon 与 package.json 的 magpie.icon） */
export const ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABbklEQVR4nO2b0W3DMAxETwfv0KzQjpTO147UruBO0SIfBVzBcWyTkihd358ji+Sd6FhAFOAfbdKZSU/Xj28E5ev95ZCmNIJoixkcVfzeupM1QO/dQAXxW3p45ObeWdNFiEOV1b+nj1uDo7LUSYhDiEO19s/1EuIQ4hDiEOJM3gHnt2eU5vL6Gc+AuYLwPJeHEexNvHdeRiiiZX62TO6FpQ5CHPa++tZ6CHEIcQhxppLBlxuVtWfUOh66Ay7ZLs372gtCHEIclgqcP7Pe1118Cc4PiraOe0CIQ4hDiMOzE0u9l2vXQ4hDy+QoXWCpgy2Te2DNzwhFtMw7eRcj+7vAGSNaPz5N3wIRxDczIIr4JgZEEl/dgGjiqxoQUXw1A6KKr2JAZPHFDYgu/safI+RKR+V+j88T4hDi0PKHo15Z6uTW4Ijk+ghxuPbhqF2wpotHbu6Ze3rSnsk97w8eLSQ9gkRlT93pTODIHdHrYqEVP3OXl8nfYEAxAAAAAElFTkSuQmCC"

/** 登录页（登录后回跳 DuMate 网页，cookie 在 login.bce.baidu.com 那一跳已写入 .bce.baidu.com） */
export const LOGIN_URL =
  "https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fwww.dumate.cn%2F"

/** 桌面客户端数据目录名 */
export const USER_DATA_DIR_NAME = "qianfan-desktop-app"

/** PC/console 会话必需 cookie（二选一） */
export const SESSION_COOKIE_NAMES = ["bce-sessionid", "bce-long-term-sessionid"]

/** 会话失效业务码 */
export const EXPIRED_API_CODES = [10001, 10006]

/** token 提前刷新量 */
export const TOKEN_LEAD_MS = 5 * 60_000

/** 无 expired_at 时的保守 TTL */
export const TOKEN_FALLBACK_TTL_MS = 60 * 60_000

/** desktop 源 cookie 会话经验时长（到期触发宿主 refresh 重读桌面） */
export const DESKTOP_SESSION_TTL_MS = 12 * 60 * 60_000

/** 聊天默认 max_tokens 钳制 */
export const DEFAULT_MAX_TOKENS = 32_768

/** 静态兜底模型表（未登录/目录失败时用；登录后 live 目录替换） */
export const MODELS = [
  ["deepseek-v41-flash", "DeepSeek-V4.1 Flash", 1_000_000, 384_000, true],
  ["deepseek-v4-pro", "DeepSeek-V4 Pro", 1_000_000, 384_000, false],
  ["kimi-k3", "Kimi K3", 1_048_576, 1_048_576, false],
  ["glm-54", "GLM-5.4", 1_000_000, 128_000, false],
  ["gpt-6-sol", "GPT-6 Sol", 1_050_000, 128_000, false],
  ["qwen4-max", "Qwen4 Max", 983_000, 128_000, false],
]

export function staticModels() {
  const out = {}
  for (const [id, name, context, output, reasoning] of MODELS) {
    out[id] = {
      id,
      name,
      api: { id, url: GATEWAY_BASE, npm: SDK },
      status: "active",
      limit: { context, output },
      tool_call: true,
      reasoning: !!reasoning,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        temperature: true,
        reasoning: !!reasoning,
        toolcall: true,
        attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true },
      },
    }
  }
  return out
}
