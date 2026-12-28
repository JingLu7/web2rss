#!/usr/bin/env bash
# 统一测试入口(issue #2):默认测试集 = 纯本地/本地假服务,零外部站点依赖。
# 每个测试文件头部 isolateTest() 建随机临时目录,DB/站点/日志/核验目录全部
# 指进去,退出时只删自建目录——不访问真实站点、不读写真实库与真实 sites/。
# 与 .github/workflows/check.yml 的 TESTS 列表保持同源(改一处要同步另一处)。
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
#   - test-refresh.ts 已进默认集(issue #2 重写为本地假服务全链路)
set -e
cd "$(dirname "$0")/.."

TESTS="test-05g3 test-07-lib test-07-m6 test-07-m7 test-11-reconcile test-11-worker test-12-b2 test-api test-artifact-migration test-backfill-fulltext test-cli test-config-notify test-deploy-readiness test-feed-health test-feed-writes test-gate-03 test-gen-rss-cdata test-model-config test-proc-buf test-refresh test-requeue-03 test-requeue test-scheduler test-ssrf test-ssrf-api test-tasks test-worker test-write-meta-categories test-07-hang-server test-search-like test-sweep-stale"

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
