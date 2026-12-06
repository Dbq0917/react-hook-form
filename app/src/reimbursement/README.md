# 费用报销单：草稿恢复 / 离线续审 / 24h TTL / 配额降级（`/reimbursement`）

针对报销场景的五个故障点，在 React Hook Form 之上补齐了一层**可测试的持久化与重试
编排**。RHF 自带的必填、格式、嵌套明细校验与错误提示全部原样保留，本模块只负责
“草稿不丢、失败续审、过期自清、配额不卡”。

## 需求 → 实现对照

| 场景 | 行为约定 | 实现 |
| --- | --- | --- |
| 填一半关掉浏览器 | 重开浏览器接着上次的填 | 输入防抖 400ms 写入草稿；`pagehide` / `beforeunload` / 切后台再同步落一次；挂载时 `DraftStore.load()` 后 `form.reset()` 恢复，并显示“已恢复草稿（保存时间）” |
| 外勤断网，点送审只弹一次错，回到有信号没动静 | 信号回来后自动再试，但有上限 | `RetryCoordinator` 状态机：失败按指数退避自动重试；离线时挂心跳且**不消耗尝试次数**；监听 `window` 的 `online` / `visibilitychange`，恢复立即补试；单次显式送审最多 5 次尝试，用尽进入 `paused` 并停止一切自动重试，只接受用户点“重新送审”（预算重置） |
| 送审通过才删草稿 | 成功前草稿与表单值都保留 | `runSubmission` 先落草稿再请求；只有 coordinator 走到 `succeeded` 才 `DraftStore.discard()` + `form.reset(空)`；失败分支绝不 `reset` |
| 上个月作废草稿冒出来盖住新填 | 草稿条目存活期只有一天，过期自己消失、旧的回不来 | 每条草稿带 `savedAt / expiresAt = savedAt + 24h`（滑动续期）；`load()` 先分类清扫过期 / 损坏条目并写回，恢复时只取活跃指针指向或最新的未过期条目；写入新草稿时也会剔除过期条目 |
| 浏览器配额用完整张表卡住 | 不耽误继续填和送审；失败不退回空白；校验提示不坏 | `ResilientStorage` 写主存储失败（`QuotaExceededError` / `SecurityError` 等）即降级到内存兜底，任何存储方法都不抛异常，UI 显示配额警告；送审链路不依赖存储写成功；RHF 校验规则与 `errors.*.message` 原样驱动内联提示 |

## 文件结构

- `types.ts`：表单值类型、报销字段 / 部门选项、空表单工厂、空白判断与归一化、
  TTL / 重试常量。
- `errors.ts`：`ReimbursementSubmitError`（network / timeout / server /
  rate-limit / business）、`isRetryableError` 分类与中文错误文案。
- `storage.ts`：`KeyValueStorage`、`MemoryStorage`、配额错误识别、
  `ResilientStorage`（主存储 + 内存兜底、模式回调、配额故障开关）。
- `draftStore.ts`：草稿信封（版本号 + 条目数组 + 活跃指针）、24h TTL、
  过期 / 损坏清扫、恢复选择、`discard()`（仅成功后调用）。
- `retryCoordinator.ts`：框架无关的重试状态机（退避、online 唤醒、上限、
  手动重置、销毁清理），依赖注入时钟 / 网络事件源 / 定时器。
- `network.ts`：浏览器网络控制器（可模拟断网 / 恢复并派发事件）与测试用
  `FakeNetworkController`。
- `reimbursementApi.ts`：内存模拟送审后端，记录请求、可注入断网 / 延时 /
  指定失败；调试句柄 `window.__REIMBURSEMENT__.api`。
- `useReimbursementForm.ts`：把 `useForm`、`useWatch` 自动保存、挂载恢复、
  页面隐藏 flush、重试状态订阅、成功删草稿串起来的 React hook；所有基础设施
  均可通过 `deps` 注入，便于测试。
- `ReimbursementForm.tsx` + `reimbursement.css`：报销单页面（含费用明细
  field array、内联校验、状态横幅、调试工具面板）。
- `*.test.ts(x)`：Vitest 用例（34 个）。
- `../e2e/reimbursement.spec.ts`：Playwright 真实浏览器端到端规格（6 个场景）。

路由：`app/src/app.tsx` 中 `/reimbursement`；欢迎页首项 “Reimbursement 报销单”。

## 运行测试

```bash
# 单元 / 组件测试（仓库根目录，使用根 vitest.config.ts，RHF 别名到 src 源码）
pnpm test:reimbursement
# 等价于：pnpm exec vitest run --config ./vitest.config.ts

# 仅类型检查报销模块（含测试）
pnpm exec tsc -p tsconfig.reimbursement.json

# 真实浏览器 e2e（会按 playwright.config.ts 执行 pnpm start 启动 app:3000）
pnpm exec playwright test e2e/reimbursement.spec.ts
```

## 手动浏览

```bash
pnpm build:esm          # 根目录先构建 RHF dist（app 通过 file:.. 消费）
cd app && pnpm install && pnpm run dev
# 打开 http://localhost:3000/reimbursement
```

页面底部“自动化测试 / 场景模拟工具”可一键：模拟网络中断 / 恢复、模拟配额已满、
重置演示数据；控制台 `window.__REIMBURSEMENT__` 暴露 `api / storage /
draftStore / coordinator / network` 供断言。

## 测试覆盖的关键断言

- 存储：配额异常降级内存且不抛错、新旧值优先内存、恢复持久化后清空覆盖、
  主存储全坏也可用、配额故障开关。
- 草稿：重开恢复、恰好 24h 过期清扫、滑动 TTL、30 天前旧草稿不会覆盖新草稿、
  半写 JSON / 损坏条目安全丢弃与计数、`discard` 只在显式调用后删除、保存新草稿
  不复活过期条目。
- 重试：首次成功、指数退避后成功、达到上限 `paused` 且不再请求、离线 `online`
  事件立即续试、离线心跳不消耗次数、业务 4xx 立即 `failed`、手动重试重置预算、
  online 打断退避计时、destroy 清理监听。
- 组件（RTL + jsdom + 真实 RHF）：挂载恢复中文数据、空表单十条必填错误且不发请求、
  补填后错误实时清除、防抖自动保存、成功后删草稿并重置、失败后值与草稿原样保留且
  手动重试成功、离线事件自动续审成功、配额耗尽下仍可填写送审、过期草稿显示清理提示、
  明细行增删。
- e2e（Chromium）：上述主线在真实浏览器与真实 localStorage / 事件下全部通过。

## 生产接入

把 `reimbursementApi.submit` 换成真实接口（建议带幂等键 / 服务端去重），
`ResilientStorage` 可替换为 IndexedDB / 服务端草稿同步；重试策略参数
（`maxAttempts / baseDelayMs / maxDelayMs / offlinePollMs`）可按业务调整。
注意：自动重试只负责“瞬时 / 网络故障”，业务校验拒绝（4xx 且 `retryable:false`）
会立即停下并把表单交回用户修改。
