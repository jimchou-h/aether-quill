## 1. 浏览器可直连 rag-orchestrator 上下文接口

任务 1.1 对应本 change 的 `rag-orchestrator-cors` 规格，为可独立验收的端到端竖切。

- [x] 1.1 验证先行：先用 `node:test` 写红灯锁定「OPTIONS 预检返回 204 且带 `Access-Control-Allow-Origin` / `Access-Control-Allow-Methods` / 回显的请求头」「普通请求补写 `Access-Control-Allow-Origin`」「无 `Origin` 请求原样透传」；再在 Express 入口挂载中间件使测试转绿。验收运行 `pnpm --filter @aether-quill/rag-orchestrator lint typecheck test`，并用 `curl` 模拟 `Origin: http://localhost:5900` 的预检与实际 GET 确认响应头存在。
