# Inkmd 项目规范

Inkmd 是 Windows 上的本地 Markdown 编辑器，使用 Electron、TypeScript 和 Milkdown。

## 目录职责

- `src/main/` 管理应用窗口、菜单、文件读写、导出和更新。
- `src/preload/` 定义页面可调用的 API，并通过 IPC 转发给主进程。
- `src/renderer/` 管理编辑器界面、标签页及编辑状态。
- `build/` 存放 Windows 打包素材。
- `tests/` 存放 Windows 桌面回归测试，运行 `npm test`。

## 开发和验证

- 开工前读 `ROADMAP.md`，检查 `git status --short`，保留已有未提交改动。
- 改代码后运行 `npm exec -- tsc --noEmit` 和 `npm run build`。改动文件读写、快捷键、导出或更新时，用 Windows 桌面应用验证实际操作。
- 保存和恢复相关改动使用临时测试文档，覆盖切换标签、外部修改、写入失败和异常退出。
- 开发、修复或文档补齐后更新 `ROADMAP.md`。`README.md` 记录功能和使用方式。
