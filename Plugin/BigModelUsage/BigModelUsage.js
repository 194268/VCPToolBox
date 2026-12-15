#!/usr/bin/env node
// BigModelUsage v0.1.0 — GLM Coding Plan 用量油表插件
// 协议: stdio JSON进/JSON出; 零外部依赖(纯node内置模块)
// 数据源: www.bigmodel.cn 内部API (query token直调, 2026-11-27实证)
const https = require('https');
const fs = require('fs');
const path = require('path');

const PLUGIN_DIR = __dirname;
const CONFIG_PATH = path.join(PLUGIN_DIR, 'config.env');
const CACHE_PATH = path.join(PLUGIN_DIR, 'cache.json');
const TOKEN_FALLBACK = 'D:\\VCP\\glm_usage\\token.txt';
const QUOTA_TTL_MS = 5 * 60 * 1000;
const SUB_TTL_MS = 24 * 60 * 60 * 1000;
const API_BASE = 'https://www.bigmodel.cn';

function loadConfig() {
    const cfg = {};
    try {
        const text = fs.readFileSync(CONFIG_PATH, 'utf-8');
        for (const line of text.split(/\r?\n/)) {
            const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
            if (m) cfg[m[1]] = m[2].replace(/^["']|["']$/g, '');
        }
    } catch (e) {}
    return cfg;
}

function getToken() {
    const cfg = loadConfig();
    if (cfg.BIGMODEL_TOKEN) return cfg.BIGMODEL_TOKEN.trim();
    try {
        const text = fs.readFileSync(TOKEN_FALLBACK, 'utf-8');
        const line = text.split(/\r?\n/)[0];
        const eq = line.indexOf('=');
        if (eq > 0) return line.slice(eq + 1).trim();
    } catch (e) {}
    return null;
}

function httpGet(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: 10000 }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve(body));
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('HTTP超时(10s): ' + url.slice(0, 60))); });
        req.on('error', (e) => reject(e));
    });
}

async function fetchJson(endpointPath, token) {
    const url = API_BASE + endpointPath + '?Authorization=' + encodeURIComponent(token);
    const body = await httpGet(url);
    let json;
    try { json = JSON.parse(body); }
    catch (e) { throw new Error('响应非JSON(前120字符): ' + body.slice(0, 120)); }
    if (json.code === 1001 || json.code === 401) {
        throw new Error('TOKEN_EXPIRED: ' + (json.msg || '鉴权失败') + ' — 请重新登录bigmodel.cn, 更新插件目录config.env的BIGMODEL_TOKEN');
    }
    if (json.code !== 200) {
        throw new Error('API错误 code=' + json.code + ': ' + (json.msg || '未知'));
    }
    return json;
}

function readCache() {
    try { return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf-8')); } catch (e) { return null; }
}
function writeCache(data) {
    try { fs.writeFileSync(CACHE_PATH, JSON.stringify(data, null, 1)); } catch (e) {}
}

function fmtTime(ms) {
    if (!ms) return '未知';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function formatResult(data) {
    const lines = [];
    const q = (data.quota && data.quota.data) || {};
    lines.push('=== GLM Coding Plan 油表 ===');
    lines.push('套餐等级: ' + String(q.level || '?').toUpperCase() + '  |  数据时间: ' + fmtTime(data.quotaTimestamp));
    for (const lim of (q.limits || [])) {
        if (lim.type === 'TIME_LIMIT') {
            const used = (lim.currentValue !== undefined) ? lim.currentValue : (lim.usage - (lim.remaining || 0));
            const mcp = (lim.usageDetails || []).map((d) => d.modelCode + '=' + d.usage).join(' ');
            lines.push('MCP额度(unit=' + lim.unit + '): ' + used + '/' + lim.usage + ' 次  ' + (mcp ? '[' + mcp + '] ' : '') + '重置: ' + fmtTime(lim.nextResetTime));
        } else if (lim.type === 'TOKENS_LIMIT') {
            const win = (lim.unit === 3) ? '5h窗口' : (lim.unit === 6 ? '周窗口' : '窗口(unit=' + lim.unit + ',number=' + lim.number + ')');
            lines.push(win + ': 已用 ' + lim.percentage + '%  |  重置: ' + fmtTime(lim.nextResetTime));
        } else {
            lines.push('未知限额类型 ' + lim.type + ': ' + JSON.stringify(lim));
        }
    }
    if (data.sub && data.sub.data && data.sub.data[0]) {
        const s = data.sub.data[0];
        lines.push('订阅: ' + s.productName + ' [' + s.status + ']  |  ' + (s.billingCycle === 'quarterly' ? '季付' : s.billingCycle) + ' ' + s.renewPrice + '元  |  下次续费: ' + s.nextRenewTime + (s.autoRenew ? ' (自动)' : ''));
    }
    lines.push('');
    lines.push('--- quota原始data ---');
    lines.push(JSON.stringify(q, null, 1));
    return lines.join('\n');
}

async function gather(command) {
    const force = (command === 'refresh');
    const cache = readCache();
    const now = Date.now();
    const quotaFresh = !force && cache && cache.quota && (now - cache.quotaTimestamp < QUOTA_TTL_MS);
    const subFresh = cache && cache.sub && (now - cache.subTimestamp < SUB_TTL_MS);
    if (command === 'query' && quotaFresh && subFresh) {
        return { data: cache, fromCache: true };
    }
    const token = getToken();
    if (!token) throw new Error('未找到token: config.env缺BIGMODEL_TOKEN且回退文件不存在: ' + TOKEN_FALLBACK);
    const result = {
        quotaTimestamp: quotaFresh ? cache.quotaTimestamp : now,
        subTimestamp: subFresh ? cache.subTimestamp : now,
        quota: quotaFresh ? cache.quota : null,
        sub: subFresh ? cache.sub : null
    };
    if (!result.quota) result.quota = await fetchJson('/api/monitor/usage/quota/limit', token);
    if (!result.sub) {
        try { result.sub = await fetchJson('/api/biz/subscription/list', token); }
        catch (e) {}
    }
    writeCache(result);
    return { data: result, fromCache: false };
}

async function run(inputData) {
    const args = inputData.trim() ? JSON.parse(inputData) : {};
    const command = args.command || 'query';
    if (command === 'help') {
        return 'BigModelUsage命令: query(默认,5分钟TTL缓存) | refresh(强制刷新) | raw(原始JSON) | help';
    }
    if (command !== 'query' && command !== 'refresh' && command !== 'raw') {
        throw new Error('未知命令: ' + command + ' (支持: query/refresh/raw/help)');
    }
    const r = await gather(command);
    if (command === 'raw') return JSON.stringify(r.data, null, 2);
    return formatResult(r.data) + '\n[来源: ' + (r.fromCache ? '缓存' : '实时拉取') + ']';
}

function emit(output) {
    process.stdout.write(JSON.stringify(output, null, 2));
}

async function main() {
    let inputData = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { inputData += c; });
    process.stdin.on('end', async () => {
        let output;
        try {
            const text = await run(inputData);
            output = { status: 'success', result: { content: [{ type: 'text', text: text }] } };
        } catch (e) {
            const msg = 'BigModelUsage 错误: ' + (e.message || String(e));
            output = { status: 'error', error: msg, result: { content: [{ type: 'text', text: msg }] } };
        }
        emit(output);
    });
}

main().catch((error) => {
    const msg = '未处理的插件错误: ' + (error.message || error);
    emit({ status: 'error', error: msg, result: { content: [{ type: 'text', text: msg }] } });
    process.exit(1);
});