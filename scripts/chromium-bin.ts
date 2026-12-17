/**
 * chromium 二进制收口(2026-12-11 10-task 执行书批二 2.0,意见书第二节前置)。
 *
 * 背景:5 个站(basler-vision/daheng-imaging/gitee/demo-fake/semiinsights)依赖
 * chromium 渲染,但本机 snap chromium 已坏(沙箱内外都报
 * `cannot create transient scope: DBus error`),google-chrome 147 可用。
 * 此前各站各写一份 `/snap/bin/chromium` 常量(gitee 另支持 CHROMIUM_BIN),
 * 改一处要动 5 个文件、还容易漏。本模块把「用哪个 chromium」收口成单一函数。
 *
 * 解析优先级(与执行书 2.0 一致):
 *   1. 环境变量 CHROMIUM_BIN(显式指定,最高优先级,保留 gitee 既有约定);
 *   2. /opt/google/chrome/chrome(google-chrome 的真实二进制,绕开 wrapper 的
 *      符号链接链——/usr/bin/google-chrome → /etc/alternatives → /opt,该链在
 *      bwrap 沙箱内会断,故直指真实二进制,沙箱内外都能跑);
 *   3. /usr/bin/google-chrome(标准 wrapper,沙箱外可用);
 *   4. /snap/bin/chromium(回退,本机已坏但保留兼容);
 *   5. PATH 上的 chromium(最后回退)。
 *
 * 每个候选用 fs.existsSync 验证存在,返回第一个存在的;都不存在返回 null
 * (调用方据此决定「跳过渲染/如实报错」,不伪造条目)。
 */
import fs from 'node:fs'

const CANDIDATES = [
  process.env.CHROMIUM_BIN,
  '/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/snap/bin/chromium',
  'chromium',
].filter((p): p is string => Boolean(p && p.trim()))

/**
 * 返回第一个存在的 chromium 二进制路径;都不存在返回 null。
 *
 * 裸命令名(`chromium`)无法用 existsSync 验证,放最后兜底:**只有前面绝对
 * 路径候选全部落空时才返回它**(2026-12-12 修正:此前裸名在循环里被无条件
 * 返回,会把「/opt 有 chrome 但当前进程无读权限」误判成「用裸名 chromium」,
 * 导致 spawn ENOENT)。裸名也找不到时由调用方 spawn 的 ENOENT 兜住。
 *
 * 对权限拒绝健壮(2026-12-12 10-task 批二 2.2):scraper 在 node --permission
 * 降权沙箱内运行时,existsSync 对「未授权路径」会抛 ERR_ACCESS_DENIED(不只
 * 项目内,所有路径都受 permission model 管)。逐个候选 try/catch:被拒的候选
 * 跳过(视为不可用)而不是让 scraper 崩溃——chromium 站据此走「渲染不可用」
 * 的如实失败路径,纯 fetch 站根本不会走到这里。
 */
export function resolveChromiumBin(): string | null {
  for (const p of CANDIDATES) {
    if (!p.includes('/')) continue // 裸名留到最后兜底
    try {
      if (fs.existsSync(p)) return p
    } catch {
      // ERR_ACCESS_DENIED(permission 未授权)/ 其他 fs 错:跳过此候选
    }
  }
  // 绝对路径全部落空:回退裸名(交给 PATH;不存在则由调用方 ENOENT 兜住)
  const bare = CANDIDATES.find((p) => !p.includes('/'))
  return bare ?? null
}

/**
 * chromium profile 目录(2026-12-12 10-task 批二降权配套):chrome headless 在
 * bwrap 沙箱内**必须显式 --user-data-dir**——沙箱里 HOME 指向站点可写区时,
 * chrome 报「Failed to create a unique user data directory for headless」拒绝
 * 起(2026-12-12 实证)。把 profile 固定到站点目录下的 `.chrome-profile/`,
 * 该目录在降权沙箱里是可写的(站点目录 --bind),沙箱外则是普通本地目录,
 * 两种形态都落站内、不污染宿主 ~/.config。
 *
 * 幂等创建;返回的目录路径直接作为 --user-data-dir 的值。
 */
export function chromiumProfileDir(slug: string): string {
  const dir = new URL(`../sites/${slug}/.chrome-profile`, import.meta.url).pathname
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
