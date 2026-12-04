# DSH Orca 工作台 (`dsh-plugin-orca-host`)

`dsh-plugin-orca-host` 是一个 DeepSeek Harness (DSH) 双端插件：在 DSH 宿主内托管独立的无头 `orcad`，通过同源 HTTP / WebSocket 反代在侧栏嵌入完整的 Orca Web 界面，并自动附带 `dsh.bundle` 清单与默认 `cordis.patch.yml` 实现开箱即用。

支持功能：
- 完整原版 Orca Web 工作台（项目管理、多 Git Worktree、任务、自动化、终端与聊天视图）
- 同源 HTTP / WebSocket 隧道与免弹窗自动配对
- 手机端扫码配对弹窗（支持局域网 / Tailscale 直连与按需切换公网 Relay）
- 可选 DSH Agent 工具：`orca_status`、`orca_mobile_pair`

## 构建与验证

本机需要 Node.js 24+ 和 Bun。默认运行时从 macOS 已安装的 `Orca.app` 及其准备的 `orcad` 产物自动发现；其他平台或自定义构建可设置 `runtimeSource: custom`，并指定 `orcadDir`、`webClientRoot` 与可选的 `orcaCliPath`。

```sh
git clone https://github.com/sys98/dsh-plugin-orca.git
cd dsh-plugin-orca
npm run verify
```

## 接入 DSH

插件已声明 `dsh.bundle`，安装后会自动装配默认配置。

### 1. DSH Web / Headless Profile

```sh
# 从本地构建目录安装到 web profile
dsh plugin --profile web add /path/to/dsh-plugin-orca

# 或安装到 headless profile
dsh plugin --profile headless add /path/to/dsh-plugin-orca
```

然后启动 `dsh web`，点击左侧导航栏的 **「Orca 工作台」** 即可使用。

### 2. DSH Desktop (DSH NEXT)

DSH CLI 不允许外部直接修改 `desktop` profile。请在 DSH Desktop 的「插件管理 → 从本地路径安装」中选择本仓库目录（需先执行 `npm run build` 生成 `lib/`），重启即可。

### 3. 自定义配置覆盖（可选）

如需覆盖默认配置，可在对应 profile 的 `cordis.patch.yml` 中按 `id: orca-host` 覆盖：

```yaml
- id: orca-host
  config:
    runtimeSource: auto      # auto | custom | app
    networkMode: lan         # lan（支持手机局域网直连）| loopback（仅本机）
    dataDir: '~/.dsh/plugin-data/orca-host'
    port: 16768              # 0 表示随机端口
    autoStart: true
    allowRelay: false
```

> **重要提醒**：**请勿将本插件加入 `acp` Profile。** Orca 自身可能调用 `dsh --profile acp`，在 `acp` Profile 启用本插件会导致循环启动。

## 已知边界

工作台嵌入的是 Orca 的 Web 客户端。强依赖 Electron 桌面窗体的少数功能（如内嵌 webview Design Mode、系统托盘菜单）在 Web 模式下会降级或不可用；项目管理、Worktree、任务、自动化、终端、Chat 与手机端配对均完整可用。
