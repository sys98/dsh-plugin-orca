# DSH Orca 工作台

`dsh-plugin-orca-host` 在 DSH 宿主内启动独立的 `orcad`，并通过同源 HTTP 和 WebSocket 反代，在侧栏嵌入完整的 Orca Web 界面。可以在工作台管理项目和 Worktree、处理任务、配置自动化，也可以生成手机扫码配对链接。提供 DSH Agent 工具的 Profile 还可使用 `orca_status` 和 `orca_mobile_pair`。

## 构建与验证

本机需要 Node.js 24 和 Bun。默认运行时从 macOS 的 `Orca.app` 和该应用准备的 `orcad` 构建产物查找。自定义运行时可设置 `runtimeSource: custom`，并指定 `orcadDir`、`webClientRoot` 和用于手机配对的 `orcaCliPath`。

```sh
cd '/Volumes/ORICO/项目/multi-agent/dsh-plugin-orca-host'
npm run verify
```

## 接入 DSH Desktop

在 DSH Desktop 自带的终端中执行本地安装命令。该终端提供可管理 `desktop` Profile 的 `dsh` 命令，并继承当前 DSH 数据目录。

```sh
dsh plugin --profile desktop add '/Volumes/ORICO/项目/multi-agent/dsh-plugin-orca-host'
```

将下面的条目加入 `~/.dsh/profiles/desktop/cordis.patch.yml` 的顶层列表。若已设置 `DSH_HOME`，使用 `$DSH_HOME/profiles/desktop/cordis.patch.yml`。保存后重启 DSH Desktop，在侧栏打开「Orca 工作台」。

```yaml
- insert:
    - id: orca-host
      name: dsh-plugin-orca-host
      config:
        runtimeSource: auto
        networkMode: lan
        dataDir: '~/.dsh/plugin-data/orca-host'
        port: 16768
        autoStart: true
        allowRelay: false
```

`networkMode: lan` 让手机可从受信任的局域网访问 `orcad`。只需本机访问时可以设置 `networkMode: loopback`。`port: 0` 由系统分配端口。

## 接入 DSH Headless

```sh
dsh plugin --profile headless add '/Volumes/ORICO/项目/multi-agent/dsh-plugin-orca-host'
```

把同一段配置加入 `~/.dsh/profiles/headless/cordis.patch.yml`，然后按原有方式运行 `dsh --profile headless '<任务>'`。如需与 Desktop 同时运行，将 Headless 的 `dataDir` 设为 `~/.dsh/plugin-data/orca-host-headless`，并使用 `port: 0`。默认 Headless Profile 提供 Agent 工具，工作台需要宿主启用 Web 服务才会出现。

**请勿将插件加入 `acp` Profile。** Orca 自身可能执行 `dsh --profile acp`，在该 Profile 启用插件会循环启动 Orca。

## 已知边界

工作台使用 Orca 的 Web 客户端。依赖 Electron 的功能（如 Design Mode 和托盘菜单）在 Web 客户端中可能降级或不可用。
