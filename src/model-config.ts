import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ROOT } from './config.js'

/**
 * 模型与端点配置的集中解析(2026-12-18 issue #5)。
 *
 * 背景:此前生成链路(spawn dsh)直接用仓库里写死内网地址的 dsh/ollama-model.patch,
 * 核验链路(scripts/verify.ts)另读 OLLAMA_URL/W2RSS_VERIFY_MODEL,两条链路配置
 * 来源不同,换主机要改受 Git 管理的文件。本模块把两条链路收口到同一来源:
 *
 *  - OLLAMA_URL:ollama 基础地址(默认 http://127.0.0.1:11434)。
 *    生成链路渲染补丁时自动补 OpenAI 兼容端点的 /v1 后缀;核验链路拼 /api/chat。
 *    末尾的 /v1 与斜杠会被归一化掉,两种写法等价。
 *  - W2RSS_MODEL:生成链路模型(默认 qwen4-35b-a3b:latest,2026-12-08 用户指令)。
 *  - W2RSS_VERIFY_MODEL:核验链路模型覆盖;未设时回落 W2RSS_MODEL。
 *
 * 优先级:env 显式传入 > ../pipeline/.env(仓库外,loadEnvFile 不覆盖已有 env)>
 * 本文件默认值。生成/维护/全文/核验/bootstrap 全部经 resolveModelConfig() 取配置,
 * 不再各读各的。
 *
 * 补丁生成:模板 dsh/ollama-model.patch.tmpl(受 Git 管理,不含任何主机地址)按
 * 实际配置渲染成运行时隔离补丁(runtime/model-patches/,gitignore,内容哈希命名、
 * 原子写入)。换主机/换模型只改 env,不改任何受追踪文件;并发任务配置不同时
 * 各得一个补丁文件,互不覆盖。
 *
 * 诊断隐藏凭据:任何诊断输出走 describeModelConfig()/maskCredentials(),URL 里的
 * userinfo 一律打码;本模块不打印补丁内容与凭据文件。
 */

// ---- pipeline/.env 收口(原在 verify.ts 模块顶层,2026-12-18 随收口挪到这里) ----
// loadEnvFile 不覆盖已存在的 env:显式传入的环境变量仍然优先。文件不存在静默跳过。
try { process.loadEnvFile(path.join(ROOT, '..', 'pipeline', '.env')) } catch { /* 无 .env 用默认 */ }

/** 未配置时的默认 ollama 基础地址(不带 /v1)。 */
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'
/** 未配置时的默认生成模型(与 2026-12-08 用户指令一致)。 */
export const DEFAULT_MODEL = 'qwen4-35b-a3b:latest'

/** 渲染后补丁的运行时目录(gitignore;不入 Git,换机不携带)。
 *  W2RSS_MODEL_PATCH_DIR 可覆盖(测试隔离用)。 */
export const MODEL_PATCH_DIR =
  process.env.W2RSS_MODEL_PATCH_DIR || path.join(ROOT, 'runtime', 'model-patches')

/** 模型补丁模板(受 Git 管理,只读;渲染逻辑见 renderModelPatch)。 */
export const MODEL_PATCH_TEMPLATE = path.join(ROOT, 'dsh', 'ollama-model.patch.tmpl')

export interface ModelConfig {
  /** ollama 基础地址:已归一化(无末尾斜杠、无 /v1 后缀) */
  ollamaUrl: string
  /** 生成链路模型(generate/maintain/fulltext 共用的 dsh 默认模型) */
  model: string
  /** 核验链路模型(W2RSS_VERIFY_MODEL 覆盖,未设回落 model) */
  verifyModel: string
}

/**
 * 归一化 ollama 基础地址:必须是 http(s) 的合法 URL,去掉末尾斜杠与 /v1 后缀。
 * 非法(不可解析/非 http(s))在这里抛错——调用方(spawn 前/请求前)即失败,
 * 不会带着坏地址发起请求。
 */
export function normalizeOllamaUrl(raw: string): string {
  const s = raw.trim()
  if (!s) throw new Error('OLLAMA_URL 为空')
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new Error(`OLLAMA_URL 不是合法 URL:${maskCredentials(s)}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`OLLAMA_URL 只支持 http/https:${u.protocol}//${u.host}`)
  }
  let p = u.pathname.replace(/\/+$/, '')
  if (p === '/v1' || p.endsWith('/v1')) p = p.slice(0, -3).replace(/\/+$/, '')
  u.pathname = p || '/'
  return u.toString().replace(/\/+$/, '')
}

/**
 * 解析当前生效的模型配置(每次调用现读 env,无模块级缓存——env 变了下次即生效)。
 * 可传入 env 对象做纯函数测试;缺省读 process.env。
 */
export function resolveModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const ollamaUrl = normalizeOllamaUrl((env.OLLAMA_URL ?? '').trim() || DEFAULT_OLLAMA_URL)
  const model = (env.W2RSS_MODEL ?? '').trim() || DEFAULT_MODEL
  const verifyModel = (env.W2RSS_VERIFY_MODEL ?? '').trim() || model
  return { ollamaUrl, model, verifyModel }
}

/**
 * 按配置渲染模型补丁:把模板里的 {{OLLAMA_BASE_URL}} / {{MODEL}} 占位符替换为
 * 实际值。baseURL 补 /v1(dsh 走 OpenAI 兼容端点)。渲染结果若仍含 {{ 说明模板
 * 漂移出了新占位符,抛错而不是把占位符原样喂给 dsh。
 */
export function renderModelPatch(cfg: ModelConfig = resolveModelConfig()): string {
  const tmpl = fs.readFileSync(MODEL_PATCH_TEMPLATE, 'utf8')
  const out = tmpl
    .replace(/\{\{OLLAMA_BASE_URL\}\}/g, `${cfg.ollamaUrl}/v1`)
    .replace(/\{\{MODEL\}\}/g, cfg.model)
  if (out.includes('{{')) throw new Error('模型补丁模板渲染后仍有未替换的占位符,模板与渲染逻辑不同步')
  return out
}

/**
 * 按实际配置生成运行时隔离补丁并落盘,返回补丁路径与内容。
 * - 内容哈希命名:同一配置重复生成落同一文件(幂等);不同配置落不同文件,
 *   并发任务互不覆盖(issue #5 测试方式第 3 条)。
 * - 原子写入:临时文件 + rename(同目录 rename 原子),读方不会读到半份文件。
 * - dir 可传入临时目录(测试隔离用);缺省 runtime/model-patches/。
 */
export function writeModelPatch(
  opts: { cfg?: ModelConfig; dir?: string } = {},
): { path: string; content: string } {
  const cfg = opts.cfg ?? resolveModelConfig()
  const content = renderModelPatch(cfg)
  const dir = opts.dir ?? MODEL_PATCH_DIR
  const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)
  const finalPath = path.join(dir, `model-patch-${hash}.yml`)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.model-patch-${hash}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmp, content)
    fs.renameSync(tmp, finalPath)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* 清理失败不盖原错 */ }
    throw e
  }
  return { path: finalPath, content }
}

/**
 * 打码 URL 里的凭据(userinfo):诊断输出一律先过这里。
 * 不可解析的字符串也用正则打码 userinfo 后返回(畸形 URL 里的凭据同样不得进
 * 错误文案——normalizeOllamaUrl 的报错分支会把这里的结果拼进 tasks.error/日志)。
 */
export function maskCredentials(url: string): string {
  try {
    const u = new URL(url)
    const s = u.toString().replace(/\/+$/, '')
    if (u.username || u.password) return s.replace(/\/\/[^@/]*@/, '//***@')
    return s
  } catch {
    return url.replace(/\/\/[^/@\s]*@/g, '//***@')
  }
}

/** 诊断用的一行安全描述:地址打码、不含任何凭据与补丁内容。 */
export function describeModelConfig(cfg: ModelConfig = resolveModelConfig()): string {
  return `ollama=${maskCredentials(cfg.ollamaUrl)} model=${cfg.model} verifyModel=${cfg.verifyModel}`
}
