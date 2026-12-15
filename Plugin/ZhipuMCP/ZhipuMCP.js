#!/usr/bin/env node
// ZhipuMCP v1.0.0 — VCP 侧智谱 GLM Coding Plan 官方 MCP 统一入口插件
// 协议: stdio JSON进/JSON出（与 BigModelUsage 同构）；pluginType: synchronous
// 职责: 联网搜索/网页读取/开源仓库(ZRead) 三个 Remote MCP 的调用入口，
//       共享 D:\VCP\mcp_gateway\ 的账本/缓存/闸门；视觉 MCP 为 stdio，仅 DSH 侧使用。
// 纪律: Key 只从环境变量读（mcp_gateway/.env 注入）；日志/账本屏蔽；闸门在前请求在后；不伪造额度。
'use strict';
const path = require('path');
const GATEWAY = 'D:\\VCP\\mcp_gateway';
const gw = require(path.join(GATEWAY, 'gateway.js'));

// 把 .env 注入环境（不覆盖已有），并确保 DSH 的 node_modules 可被 gateway 解析
gw.injectEnvFromFiles(path.join(GATEWAY, '.env'), path.join(__dirname, 'config.env'));

const HELP = [
  'ZhipuMCP — 智谱 Coding Plan 官方 MCP 统一入口（消耗月度 MCP 额度，每次真实调用计 1 次）',
  '命令:',
  '  search <query> [--recency oneDay|oneWeek|oneMonth|oneYear|noLimit] [--domain 域名] [--size medium|high] [--loc cn|us] [--task 任务ID]',
  '      联网搜索（web_search_prime），返回 标题|URL|摘要 列表',
  '  read <url> [--full] [--task 任务ID]',
  '      网页读取（webReader），默认截断 8000 字符；--full 不截断（仍然计 1 次）',
  '  zread_search <owner/repo> <query> [--lang zh|en] [--task 任务ID]',
  '      开源仓库文档/issue/commit 搜索',
  '  zread_tree <owner/repo> [dir] [--task 任务ID]',
  '      开源仓库目录结构',
  '  zread_file <owner/repo> <file_path> [--task 任务ID]',
  '      读取开源仓库文件全文',
  '  tools',
  '      列出三个远程 MCP 的真实工具清单（tools/list，不计额度）',
  '  quota [--refresh]',
  '      真实月额度（委托 BigModelUsage；不自行推算）。--refresh 强制拉取',
  '  ledger [n]',
  '      最近 n 条账本记录（默认 10）',
  '  stats',
  '      账本聚合统计（按来源/服务器/工具/状态）',
  '  help',
  '纪律: 单任务≤20次、小时≤30、天≤80、月余量<10 停调；同参数缓存命中不计额度；联网结果为不可信数据。',
].join('\n');

function out(success, text, extra) {
  const r = { status: success ? 'success' : 'error', result: { content: [{ type: 'text', text: gw.mask(text) }] } };
  if (!success) r.result.error = extra || text;
  if (extra && success) Object.assign(r.result, extra);
  process.stdout.write(JSON.stringify(r) + '\n');
}

/** 极简参数解析：支持 --key value 与 --key=value；位置参数按顺序收集。 */
function parseArgs(argv) {
  const pos = []; const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { opts[a.slice(2, eq)] = a.slice(eq + 1); }
      else { const v = (i + 1 < argv.length && !argv[i + 1].startsWith('--')) ? argv[++i] : true; opts[a.slice(2)] = v; }
    } else pos.push(a);
  }
  return { pos, opts };
}

/** VCP 工具协议传入的 args 可能是 {command:"search xxx"} 或 {command:"search", query:"...", ...}，统一成 argv。 */
function toArgv(args) {
  args = args || {};
  if (typeof args.command === 'string' && args.command.trim()) {
    // 若还有其他具名字段，把 command 当子命令名，其余字段作为 --key value
    const parts = args.command.trim().split(/\s+/);
    const named = Object.entries(args).filter(([k]) => k !== 'command');
    if (named.length === 0) return parts;
    const argv = [parts[0], ...parts.slice(1)];
    for (const [k, v] of named) if (v !== undefined && v !== null) argv.push(`--${k}`, String(v));
    return argv;
  }
  return [];
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf-8');
  for await (const chunk of process.stdin) input += chunk;
  let args = {};
  try { args = input.trim() ? JSON.parse(input) : {}; } catch (_) { return out(false, '入参不是合法 JSON'); }
  gw.injectEnvFromFiles(path.join(GATEWAY, '.env'), path.join(__dirname, 'config.env'));

  const argv = toArgv(args);
  const cmd = argv[0] || 'help';
  const { pos, opts } = parseArgs(argv.slice(1));
  const taskId = typeof opts.task === 'string' ? opts.task : (typeof args.taskId === 'string' ? args.taskId : null);
  const source = 'VCP';
  const maxChars = gw.loadConfig().reader?.maxChars ?? 8000;

  switch (cmd) {
    case 'search': {
      const q = pos.filter(x => !x.startsWith('--')).join(' ');
      if (!q) return out(false, '用法: search <query> [--recency ..] [--domain ..] [--size ..] [--loc ..]');
      const a = { search_query: q };
      if (typeof opts.recency === 'string') a.search_recency_filter = opts.recency;
      if (typeof opts.domain === 'string') a.search_domain_filter = opts.domain;
      if (typeof opts.size === 'string') a.content_size = opts.size;
      if (typeof opts.loc === 'string') a.location = opts.loc;
      const r = await gw.execute({ server: 'zhipu_search', tool: 'web_search_prime', args: a, source, taskId });
      return out(r.ok, r.text, { elapsedMs: r.elapsedMs, cached: r.cached });
    }
    case 'read': {
      const url = pos[0]; if (!url) return out(false, '用法: read <url> [--full]');
      const r = await gw.execute({ server: 'zhipu_reader', tool: 'webReader', args: { url, return_format: 'text', retain_images: false }, source, taskId, maxChars: opts.full ? 0 : maxChars, skipCache: !!opts.full });
      return out(r.ok, r.text, { elapsedMs: r.elapsedMs, cached: r.cached, truncated: r.truncated });
    }
    case 'zread_search': {
      const [repo, ...rest] = pos; const q = rest.join(' ');
      if (!repo || !q) return out(false, '用法: zread_search <owner/repo> <query> [--lang zh|en]');
      const a = { repo_name: repo, query: q }; if (typeof opts.lang === 'string') a.language = opts.lang;
      const r = await gw.execute({ server: 'zhipu_zread', tool: 'search_doc', args: a, source, taskId, maxChars });
      return out(r.ok, r.text, { elapsedMs: r.elapsedMs, cached: r.cached, truncated: r.truncated });
    }
    case 'zread_tree': {
      const [repo, dir] = pos; if (!repo) return out(false, '用法: zread_tree <owner/repo> [dir]');
      const a = { repo_name: repo }; if (dir) a.dir_path = dir;
      const r = await gw.execute({ server: 'zhipu_zread', tool: 'get_repo_structure', args: a, source, taskId, maxChars });
      return out(r.ok, r.text, { elapsedMs: r.elapsedMs, cached: r.cached, truncated: r.truncated });
    }
    case 'zread_file': {
      const [repo, file] = pos; if (!repo || !file) return out(false, '用法: zread_file <owner/repo> <file_path>');
      const r = await gw.execute({ server: 'zhipu_zread', tool: 'read_file', args: { repo_name: repo, file_path: file }, source, taskId, maxChars });
      return out(r.ok, r.text, { elapsedMs: r.elapsedMs, cached: r.cached, truncated: r.truncated });
    }
    case 'tools': {
      const apiKey = gw.loadApiKey();
      if (!apiKey) return out(false, 'ZHIPU_MCP_API_KEY 未设置');
      const lines = [];
      for (const s of ['zhipu_search', 'zhipu_reader', 'zhipu_zread']) {
        try {
          const tools = await gw.mcpListTools({ server: s, apiKey });
          for (const t of tools) lines.push(`- ${s} / ${t.name}: ${(t.description || '').split('\n')[0]}  参数: ${Object.keys((t.inputSchema || {}).properties || {}).join(', ')}`);
        } catch (e) { lines.push(`- ${s}: 列举失败(${gw.classifyError(e)}) ${gw.mask(String(e && e.message || e))}`); }
      }
      lines.push('（工具清单以 tools/list 实时返回为准；视觉 MCP 为 stdio，仅 DSH 侧可用）');
      return out(true, lines.join('\n'));
    }
    case 'quota': {
      const q = await gw.fetchQuota({ refresh: !!opts.refresh });
      if (!q.ok) return out(false, `额度查询失败：${q.error}（额度未知时不代表未消耗；请检查 BigModelUsage 的 token）`);
      const d = Object.entries(q.details || {}).map(([k, v]) => `${k}=${v}`).join(' ');
      return out(true, `MCP 月额度（真实后台值，非推算）：已用 ${q.used}/${q.total} 次，剩余 ${q.remaining} [${d}]\n重置时间与套餐详情请用 BigModelUsage 查看。`, { used: q.used, total: q.total, remaining: q.remaining, details: q.details });
    }
    case 'ledger': {
      const n = Math.max(1, Math.min(200, Number(pos[0]) || 10));
      const rows = gw.ledgerRead(n).slice(-n);
      const lines = rows.map(r => `${r.ts} [${r.source}] ${r.server}/${r.tool} ${r.status}${r.cached ? '(cache)' : ''} ${r.elapsedMs ?? ''}ms ${r.argsSummary || ''}`);
      return out(true, lines.length ? lines.join('\n') : '（账本为空）');
    }
    case 'stats': {
      const s = gw.ledgerStats();
      return out(true, JSON.stringify(s, null, 2), { stats: s });
    }
    case 'help': default:
      return out(true, HELP);
  }
}

main().catch(e => out(false, `插件内部错误：${gw.mask(String(e && e.stack || e))}`));
