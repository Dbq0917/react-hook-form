# 结算页重复提交防护（/checkout）

针对“同一笔订单被重复下单 / 重复扣款”的问题，在 React Hook Form 的提交流程之外
新增了一层**业务幂等守卫**，原有必填校验与字段错误提示保持不变。

## 文件

- `fingerprint.ts`：把“同一个人（姓名 + 手机号）+ 金额（归一到分）+ 收货地址”
  规范化为稳定指纹 `ck_<hash>`。空白、手机号分隔符、`299` 与 `299.00` 视为同一笔；
  修改金额或地址必然得到不同指纹，即新订单。
- `submitGuard.ts`：框架无关的提交守卫（状态机 + 持久化 + 跨标签页协调）。
  - 同一页面内重复触发（手点两下、重复 submit 事件）共用同一个 in-flight Promise，
    producer 只执行一次。
  - 记录写入 `localStorage`（键前缀 `feedback.checkout.submissions.v1:`），刷新页面、
    关闭重开、换标签页都能读到 `succeeded` 记录，直接回放原订单，不再请求后端。
  - 同源多标签页通过 **Web Locks** 按指纹串行化；不支持 Web Locks 的环境用
    `storage` 事件 + 轮询等待结算。
  - producer 明确失败时记录 `failed`；下一次提交使用**新的 requestId 真实再走一遍**。
  - 崩溃 / 关页留下的 `pending` 记录被接管时复用原 requestId，便于后端幂等键安全重放。
- `orderApi.ts`：内存模拟订单后端，记录每次请求与订单，支持 `setFailNext(n)`
  注入“服务端明确失败”、`setDelay(ms)` 模拟慢响应；调试入口为
  `window.__CHECKOUT_ORDER_API__`。
- `CheckoutPage.tsx`：结算页，使用 `useForm` 的 `required / pattern / minLength /
  min / validate` 规则与 `errors.*.message` 内联错误；提交按钮在 `isSubmitting`
  期间禁用并带 `aria-busy`；成功 / 重复拦截 / 服务端失败均有 `data-testid` 状态区。
- `checkout.css`：页面样式。
- `submitGuard.test.ts`：守卫与指纹的 13 个单元测试。

## 覆盖的场景（e2e：`e2e/checkout.spec.ts`）

1. 空表单提交仍展示原有必填 / 格式错误，且不发请求。
2. 同一动作同步触发两次 → 只产生 1 次请求、1 笔订单。
3. 成功后同页再次提交相同内容 → 显示“重复提交已拦截”，请求数不增加。
4. 两个标签页几乎同时提交相同内容 → 仅一个标签页发请求，另一个回放同一订单号，
   localStorage 中只有一条指纹记录。
5. 成功后刷新页面、重新填写相同内容提交 → 识别为重复，新页面请求数为 0，订单号一致。
6. 修改收货地址或金额 → 指纹变化，各自创建新订单（共 3 笔）。
7. 首次提交被服务端明确拒绝 → 展示错误；再次提交真实发起第二次请求并成功；
   之后相同内容再提交仍被去重。
8. 两个标签页提交不同金额 / 地址 → 各自成功、订单号不同，互不影响。

## 运行

```bash
# 应用 e2e（会自动通过 playwright.config.ts 的 webServer 启动 app）
pnpm exec playwright test e2e/checkout.spec.ts

# 守卫单元测试（使用根目录 Jest + SWC）
pnpm exec jest --config app/jest.config.cjs

# 手动浏览
pnpm build:esm
cd app && pnpm install && pnpm run dev
# 打开 http://localhost:3000/checkout
```

页面底部“自动化测试 / 调试工具”可模拟下一次请求失败、清除去重记录，并实时显示
当前表单指纹与本页请求数。

## 生产接入说明

将 `orderApi.createOrder` 替换为真实下单接口时，建议同时把守卫生成的
`requestId` 作为 `Idempotency-Key` 请求头发给服务端，并由服务端对
“用户 + 金额 + 收货信息”做唯一约束；前端守卫负责消除重复点击 / 多标签页 /
刷新重提，服务端幂等键作为最后一道防线。只有服务端明确返回失败（非成功响应）
时才允许同一指纹重新发起；成功记录会长期保留并回放。
