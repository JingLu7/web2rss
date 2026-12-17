/**
 * H1 验收工具:挂起服务器实测超时生效(2026-12-14 07-task 执行书 H1 步骤)。
 *
 * 执行书 H1 验收:「带显式 signal 的 fetch 在设定时限内抛错,不带 signal 的对照
 * 被拖住」。本脚本起一个本地「接受 TCP 但永不响应」的挂起服务器,对同一 URL:
 *   - 带 AbortSignal.timeout(N) 的 fetch:应在 N 附近抛错(超时生效);
 *   - 不带 signal 的 fetch:被拖住(对照,证明默认超时挡不住挂起)。
 *
 * 背景(深度研究书本机实测):undici headersTimeout/bodyTimeout 默认均 300s,
 * bodyTimeout 是 chunk 间空闲超时——服务器每次在 300s 内滴 1 字节就能无限拖住
 * 连接,默认值挡不住慢速 trickle。显式 AbortSignal.timeout 是唯一可靠约束。
 * 本脚本同时验「纯挂起」与「trickle 慢速」两种挂起形态。
 *
 * 跑法: cd web2rss && npx tsx scripts/test-07-hang-server.ts
 * 这是验收工具(打印实测结果),非断言测试;退出码 0=两项都符合预期。
 */
import http from 'node:http'
import { AddressInfo } from 'node:net'

/** 起一个挂起服务器:mode='hang' 接受连接永不响应;mode='trickle' 每 200ms 滴 1 字节 */
function startHangServer(mode: 'hang' | 'trickle'): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (mode === 'trickle') {
        // 慢速 trickle:每 200ms 写 1 字节,拖住 bodyTimeout(chunk 间空闲超时永不触发)
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        let n = 0
        const iv = setInterval(() => {
          if (n++ >= 50) { clearInterval(iv); res.end(); return }
          res.write(' ')
        }, 200)
        req.on('close', () => clearInterval(iv))
      }
      // mode='hang':什么都不写,连接挂着
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => server.close(),
      })
    })
  })
}

async function main() {
  console.log('=== H1 挂起服务器实测:显式 signal 超时生效,裸 fetch 被拖住 ===\n')
  let allOk = true

  // 用例 1:纯挂起服务器 + 显式 signal(应 1s 内抛错)
  {
    const { url, close } = await startHangServer('hang')
    const t0 = Date.now()
    try {
      await fetch(url, { signal: AbortSignal.timeout(1_000) })
      console.log('❌ 用例1 失败:带 signal 的 fetch 竟没抛错(应 1s 超时)')
      allOk = false
    } catch (e) {
      const ms = Date.now() - t0
      const ok = ms >= 900 && ms < 3_000
      console.log(`${ok ? '✅' : '❌'} 用例1 纯挂起+显式 signal:${ms}ms 抛错(${(e as Error).name})${ok ? '(在 1s 设定附近)' : '(时间不符)'}`)
      if (!ok) allOk = false
    }
    close()
  }

  // 用例 2:纯挂起服务器 + 裸 fetch(对照:被拖住,不应在 2s 内结束)
  {
    const { url, close } = await startHangServer('hang')
    const t0 = Date.now()
    const ctrl = new AbortController()
    const guard = setTimeout(() => ctrl.abort(), 2_000) // 2s 后强制 abort,证明裸 fetch 自己不会结束
    try {
      await fetch(url, { signal: ctrl.signal })
      console.log('❌ 用例2 失败:裸 fetch 竟自己结束了(应被拖住)')
      allOk = false
    } catch (e) {
      const ms = Date.now() - t0
      const ok = ms >= 1_900 // 是被 guard abort 的(≈2s),不是自己超时结束的
      console.log(`${ok ? '✅' : '❌'} 用例2 纯挂起+裸 fetch:被拖住 ${ms}ms 由外部 abort 收尾(证明默认超时挡不住挂起)`)
      if (!ok) allOk = false
    }
    clearTimeout(guard)
    close()
  }

  // 用例 3:trickle 慢速服务器 + 显式 signal(应 1s 内抛错,证明显式 signal 治 trickle)。
  // 关键:fetch() 在响应头到达时就 resolve(trickle 服务器立即发 200 头),真正被拖住的是
  // **读 body**——必须消费 body(res.text())才会触发 trickle 拖拽与 signal 中止。
  // 这正是深度研究书实测的形态:bodyTimeout 是 chunk 间空闲超时,服务器每 200ms 滴 1 字节
  // 就永不触发,唯显式 AbortSignal.timeout 能在设定时限中止整个请求(含 body 读取)。
  {
    const { url, close } = await startHangServer('trickle')
    const t0 = Date.now()
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_000) })
      await res.text() // 消费 body 才会被 trickle 拖住、被 signal 中止
      console.log('❌ 用例3 失败:trickle+显式 signal 竟没抛错(读完 body 未中止)')
      allOk = false
    } catch (e) {
      const ms = Date.now() - t0
      const ok = ms >= 900 && ms < 3_000
      console.log(`${ok ? '✅' : '❌'} 用例3 trickle 慢速+显式 signal:读 body ${ms}ms 抛错(${(e as Error).name})${ok ? '(显式 signal 治 trickle,bodyTimeout 治不了)' : '(时间不符)'}`)
      if (!ok) allOk = false
    }
    close()
  }

  console.log(`\n=== 结论:${allOk ? '✅ H1 超时语义验收通过' : '❌ 有用例不符'} ===`)
  process.exit(allOk ? 0 : 1)
}

main()
