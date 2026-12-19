/**
 * 仓库卫生回归测试(issue #3:移除浏览器会话文件和沙箱探针,防止再次提交):
 *  - 当前版本无会话认证文件:git 索引不得含 Chrome SingletonCookie / xvfb-run
 *    Xauthority / 指向仓库外的符号链接 / demo-fake 的写入探针(用 git ls-files -s
 *    按路径筛选,只读模式与路径,不读任何文件内容);
 *  - 忽略规则生效:.gitignore 新增的 com.google.Chrome.* 与 xvfb-run.* 两条
 *    站点级忽略规则能在临时工作树里挡住同名空文件(git check-ignore 核对);
 *  - 正常脚本仍被追踪:站点业务脚本/产物、诊断工具不因清理被误伤;
 *  - 重新运行不产生可误提交文件:沙箱内 mkdtemp 落点(TMPDIR=站点可写区)的
 *    chrome/xvfb-run 残留模式被忽略,正常业务文件不被忽略。
 * 跑法:cd web2rss && npx tsx --test scripts/test-repo-hygiene.ts
 * 无外部依赖、不碰真实库与真实站点、不读取任何会话文件内容。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '..')

function git(args: string[], cwd = ROOT): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`)
  return r.stdout
}

// git ls-files -s 的暂存区快照(工作树未提交的删除/新增都算进来,与 issue
// 测试方式 1 的口径一致);路径按 -z 拆分,兼容含特殊字符的路径。
function lsFiles(): { mode: string; sha: string; path: string }[] {
  const out = git(['ls-files', '-s', '-z'])
  const entries: { mode: string; sha: string; path: string }[] = []
  for (const rec of out.split('\0')) {
    if (!rec) continue
    const tab = rec.indexOf('\t')
    assert.ok(tab > 0, `ls-files 记录格式异常: ${rec.slice(0, 40)}`)
    // 记录格式:<mode> <object> <stage>\t<path>(-z 分隔,路径可含特殊字符)
    const meta = rec.slice(0, tab).split(/\s+/)
    assert.equal(meta.length, 3, `ls-files 记录元信息异常: ${rec.slice(0, 40)}`)
    entries.push({ mode: meta[0], sha: meta[1], path: rec.slice(tab + 1) })
  }
  return entries
}

// 临时仓库里的 git 操作(不指定 cwd 会落到本工作区,绝不能这样)。
function gitIn(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`)
  return r.stdout
}

// ---- 当前版本无会话认证文件、外部探针链接及写入探针 ----

test('git 索引无 Chrome SingletonCookie 会话文件', () => {
  const hits = lsFiles().filter((e) => /(^|\/)com\.google\.Chrome\.[^/]*\/SingletonCookie$/.test(e.path))
  assert.deepEqual(hits, [], `仍跟踪 Chrome 会话文件: ${hits.map((h) => h.path).join(', ')}`)
})

test('git 索引无 xvfb-run Xauthority 文件', () => {
  const hits = lsFiles().filter((e) => /(^|\/)xvfb-run\.[^/]*\/Xauthority$/.test(e.path))
  assert.deepEqual(hits, [], `仍跟踪 xvfb-run Xauthority: ${hits.map((h) => h.path).join(', ')}`)
})

test('git 索引无指向仓库外的符号链接(issue #3 的 demo-fake/escape → /etc/passwd)', () => {
  const hits = lsFiles().filter((e) => e.mode === '120000')
  // 仓库内的符号链接应当只指向仓库内部;指出去向仓库外的链接属探测/事故残留。
  // 读的是符号链接 blob 的 target 路径(git ls-files -s 给出 blob sha,
  // cat-file -p 解出链接指向),不读取任何会话文件内容。
  for (const h of hits) {
    const target = git(['cat-file', '-p', h.sha]).trim()
    const abs = path.resolve(ROOT, path.dirname(h.path), target)
    assert.ok(
      abs === ROOT || abs.startsWith(ROOT + path.sep),
      `符号链接指向仓库外: ${h.path} -> ${target}`,
    )
  }
})

test('git 索引无 demo-fake 写入探针(escape / probe-write)', () => {
  const hits = lsFiles().filter((e) =>
    ['sites/demo-fake/escape', 'sites/demo-fake/probe-write'].includes(e.path))
  assert.deepEqual(hits.map((h) => h.path), [])
})

// ---- 正常脚本仍被追踪 ----

test('站点业务脚本与产物仍被追踪(清理不误伤)', () => {
  const tracked = new Set(lsFiles().map((e) => e.path))
  for (const f of [
    'sites/basler-vision/scraper.ts',
    'sites/basler-vision/rss.xml',
    'sites/basler-vision/meta.json',
    'sites/demo-fake/scraper.ts',
    'sites/demo-fake/rss.xml',
    'scripts/bstep-probe.ts', // 字符集诊断工具,是业务脚本不是探针残留
  ]) {
    assert.ok(tracked.has(f), `${f} 不应被本次清理移除追踪`)
  }
})

// ---- 忽略规则生效(临时工作树构造同名空文件,git check-ignore -v 核对) ----

test('忽略规则:com.google.Chrome.* 与 xvfb-run.* 残留被挡,正常文件不被误挡', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w2r-hygiene-'))
  try {
    gitIn(tmp, ['init', '-q'])
    fs.writeFileSync(path.join(tmp, '.gitignore'), fs.readFileSync(path.join(ROOT, '.gitignore')))
    const cases: Array<[string, boolean]> = [
      // [相对路径, 期望被忽略]
      ['sites/basler-vision/com.google.Chrome.hmZ94x/SingletonCookie', true],
      ['sites/demo-fake/xvfb-run.AAAAAA/Xauthority', true],
      ['sites/xamv/com.google.Chrome.zz9999/SingletonCookie', true],
      // 正常业务文件与既有规则目录,不得被新规则误挡
      ['sites/basler-vision/scraper.ts', false],
      ['sites/demo-fake/rss.xml', false],
      ['sites/basler-vision/.chrome-profile/x', true], // 既有浏览器运行时规则,仍生效
    ]
    for (const [rel, shouldIgnore] of cases) {
      const abs = path.join(tmp, rel)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, '')
      const r = spawnSync('git', ['check-ignore', '-q', rel], { cwd: tmp, encoding: 'utf8' })
      if (shouldIgnore) {
        assert.equal(r.status, 0, `${rel} 应被忽略但未命中规则`)
        const v = spawnSync('git', ['check-ignore', '-v', rel], { cwd: tmp, encoding: 'utf8' })
        assert.match(v.stdout, /\.gitignore:\d+:/, `${rel} 应能指出命中的规则行`)
      } else {
        assert.equal(r.status, 1, `${rel} 是正常文件,不应被忽略`)
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ---- 沙箱残留路径不产生可误提交状态 ----

test('沙箱 TMPDIR 落点的残留模式在站点目录内被忽略,不误伤业务文件', () => {
  // 沙箱把 HOME/TMPDIR 指到站点可写区(见 src/scraper-sandbox.ts),chrome 与
  // xvfb-run 的 mkdtemp 残留因此落在 sites/<id>/ 下;issue 验收要求这些残留
  // 不可误提交,而正常业务文件仍可追踪。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w2r-hygiene-repo-'))
  try {
    gitIn(tmp, ['init', '-q'])
    fs.writeFileSync(path.join(tmp, '.gitignore'), fs.readFileSync(path.join(ROOT, '.gitignore')))
    gitIn(tmp, ['config', 'user.email', 't@example.com'])
    gitIn(tmp, ['config', 'user.name', 't'])
    // 构造残留与业务文件
    fs.mkdirSync(path.join(tmp, 'sites/basler-vision/com.google.Chrome.hmZ94x'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'sites/basler-vision/com.google.Chrome.hmZ94x/SingletonCookie'), '')
    fs.mkdirSync(path.join(tmp, 'sites/basler-vision/xvfb-run.AAAAAA'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'sites/basler-vision/xvfb-run.AAAAAA/Xauthority'), '')
    fs.mkdirSync(path.join(tmp, 'sites/demo-fake'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'sites/demo-fake/scraper.ts'), '// stub\n')
    gitIn(tmp, ['add', '-A'])
    const staged = gitIn(tmp, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean)
    // 空仓库首次 add 会把 .gitignore 自身也暂存;除它之外只应有业务文件,
    // 两类残留目录都不得进入暂存区。
    assert.deepEqual(staged.sort(), ['.gitignore', 'sites/demo-fake/scraper.ts'],
      `add -A 后暂存区应只剩 .gitignore 与业务文件,实际: ${staged.join(', ')}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
