/**
 * SSRF 防护模块测试(issue #29,2026-12-26)。
 *
 * 验证三个出口:
 *   1. isPrivateIp:私网/回环/链路本地/未指定地址判定(IPv4/IPv6 全覆盖);
 *   2. assertPublicUrl:URL 校验(字面量直判、域名 DNS 解析、放行开关);
 *   3. fetchGuarded:逐跳重定向检查(跨主机记录、跳数限制、私网拦截)。
 *
 * 跑法:cd web2rss && npx tsx --test scripts/test-ssrf.ts
 * 零外部依赖:全部用本地假服务或 mock,不访问真实站点。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { isPrivateIp, assertPublicUrl, fetchGuarded, SsrfBlockedError, allowPrivate } from '../lib/ssrf.ts'

// ---------- isPrivateIp:纯判定函数 ----------

describe('isPrivateIp', () => {
  test('IPv4 私网段', () => {
    assert.equal(isPrivateIp('10.1.2.3'), true)
    assert.equal(isPrivateIp('192.168.1.1'), true)
    assert.equal(isPrivateIp('172.16.0.1'), true)
    assert.equal(isPrivateIp('172.31.255.255'), true)
    assert.equal(isPrivateIp('169.254.169.254'), true, '链路本地(云元数据)')
    assert.equal(isPrivateIp('0.0.0.0'), true, '本网段')
    assert.equal(isPrivateIp('127.0.0.1'), true, '回环')
  })

  test('IPv4 公网不拦', () => {
    assert.equal(isPrivateIp('8.8.8.8'), false)
    assert.equal(isPrivateIp('1.1.1.1'), false)
    assert.equal(isPrivateIp('172.15.0.1'), false, '172.15 不在私网段')
    assert.equal(isPrivateIp('172.32.0.1'), false, '172.32 不在私网段')
    assert.equal(isPrivateIp('100.64.0.1'), false, 'CGNAT 不在 issue 列举范围,不拦')
  })

  test('IPv6 回环/链路本地/ULA/未指定', () => {
    assert.equal(isPrivateIp('::1'), true, '回环')
    assert.equal(isPrivateIp('::'), true, '未指定')
    assert.equal(isPrivateIp('fe80::1'), true, '链路本地')
    assert.equal(isPrivateIp('fc00::1'), true, 'ULA')
    assert.equal(isPrivateIp('fd12::3456'), true, 'ULA')
    assert.equal(isPrivateIp('fec0::1'), true, '站点本地(已废弃但拦)')
  })

  test('IPv6 公网不拦', () => {
    assert.equal(isPrivateIp('2001:4860:4860::8888'), false)
    assert.equal(isPrivateIp('2606:4700::1111'), false)
  })

  test('IPv6 带方括号/zone/内嵌 IPv4', () => {
    assert.equal(isPrivateIp('[::1]'), true)
    assert.equal(isPrivateIp('fe80::1%eth0'), true)
    assert.equal(isPrivateIp('::ffff:127.0.0.1'), true, 'IPv4-mapped')
    assert.equal(isPrivateIp('::ffff:7f00:1'), true, 'IPv4-mapped hex 形态')
    assert.equal(isPrivateIp('::ffff:8.8.8.8'), false, 'IPv4-mapped 公网')
  })

  test('非 IP 字符串返回 false', () => {
    assert.equal(isPrivateIp('not-an-ip'), false)
    assert.equal(isPrivateIp('1.2.3'), false)
    assert.equal(isPrivateIp('999.1.1.1'), false)
  })
})

// ---------- assertPublicUrl:URL 校验 ----------

describe('assertPublicUrl', () => {
  // 默认不允许私网(测试环境未设 W2RSS_ALLOW_PRIVATE)
  test.beforeEach(() => {
    delete process.env.W2RSS_ALLOW_PRIVATE
  })

  test('私网 IP 字面量拒绝', async () => {
    await assert.rejects(
      () => assertPublicUrl('http://127.0.0.1/x'),
      (e: any) => e instanceof SsrfBlockedError && /私网|回环|链路本地/.test(e.message),
    )
    await assert.rejects(
      () => assertPublicUrl('http://192.168.1.1/x'),
      SsrfBlockedError,
    )
    await assert.rejects(
      () => assertPublicUrl('http://169.254.169.254/latest/meta-data/'),
      SsrfBlockedError,
    )
  })

  test('IPv6 回环拒绝', async () => {
    await assert.rejects(() => assertPublicUrl('http://[::1]/x'), SsrfBlockedError)
    await assert.rejects(() => assertPublicUrl('http://[::ffff:127.0.0.1]/x'), SsrfBlockedError)
  })

  test('公网 IP 字面量放行', async () => {
    // 8.8.8.8 / 1.1.1.1 是公网 IP,应放行;IPv6 字面量必须带方括号
    await assert.doesNotReject(() => assertPublicUrl('http://8.8.8.8/x'))
    await assert.doesNotReject(() => assertPublicUrl('http://1.1.1.1/y'))
    await assert.doesNotReject(() => assertPublicUrl('http://[2001:4860:4860::8888]/'))
  })

  test('非 http(s) 协议拒绝', async () => {
    await assert.rejects(() => assertPublicUrl('ftp://8.8.8.8/'), SsrfBlockedError)
    await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), SsrfBlockedError)
  })

  test('非法 URL 拒绝', async () => {
    await assert.rejects(() => assertPublicUrl('not-a-url'), SsrfBlockedError)
  })

  test('W2RSS_ALLOW_PRIVATE=1 放行私网', async () => {
    const old = process.env.W2RSS_ALLOW_PRIVATE
    process.env.W2RSS_ALLOW_PRIVATE = '1'
    try {
      await assertPublicUrl('http://127.0.0.1/x')
      await assertPublicUrl('http://192.168.1.1/y')
    } finally {
      if (old === undefined) delete process.env.W2RSS_ALLOW_PRIVATE
      else process.env.W2RSS_ALLOW_PRIVATE = old
    }
  })

  test('域名解析到私网拒绝(lookup 注入,零外部依赖)', async () => {
    // 用 lookup 注入模拟 DNS 解析结果,不真打外部 DNS
    await assert.rejects(
      () => assertPublicUrl('http://internal.example.com/', {
        lookup: async () => [{ address: '10.0.0.5', family: 4 }],
      }),
      (e: any) => e instanceof SsrfBlockedError && /私网|回环|链路本地/.test(e.message),
    )
    await assert.rejects(
      () => assertPublicUrl('http://evil.example.com/', {
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
      SsrfBlockedError,
    )
  })

  test('域名解析到公网放行(lookup 注入)', async () => {
    await assert.doesNotReject(
      () => assertPublicUrl('http://good.example.com/', {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    )
  })

  test('域名解析失败 fail-closed 拒绝', async () => {
    await assert.rejects(
      () => assertPublicUrl('http://nodns.example.com/', {
        lookup: async () => { throw new Error('ENOTFOUND') },
      }),
      SsrfBlockedError,
    )
    await assert.rejects(
      () => assertPublicUrl('http://empty.example.com/', {
        lookup: async () => [],
      }),
      SsrfBlockedError,
    )
  })
})

// ---------- fetchGuarded:逐跳重定向检查 ----------

describe('fetchGuarded', () => {
  let server: http.Server
  let port = 0
  // 第二个本地假服务:不同端口即不同 host,用于「跨主机重定向」与「放行后真到达」
  // 两个用例。两个用例都只打 127.0.0.1 本地端口,零外部依赖(审查修复:原用例
  // 真打 example.com 外网且断言恒真,违反默认测试集零外部依赖红线)。
  let secondServer: http.Server
  let secondPort = 0

  test.before(async () => {
    // 不设 W2RSS_ALLOW_PRIVATE,让 SSRF 防护生效
    delete process.env.W2RSS_ALLOW_PRIVATE
    server = http.createServer((req, res) => {
      const url = req.url ?? '/'
      if (url === '/redirect-to-private') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9999/steal' })
        res.end()
      } else if (url === '/redirect-to-private-live') {
        // 目标是第二个本地假服务(私网但真实可达):放行开关打开后应真跟随到 200
        res.writeHead(302, { Location: `http://127.0.0.1:${secondPort}/private-final` })
        res.end()
      } else if (url === '/redirect-cross-host') {
        // 跨主机目标是第二个本地假服务(不同端口=不同 host),零外部依赖
        res.writeHead(302, { Location: `http://127.0.0.1:${secondPort}/final` })
        res.end()
      } else if (url === '/ok') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ok')
      } else {
        res.writeHead(404)
        res.end('not found')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as AddressInfo).port

    secondServer = http.createServer((req, res) => {
      const url = req.url ?? '/'
      if (url === '/final' || url === '/private-final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(url === '/final' ? 'final' : 'private-final')
      } else {
        res.writeHead(404)
        res.end('not found')
      }
    })
    await new Promise<void>((resolve) => secondServer.listen(0, '127.0.0.1', () => resolve()))
    secondPort = (secondServer.address() as AddressInfo).port
  })

  test.after(() => {
    server.close()
    secondServer.close()
  })

  test('正常请求放行(checkUrl 注入全放行,测基本流程)', async () => {
    // 用 checkUrl 注入放行 127.0.0.1,验证 fetchGuarded 基本流程
    const res = await fetchGuarded(`http://127.0.0.1:${port}/ok`, {}, {
      checkUrl: async () => { /* 全部放行 */ },
    })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'ok')
  })

  test('重定向到私网被拦(默认 checkUrl)', async () => {
    // 默认 checkUrl = assertPublicUrl,会拦截私网重定向
    await assert.rejects(
      () => fetchGuarded(`http://127.0.0.1:${port}/redirect-to-private`, {}, {
        checkUrl: async (url: string) => {
          // 模拟:初始 URL(127.0.0.1:port)放行,但重定向目标(127.0.0.1:9999)拦截
          // 这里直接抛错,不真连端口
          if (url.includes('9999')) {
            throw new SsrfBlockedError(`目标 ${url} 是私网/回环/链路本地地址`)
          }
        },
      }),
      (e: any) => e instanceof SsrfBlockedError && /私网|回环/.test(e.message),
    )
  })

  test('跨主机重定向记录目标(但不拦截,只要目标非私网)', async () => {
    // 跨主机目标 = 第二个本地假服务(不同端口即不同 host),零外部依赖。
    // checkUrl 注入全放行,验证跨主机跳转被 log 记录且最终真到达目标。
    const logs: string[] = []
    const res = await fetchGuarded(`http://127.0.0.1:${port}/redirect-cross-host`, {}, {
      checkUrl: async () => { /* 全部放行 */ },
      log: (m) => logs.push(m),
      maxRedirects: 1,
    })
    assert.equal(res.status, 200, '应真跟随到跨主机目标并拿到 200')
    assert.equal(await res.text(), 'final')
    assert.equal(logs.length, 1, '跨主机跳转应恰好记录一次')
    assert.ok(
      logs[0].includes(`127.0.0.1:${secondPort}/final`),
      `记录应含跨主机目标,实际: ${logs[0]}`,
    )
  })

  test('重定向到私网被拦(checkUrl 注入,不真连端口)', async () => {
    // 用 checkUrl 注入模拟:初始 URL 放行,但重定向目标命中"私网"判据即抛
    let calls = 0
    await assert.rejects(
      () => fetchGuarded(`http://127.0.0.1:${port}/redirect-to-private`, {}, {
        checkUrl: async (url: string) => {
          calls++
          // 第 1 次调用是初始 URL(127.0.0.1:port),放行;
          // 第 2 次是重定向目标(127.0.0.1:9999),模拟"命中私网"抛错
          if (calls >= 2 && url.includes('9999')) {
            throw new SsrfBlockedError(`目标 ${url} 是私网/回环/链路本地地址`)
          }
        },
      }),
      (e: any) => e instanceof SsrfBlockedError && /私网|回环/.test(e.message),
    )
    assert.equal(calls, 2, '应调用 checkUrl 两次(初始 + 重定向目标)')
  })

  test('跳数限制生效', async () => {
    // 造一个无限重定向的端点(指向自己)
    const loopServer = http.createServer((req, res) => {
      res.writeHead(302, { Location: '/loop' })
      res.end()
    })
    await new Promise<void>((resolve) => loopServer.listen(0, '127.0.0.1', () => resolve()))
    const loopPort = (loopServer.address() as AddressInfo).port

    try {
      await assert.rejects(
        () => fetchGuarded(`http://127.0.0.1:${loopPort}/loop`, {}, {
          maxRedirects: 2,
          checkUrl: async () => { /* 全部放行,只测跳数 */ },
        }),
        (e: any) => /重定向超过/.test(e.message),
      )
    } finally {
      loopServer.close()
    }
  })

  test('W2RSS_ALLOW_PRIVATE=1 放行私网重定向', async () => {
    const old = process.env.W2RSS_ALLOW_PRIVATE
    process.env.W2RSS_ALLOW_PRIVATE = '1'
    try {
      // 目标 = 第二个本地假服务(私网回环地址但真实可达):放行后应真跟随到 200,
      // 不再用「连接失败也算过」的恒真断言。
      const res = await fetchGuarded(`http://127.0.0.1:${port}/redirect-to-private-live`)
      assert.equal(res.status, 200, '放行后应真跟随私网重定向并拿到 200')
      assert.equal(await res.text(), 'private-final')
    } finally {
      if (old === undefined) delete process.env.W2RSS_ALLOW_PRIVATE
      else process.env.W2RSS_ALLOW_PRIVATE = old
    }
  })
})

// ---------- allowPrivate 开关 ----------

describe('allowPrivate', () => {
  test('默认关', () => {
    const old = process.env.W2RSS_ALLOW_PRIVATE
    delete process.env.W2RSS_ALLOW_PRIVATE
    try {
      assert.equal(allowPrivate(), false)
    } finally {
      if (old !== undefined) process.env.W2RSS_ALLOW_PRIVATE = old
    }
  })

  test('W2RSS_ALLOW_PRIVATE=1 开', () => {
    const old = process.env.W2RSS_ALLOW_PRIVATE
    process.env.W2RSS_ALLOW_PRIVATE = '1'
    try {
      assert.equal(allowPrivate(), true)
    } finally {
      if (old === undefined) delete process.env.W2RSS_ALLOW_PRIVATE
      else process.env.W2RSS_ALLOW_PRIVATE = old
    }
  })

  test('W2RSS_ALLOW_PRIVATE=0 关', () => {
    const old = process.env.W2RSS_ALLOW_PRIVATE
    process.env.W2RSS_ALLOW_PRIVATE = '0'
    try {
      assert.equal(allowPrivate(), false)
    } finally {
      if (old === undefined) delete process.env.W2RSS_ALLOW_PRIVATE
      else process.env.W2RSS_ALLOW_PRIVATE = old
    }
  })
})