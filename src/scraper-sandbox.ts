/**
 * scraper 降权执行包装(2026-12-11 10-task 执行书批二 2.1 bwrap 主方案 + 2.2 permission 第二道)。
 *
 * 背景(意见书第二节):scraper 由 refresh 以无审批人形态直接执行(不经 agent、
 * 无 dsh 权限层),「headless agent 生成的代码」+「无机制边界」是意见书定级
 * 「高」的核心。批二给 scraper 套两道机制边界:
 *
 *   第一道 bwrap(主方案,挂载隔离):非特权 mount namespace,最小挂载清单——
 *     - /usr /bin /lib /lib64 /usr/local 只读(node/chromium 运行时);
 *     - /opt 只读(google-chrome 真实二进制所在);
 *     - <web2rss> 只读(scraper 源码 + content.mjs + scripts/chromium-bin.ts);
 *     - /etc/ssl/certs /etc/resolv.conf /etc/machine-id /etc/alternatives 只读
 *       (TLS 根证书 / DNS / chrome machine-id / alternatives 符号链接,均为实测需要);
 *     - /proc /dev tmpfs /tmp(运行时必需);
 *     - 站点目录 <web2rss>/sites/<id> 可写(chromium profile 落点,basler mkdtemp 也在此);
 *     - 不挂 ~、不挂 /home、不挂 reader/、不挂 /data/taoming/.dsh-home —— scraper
 *       读不到任何凭据(深度研究书实证:读 reader/.env → ENOENT,凭据不可见)。
 *     - 不加 --unshare-net:保留网络,100 个纯 fetch 站不受影响(执行书 2.1 步骤 4)。
 *
 *   第二道 node --permission(防「沙箱内手滑」,深度研究书第一节):
 *     - --allow-fs-read=<web2rss>(scraper 要 import ./content.mjs、scripts/chromium-bin.ts,
 *       以及 catl/zhidx 的裸名 linkedom 要读 node_modules —— 只授权站点目录会被拦,
 *       2026-12-12 实证;故读授权到 web2rss 目录,仍不含 ~ / reader / dsh-home);
 *     - --allow-fs-write=<站点目录>(chromium profile / basler mkdtemp 落点;scraper
 *       写不了项目其余任何文件——写边界才是 2.2 的实质);
 *     - --allow-net(fetch 抓站;较新 node 的 permission 模型默认拦网,须显式授权,
 *       未授权时 ERR_ACCESS_DENIED,实证。该 flag 是新版 node 才引入的,老版 node
 *       不认会 bad option 退出,故按运行时探测条件添加,见 ALLOW_NET_SUPPORTED);
 *     - 5 个 chromium 站(basler-vision/daheng-imaging/gitee/demo-fake/semiinsights)
 *       加 --allow-child-process(spawn chromium / execSync pkill)。
 *     - xamv 虽不在 5 站之列,但 content.mjs 有 chromium 兜底分支,同给子进程授权
 *       (宁可多给一道不误伤;它当前 fetch 分支即通,兜底分支平时不触发)。
 *
 * 执行器:node --experimental-strip-types(不再经 tsx)。深度研究书实证:tsx 直传
 * --permission 会拦死 tsx 自身 loader/IPC;换 node 直跑更干净。105 站实测无
 * enum/namespace/构造器参数属性/装饰器等「不可擦除」语法,可直跑(2026-12-12 扫描)。
 *
 * 安全开关:W2RSS_SCRAPER_SANDBOX=0 时整个包装退化为原 `tsx scraper.ts` 形态
 * (bwrap 不可用 / 排障时一键回退;refresh 的 TSX_BIN 回退逻辑保留作兜底)。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT, SITES_DIR } from './config.js'

/** bwrap 二进制(系统装,非特权可用;深度研究书实证 0.6.1)。 */
export const BWRAP_BIN = '/usr/bin/bwrap'

/**
 * 需要给子进程授权的站(5 个 chromium 站 + xamv 兜底分支)。
 * 白名单外站点默认不给 --allow-child-process —— 将来新增需子进程的站会被拦,
 * 不误伤(执行书 2.1 验证第 5 条),需显式加进这里。
 */
export const SCRAPER_NEEDS_CHILD_PROCESS = new Set([
  'basler-vision', 'daheng-imaging', 'gitee', 'demo-fake', 'semiinsights', 'xamv',
])

/** 降权总开关:默认开;W2RSS_SCRAPER_SANDBOX=0 显式关(回退原 tsx 形态)。 */
export function sandboxEnabled(): boolean {
  return process.env.W2RSS_SCRAPER_SANDBOX !== '0'
}

/** bwrap 是否可用(不在/不可执行则调用方回退,不硬失败)。 */
export function bwrapAvailable(): boolean {
  try {
    fs.accessSync(BWRAP_BIN, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 当前 node 是否支持 --allow-net flag(运行时探测,模块加载期求值一次)。
 *
 * --allow-net 是较新 node 的 permission 模型 flag:新版(node ≥24 系)引入,
 * permission 模型默认拦网,scraper 的 fetch 抓站必须显式授权,否则
 * ERR_ACCESS_DENIED(实证)。老版 node(CI 用 node 22)不认这个 flag,传了
 * 直接 `bad option: --allow-net` 退出码 9——test-refresh 在 CI 真实走过
 * 沙箱路径,故必挂(2026-12-19 issue #2 的 CI 实录)。老版 node 的
 * permission 模型默认放行网络(实证:node 22 下 --permission 不给任何
 * net 授权,fetch 本地假服务照样通), scraper 抓站不受影响。
 *
 * 探测法:spawn 一个空命令带上该 flag,退出码 0=支持。不认 flag 的 node
 * 在选项解析阶段就退出(早于脚本执行),不会真的跑起来。
 */
const ALLOW_NET_SUPPORTED: boolean = (() => {
  try {
    return spawnSync(process.execPath, ['--permission', '--allow-net', '-e', ''], {
      stdio: 'ignore',
    }).status === 0
  } catch {
    return false // 探测本身失败(极端环境)按不支持处理:宁可不加 flag,不可 bad option
  }
})()

/**
 * 拼 bwrap 挂载清单(执行书 2.1 最小挂载 + 2026-12-12 实测补齐)。
 * 返回 bwrap 的 argv(不含末尾内层命令)。
 *
 * 可写区说明:整个站点目录 <web2rss>/sites/<id> 挂可写(而非只挂 /tmp)——
 * ① basler-vision 的 mkdtemp 前缀是 `w2rss-basler-proj-`,os.tmpdir() 在沙箱内
 *   会落到站点可写区(经 TMPDIR 指向),profile 与 pkill 清理都在站内自洽;
 * ② 其余 4 个 chromium 站不带 --user-data-dir,chrome 默认写 $HOME/.config,
 *   沙箱内 HOME 指向站点可写区,profile 落站内、任务结束即弃,不污染宿主。
 * 站点目录可写 ≠ 项目可写:项目其余部分(含 reader/、scripts/、web2rss.db)
 * 仍只读,scraper 写不了项目任何文件(执行书 2.1 步骤 3 的「可写区」语义)。
 */
export function bwrapMountArgs(siteDir: string): string[] {
  return [
    // 运行时(只读):node / chromium 及其库
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64',
    '--ro-bind', '/usr/local', '/usr/local',
    '--ro-bind', '/opt', '/opt',
    // 系统只读杂项(实测需要:TLS 根证书 / DNS / chrome machine-id / alternatives)
    '--ro-bind', '/etc/ssl/certs', '/etc/ssl/certs',
    '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf',
    '--ro-bind', '/etc/machine-id', '/etc/machine-id',
    '--ro-bind', '/etc/alternatives', '/etc/alternatives',
    // 项目只读:scraper 源码 + content.mjs + scripts/chromium-bin.ts + node_modules
    '--ro-bind', ROOT, ROOT,
    // 运行时伪文件系统
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    // 站点目录可写:chromium profile / basler mkdtemp 落点。
    // 放在 --tmpfs /tmp 之后(issue #2):站点目录可能被 W2RSS_SITES_DIR 重定向
    // 进临时目录(测试隔离);若临时目录在 /tmp 下,先挂 tmpfs 再 bind 才能把
    // 可写区带进沙箱(反过来 bind 会被 tmpfs 盖掉)。默认 SITES_DIR=ROOT/sites
    // 在 --ro-bind ROOT ROOT 之后 bind,行为与旧版一致(覆盖为可写)。
    '--bind', siteDir, siteDir,
  ]
}

/**
 * 拼 scraper 的降权执行命令(第一道 bwrap + 第二道 permission 合体)。
 * 返回 spawn 的 [cmd, args];scraper 不可降权(bwrap 不可用 / 开关关)时返回
 * null,调用方回退原 tsx 形态。
 *
 * @param slug 站点目录名(sites/<slug>)
 * @param relScraper 相对 ROOT 的 scraper 路径(sites/<slug>/scraper.ts)
 */
export function scraperSandboxCmd(slug: string, relScraper: string): [string, string[]] | null {
  if (!sandboxEnabled() || !bwrapAvailable()) return null
  const siteDir = path.join(SITES_DIR, slug)
  const args = bwrapMountArgs(siteDir)

  // 第二道:node --permission。授权粒度(2026-12-12 实证修正,偏离执行书 2.2
  // 字面的 --allow-fs-read=<sites/<id>>,原因如下):
  //   执行书字面「只授权站点目录」会拦死三类正常读取——① ts→ts import
  //   (scraper 引 ./content.mjs / scripts/chromium-bin.ts);② catl/zhidx 的裸名
  //   linkedom(ESM 解析要读 node_modules/*/package.json);③ resolveChromiumBin
  //   的 existsSync('/opt/google/chrome/chrome')(permission model 对所有路径
  //   生效,不只项目内)。故读授权提到 web2rss 目录(覆盖 ①②;③ 由 resolver
  //   的 try/catch 兜底,被拒候选跳过、不崩)。
  //   写边界仍在:只 --allow-fs-write 站点目录(chromium profile / basler mkdtemp
  //   落点),scraper 写不了项目其余任何文件——这才是 2.2 防「沙箱内手滑」的实质。
  //   读授权不含 ~ / reader / dsh-home,bwrap 也没挂它们,凭据双保险不可见。
  //   2026-12-19 issue #2:站点目录可被 W2RSS_SITES_DIR 重定向到项目外(测试隔离),
  //   此时补一条站点父目录读授权,否则 --permission 会拦死 scraper 对自身 import
  //   (./content.mjs 等)的读取。默认 SITES_DIR=ROOT/sites 时该授权被 ROOT 覆盖,
  //   无行为变化。
  const nodeArgs = [
    '--disable-warning=ExperimentalWarning',
    '--permission',
    `--allow-fs-read=${ROOT}`,
    `--allow-fs-read=${path.dirname(siteDir)}`,
    `--allow-fs-write=${siteDir}`,
  ]
  // --allow-net 按 node 版本条件加(见 ALLOW_NET_SUPPORTED 注释):新版 node
  // permission 模型默认拦网必须授权;老版 node 不认此 flag、且默认放行网络。
  if (ALLOW_NET_SUPPORTED) nodeArgs.push('--allow-net')
  if (SCRAPER_NEEDS_CHILD_PROCESS.has(slug)) {
    nodeArgs.push('--allow-child-process')
    // chromium 站的 resolveChromiumBin 要 existsSync('/opt/google/chrome/chrome')
    // 等候选路径(2026-12-12 实证:permission model 对所有路径读取生效,不加
    // /opt 读授权会被 ERR_ACCESS_DENIED,回退裸名导致 spawn ENOENT)。basler
    // 另有 existsSync('/usr/bin/xvfb-run')(xvfb-run 起非 headless chrome),
    // 同需 /usr/bin 读授权。/opt、/usr/bin 只有 chromium/xvfb 二进制,无秘密;
    // 纯 fetch 站不加(它们不 spawn chromium)。
    nodeArgs.push('--allow-fs-read=/opt', '--allow-fs-read=/usr/bin')
  }
  nodeArgs.push('--experimental-strip-types')

  // HOME/TMPDIR 指向站点可写区:chrome 默认 profile 与 basler mkdtemp 都落站内。
  const envPrefix = [
    `env`,
    `HOME=${siteDir}`,
    `TMPDIR=${siteDir}`,
  ]

  const inner = [...nodeArgs, relScraper]
  return [BWRAP_BIN, [...args, '--', ...envPrefix, process.execPath, ...inner]]
}
