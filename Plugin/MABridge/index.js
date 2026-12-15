// Plugin/MABridge/index.js
// MA 渗透助手桥接器 - hybridservice 插件
// 将 VCP 工具调用转发到 MA FastAPI 服务（通常运行在 Kali Linux 上）

const axios = require('axios');
const http = require('http');
const https = require('https');

let pluginConfig = {};
let debugMode = false;
let maBaseUrl = 'http://127.0.0.1:8501';
let maApiTimeout = 120000;

// 复用连接的 axios 实例（避免每次请求都新建 socket）
let httpClient = null;

function log(...args) {
    if (debugMode) console.log('[MABridge]', ...args);
}

/**
 * 从 axios 错误中提取详细错误信息（含响应体）
 */
function extractError(e) {
    let detail = e.message || '未知错误';
    if (e.response) {
        const status = e.response.status;
        let body = '';
        try {
            body = typeof e.response.data === 'string' ? e.response.data : JSON.stringify(e.response.data);
        } catch (_) {
            body = String(e.response.data || '');
        }
        detail = `HTTP ${status}: ${body.substring(0, 500)}`;
    } else if (e.code) {
        detail = `${e.code}: ${e.message}`;
    }
    return detail;
}

function buildHttpClient() {
    const isHttps = maBaseUrl.startsWith('https://');
    return axios.create({
        baseURL: maBaseUrl.replace(/\/$/, ''),
        timeout: maApiTimeout,
        httpAgent: new http.Agent({ keepAlive: true, maxSockets: 10 }),
        httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 10, rejectUnauthorized: false }),
        // SSE 流式接口需要关闭响应缓冲
        responseType: 'json',
        // 允许较长的响应
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
    });
}

/**
 * 初始化插件
 */
function initialize(config, dependencies) {
    pluginConfig = config || {};
    debugMode = String(pluginConfig.DebugMode || 'false').toLowerCase() === 'true';
    maBaseUrl = pluginConfig.MA_BASE_URL || 'http://127.0.0.1:8501';
    maApiTimeout = parseInt(pluginConfig.MA_API_TIMEOUT, 10) || 120000;

    httpClient = buildHttpClient();

    console.log(`[MABridge] 初始化完成, MA 服务地址: ${maBaseUrl}, 超时: ${maApiTimeout}ms`);
}

/**
 * 关闭插件
 */
function shutdown() {
    console.log('[MABridge] 关闭中...');
}

/**
 * 注册 API 路由（提供给前端/管理面板查询状态）
 */
function registerApiRoutes(router, config, projectBasePath, wss) {
    // 合并配置
    pluginConfig = { ...pluginConfig, ...config };
    maBaseUrl = pluginConfig.MA_BASE_URL || maBaseUrl;
    httpClient = buildHttpClient();

    // 状态查询接口
    router.get('/status', async (req, res) => {
        try {
            const resp = await httpClient.get('/api/health', { timeout: 5000 });
            res.json({
                status: 'connected',
                ma_base_url: maBaseUrl,
                ma_health: resp.data,
            });
        } catch (e) {
            res.status(503).json({
                status: 'disconnected',
                ma_base_url: maBaseUrl,
                error: e.message,
            });
        }
    });

    // 代理 MA UI（用于 iframe 嵌入，绕过跨域）
    // 注意：仅代理静态页面和必要 API，不代理 WebSocket
    router.get('/ui', async (req, res) => {
        try {
            const resp = await httpClient.get('/', { responseType: 'text', timeout: maApiTimeout });
            res.set('Content-Type', 'text/html');
            res.send(resp.data);
        } catch (e) {
            res.status(502).send(`MA UI 不可达: ${e.message}`);
        }
    });

    log('API 路由已注册: /api/plugins/MABridge/status, /api/plugins/MABridge/ui');
}

/**
 * 消费 SSE 流式响应，聚合为文本结果
 * MA 的 /api/pentest/recon 和 /api/page-audit/chat 返回 text/event-stream
 */
async function consumeSSEStream(response, onEvent) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let buffer = '';

        response.data.on('data', (chunk) => {
            buffer += chunk.toString();
            // SSE 事件以双换行分隔
            const events = buffer.split('\n\n');
            buffer = events.pop() || '';

            for (const evt of events) {
                const lines = evt.split('\n');
                for (const line of lines) {
                    if (line.startsWith('data: ')) {
                        const dataStr = line.slice(6).trim();
                        if (!dataStr) continue;
                        try {
                            const data = JSON.parse(dataStr);
                            const text = onEvent(data);
                            if (text) chunks.push(text);
                        } catch (e) {
                            // 非 JSON 数据，直接收集
                            chunks.push(dataStr);
                        }
                    }
                }
            }
        });

        response.data.on('end', () => {
            // 处理缓冲区剩余数据
            if (buffer.trim()) {
                const lines = buffer.split('\n');
                for (const line of lines) {
                    if (line.startsWith('data: ')) {
                        const dataStr = line.slice(6).trim();
                        if (!dataStr) continue;
                        try {
                            const data = JSON.parse(dataStr);
                            const text = onEvent(data);
                            if (text) chunks.push(text);
                        } catch (e) {
                            chunks.push(dataStr);
                        }
                    }
                }
            }
            resolve(chunks.join('\n'));
        });

        response.data.on('error', (err) => {
            reject(err);
        });
    });
}

/**
 * 格式化 SSE 事件为可读文本
 */
function formatReconEvent(data) {
    const phase = data.phase || '';
    switch (phase) {
        case 'recon_start':
            return `[侦察开始] ${data.message || ''}`;
        case 'recon_tool':
            return `\n[工具] ${data.tool || ''} - ${data.message || ''}`;
        case 'recon_output':
            return data.line || '';
        case 'recon_progress':
            return `[进度] ${data.progress || ''}`;
        case 'recon_analyze':
            return `\n[分析结果]\nAI评论: ${data.ai_comment || ''}\n发现: ${JSON.stringify(data.findings || [], null, 2)}`;
        case 'recon_tool_error':
            return `[工具错误] ${data.tool || ''}: ${data.message || ''}`;
        case 'heartbeat':
            return null; // 忽略心跳
        default:
            return JSON.stringify(data);
    }
}

function formatChatEvent(data) {
    const phase = data.phase || '';
    switch (phase) {
        case 'chat_start':
            return null;
        case 'chat_chunk':
            return data.chunk || data.message || '';
        case 'chat_done':
            return null;
        case 'tool_call_request':
            return `\n[工具调用请求] 工具: ${data.tool || ''}\n标题: ${data.title || ''}\n参数: ${data.args || ''}\n风险: ${data.risk || ''}\n说明: ${data.reason || ''}`;
        case 'tool_exec_done':
            return `\n[工具执行完成] ${data.tool || ''}\n输出: ${data.output || ''}`;
        case 'chat_error':
            return `[错误] ${data.message || ''}`;
        case 'heartbeat':
            return null;
        default:
            return JSON.stringify(data);
    }
}

/**
 * 工具调用入口（VCP 通过 hybridservice 协议调用）
 */
async function processToolCall(params) {
    log('收到工具调用, 参数:', params);

    // 确保 httpClient 可用
    if (!httpClient) {
        httpClient = buildHttpClient();
    }

    // 根据 tool_name 或 commandIdentifier 分发
    const toolName = params.tool_name || params.commandIdentifier || params.command || '';

    switch (toolName) {
        case 'MARecon':
            return await handleMARecon(params);
        case 'MAChat':
            return await handleMAChat(params);
        case 'MAExecuteTask':
            return await handleMAExecuteTask(params);
        case 'MAListTools':
            return await handleMAListTools(params);
        case 'MAListSkills':
            return await handleMAListSkills(params);
        case 'MAAgentState':
            return await handleMAAgentState(params);
        case 'MAShell':
            return await handleMAShell(params);
        case 'MAKnowledgeSearch':
            return await handleMAKnowledgeSearch(params);
        default:
            throw new Error(`未知的 MA 工具: ${toolName}。可用工具: MARecon, MAChat, MAExecuteTask, MAListTools, MAListSkills, MAAgentState, MAKnowledgeSearch, MAShell`);
    }
}

/**
 * MARecon - 侦察目标（SSE 流式）
 */
async function handleMARecon(params) {
    const target = params.target;
    if (!target) {
        throw new Error('target 参数必需，请提供目标 IP/域名/URL');
    }

    log(`执行侦察, 目标: ${target}`);

    try {
        const response = await httpClient.post('/api/pentest/recon', { target }, {
            responseType: 'stream',
            timeout: maApiTimeout,
            headers: { 'Accept': 'text/event-stream' },
        });

        const result = await consumeSSEStream(response, formatReconEvent);

        if (!result.trim()) {
            return {
                status: 'success',
                result: `侦察完成，但未收到有效输出。请检查 MA 服务日志。目标: ${target}`,
            };
        }

        return {
            status: 'success',
            result: result,
            messageForAI: `MA 侦察已完成。以下是 ${target} 的侦察结果汇总。请基于这些信息分析攻击面并建议下一步操作。`,
        };
    } catch (e) {
        log('MARecon 错误:', e.message);
        return {
            status: 'error',
            error: `MA 侦察失败: ${extractError(e)}`,
            messageForAI: `MA 侦察调用失败。可能原因: MA 服务未启动、目标不可达、工具未安装。请检查 MA_BASE_URL 配置和 MA 服务状态。`,
        };
    }
}

/**
 * MAChat - 与 MA Agent 交互式对话（SSE 流式）
 */
async function handleMAChat(params) {
    const message = params.message;
    if (!message) {
        throw new Error('message 参数必需，请提供要发送给 MA Agent 的消息');
    }

    const target = params.target || '';
    const sessionId = params.session_id || `vcp-${Date.now()}`;

    log(`MA 对话, session: ${sessionId}, target: ${target}, message: ${message.substring(0, 100)}...`);

    const body = {
        message,
        conversation: [],
        audit_result: {},
        session_id: sessionId,
        target,
    };

    try {
        const response = await httpClient.post('/api/page-audit/chat', body, {
            responseType: 'stream',
            timeout: maApiTimeout,
            headers: { 'Accept': 'text/event-stream' },
        });

        const result = await consumeSSEStream(response, formatChatEvent);

        return {
            status: 'success',
            result: result || '(MA Agent 未返回内容)',
            session_id: sessionId,
            messageForAI: `MA Agent 已响应。如果 MA Agent 请求工具调用确认（tool_call_request），请告知用户是否批准，并通过 MAChat 再次调用并附上 session_id=${sessionId} 继续。`,
        };
    } catch (e) {
        log('MAChat 错误:', e.message);
        return {
            status: 'error',
            error: `MA 对话失败: ${extractError(e)}`,
            messageForAI: `MA Agent 对话失败。可能原因: MA 服务未启动、LLM 配置错误。请检查 MA 服务状态。`,
        };
    }
}

/**
 * MAExecuteTask - 执行特定工具任务
 */
async function handleMAExecuteTask(params) {
    const taskType = params.task_type;
    const target = params.target;
    if (!taskType || !target) {
        throw new Error('task_type 和 target 参数必需。task_type 可选: http_probe, web_crawl, vuln_template_scan, manual_review, research, report_update');
    }

    const body = {
        task_type: taskType,
        target,
        tool: params.tool || '',
        args: params.args || '',
    };

    log(`执行任务, 类型: ${taskType}, 目标: ${target}, 工具: ${params.tool || 'auto'}`);

    try {
        const response = await httpClient.post('/api/agent/execute-task', body, {
            timeout: maApiTimeout,
        });

        return {
            status: 'success',
            result: response.data,
            messageForAI: `MA 任务执行完成。task_type=${taskType}, target=${target}。请分析返回的结果。`,
        };
    } catch (e) {
        log('MAExecuteTask 错误:', e.message);
        return {
            status: 'error',
            error: `MA 任务执行失败: ${extractError(e)}`,
            messageForAI: `MA 任务执行失败。请检查 task_type 是否正确、目标是否可达、工具是否已安装。`,
        };
    }
}

/**
 * MAListTools - 列出 MA 可用工具
 */
async function handleMAListTools(params) {
    log('查询 MA 工具列表');

    try {
        const response = await httpClient.get('/api/tools', { timeout: maApiTimeout });

        return {
            status: 'success',
            result: response.data,
            messageForAI: '以上是 MA 渗透助手当前可用的工具清单。你可以通过 MAExecuteTask 调用这些工具。',
        };
    } catch (e) {
        log('MAListTools 错误:', e.message);
        return {
            status: 'error',
            error: `查询工具列表失败: ${extractError(e)}`,
        };
    }
}

/**
 * MAListSkills - 列出 MA 可用技能
 */
async function handleMAListSkills(params) {
    log('查询 MA 技能列表');

    try {
        const response = await httpClient.get('/api/skills', { timeout: maApiTimeout });

        return {
            status: 'success',
            result: response.data,
            messageForAI: '以上是 MA 渗透助手的技能清单。技能是预定义的渗透测试流程链，可通过 MAChat 让 Agent 自动执行。',
        };
    } catch (e) {
        log('MAListSkills 错误:', e.message);
        return {
            status: 'error',
            error: `查询技能列表失败: ${extractError(e)}`,
        };
    }
}

/**
 * MAAgentState - 查询 MA Agent 状态
 */
async function handleMAAgentState(params) {
    log('查询 MA Agent 状态');

    try {
        const response = await httpClient.get('/api/agent/state', { timeout: maApiTimeout });

        return {
            status: 'success',
            result: response.data,
        };
    } catch (e) {
        log('MAAgentState 错误:', e.message);
        return {
            status: 'error',
            error: `查询 Agent 状态失败: ${extractError(e)}`,
        };
    }
}

/**
 * MAShell - 在 Kali 上执行任意 shell 命令（迭代式渗透）
 * 这是 VCP 像 Claude Code 一样逐步执行渗透命令的核心工具。
 * AI 先运行一条命令，看输出，再决定下一步。
 */
async function handleMAShell(params) {
    const command = params.shell_command || params.command;
    if (!command) {
        throw new Error('shell_command 参数必需，请提供要执行的 shell 命令');
    }

    const cwd = params.cwd || '';
    const timeout = parseInt(params.timeout) || 120;

    const body = { command, timeout };
    if (cwd) body.cwd = cwd;

    log(`执行 shell 命令: ${command.substring(0, 200)}`);

    try {
        const response = await httpClient.post('/api/shell', body, {
            timeout: (timeout + 10) * 1000, // 比命令超时多 10 秒
        });

        const result = response.data;
        const stdout = result.stdout || '';
        const stderr = result.stderr || '';
        const exitCode = result.exit_code;

        let output = '';
        if (stdout) output += stdout;
        if (stderr) output += (output ? '\n[STDERR]\n' : '') + stderr;

        return {
            status: 'success',
            stdout,
            stderr,
            exit_code: exitCode,
            result: output || '(命令无输出)',
            messageForAI: `命令执行完成 (exit_code=${exitCode})。请分析输出并决定下一步操作。如果命令失败，检查错误原因并尝试修正。`,
        };
    } catch (e) {
        log('MAShell 错误:', e.message);
        return {
            status: 'error',
            error: `命令执行失败: ${extractError(e)}`,
            messageForAI: `命令执行失败，可能原因: 命令语法错误、网络问题、MA 服务不可达。请检查命令是否正确，或尝试简化命令。`,
        };
    }
}

/**
 * MAKnowledgeSearch - 搜索 MA 知识库
 */
async function handleMAKnowledgeSearch(params) {
    const query = params.query;
    if (!query) {
        throw new Error('query 参数必需，请提供搜索关键词');
    }

    log(`搜索 MA 知识库: ${query}`);

    try {
        const response = await httpClient.get('/api/knowledge/search', {
            params: { q: query, category: params.category || '' },
            timeout: maApiTimeout,
        });

        return {
            status: 'success',
            result: response.data,
            messageForAI: `MA 知识库搜索完成，关键词: ${query}。注意: 这是 MA 自己的本地知识库，与 VCP 的 RAG 知识库独立。`,
        };
    } catch (e) {
        log('MAKnowledgeSearch 错误:', e.message);
        return {
            status: 'error',
            error: `知识库搜索失败: ${extractError(e)}`,
        };
    }
}

module.exports = {
    initialize,
    registerApiRoutes,
    processToolCall,
    shutdown,
};
