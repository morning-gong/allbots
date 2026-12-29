# Windows 本地测试权限说明

Node 24 与 Git 已安装后，在仓库根目录运行：

```powershell
node scripts/windows-capabilities.ts
node --disable-warning=ExperimentalWarning --test tests/acp.test.ts tests/delivery-scope.test.ts
```

第一条命令只在当前用户的临时目录创建并读取文件链接、目录链接及 Windows 目录联接（junction），随后删除该专用临时目录。它不修改系统设置、账户权限或计划任务，也不代表测试通过。第二条命令运行实际回归，不调用真实 Agent。

若探针显示 `EPERM` 或 `EACCES`，当前进程可能缺少创建原生符号链接的权限。此时 ACP 原有符号链接回归会明确失败，而不是偷偷跳过。应在具备相应权限的隔离测试环境中再次执行这些测试；无需为了日常使用 allbots 给当前账户或 Agent 扩大权限。目录联接可以在普通 Windows 账户中另行验证跨目录逃逸的拒绝逻辑，但它不能替代原生符号链接（尤其是失效的文件链接、链接链和循环）的全部覆盖。

`delivery-scope` 验证的是提交中真实 Git 树条目的 `120000` 文件模式，而不是工作目录的文件链接，因此直接用 Git index 和 blob 生成该模式，不需要操作系统允许创建符号链接。测试仍核对真实 Git 对象并要求触发发布审查。

如需完整 Windows 回归，可运行 `npm ci` 后执行 `npm run test:windows`。探针结果不会改变回归的退出状态。安装/卸载冒烟、Task Scheduler 权限及真实厂商 CLI 可用性是另外的验证范围，不由链接探针判断。
