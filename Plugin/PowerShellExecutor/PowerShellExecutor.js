#!/usr/bin/env node
'use strict';

/**
 * PowerShellExecutor.js — v3.0.1 · thin stdio wrapper over psExecutorCore.js (Windows PowerShell 5.1)
 *
 * EN
 *   One process per tool call. Read ONE JSON object from stdin, delegate everything to the shared
 *   oneshot core (fresh `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <tmp\script\<uuid>.ps1>` per request,
 *   UTF-8 byte-identical transport, AST syntax/security pre-check BEFORE anything executes, timeout
 *   with process-tree kill, output spill + head/tail retention, detached background tasks) and
 *   write exactly ONE JSON object to stdout:
 *       { status:'success', result:{ content:[{type:'text',text}], meta:{…} } }
 *           → every command-level outcome (success / error / timeout / syntax / rejected / background):
 *             errors are data, the AI sees status, exit code and output in the text.
 *       { status:'error', error:'<reason>', result:{ content:[{type:'text',text}] } }
 *           → only when the request itself is unusable (unreadable JSON, no command/action, bad args).
 *   Exit code is 0 in both cases so the host (Plugin.js) never discards the explanation.
 *
 *   stdin: work starts as soon as ONE complete JSON object has arrived (on Windows pipes EOF only reaches this
 *   process after the host's next event-loop turn, so it must not be a precondition); 15 s idle fallback for
 *   hosts that write but never end(); 60 s "no request at all" guard so a crashed host does not leave this
 *   process waiting for the host's 600 s kill.
 *
 * CN
 *   每次工具调用一个进程：从 stdin 读取一个 JSON 对象，全部交给共享的一次性执行内核
 *   （每次请求新起 powershell.exe，UTF-8 字节级一致传输，执行前先做 AST 语法/安全检查，超时整树击杀，
 *   输出溢写盘并保留首尾，后台任务 detached），stdout 只输出一个 JSON 对象：
 *       所有命令级结果（成功 / 非零退出 / 超时 / 语法错误 / 被拒绝 / 后台任务）都用 status:'success'，错误即数据；
 *       只有请求本身不可用（JSON 不可读、缺 command/action、参数非法）才用 status:'error'。
 *   两种情况退出码均为 0，宿主不会丢弃说明文字。
 *   stdin：收到一个完整 JSON 对象就立刻开工（Windows 管道上的 EOF 要等宿主事件循环的下一轮才送达，不能拿它当开工前提）；
 *         对端写了却不 end() → 空闲 15 秒按已收到的内容处理；一直一个字节都不写 → 60 秒后如实报错退出。
 *
 *   stdin 字段（兼容旧版）：command | commands[] | command1..N、executionType('blocking'|'background')、
 *   tool_password（别名 password；旧版 requireAdmin 为字符串时视作密码）
 *   新增：background(bool)、taskId、action('status'|'read'|'kill')、readBytes、maxOutputBytes、
 *         timeout(秒,≤600) / timeoutMs(毫秒)、cwd
 *   安全：stdin 永远不能设置 preAuthorized 或 security 覆盖（只有测试/分布式版的人类确认路径可以）。
 */

const fs = require('fs');
const path = require('path');
const core = require('./psExecutorCore');

const PLUGIN_VERSION = '3.0.1';
const HOST_KILL_MARGIN_MS = 30000; // 宿主 Plugin.js 到 communication.timeout 会 SIGKILL 本进程并丢弃输出，内核超时必须更短
const STDIN_IDLE_MS = 15000;       // 对端写了却不 end()：空闲这么久就按已收到的内容处理
const STDIN_EMPTY_MS = 60000;      // 对端一直一个字节都不写（宿主崩溃 / 卡死）：主动报错退出，不等宿主 600 秒后强杀

const USAGE = [
  `PowerShellExecutor v${PLUGIN_VERSION}（一次性执行，无持久会话）`,
  '未收到可执行的请求。用法：stdin 传入一个 JSON 对象，stdout 返回 {status,result} JSON。',
  '  {"command":"Get-ChildItem $env:USERPROFILE | Select-Object -First 5"}',
  '  {"command1":"$x=1","command2":"$x+1"}   或 {"commands":["…","…"]}      ← 多命令在同一进程顺序执行，变量可延续',
  '  {"command":"Start-Sleep 600","background":true}                      ← 立即返回 taskId（旧版写法 executionType:"background" 等价）',
  '  {"action":"status|read|kill","taskId":"bg-xxxx","readBytes":8192}    ← 管理后台任务',
  '可选字段：cwd、timeout(秒,≤600,默认 570) / timeoutMs(毫秒)、maxOutputBytes(默认 262144)、',
  '          tool_password(敏感命令授权码；命中 FORBIDDEN_COMMANDS 的命令永远拒绝、不会执行)',
].join('\n');

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function toBool(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0 || v == null) return false;
  return /^(true|1|yes|on)$/i.test(String(v).trim());
}

/** command → commands[] → command1..N（遇缺口停止，与旧版一致）；空串忽略 */
function collectCommands(args) {
  const list = [];
  const push = (v) => {
    if (v === undefined || v === null) return;
    const s = typeof v === 'string' ? v : String(v);
    if (s.trim() !== '') list.push(s);
  };
  if (Array.isArray(args.commands)) args.commands.forEach(push);
  else push(args.commands);
  push(args.command);
  for (let i = 1; i < 1000; i++) {
    if (args[`command${i}`] === undefined) break;
    push(args[`command${i}`]);
  }
  return list;
}

function hostTimeoutMs() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'plugin-manifest.json'), 'utf8'));
    const t = Number(m && m.communication && m.communication.timeout);
    if (Number.isFinite(t) && t > 0) return t;
  } catch (_) { /* fall through */ }
  return 600000;
}

function metaOf(r) {
  return {
    status: r.status, exitCode: r.exitCode, durationMs: r.durationMs, truncated: !!r.truncated,
    spillPath: r.spillPath || null, stdoutBytes: r.stdoutBytes, stderrBytes: r.stderrBytes,
    requestId: r.requestId || null, taskId: r.taskId || null, taskStatus: r.taskStatus || null,
    running: r.running === undefined ? null : !!r.running, pid: r.pid || null,
    // 后台任务补充字段（供程序化消费，不必解析正文）：powershell 子进程 pid；action=kill 的 killed；错误类别；
    // errorType=errorRecords 时带 errorCount / errorCounts（确实报给了用户的 PowerShell 错误记录数、逐命令条数；消息本体在正文）；
    // 被命令显式压掉、不计入 status 的错误另记 suppressedErrorCount / suppressedErrorCounts
    childPid: r.childPid || null,
    killed: typeof r.killed === 'boolean' ? r.killed : undefined,
    errorType: r.errorType || undefined,
    // 数量未知（ERR 标记行不完整）时内核给的是 null —— 原样带出，不和“没有错误记录”的字段缺省混为一谈
    errorCount: Number.isInteger(r.errorCount) ? r.errorCount : (r.errorCount === null ? null : undefined),
    errorCounts: Array.isArray(r.errorCounts) ? r.errorCounts : (r.errorCounts === null ? null : undefined),
    // 逐命令退出码（同 errorCounts：只含实际执行过的命令；整批没跑 / 中止时内核给 null，原样带出）
    exitCodes: Array.isArray(r.exitCodes) ? r.exitCodes : (r.exitCodes === null ? null : undefined),
    suppressedErrorCount: Number.isInteger(r.suppressedErrorCount) && r.suppressedErrorCount > 0 ? r.suppressedErrorCount : undefined,
    suppressedErrorCounts: Array.isArray(r.suppressedErrorCounts) && r.suppressedErrorCount > 0 ? r.suppressedErrorCounts : undefined
  };
}

function emit(obj) {
  const fallback = setTimeout(() => process.exit(0), 2000);
  process.stdout.write(JSON.stringify(obj) + '\n', () => { clearTimeout(fallback); process.exit(0); });
}

function fail(text, error) {
  emit({ status: 'error', error: error || text.split('\n')[0], result: { content: [{ type: 'text', text }] } });
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function run(raw) {
  let args = {};
  if (raw && raw.trim()) {
    try { args = JSON.parse(raw); } catch (e) { return fail(`${USAGE}\n\n--- error ---\nstdin 不是合法 JSON: ${e.message}`, `stdin 不是合法 JSON: ${e.message}`); }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return fail(`${USAGE}\n\n--- error ---\nstdin JSON 必须是一个对象`, 'stdin JSON 必须是一个对象');
  }
  const commands = collectCommands(args);
  const action = (args.action === undefined || args.action === null || args.action === '') ? undefined : String(args.action).trim().toLowerCase();
  if (commands.length === 0 && !action) return fail(USAGE, '缺少必需参数: 必须提供 "command" / "command1".. 或 action(status|read|kill)+taskId');

  // 旧版 executionType → 新版 background
  let background = toBool(args.background);
  if (args.executionType !== undefined && args.executionType !== null && args.executionType !== '') {
    const et = String(args.executionType).trim().toLowerCase();
    if (et !== 'blocking' && et !== 'background') return fail(`${USAGE}\n\n--- error ---\n无效的参数: executionType。必须是 "blocking" 或 "background"。`, '无效的参数: executionType。必须是 "blocking" 或 "background"。');
    background = background || et === 'background';
  }

  // 密码：tool_password | password | 旧版 requireAdmin（仅字符串；布尔 true 不再被当作密码）
  let password = args.tool_password !== undefined ? args.tool_password : (args.password !== undefined ? args.password : undefined);
  if (password === undefined && typeof args.requireAdmin === 'string' && args.requireAdmin.trim()) password = args.requireAdmin;

  // 超时：timeout(秒) / timeoutMs(毫秒)；必须短于宿主的 communication.timeout
  let timeoutMs;
  if (args.timeoutMs !== undefined && args.timeoutMs !== null && args.timeoutMs !== '') timeoutMs = Number(args.timeoutMs);
  else if (args.timeout !== undefined && args.timeout !== null && args.timeout !== '') timeoutMs = Number(args.timeout) * 1000;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) return fail(`${USAGE}\n\n--- error ---\n无效的参数: timeout/timeoutMs 必须是正数（秒 / 毫秒）。`, '无效的参数: timeout/timeoutMs 必须是正数（秒 / 毫秒）。');
  const notes = [];
  const capMs = Math.min(core.DEFAULT_TIMEOUT_MS, hostTimeoutMs() - HOST_KILL_MARGIN_MS);
  if (timeoutMs !== undefined && timeoutMs > capMs) { timeoutMs = capMs; notes.push(`timeout 已限制为 ${Math.round(capMs / 1000)} 秒（宿主会在 ${Math.round(hostTimeoutMs() / 1000)} 秒后强制结束本进程）`); }

  const cfg = core.loadConfig(__dirname, process.env);
  core.purgeSensitiveEnv(process.env, { keys: cfg.sensitiveKeys, scope: 'plugin' }); // 验证码已驻留 cfg 内存，环境变量即删

  const opts = { cwd: args.cwd, timeoutMs, background, taskId: args.taskId, action, readBytes: args.readBytes, maxOutputBytes: args.maxOutputBytes, password, config: cfg, pluginDir: __dirname };
  if (commands.length === 1) opts.command = commands[0];
  else if (commands.length > 1) opts.commands = commands;

  let r;
  try { r = await core.runCommand(opts); } catch (e) {
    if (e && e.isArgError) return fail(`${USAGE}\n\n--- error ---\n${e.message}`, e.message);
    throw e;
  }
  if (notes.length) r.notes.push(...notes);

  const title = (r.status === 'background') ? 'PowerShell 后台任务' : 'PowerShell 执行结果';
  const lines = core.formatResult(r, `${title} (v${PLUGIN_VERSION})`).split('\n');
  if (commands.length) lines.splice(2, 0, '--- commands ---', ...commands.map((c, i) => `[${i + 1}] ${c.length > 300 ? `${c.slice(0, 300)}…` : c}`));
  return emit({ status: 'success', result: { content: [{ type: 'text', text: lines.join('\n') }], meta: metaOf(r) } });
}

/**
 * buf 是否已经是一个完整的 JSON 对象 / 数组。
 * 对象和数组不存在「本身也是合法 JSON 的真前缀」（截断处要么括号没闭合，要么在没结束的字符串里），
 * 所以一旦能解析，就说明整份请求已到齐，可以不必等 EOF 直接开工。
 */
function isCompleteJson(buf) {
  const s = buf.trim();
  const c = s.charCodeAt(0);
  if (c !== 0x7b && c !== 0x5b) return false; // '{' '['
  try { JSON.parse(s); return true; } catch (_) { return false; }
}

/**
 * 读 stdin 直到请求到齐。三种结束方式，谁先到算谁：
 *   1) 收到一个完整 JSON 对象 → 立刻开工。EOF 在 Windows 管道上要等宿主事件循环转到下一轮才真正送达
 *      （宿主忙的时候会晚几秒甚至更久），没必要为一个已经到齐的请求去等它；
 *   2) end / error / 写了却迟迟不 end（空闲 STDIN_IDLE_MS）→ 按已收到的内容处理（不完整的 JSON 会在 run() 里如实报错）；
 *   3) 一个字节都没有（宿主崩溃 / 卡死）→ STDIN_EMPTY_MS 后如实报「没收到请求」并退出。
 */
function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let buf = '';
    let settled = false;
    let idle = null;
    let empty = null;
    const detach = () => {
      // 对端可能还没 end()：停止读取并放开事件循环，本进程写完结果就能退出。
      // 不 destroy —— 那会让宿主那头的正常 end() 收到 EPIPE 噪声。
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', done);
      process.stdin.removeListener('error', done);
      process.stdin.pause();
      if (typeof process.stdin.unref === 'function') process.stdin.unref();
    };
    const done = () => {
      if (settled) return;
      settled = true;
      if (idle) clearTimeout(idle);
      if (empty) clearTimeout(empty);
      detach();
      resolve(buf);
    };
    const onData = (d) => {
      if (settled) return;
      buf += d;
      if (empty) { clearTimeout(empty); empty = null; }
      if (idle) clearTimeout(idle);
      idle = setTimeout(done, STDIN_IDLE_MS);
      if (isCompleteJson(buf)) done();
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    empty = setTimeout(() => {
      if (settled) return;
      settled = true;
      detach();
      resolve({ raw: '', noRequest: true });
    }, STDIN_EMPTY_MS);
    process.stdin.resume();
  });
}

async function main() {
  let finished = false;
  const guard = (e) => {
    if (finished) return;
    finished = true;
    const msg = e && e.stack ? e.stack : String(e);
    fail(`=== PowerShell 执行结果 (v${PLUGIN_VERSION}) ===\n--- error ---\n内部错误: ${msg}`, `内部错误: ${e && e.message ? e.message : e}`);
  };
  process.on('unhandledRejection', guard);
  process.on('uncaughtException', guard);
  try {
    const input = await readStdin();
    if (typeof input === 'string') await run(input);
    else fail(`${USAGE}\n\n--- error ---\nstdin 在 ${Math.round(STDIN_EMPTY_MS / 1000)} 秒内没有收到任何请求（宿主没有写入参数），本进程主动退出，不再占用进程。`, 'stdin 没有收到任何请求');
    finished = true;
  } catch (e) { guard(e); }
}

if (require.main === module) main();

module.exports = { PLUGIN_VERSION, USAGE, collectCommands, run };
