# 运行产物迁移操作书(issue #9)

> 对应工具:`scripts/artifact-migration.ts`(测试:`scripts/test-artifact-migration.ts`)。
> 本文是**操作书**:讲清楚每个子命令干什么、红线在哪、执行顺序、回滚怎么走。
> 设计背景与取舍见 issue #9 与仓库治理方向卡(卡片 431)。

## 一、要解决的问题

仓库追踪了 759 个文件,其中约 417 个是**运行产物**(rss.xml / healthcheck.json /
validate.json / verify JSON / reports / validation-report.txt),约 5.96 MiB。
每次重新抓取、校验都会改写它们,给源码评审带来大量无关差异;测试样例与正式
信源混在 `sites/` 下,正式统计与测试互相纠缠。

issue #9 建议三:「提供迁移预演、备份、校验和回滚步骤。验证读取切换及备份可用后,
再停止追踪运行产物并更新忽略规则。」本工具就是这套**安全网**。

## 二、红线与门控(务必先读)

| 子命令 | 是否动仓库内容 | 是否红线 | 门控 |
|---|---|---|---|
| `manifest` | 否(只读盘点) | 否 | 无 |
| `backup` | 否(只写 `runtime/` 备份区) | 否 | 无 |
| `dry-run` | 否(只列计划) | 否 | 无 |
| `verify` | 否(只读校验) | 否 | 无 |
| `rollback` | 恢复文件 + 还原追踪 | 否(是恢复动作) | 需已有备份 |
| `apply` | **改 git 追踪状态 + 改 `.gitignore`** | **是** | 须 `--i-understand-this-is-a-cutover`,且须仓库治理方向卡(431)人工答复后 |

- `apply` **不移动、不删除任何工作区文件**,只做两件事:`git rm --cached` 摘除产物的
  追踪、给 `.gitignore` 补忽略规则。文件原样留在磁盘。
- 真正的**物理搬迁**(把产物移进 `runtime/` + 切换 server/gen-rss/verify 的读取路径)
  是 `apply` 之后的后续步骤,涉及目录配置与读取路径,属卡片 431 决策范围,**本工具不含**。
- 停止追踪的代价(须知晓):**新克隆将不再含 rss.xml**,`gen-rss` 的旧全文合并
  (`loadPrevContent`)在纯新克隆上无输入;生产机上文件仍在磁盘,本地刷新不受影响。
  该取舍正是卡片 431 要人工拍板的内容之一。

## 三、标准执行顺序

```bash
# 0.(可选)类型检查与测试,确认工具本身健康
pnpm exec tsc --noEmit
npx tsx --test scripts/test-artifact-migration.ts

# 1. 建清单(只读):记录站点数、文件哈希、全文条数
npx tsx scripts/artifact-migration.ts manifest --out /tmp/manifest.json

# 2. 备份(只写 runtime/ 备份区):逐文件哈希校验后才落盘
npx tsx scripts/artifact-migration.ts backup            # 默认落 runtime/artifact-backup/<ts>/
npx tsx scripts/artifact-migration.ts verify --backup runtime/artifact-backup/<ts>   # 校验备份可用

# 3. 预演(只读):列出 apply 将摘除的追踪与将补的忽略规则,不落盘
npx tsx scripts/artifact-migration.ts dry-run

# 4. —— 到此为止都不动仓库内容。下面是红线步骤,须卡片 431 答复后 ——
# 5. 停止追踪 + 补忽略规则(不改文件)
npx tsx scripts/artifact-migration.ts apply --i-understand-this-is-a-cutover
#    需要保留个别产物的追踪(如回归样本)用 --keep 豁免:
#    npx tsx scripts/artifact-migration.ts apply --keep sites/<id>/rss.xml --i-understand-this-is-a-cutover

# 6. 校验:产物未丢失、备份完整、追踪状态符合预期
npx tsx scripts/artifact-migration.ts verify --manifest /tmp/manifest.json --backup runtime/artifact-backup/<ts>

# 7.(如需回退)回滚:从备份恢复文件并还原 git 追踪
npx tsx scripts/artifact-migration.ts rollback --backup runtime/artifact-backup/<ts>
```

## 四、幂等与原子性

- `manifest` / `backup` / `dry-run` / `verify` 均只读或只写备份区,可反复跑。
- `backup` 逐文件「先复制 → 校验哈希 → 再 rename 落盘」,哈希不符即中止,不留半份。
- `apply` 幂等:第二次跑追踪集合与 `.gitignore` 不变(已摘除的跳过、已有规则不重复追加)。
- `rollback` 幂等:恢复前校验备份哈希,恢复后再校验;只还原「备份时曾被追踪」的文件。
- 所有写文件都走「临时文件 + rename」,避免读到半份。

## 五、全文计数口径

`manifest` 对每份 `rss.xml` 记录 `items`(`<item>` 数)与 `fulltext`
(`<content:encoded>` 开标签数)。`fulltext` 与 `src/db.ts` 的 `countFulltextItems`
**同口径**,便于迁移前后核对「正文没丢」。实测基线(2026-12-19):417 个产物、
全文条目合计 843、约 5.96 MiB。

## 六、测试

`scripts/test-artifact-migration.ts` 在 `mkdtemp` 出来的**临时 git 仓库**里跑完整
生命周期(建清单 → 备份 → 预演 → apply → verify → rollback),含 CDATA `]]>` 边界、
中文文件名(`verify/核验-*.json`,验证 `core.quotepath=false` 不被转义坑)、`--keep`
豁免、幂等、备份损坏中止。**零外部依赖,不触碰真实 `sites/` 与真实库。**

```bash
npx tsx --test scripts/test-artifact-migration.ts
```