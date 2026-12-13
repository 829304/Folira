# Folira 开发约定

开始工作时先查看 `git status --short --branch` 和近期提交。按任务阅读 [路线图](docs/ROADMAP.md)、[待验证事项](docs/KNOWN_ISSUES.md) 以及相关模块说明。已有的未提交修改需要保留。进入编辑引擎前阅读 [Muya 开发规范](packages/muya/AGENTS.md)。

## 分工和边界

- 主负责人确定用户场景、验收条件和跨模块接口，集成后复核完整差异。
- 前端负责 Vue、Pinia、编辑器适配、设置和国际化。优先在桌面端完成适配，保持 Muya 便于同步上游。
- Rust 负责 Tauri 命令、文件写入、原生选择器、授权及进程生命周期。跨端数据同步更新 `packages/desktop/src/shared/types` 和 `tauri-bridge`。
- QA 独立检查异常路径和回归。并行开发前分清文件归属，交接时列出实际改动、测试结果以及无法验证的场景。

## 评审重点

1. 保存、另存为、移动和重命名要区分开。只有写盘成功才能确认对应快照已保存。检查写入期间又有编辑、取消对话框、撤销和关闭标签。
2. 异步结果必须属于原来的文档、目标和配置。检查切换标签、源码模式、替换图片和请求乱序。
3. 持久化配置不能单独授予文件访问或程序执行权限。预览、上传和恢复都要核对原生授权。
4. 对确认的缺陷补充可复现的回归测试。汇总剩余问题时写明触发条件、影响和验证依据。

## 验证

在仓库根目录按改动范围运行以下命令。桌面包与 Muya 的测试和类型检查相互独立。

```sh
pnpm --filter folira test:unit
pnpm --filter folira typecheck
pnpm lint
pnpm --filter folira themes:check
pnpm --filter folira tauri:build-renderer
pnpm -C packages/muya test
pnpm -C packages/muya lint:types
cargo fmt --manifest-path packages/desktop/src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path packages/desktop/src-tauri/Cargo.toml
git diff --check
```

单测、生产构建、真实外部服务、安装包和各平台实机验收分别报告。仅在用户明确授权后进行真实图床上传、推送和发布。
