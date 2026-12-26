# SSH 管理 (`ssh-manager`)

在 Orca IDE 中管理多组 SSH 主机，使用交互式终端和 SFTP 文件管理。双击远程文件可在本地编辑，保存后自动上传。适用于 Orca 1.4.291 及以上版本，界面语言为简体中文。

![主机分组与快速连接，使用示例数据](screenshots/workspace.png)

## 快速开始

1. 在 Orca 的插件市场搜索「SSH 管理」，核对发布者及权限后安装。也可通过 `orca plugin install chimf/orca-plugin-ssh-manager@v1.0.0 --json` 检查版本及审批要求。
2. 打开「SSH 管理」面板，新建主机或导入本机 SSH 配置。可以先保存配置，稍后再测试连接。
3. 双击主机或在「快速连接」中选择分组并连接。首次连接时，请先通过可信渠道核对服务器指纹。
4. 在「文件管理」中双击普通文本文件即可编辑。保存会写回远端，未上传成功时请保留本地副本。

插件使用本机 Node.js 工作进程（`trusted-worker`），可按当前用户权限读取 SSH 配置和密钥文件、连接指定主机、启动编辑器并读写传输文件。插件申请自己的存储、密钥和设置权限，以及通知、工作区读写和终端操作权限。请仅安装你信任的版本。

![文件管理与交互式终端，使用示例数据](screenshots/files.png)

## 核心功能

1. **服务器分组与主流 SSH 客户端能力**
   - 多级嵌套分组树（新建、重命名、折叠/展开、删除自动迁移主机）、未分组视图、常用收藏置顶、标签筛选与实时搜索。
   - 「全部展开」和「全部收起」会保存所有层级的状态，包括筛选隐藏的分组。搜索中单独折叠分组只影响当前结果。
   - 完整支持 4 种认证方式：**账号密码**、**私钥证书**（本机文件路径选择或粘贴 PEM/OpenSSH 私钥正文，支持 Passphrase 加密私钥）、**SSH Agent**（`SSH_AUTH_SOCK` / Agent Forwarding）、**Keyboard-Interactive / MFA (2FA)** 交互式验证码弹窗。
   - **跳板机（Jump Host / Bastion）**：支持选择任意已配置服务器作为跳板机转发连接（含多级跳板与循环检测）。
   - **导入本机 `~/.ssh/config`**：一键扫描通配符默认配置、`HostName`、`Port`、`User`、`IdentityFile`、`ProxyJump`、`LocalForward`，勾选批量导入并自动关联跳板机。请将多跳配置写成逐层引用的别名。无法解析的跳板会阻止导入，`Match` 条件块会跳过。
   - **连接测试（Test Connection）**：返回实时延迟、主机指纹与精确中文失败原因诊断。
   - **主机密钥指纹校验（Known Hosts）**：首次连接确认 + 已知主机指纹变更安全告警（防 MITM）。
   - **KeepAlive 心跳与断线重连**、**端口转发**（本地 `-L` / 远程 `-R` / 动态 SOCKS5 `-D`）。
   - **凭据安全隔离**：所有密码、私钥正文与 Passphrase 仅通过 Orca `secrets:own` 加密存储，绝不以明文存入 `storage` 或日志。

2. **右侧交互式 SSH 终端**
   - 内嵌本地打包的 `xterm.js` + `@xterm/addon-fit`，支持多会话标签页、自适应尺寸 resize、自适应输出节流（避免高频输出触达 IPC 速率限制）、64 KiB 滚动回放缓存、右键复制/粘贴、清屏、断开/重连，以及一键在 Orca 原生终端打开对应 SSH 命令。
   - 自动适配 Orca 深色 / 浅色主题变量与等宽字体。

3. **左侧「文件管理」（通过 SFTP 上传与下载文件和目录）**
   - 路径面包屑、手动路径跳转、主目录/根目录/返回上级、刷新、显示/隐藏点文件、目录过滤、权限（`rwxr-xr-x`）/大小/所有者/修改时间展示。
   - 新建文件、新建文件夹、重命名、递归删除（二次确认）、可视化 `chmod` 权限矩阵、复制远程路径。
   - **直接上传与下载**：支持单文件/多文件上传、**本地整个文件夹递归上传**、拖拽上传、单文件下载与**远程整个文件夹递归下载**（保留目录结构），提供传输队列进度、取消、失败文件明细与一键重试。

4. **双击左侧文件 → 下载到本地 → 本地编辑器打开 → 保存自动上传回服务器**
   - 双击目录自动进入，符号链接自动解析目标类型，超过阈值（默认 10 MB，可在设置中调整）的文件先弹出确认。超过 500 MB 的文件和检测到的二进制文件请直接下载。
   - 按服务器、路径哈希和独立会话目录隔离缓存，默认使用 Orca 内置编辑器（`editor.open`）打开（工作区内自动写入 `.git/info/exclude` 避免污染 Git 状态），同时可在设置中切换系统默认编辑器、VS Code、Cursor 或自定义外部编辑器命令。自定义编辑器应填写程序和参数，将 `{path}` 作为独立参数。系统模式在 macOS 使用默认文本编辑器，在 Windows 使用记事本，在 Linux 查找常用文本编辑器。
   - 监听缓存目录父目录 + 防抖 + SHA-256 内容比对，完整兼容现代编辑器的**原子保存（临时文件 + rename 覆盖）**。
   - **权限不足与上传失败兜底**：精确识别 SFTP `PERMISSION_DENIED`（code 3）与 `EACCES`/`EPERM` 以及断线/磁盘满/超时错误，在顶部显著告警条、活动编辑卡片及 Orca 桌面通知中明确提示，**绝不删除本地已保存副本**，并提供「重试上传」「另存本地副本」「打开本地」「错误详情」操作。
   - SSH 断开即暂停监听，重连原账号和主机后可点击「重试上传」。停止监听会保留缓存，请在确认无需恢复后自行清理。默认缓存位于当前工作区的 `.orca-ssh-cache/` 或 `~/.orca-ssh-manager/edit-cache/`，另存副本时请选择没有同名文件的目录。
   - 原生终端使用系统 OpenSSH 自己的身份文件和 known_hosts。插件不会把保存的密码或私钥正文拼到命令里。

## 开发、构建与测试

```bash
# 安装开发依赖并打包 dist/worker.mjs、dist/ssh2-runtime.mjs、panel/app.js、panel/xterm.css
npm ci
orca plugin types . --json
npm run typecheck

# 完成打包后移除 node_modules，避免依赖中的符号链接进入插件
npm run build:clean

# 全量单元测试 + Mock SSH/SFTP 端到端集成测试
orca plugin test . --json

# 校验插件清单、能力声明与运行检查
orca plugin validate . --json
orca plugin check . --json
orca plugin inspect . --json
```

## 安装与审批（由用户本人确认）

在当前插件目录下执行以下命令查看权限审批指纹并按提示完成安装：

```bash
orca plugin install . --json
# 核对输出的权限清单无误后，使用 Orca 返回的指纹完成审批安装：
# orca plugin install . --approve <fingerprint> --json
```

## 许可

本项目采用 [MIT 许可](LICENSE)。打包依赖的许可见 [第三方软件声明](THIRD-PARTY-NOTICES.txt)。
