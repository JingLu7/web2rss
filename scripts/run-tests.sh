#!/usr/bin/env bash
# 统一测试入口(issue #2):默认测试集 = 纯本地/本地假服务,零外部站点依赖。
# 每个测试文件头部 isolateTest() 建随机临时目录,DB/站点/日志/核验目录全部
# 指进去,退出时只删自建目录——不访问真实站点、不读写真实库与真实 sites/。
#
# 默认测试集自动发现:scripts/test-*.ts 全部入集,无需维护手写清单。
# 新增测试只要落进 scripts/ 就自动进 CI——不再改共享清单行,消除并发 PR 的
# 追加型冲突(web2rss 曾因此 5 个 PR 互撞)。
#
# 显式排除(不进默认集,原因见 AGENTS.md 审查要点 2 与 check.yml 注释):
#   - test-backfill-prod-dryrun.ts:只读真实生产库做对照断言,显式集成测试
#   - test-12-b1.ts:依赖仓库外的 pipeline/watchdog.mjs,干净检出下不存在
#   - test-05g1.ts:真跑 worker 子进程 + 日志级别断言,时序敏感不稳定
#   - test-concurrency.ts:并发时序竞态偶发 database is locked(隔离已修,
#     竞态另立任务),CI 资源受限更易撞锁
#   - test-data-recovery.ts:不走 isolateTest(),启动即 unlink 外部
#     W2RSS_DB_FILE(指向真实库时会误删),export 用例还写删仓库根
#     sites-config.json;违反测试隔离红线,修隔离后另行入集(issue #29 审查)
#   - test-harness.ts:测试隔离工具库(isolateTest 入口),不是测试,被各测试 import
set -e
cd "$(dirname "$0")/.."

# 排除清单(不进默认集的测试,原因见上)
EXCLUDE="test-backfill-prod-dryrun test-12-b1 test-05g1 test-concurrency test-data-recovery test-harness"

# 自动发现:scripts/test-*.ts,按文件名排序保证可重现
TESTS="$(ls scripts/test-*.ts | xargs -n1 basename | sed 's/\.ts$//' | sort)"

# 从发现集中剔除排除项
for ex in $EXCLUDE; do
  TESTS="$(echo "$TESTS" | grep -vx "$ex" || true)"
done

FAIL=0
for t in $TESTS; do
  echo "=== $t ==="
  if ! npx tsx --test "scripts/$t.ts"; then
    FAIL=1
    echo "!!! FAIL: $t"
  fi
done

if [ "$FAIL" -ne 0 ]; then
  echo "有测试失败"
  exit 1
fi
echo "全部测试通过"
