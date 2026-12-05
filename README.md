# Inkmd

一个类 Typora 的 Windows Markdown 编辑器，基于 Electron + Milkdown（所见即所得）。

## 功能

- 所见即所得编辑（Milkdown Crepe）：表格、代码高亮、数学公式、任务列表、图片
- 多标签页：同时打开多个文件，Ctrl+Tab 切换，Ctrl+W 关闭
- 查找和替换支持跨加粗等行内格式匹配。Ctrl+F 查找，Ctrl+H 替换，Enter 或 Shift+Enter 逐个跳转。全部替换按从前到后的不重叠命中处理
- 已命名的文档在停止编辑约 1.2 秒后自动保存，源码模式下粘贴图片和按 Tab 缩进也会触发保存。切换标签不会打断保存，可在「文件 → 自动保存」关闭
- 停止输入约 2 秒后记录未保存内容。异常退出后，若仍有恢复快照，重开时会询问是否恢复。恢复的编辑稿需要手动保存
- 侧边栏「文件」默认显示目录树。点放大镜可按文件名实时筛选。选「正文」或按 Ctrl+Shift+F，输入关键词并按回车，即可搜索当前文件夹及子文件夹里已保存的 Markdown。所见即所得模式下点击结果会滚动并高亮对应文字。链接地址和 Markdown 格式标记等正文里不可见的结果会在源码中选中
- 侧边栏「大纲」默认显示标题列表，点击标题可跳转。点放大镜可实时筛选，点关闭按钮或按 Esc 恢复列表
- 主题：可在「主题」菜单切换 Github、Newsprint、Night、Pixyll、Whitey，首次使用默认 Github
- 粘贴或拖入图片自动保存到文档同级 assets/ 并插入相对路径
- 相对路径图片正常显示（自定义 localfile:// 协议）
- 导出 HTML / PDF 时渲染行内和块公式。单个 HTML 包含本地图片和公式字体，可离线打开。网络图片仍使用原链接
- `Ctrl+/` 切换源码模式
- 双击 .md 用 Inkmd 打开，也支持拖拽打开。文件被外部修改时，未编辑的标签会重载。有本地编辑稿时会暂停自动保存，手动保存可将编辑稿另存为新文件
- 软件内更新：启动时检查新版本，点「立即更新」在软件内下载（状态栏和任务栏显示进度），下完点「重启安装」；不会后台偷偷下载

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 新建 / 打开 / 打开文件夹 | Ctrl+N / Ctrl+O / Ctrl+Shift+O |
| 保存 / 另存为 | Ctrl+S / Ctrl+Shift+S |
| 查找 / 替换 / 查找下一个 | Ctrl+F / Ctrl+H / F3 |
| 目录全文搜索 | Ctrl+Shift+F |
| 关闭 / 切换文件 | Ctrl+W / Ctrl+Tab |
| 导出 PDF | Ctrl+P |
| 一~六级标题 / 段落 | Ctrl+1~6 / Ctrl+0 |
| 提升 / 降低标题级别 | Ctrl+= / Ctrl+- |
| 表格 / 代码块 / 公式块 | Ctrl+T / Ctrl+Shift+K / Ctrl+Shift+M |
| 引用 / 有序 / 无序 / 任务列表 | Ctrl+Shift+Q / Ctrl+Shift+[ / Ctrl+Shift+] / Ctrl+Shift+X |
| 加粗 / 斜体 / 代码 / 删除线 / 链接 | Ctrl+B / Ctrl+I / Ctrl+Shift+` / Alt+Shift+5 / Ctrl+K |
| 侧边栏 / 大纲 / 文件树 | Ctrl+Shift+L / Ctrl+Shift+1 / Ctrl+Shift+3 |
| 切换主题 | 使用「主题」菜单 |
| 源代码模式 | Ctrl+/ |

## 开发

```bash
npm install
npm run dev     # 开发
npm test        # 构建并运行 Windows 桌面回归测试
npm run dist    # 打包 Windows 安装包，输出在 release/
```

## 结构

```
src/main/      主进程：窗口、菜单、文件读写、目录树、文件监听、单实例
src/preload/   安全地把 API 暴露给页面
src/renderer/  编辑器界面
```

## 发布新版本

```bash
npm version patch          # 或 minor / major，会改 package.json 并打 tag
git push --follow-tags
```

推送 `v*` 标签后，GitHub Actions 会在 Windows 上打包，并把安装包 exe 上传到 Releases。
