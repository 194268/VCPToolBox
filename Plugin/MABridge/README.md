# MABridge — MA 渗透助手接入 VCP 指南

将 MA 渗透助手（运行在 Kali Linux 上）接入 VCP 生态，让 VCP 里的 AI Agent 能调用 MA 的完整渗透工具链（nmap、httpx、nuclei、katana、sqlmap 等 24+ 工具）。

---

## 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│                    VCPChat (Electron 前端)                   │
│         标题栏盾牌按钮 → 打开 MA UI 独立窗口                 │
│         聊天窗口 → 选择「渗透助手」Agent 对话                 │
└──────────────────────────┬──────────────────────────────────┘
                           │ /v1/chat/completions
                           ▼
┌─────────────────────────────────────────────────────────────┐
│              VCPToolBox (Node.js, 端口 6005)                │
│                                                             │
│  ┌─────────────────┐  ┌─────────────────┐                  │
│  │ TagMemo 记忆库  │  │ RAG 知识库      │  ← VCP 自己的记忆 │
│  └─────────────────┘  └─────────────────┘                  │
│                                                             │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  MABridge 插件 (hybridservice)                      │   │
│  │  工具调用入口: MARecon/MAChat/MAExecuteTask/...     │   │
│  └──────────────────────┬──────────────────────────────┘   │
└─────────────────────────┼───────────────────────────────────┘
                          │ HTTP/SSE
                          ▼
┌─────────────────────────────────────────────────────────────┐
│              MA 渗透助手 (FastAPI, 端口 8501)               │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐                  │
│  │ 24+ 工具 │  │ 6 个技能 │  │ Agent    │  ← Kali 工具链   │
│  │ nmap等   │  │ recon等  │  │ 自主/审计│                  │
│  └──────────┘  └──────────┘  └──────────┘                  │
│  ┌──────────────────────────────────────────────────────┐  │
│  │ MA 本地记忆 (SQLite: lessons/playbooks/knowledge)    │  │
│  └──────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

**关键设计**：
- VCP 记忆库与 MA 知识库**保持独立**，互不干扰
- VCP AI 通过 MABridge 插件**远程调用** MA 的工具能力
- MA UI 通过 VCPChat 标题栏按钮**独立窗口**打开

---

## 部署步骤

### 第一步：在 Kali Linux 上启动 MA 服务

MA 渗透助手需要运行在有完整渗透工具链的环境（通常是 Kali Linux）。

```bash
# 在 Kali Linux 上
cd /path/to/MA/MA

# 安装依赖
pip install -r requirements.txt

# 启动服务
python server.py
# 或
uvicorn server:app --host 0.0.0.0 --port 8501
```

验证服务可用：
```bash
curl http://127.0.0.1:8501/api/health
```

### 第二步：配置 MABridge 插件

在 VCPToolBox 目录下：

```bash
cd Plugin/MABridge
cp config.env.example config.env
```

编辑 `config.env`，填入 MA 服务地址：

```env
# 如果 MA 运行在远程 Kali Linux（例如 192.168.1.100）
MA_BASE_URL=http://192.168.1.100:8501

# 如果 MA 运行在本机
MA_BASE_URL=http://127.0.0.1:8501

# 超时设置（毫秒），复杂扫描建议设长一些
MA_API_TIMEOUT=120000

# 调试模式
DebugMode=false
```

### 第三步：重启 VCPToolBox

```bash
# 重启 VCP 服务
pm2 restart server.js
# 或
node server.js
```

验证插件加载：
```bash
curl http://127.0.0.1:6005/api/plugins/MABridge/status
```

应返回类似：
```json
{
  "status": "connected",
  "ma_base_url": "http://192.168.1.100:8501",
  "ma_health": { ... }
}
```

### 第四步：在 VCPChat 中创建渗透助手 Agent

1. 打开 VCPChat
2. 在左侧「助手」标签页点击「新建助手」
3. 命名为「渗透助手」或其他名称
4. 在 Agent 配置中，将系统提示词设置为 `Agent/PentestAssistant.txt` 的内容
   - 或在 VCP 管理面板中映射 Agent 文件
5. 保存配置

### 第五步：使用

#### 方式一：通过 VCPChat 对话调用

在 VCPChat 中选择「渗透助手」Agent，直接对话：

```
用户：帮我侦察一下 10.10.10.1 这个目标
渗透助手：好的，我来调用 MA 对该目标执行侦察。
[调用 MARecon 工具]
[返回 nmap 端口扫描结果、whatweb 技术识别结果]
基于扫描结果，发现以下开放端口：...
建议下一步：...
```

#### 方式二：通过 VCPChat 标题栏按钮打开 MA UI

点击 VCPChat 标题栏的**盾牌图标**按钮：
- **左键**：用默认地址（http://127.0.0.1:8501）打开 MA UI
- **右键**：输入 MA 服务地址后打开

MA UI 在独立窗口中运行，可直接操作 MA 的所有功能。

---

## 可用工具清单

VCP AI 可通过 MABridge 调用以下工具：

| 工具名 | 功能 | 调用方式 |
|--------|------|----------|
| `MARecon` | 自动化侦察（nmap + whatweb） | `tool_name: MABridge, command: MARecon` |
| `MAChat` | 与 MA Agent 交互式对话 | `tool_name: MABridge, command: MAChat` |
| `MAExecuteTask` | 执行特定工具任务 | `tool_name: MABridge, command: MAExecuteTask` |
| `MAListTools` | 查询 MA 可用工具清单 | `tool_name: MABridge, command: MAListTools` |
| `MAListSkills` | 查询 MA 可用技能 | `tool_name: MABridge, command: MAListSkills` |
| `MAAgentState` | 查询 MA Agent 运行状态 | `tool_name: MABridge, command: MAAgentState` |
| `MAKnowledgeSearch` | 搜索 MA 本地知识库 | `tool_name: MABridge, command: MAKnowledgeSearch` |

**重要**：所有调用都必须使用 `tool_name:「始」MABridge「末」`，然后通过 `command` 参数区分具体操作。例如：

```
<<<[TOOL_REQUEST]>>>
tool_name:「始」MABridge「末」,
command:「始」MARecon「末」,
target:「始」10.10.10.1「末」
<<<[END_TOOL_REQUEST]>>>
```

### MA 后端可用工具（24+）

nmap, curl, wget, httpx, sqlmap, nikto, dirsearch, ffuf, nuclei, whatweb, gobuster, wpscan, hydra, john, hashcat, searchsploit, dig, host, whois, dnsrecon, amass, theHarvester, openssl, nc, traceroute

---

## 配置参考

### MA 服务端配置（config.yaml）

MA 的 `config.yaml` 中需要确保：

```yaml
# 允许扫描的目标范围（重要！）
scope:
  allowed_hosts:
  - 10.10.10.1      # 添加你授权的目标
  - example.com
  allowed_urls:
  - http://10.10.10.1/

# LLM 配置（MA Agent 需要 LLM 驱动）
llm:
  enabled: true
  provider: openai-compatible
  model: glm-5.1
  base_url: https://open.bigmodel.cn/api/coding/paas/v4
  api_key: YOUR_LLM_API_KEY

# 服务绑定地址（确保 VCP 能访问）
server:
  host: 0.0.0.0
  port: 8501
```

### VCPToolBox Agent 映射

在 VCP 管理面板或 `agent_map.json` 中，将渗透助手 Agent 映射到 `PentestAssistant.txt`：

```json
{
  "pentest": {
    "file": "PentestAssistant.txt",
    "description": "渗透测试助手 - 通过 MABridge 调用 MA 工具链"
  }
}
```

---

## 故障排查

### 问题：MA 按钮打开的是空白页

说明 MA 服务未运行或地址不对：

1. 确认 MA 服务已启动：`curl http://<MA_IP>:8501/api/health`
2. 如果 MA 在其他机器上，右键 VCPChat 标题栏的盾牌按钮，输入正确的地址
3. 现在打开 MA 窗口时如果连接失败，会显示清晰的错误提示和排查步骤

**检查清单**：
1. MA 服务是否已启动？`curl http://<MA_IP>:8501/api/health`
2. Kali Linux 防火墙是否放行 8501 端口？`sudo ufw allow 8501`
3. MABridge 的 `config.env` 中 `MA_BASE_URL` 是否正确？
4. VCPToolBox 是否已重启加载新配置？

### 问题：工具调用返回 "工具未安装"

MA 的工具管理器支持自动下载安装，但某些工具需要手动安装：
```bash
# 在 Kali Linux 上
sudo apt install nmap nikto dirsearch gobuster wpscan hydra john hashcat
go install github.com/projectdiscovery/httpx/cmd/httpx@latest
go install github.com/projectdiscovery/nuclei/v3/cmd/nuclei@latest
go install github.com/projectdiscovery/katana/cmd/katana@latest
```

### 问题：MA Agent 对话无响应

检查 MA 的 LLM 配置：
1. `config.yaml` 中 `llm.api_key` 是否有效
2. `llm.base_url` 是否可达
3. 查看 MA 日志：`tail -f logs/ma.log`

### 问题：VCPChat 标题栏看不到盾牌按钮

确保 VCPChat 已重新加载：
- 重启 VCPChat
- 或按 Ctrl+R 刷新界面

---

## 安全注意事项

1. **合法授权**：仅对已获得书面授权的目标执行渗透测试
2. **范围控制**：在 MA 的 `config.yaml` 中严格配置 `scope.allowed_hosts`
3. **审批机制**：MA 的高风险工具（hydra、sqlmap 等）默认需要人工确认
4. **审计日志**：MA 会记录所有操作到 SQLite 数据库和日志文件
5. **网络隔离**：建议 MA 服务部署在专用网络段，不暴露到公网

---

## 文件清单

本次接入涉及的文件：

| 文件 | 说明 |
|------|------|
| `VCPToolBox/Plugin/MABridge/plugin-manifest.json` | MABridge 插件清单 |
| `VCPToolBox/Plugin/MABridge/index.js` | MABridge 插件主逻辑 |
| `VCPToolBox/Plugin/MABridge/config.env.example` | 配置模板 |
| `VCPToolBox/Agent/PentestAssistant.txt` | 渗透助手 Agent 角色文件 |
| `VCPChat/modules/ipc/windowHandlers.js` | MA 窗口 IPC handler（已修改） |
| `VCPChat/preloads/chat.js` | preload API 暴露（已修改） |
| `VCPChat/main.html` | MA 按钮 UI（已修改） |
| `VCPChat/renderer.js` | MA 按钮 DOM 引用（已修改） |
| `VCPChat/modules/event-listeners.js` | MA 按钮事件监听（已修改） |
