#!/usr/bin/env node
'use strict';

/**
 * test_core.js — VCPToolBox PowerShellExecutor v3.0.1（内核 psExecutorCore 1.4.1）端到端测试
 *
 * 像 Plugin.js 一样使用包装器：spawn `node PowerShellExecutor.js`（cwd = 插件目录），
 * 向 stdin 写入一个 JSON 对象后 end()，把整个 stdout 当作 JSON 解析，断言 {status, result} 与正文。
 * 不需要服务器、不需要登录态；config.env 的值只在内存里读取，从不打印。
 *
 * 后台任务相关（11–11g）覆盖：脱离包装进程存活、自然结束、kill 整树收尾、保姆进程失败路径不伪造成功、
 * taskId 占用保护、开机闸（登记早于开机 → 判结束且永不凭 pid 终止）、管道归属校验（应答 pid ≠ 登记pid → 不判活、不终止）。
 *
 * 错误记录 / 名单 / -File 启动用例（18–21）覆盖：
 *  - 错误记录语义：只有用户真在输出里看到的错误（stderr 错误块，或经 2>&1 并进 stdout 的错误文本）才让 status=error /
 *    errorType=errorRecords；被命令显式压掉的（-ErrorAction SilentlyContinue / 2>$null / 自己 try/catch 处理过）不计入 status，
 *    记为 suppressedErrorCount 并在 notes 里列出；原生命令的 stderr 不算错误记录；退出码始终是进程真实退出码；
 *  - 多条命令：错误按“#命令序号 消息”归因；带回名额（60 组）在各命令之间轮流派、按时间顺序核对，
 *    一条刷屏的命令挤不掉后面命令的错；没排进名额的按条数（记录数）计入总数；stderr 被截断时从 spill 读回全文再核对；
 *  - 核对键与错误块严格配对（消息区以键结尾；一组最多收 n 块）：fill-1 不会配到 fill-10，同键的下一条命令不会被上一组吃掉；
 *  - 拿不准的一律按“报过”处理：对不上的 stderr 错误块归到最后一条命令并注明；$ErrorView 不是 NormalView → 无法逐条核对；
 *    伪造的错误格式文本同样按出错处理；ERR 标记在尾部却解析不出 → fail closed（status=error、数量未知、其余输出不带回）；
 *  - 名单对键入名与别名解析名双重匹配（rm ↔ remove-item，禁止优先于授权）；调用运算符 / 嵌套启动 shell 一律要授权；
 *  - -File 启动方式（spawn 参数、命令文本经 Invoke-Expression 执行所以 $PSCommandPath / $PSScriptRoot 都为空、临时脚本跑完即删、过期清扫）、
 *    不再受 32K 命令行长度限制、非 ASCII 名单项、后台日志里的错误文本为纯文本。
 *
 * 1.2.0 → 1.3.0 改过的断言都对应“用例本身按旧语义写错”的地方（18a/18c/18d/18g/18h/20/21），内核行为没迁就用例；
 * 逐条说明见 D:\VCP\ops\README.md §5。
 *
 * 1.4.0（22–22d）：临时文件保留期（spill 24h、已结束后台任务 7 天、只动 tmp 下名字吻合的文件）、登记表条数上限先清最早已结束的、
 * 登记表写不进去就不启动后台任务。
 *
 * 1.4.1（6c/6d/6e/23）：都是“结果里说了不实的话”的修正，没有改任何执行行为 ——
 *  - 1.4.0 及之前：只要给了 tool_password 且未授权就附一句“当前进程没有可用的 DECRYPTED_AUTH_CODE”，哪怕进程里明明有授权码、只是密码不对
 *    （把人引去查环境），哪怕命令被拒是因为命中 FORBIDDEN，哪怕命令根本不需要授权、已经成功执行了。现在只在“确实因为需要授权而被拒”时解释，
 *    并如实区分“没有授权码”与“有但与密码不一致”；
 *  - stdoutBytes 原来把 stdout 末尾的内部标记行也算了进去（被拒绝的命令 stdout 为空却报 219 字节）。现在只算命令自己的输出。
 *
 * 包装器 meta（断言在 4/7/14/15/18h/18i）：exitCodes（逐命令退出码，只含执行过的；整批未执行 / 超时 = 显式 null）、
 * errorCount / errorCounts（数量未知 = 显式 null，和“没有错误记录”的 0 区分）、suppressedErrorCount / suppressedErrorCounts（>0 才带）。
 *
 * 运行：D:\node\node.exe test_core.js      （exit 0 = 全部 PASS）
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const PLUGIN_DIR = __dirname;
const WRAPPER = path.join(PLUGIN_DIR, 'PowerShellExecutor.js');
const CORE = require('./psExecutorCore');
const AUTH_CODE = `test-code-${process.pid}`;          // 模拟 Plugin.js 注入的解密授权码
const PROBE_DIR = path.join(PLUGIN_DIR, 'tmp', 'test-probe');
const STALE_MIN = 60; // 内核的过期清扫阈值（分钟）：与 psExecutorCore 的 STALE_SCRIPT_MINUTES 对应

const results = [];
const rawStdouts = [];
const wrapperPids = [];
const bgPids = [];                                      // 每个后台任务登记的 pid（v1.1.0 起 = node 保姆进程 pid，powershell 的父）

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function runWrapper(input, { timeoutMs = 150000 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [WRAPPER], {
      cwd: PLUGIN_DIR,
      env: { ...process.env, DECRYPTED_AUTH_CODE: AUTH_CODE },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    wrapperPids.push(child.pid);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch (_) { /* ignore */ } reject(new Error('test harness timeout')); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rawStdouts.push(stdout);
      resolve({ code, stdout, stderr, ms: Date.now() - t0, pid: child.pid });
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

/** 跑包装器并要求 stdout 是合法 JSON（否则本用例直接失败） */
async function call(input, opts) {
  const out = await runWrapper(input, opts);
  let parsed = null;
  let parseError = null;
  try { parsed = JSON.parse(out.stdout); } catch (e) { parseError = `${e.message}; stdout[0..200]=${JSON.stringify(out.stdout.slice(0, 200))}`; }
  return { ...out, parsed, parseError, text: parsed && parsed.result && parsed.result.content ? String(parsed.result.content[0].text) : '' };
}

function psQuote(s) { return `'${String(s).replace(/'/g, "''")}'`; }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 当前以给定父 pid 之一为父的 powershell.exe 进程数（一次 CIM 查询，避免逐个启动 PowerShell 诊断） */
function powershellChildrenOf(pids) {
  const list = (Array.isArray(pids) ? pids : [pids]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!list.length) return 0;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Select-Object -ExpandProperty ParentProcessId) -join ','"],
  { encoding: 'utf8', windowsHide: true });
  const parents = String(r.stdout || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  return parents.filter((p) => list.includes(p)).length;
}

function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (_) { return false; }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function testCase(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, info });
    console.log(`PASS  ${name}  (${Date.now() - t0} ms)${info ? `  — ${info}` : ''}`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, info: e.message });
    console.log(`FAIL  ${name}  (${Date.now() - t0} ms)\n      ${String(e.message).split('\n').join('\n      ')}`);
  }
}

function stdoutSection(text) {
  const m = /--- stdout ---\r?\n([\s\S]*?)(?:\r?\n--- (?:stderr|notes|security|syntax errors|task|error|errors) ---|$)/.exec(text);
  return m ? m[1] : '';
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

async function main() {
  fs.mkdirSync(PROBE_DIR, { recursive: true });
  const probe = (n) => { const p = path.join(PROBE_DIR, n); try { fs.unlinkSync(p); } catch (_) { /* ignore */ } return p; };
  let syntaxProbe, authProbe, authProbe2, authProbe3, spillPath, bgKillPid;

  await testCase('1 simple stdout (JSON only, exit 0, empty stderr)', async () => {
    const r = await call({ command: "'hello'; 1+1" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(r.code === 0, `exit code ${r.code}`);
    assert(r.parsed.status === 'success', `status=${r.parsed.status} error=${r.parsed.error}`);
    assert(r.stderr === '', `stderr 非空: ${JSON.stringify(r.stderr)}`);
    const s = stdoutSection(r.text);
    assert(/^hello\r?\n2/m.test(s), `stdout 段不符: ${JSON.stringify(s)}`);
    assert(/status=success exit=0 time=\d+ms/.test(r.text), 'status 行不符');
    assert(r.parsed.result.meta && r.parsed.result.meta.status === 'success', 'meta 缺失');
    return `time=${/time=(\d+ms)/.exec(r.text)[1]}`;
  });

  await testCase('2 stderr passthrough (separate --- stderr --- section)', async () => {
    const r = await call({ command: "[Console]::Error.WriteLine('ERR-LINE'); 'out-ok'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(r.parsed.status === 'success', `status=${r.parsed.status}`);
    const s = stdoutSection(r.text);
    assert(s.trim() === 'out-ok', `stdout 段应为 out-ok，实际: ${JSON.stringify(s)}`);
    assert(/--- stderr ---\r?\nERR-LINE/.test(r.text), '缺少 --- stderr --- 段或 ERR-LINE');
    assert(r.text.indexOf('--- stdout ---') < r.text.indexOf('--- stderr ---'), '段落顺序错误');
  });

  await testCase('3 non-zero exit → status=error, exit code shown', async () => {
    const r = await call({ command: "'before'; exit 3" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(r.parsed.status === 'success', `插件级 status 应为 success（错误即数据），实际 ${r.parsed.status}`);
    assert(/status=error exit=3 time=\d+ms/.test(r.text), `状态行不符: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(stdoutSection(r.text).trim() === 'before', 'stdout 应包含 before');
    assert(r.parsed.result.meta.exitCode === 3, `meta.exitCode=${r.parsed.result.meta.exitCode}`);
  });

  await testCase('4 syntax error → status=syntax, command NOT executed', async () => {
    syntaxProbe = probe('syntax.txt');
    const r = await call({ command: `'x' + ; New-Item -ItemType File -Force -Path ${psQuote(syntaxProbe)} | Out-Null` });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/status=syntax /.test(r.text), `应为 status=syntax: ${JSON.stringify(r.text.split('\n').slice(0, 2))}`);
    assert(/--- syntax errors ---/.test(r.text), '缺少 --- syntax errors --- 段');
    assert(/未执行/.test(r.text), '缺少“未执行”说明');
    assert(!fs.existsSync(syntaxProbe), '副作用文件被创建：语法错误时命令不应执行');
    assert(r.parsed.result.meta.status === 'syntax', `meta.status=${r.parsed.result.meta.status}`);
    assert(r.parsed.result.meta.exitCodes === null, `语法错误=整批未执行，meta.exitCodes 应为显式 null: ${JSON.stringify(r.parsed.result.meta)}`);
  });

  await testCase('5 forbidden command → rejected (core security list; not executed)', async () => {
    // 包装器故意不接受 stdin 的 security 覆盖（避免外部削弱安全表），而本机 config.env 的 FORBIDDEN_COMMANDS 为空，
    // 因此本用例直接对共享内核断言“禁止表”路径；拒绝 = 命令未执行。
    const p = probe('forbidden.txt');
    const r = await CORE.runCommand({
      command: `Remove-Item -LiteralPath ${psQuote(p)} -ErrorAction SilentlyContinue; Set-Content -LiteralPath ${psQuote(p)} -Value 'x'`,
      pluginDir: PLUGIN_DIR, security: { forbidden: ['Set-Content', 'remove-item'] }, maxOutputBytes: 4096
    });
    assert(r.status === 'rejected', `status=${r.status}`);
    assert(r.errorType === 'forbidden', `errorType=${r.errorType}`);
    assert(Array.isArray(r.matched) && r.matched.length >= 1, 'matched 为空');
    assert(r.exitCode === 0 && r.stdout.trim() === '', '拒绝时不应有输出');
    assert(!fs.existsSync(p), '副作用文件被创建：被禁止的命令不应执行');
    const cfg = CORE.loadConfig(PLUGIN_DIR, process.env);
    return `core-level; config forbidden entries=${cfg.forbidden.length}`;
  });

  await testCase('6 auth-required dynamic form (iex) without password → rejected, NOT executed', async () => {
    authProbe = probe('auth.txt');
    const r = await call({ command: `iex "Set-Content -LiteralPath ${psQuote(authProbe)} -Value 'x'"; 'EXECUTED'` });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/status=rejected /.test(r.text), `应为 status=rejected: ${JSON.stringify(r.text.split('\n').slice(0, 2))}`);
    assert(/--- security ---/.test(r.text) && /reason=auth/.test(r.text), '缺少 --- security --- reason=auth');
    assert(/dynamic:/.test(r.text), '缺少 dynamic: 说明');
    assert(!/EXECUTED/.test(stdoutSection(r.text)), '命令被执行了');
    assert(!fs.existsSync(authProbe), '副作用文件被创建：未授权时命令不应执行');
  });

  await testCase('6b same command with correct tool_password → executed', async () => {
    authProbe2 = probe('auth2.txt');
    const r = await call({ command: `iex "Set-Content -LiteralPath ${psQuote(authProbe2)} -Value 'x'"; 'EXECUTED'`, tool_password: AUTH_CODE });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/status=success exit=0/.test(r.text), `状态行不符: ${JSON.stringify(r.text.split('\n').slice(0, 2))}`);
    assert(stdoutSection(r.text).trim() === 'EXECUTED', 'stdout 应为 EXECUTED');
    assert(fs.existsSync(authProbe2), '授权后命令应已执行');
    const bad = await call({ command: `iex "Set-Content -LiteralPath ${psQuote(authProbe2)} -Value 'y'"`, tool_password: 'wrong-password' });
    assert(/status=rejected /.test(bad.text), '错误密码不应放行');
    return 'wrong password rejected too';
  });

  await testCase('6c wrong tool_password while an auth code IS present → note tells the truth (mismatch, not "no DECRYPTED_AUTH_CODE"); stdoutBytes=0', async () => {
    authProbe3 = probe('auth3.txt');
    const r = await call({ command: `iex "Set-Content -LiteralPath ${psQuote(authProbe3)} -Value 'x'"; 'EXECUTED'`, tool_password: 'wrong-' + AUTH_CODE });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    const meta = r.parsed.result.meta;
    assert(meta.status === 'rejected' && meta.errorType === 'auth', `meta=${JSON.stringify(meta)}`);
    assert(/与 DECRYPTED_AUTH_CODE 不一致，授权未通过/.test(r.text), '进程里有授权码：说明应指出“密码与授权码不一致”');
    assert(!/没有可用的 DECRYPTED_AUTH_CODE/.test(r.text), '进程里有授权码，不能说“没有可用的 DECRYPTED_AUTH_CODE”（1.4.0 及之前的误报）');
    assert(meta.stdoutBytes === 0, `被拒绝的命令没有任何输出，stdoutBytes 应为 0（内部标记行不是命令输出），实际 ${meta.stdoutBytes}`);
    assert(!/EXECUTED/.test(stdoutSection(r.text)) && !fs.existsSync(authProbe3), '命令被执行了');
    return `stdoutBytes=${meta.stdoutBytes}`;
  });

  await testCase('6d NO auth code in the process + a password → rejected, and the note says exactly that', async () => {
    const env = Object.assign({}, process.env); delete env.DECRYPTED_AUTH_CODE;
    const p = probe('auth4.txt');
    const r = await CORE.runCommand({ command: `iex "Set-Content -LiteralPath ${psQuote(p)} -Value 'x'"; 'EXECUTED'`, pluginDir: PLUGIN_DIR, env, tool_password: 'anything' });
    const notes = (r.notes || []).join('\n');
    assert(r.status === 'rejected' && r.errorType === 'auth', `status=${r.status} errorType=${r.errorType}`);
    assert(/没有可用的 DECRYPTED_AUTH_CODE/.test(notes), `应说明进程里没有授权码: ${JSON.stringify(notes)}`);
    assert(!/不一致/.test(notes), `没有授权码时不能说“不一致”: ${JSON.stringify(notes)}`);
    assert(r.stdoutBytes === 0 && !fs.existsSync(p), `stdoutBytes=${r.stdoutBytes}; 副作用文件存在=${fs.existsSync(p)}`);
    return 'core-level';
  });

  await testCase('6e the password note appears ONLY when the rejection is really about authorisation', async () => {
    const env = Object.assign({}, process.env, { DECRYPTED_AUTH_CODE: AUTH_CODE });
    const p = probe('auth5.txt');
    // (a) FORBIDDEN + 错误密码：拒绝原因是禁止表，不该去解释授权（更不能说“密码不一致”误导人去改密码）
    const a = await CORE.runCommand({ command: `Set-Content -LiteralPath ${psQuote(p)} -Value 'x'`, pluginDir: PLUGIN_DIR, env, security: { forbidden: ['set-content'] }, tool_password: 'wrong' });
    const an = (a.notes || []).join('\n');
    assert(a.status === 'rejected' && a.errorType === 'forbidden', `status=${a.status} errorType=${a.errorType}`);
    assert(!/tool_password/.test(an), `命中 FORBIDDEN 时不应出现授权说明: ${JSON.stringify(an)}`);
    assert(!fs.existsSync(p), '被禁止的命令被执行了');
    // (b) 不需要授权的命令 + 错误密码：照常执行，成功的结果上不该挂一句“无法完成授权”
    const b = await CORE.runCommand({ command: "'RAN'", pluginDir: PLUGIN_DIR, env, tool_password: 'wrong' });
    const bn = (b.notes || []).join('\n');
    assert(b.status === 'success' && b.stdout.trim() === 'RAN', `status=${b.status} stdout=${JSON.stringify(b.stdout)}`);
    assert(!/tool_password/.test(bn), `命令本不需要授权，结果上不该有授权说明: ${JSON.stringify(bn)}`);
    // (c) 正确密码 + 需要授权的命令：执行，无说明
    const c = await CORE.runCommand({ command: "iex \"'EXECUTED'\"", pluginDir: PLUGIN_DIR, env, tool_password: AUTH_CODE });
    assert(c.status === 'success' && c.stdout.trim() === 'EXECUTED', `status=${c.status} stdout=${JSON.stringify(c.stdout)}`);
    assert(!/tool_password/.test((c.notes || []).join('\n')), '授权通过时不应有授权说明');
    return 'forbidden / not-auth-required / authorised: no password note';
  });

  await testCase('23 stdoutBytes = bytes of the command\'s own output (internal MULTI / ERR marker lines excluded)', async () => {
    const env = Object.assign({}, process.env, { DECRYPTED_AUTH_CODE: AUTH_CODE });
    const a = await CORE.runCommand({ command: "'hello 中文'", pluginDir: PLUGIN_DIR, env });
    assert(a.status === 'success', `status=${a.status}`);
    assert(a.stdoutBytes === Buffer.byteLength(a.stdout, 'utf8'), `单命令：stdoutBytes=${a.stdoutBytes}，stdout 实际 ${Buffer.byteLength(a.stdout, 'utf8')} 字节`);
    const b = await CORE.runCommand({ commands: ["'abc'", "'def'"], pluginDir: PLUGIN_DIR, env });
    assert(b.status === 'success' && Array.isArray(b.exitCodes) && b.exitCodes.length === 2, `status=${b.status} exitCodes=${JSON.stringify(b.exitCodes)}`);
    assert(b.stdoutBytes === Buffer.byteLength(b.stdout, 'utf8'), `多命令（带 MULTI 标记）：stdoutBytes=${b.stdoutBytes}，stdout 实际 ${Buffer.byteLength(b.stdout, 'utf8')} 字节`);
    const c = await CORE.runCommand({ command: "Write-Error 'e1'; 'out1'", pluginDir: PLUGIN_DIR, env });
    assert(c.status === 'error' && c.errorType === 'errorRecords', `status=${c.status} errorType=${c.errorType}`);
    assert(c.stdoutBytes === Buffer.byteLength(c.stdout, 'utf8'), `带 ERR 标记：stdoutBytes=${c.stdoutBytes}，stdout 实际 ${Buffer.byteLength(c.stdout, 'utf8')} 字节`);
    return `single=${a.stdoutBytes} multi=${b.stdoutBytes} withError=${c.stdoutBytes} (all == delivered stdout)`;
  });

  await testCase('7 timeout → status=timeout in ≤ 8 s, no leftover powershell child', async () => {
    const t0 = Date.now();
    const r = await call({ command: "Start-Sleep 25; 'LATE'", timeoutMs: 3000 });
    const elapsed = Date.now() - t0;
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(r.parsed.result.meta.status === 'timeout', `meta.status=${r.parsed.result.meta.status}`);
    assert(r.parsed.result.meta.exitCodes === null, `超时=没拿到退出码，meta.exitCodes 应为显式 null: ${JSON.stringify(r.parsed.result.meta)}`);
    assert(/status=timeout exit=n\/a/.test(r.text), `状态行不符: ${JSON.stringify(r.text.split('\n').slice(0, 2))}`);
    assert(!/LATE/.test(stdoutSection(r.text)), '超时后不应出现 LATE');
    assert(elapsed <= 8000 && r.ms <= 8000, `耗时 ${elapsed} ms / ${r.ms} ms，应 ≤ 8000 ms`);
    await sleep(300);
    const left = powershellChildrenOf(r.pid);
    assert(left === 0, `wrapper pid ${r.pid} 仍有 ${left} 个 powershell 子进程`);
    return `wrapper ${r.ms} ms`;
  });

  await testCase('8 big output → truncated=true, spill file, head+tail kept', async () => {
    const r = await call({ command: '1..60000 | ForEach-Object { $_ }', maxOutputBytes: 32768 });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(r.parsed.result.meta.truncated === true, 'meta.truncated 应为 true');
    assert(/truncated=true spill=(\S+)/.test(r.text), 'notes 行缺少 truncated=true spill=');
    spillPath = /spill=(\S+)/.exec(r.text)[1];
    assert(fs.existsSync(spillPath), `spill 文件不存在: ${spillPath}`);
    const size = fs.statSync(spillPath).size;
    assert(size > 300000, `spill 文件大小 ${size}`);
    const s = stdoutSection(r.text);
    assert(/^(1\r?\n2\r?\n3\r?\n4)\b/.test(s.trim()), `头部缺失: ${JSON.stringify(s.slice(0, 40))}`);
    assert(/59998\r?\n59999\r?\n60000$/.test(s.trim()), `尾部缺失: ${JSON.stringify(s.slice(-40))}`);
    assert(/truncated: \d+ bytes total/.test(s), '缺少截断提示');
    return `spill ${size} B, kept ${Buffer.byteLength(s)} B`;
  });

  await testCase('9 CJK + emoji roundtrip', async () => {
    const r = await call({ command: "'中文测试 🚀'; [int][char]'中'; '🚀'.Length; [System.Text.Encoding]::UTF8.GetBytes('中').Length" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    const s = stdoutSection(r.text).trim();
    const lines = s.split(/\r?\n/);
    assert(lines[0] === '中文测试 🚀', `第 1 行不符: ${JSON.stringify(lines[0])}`);
    assert(lines[1] === '20013' && lines[2] === '2' && lines[3] === '3', `编码断言不符: ${JSON.stringify(lines)}`);
  });

  await testCase('10 custom cwd honoured', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-cwd-'));
    try {
      const r = await call({ command: '(Get-Location).Path', cwd: dir });
      assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
      assert(/status=success exit=0/.test(r.text), `状态行不符: ${JSON.stringify(r.text.split('\n').slice(0, 2))}`);
      assert(stdoutSection(r.text).trim().toLowerCase() === dir.toLowerCase(), `cwd 不符: ${stdoutSection(r.text).trim()} vs ${dir}`);
      assert(r.parsed.result.meta.status === 'success', 'meta.status');
    } finally { try { fs.rmdirSync(dir); } catch (_) { /* ignore */ } }
  });

  await testCase('11 background run + action=status/read/kill (process really gone)', async () => {
    const taskId = `test-bg-kill-${process.pid}`;
    const start = await call({ command: "Start-Sleep 120; 'DONE'", background: true, taskId });
    assert(!start.parseError, `stdout 不是合法 JSON: ${start.parseError}`);
    assert(/status=background /.test(start.text), `状态行不符: ${JSON.stringify(start.text.split('\n').slice(0, 2))}`);
    assert(/--- task ---/.test(start.text) && new RegExp(`taskId=${taskId}`).test(start.text), '缺少 --- task --- 段');
    const pid = start.parsed.result.meta.pid;
    assert(Number.isInteger(pid) && pid > 0, `pid=${pid}`);
    assert(start.ms < 15000, `后台启动应立即返回，实际 ${start.ms} ms`);
    bgKillPid = pid;
    bgPids.push(pid);
    assert(pidAlive(pid), `后台 pid ${pid} 不在运行`);
    const st = await call({ action: 'status', taskId });
    assert(/taskStatus=running/.test(st.text) && /running=true/.test(st.text), `status 不符: ${JSON.stringify(st.text)}`);
    const rd = await call({ action: 'read', taskId });
    assert(/status=background /.test(rd.text) && /action=read/.test(rd.text), `read 不符: ${JSON.stringify(rd.text.split('\n').slice(0, 6))}`);
    const kl = await call({ action: 'kill', taskId });
    assert(/killed=true/.test(kl.text), `kill 不符: ${JSON.stringify(kl.text)}`);
    let gone = false;
    for (let i = 0; i < 30 && !gone; i++) { await sleep(100); gone = !pidAlive(pid); }
    assert(gone, `后台 pid ${pid} 仍存活`);
    bgKillPid = null;
    const after = await call({ action: 'status', taskId });
    assert(/taskStatus=stopped/.test(after.text) && /running=false/.test(after.text), `kill 后 status 不符: ${JSON.stringify(after.text)}`);
    return `pid ${pid} killed`;
  });

  await testCase('11b background natural exit → read shows output, taskStatus=exited', async () => {
    const taskId = `test-bg-exit-${process.pid}`;
    const start = await call({ command: "'BG-DONE'; Start-Sleep 1", background: true, taskId });
    assert(/status=background /.test(start.text), `状态行不符: ${JSON.stringify(start.text.split('\n').slice(0, 2))}`);
    bgPids.push(start.parsed.result.meta.pid);
    let txt = '';
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const rd = await call({ action: 'read', taskId });
      txt = rd.text;
      if (/BG-DONE/.test(txt) && /taskStatus=(exited|stopped)/.test(txt)) break;
    }
    assert(/BG-DONE/.test(txt), `read 未读到输出: ${JSON.stringify(txt)}`);
    assert(/taskStatus=exited/.test(txt) && /running=false/.test(txt), `taskStatus 不符: ${JSON.stringify(txt)}`);
    assert(/exit=0\b/.test(txt), `自然结束的退出码应为 0: ${JSON.stringify(txt.split('\n').slice(2, 12))}`);
  });

  await testCase('11c background outlives its wrapper: handoff consumed, childPid reported, kill removes both', async () => {
    const taskId = `test-bg-live-${process.pid}`;
    const start = await call({ command: "'LIVE-START'; Start-Sleep 60", background: true, taskId });
    assert(/status=background /.test(start.text), `状态行不符: ${JSON.stringify(start.text.split('\n').slice(0, 2))}`);
    assert(start.code === 0, `启动用的包装进程应以 exit 0 结束，实际 ${start.code}`);
    const pid = start.parsed.result.meta.pid;
    bgPids.push(pid);
    let childPid = 0;
    let failure = null;
    let killText = '';
    try {
      // 走到这里，启动它的那个包装进程已经退出：任务必须还活着（v1.0.0 在此失败）
      assert(pidAlive(pid), `包装进程退出后后台任务 pid ${pid} 已死`);
      const handoffs = fs.readdirSync(path.join(PLUGIN_DIR, 'tmp', 'bg')).filter((f) => f.endsWith('.handoff.json'));
      assert(handoffs.length === 0, `交接文件未被保姆进程删除: ${handoffs.join(',')}`);
      const st = await call({ action: 'status', taskId });
      assert(/taskStatus=running/.test(st.text) && /running=true/.test(st.text), `新包装进程 status 不符: ${JSON.stringify(st.text)}`);
      const m = /childPid=(\d+)/.exec(st.text);
      assert(m, `status 未给出 childPid: ${JSON.stringify(st.text)}`);
      childPid = Number(m[1]);
      assert(childPid !== pid && pidAlive(childPid), `powershell 子进程 ${childPid} 应存活且 ≠ 保姆 pid ${pid}`);
      // PowerShell 5.1 冷启动要几百毫秒：轮询 read 直到命令的输出出现（最多 10 s）
      const t1 = Date.now();
      let txt = '';
      while (Date.now() - t1 < 10000 && !/LIVE-START/.test(stdoutSection(txt))) { await sleep(250); txt = (await call({ action: 'read', taskId })).text; }
      assert(/LIVE-START/.test(stdoutSection(txt)), `10 s 内 read 未读到输出: ${JSON.stringify(txt)}`);
      killText = (await call({ action: 'kill', taskId })).text;
    } catch (e) {
      failure = e;
    } finally {
      // 断言失败也不留活任务
      try { CORE.taskkillTree(pid); } catch (_) { /* ignore */ }
      if (childPid) { try { CORE.taskkillTree(childPid); } catch (_) { /* ignore */ } }
    }
    if (failure) throw failure;
    assert(/killed=true/.test(killText), `kill 不符: ${JSON.stringify(killText)}`);
    let gone = false;
    for (let i = 0; i < 30 && !gone; i++) { await sleep(100); gone = !pidAlive(pid) && !pidAlive(childPid); }
    assert(gone, `kill 后仍有存活进程: 保姆 ${pid} alive=${pidAlive(pid)}, 子进程 ${childPid} alive=${pidAlive(childPid)}`);
    const after = await call({ action: 'status', taskId });
    assert(/taskStatus=stopped/.test(after.text) && /running=false/.test(after.text), `kill 后 status 不符: ${JSON.stringify(after.text)}`);
    return `保姆 ${pid} + 子进程 ${childPid} 已终止`;
  });

  await testCase('11d babysitter failure paths never fake success (spawn-error → exit=1; unreadable/invalid handoff → quiet exit, no leftovers)', async () => {
    const bgDir = path.join(PLUGIN_DIR, 'tmp', 'bg');
    const runSitter = (handoffPath, uuid) => spawnSync(process.execPath, ['-e', CORE.BABYSITTER_SRC, '--', handoffPath, uuid], { cwd: bgDir, windowsHide: true, stdio: 'ignore', timeout: 20000 });
    // A) powershell 起不来：日志里必须有带本任务 uuid 的 spawn-error 行 + exit=1，交接文件被删
    const taskId = `test-bg-sittererr-${process.pid}`;
    const uuidA = `11111111-2222-3333-4444-${String(process.pid).padStart(12, '0')}`;
    const logPath = path.join(bgDir, `${taskId}.log`);
    const hoA = path.join(bgDir, `.${taskId}.ho.json`);
    fs.writeFileSync(hoA, JSON.stringify({ exe: path.join(PLUGIN_DIR, 'no-such-dir', 'powershell.exe'), args: [], cwd: bgDir, env: {}, logPath, textFile: null, uuid: uuidA, taskId, startedAt: new Date().toISOString(), pipe: '' }), 'utf8');
    fs.writeFileSync(logPath, `[VCP bg ${taskId}] started test\n`, 'utf8');
    const a = runSitter(hoA, uuidA);
    assert(a.status === 0, `保姆进程应以 exit 0 结束（真实退出码写日志），实际 ${a.status}/${a.error || ''}`);
    const logA = fs.readFileSync(logPath, 'utf8');
    assert(!fs.existsSync(hoA), 'spawn 失败后交接文件仍残留');
    assert(new RegExp(`\\[VCP bg:${uuidA}\\] spawn-error=`).test(logA), `日志缺少带 uuid 的 spawn-error 行: ${JSON.stringify(logA)}`);
    const factsA = CORE.bgLogFacts({ logPath, uuid: uuidA });
    assert(factsA.exitCode === 1 && factsA.endedAt, `spawn 失败应解析为 exit=1，实际 ${JSON.stringify(factsA)}`);
    assert(logA.indexOf('spawn-error=') < logA.indexOf('exit=1'), `exit 行应写在 spawn-error 之后: ${JSON.stringify(logA)}`);
    // 伪造的“别人家”退出行（uuid 不同）不得被当成本任务的退出依据
    fs.appendFileSync(logPath, `[VCP bg:99999999-9999-9999-9999-999999999999] exit=0 at=2000-01-01T00:00:00.000Z\n`, 'utf8');
    const factsX = CORE.bgLogFacts({ logPath, uuid: uuidA });
    assert(factsX.exitCode === 1 && factsX.endedAt !== '2000-01-01T00:00:00.000Z', '别的 uuid 的退出行被误认: ' + JSON.stringify(factsX));
    // B) 交接文件读不到：最多重试约 2 s 后安静退出，不抛未捕获异常（exit 0），不产生任何文件
    const before = fs.readdirSync(bgDir).length;
    const t0 = Date.now();
    const b = runSitter(path.join(bgDir, `.test-bg-nohandoff-${process.pid}.missing.json`), '');
    const ms = Date.now() - t0;
    assert(b.status === 0, `交接文件不可读时保姆应安静 exit 0，实际 ${b.status}`);
    assert(ms >= 1500 && ms < 15000, `交接文件不可读时的等待应在 ~2 s，实际 ${ms} ms`);
    assert(fs.readdirSync(bgDir).length === before, '交接文件不可读时不应产生文件');
    // C) 交接文件读得到但内容非法（缺 uuid）：立即安静退出（exit 0），且不留下含完整子进程环境的交接文件
    const hoC = path.join(bgDir, `.test-bg-badhandoff-${process.pid}.ho.json`);
    fs.writeFileSync(hoC, JSON.stringify({ exe: 'powershell.exe', args: [], logPath }), 'utf8');
    const c = runSitter(hoC, '');
    assert(c.status === 0, `交接内容非法时保姆应安静 exit 0，实际 ${c.status}/${c.error || ''}`);
    assert(!fs.existsSync(hoC), '交接内容非法时交接文件仍残留');
    assert(fs.readdirSync(bgDir).length === before, '交接内容非法时不应产生文件');
    return `spawn-error→exit=1 OK; unreadable handoff quiet exit after ${ms} ms; invalid handoff removed`;
  });

  await testCase('11e duplicate taskId while running → rejected (A3), original task untouched, taskId reusable after it ends', async () => {
    const taskId = `test-bg-dup-${process.pid}`;
    const start = await call({ command: "'DUP-START'; Start-Sleep 60", background: true, taskId });
    assert(/status=background /.test(start.text), `状态行不符: ${JSON.stringify(start.text.split('\n').slice(0, 2))}`);
    const pid = start.parsed.result.meta.pid;
    bgPids.push(pid);
    try {
      const dup = await call({ command: "'DUP-SECOND'", background: true, taskId });
      assert(dup.parsed && dup.parsed.status === 'error', `重复 taskId 应 status=error，实际 ${dup.parsed && dup.parsed.status}: ${JSON.stringify(dup.text.split('\n').slice(0, 3))}`);
      assert(/taskId 已被运行中的任务占用/.test(String(dup.parsed.error)), `error 不符: ${dup.parsed.error}`);
      assert(dup.code === 0, `exit code ${dup.code}`);
      const st = await call({ action: 'status', taskId });
      assert(/taskStatus=running/.test(st.text) && /running=true/.test(st.text), `原任务 status 不符: ${JSON.stringify(st.text)}`);
      assert(st.parsed.result.meta.pid === pid, `登记被覆盖: pid ${st.parsed.result.meta.pid} ≠ ${pid}`);
      let txt = '';
      for (let i = 0; i < 20 && !/DUP-START/.test(txt); i++) { await sleep(250); txt = (await call({ action: 'read', taskId })).text; }
      assert(/DUP-START/.test(txt) && !/DUP-SECOND/.test(txt), `原任务日志被改写或缺失: ${JSON.stringify(stdoutSection(txt).slice(0, 200))}`);
    } finally { try { await call({ action: 'kill', taskId }); } catch (_) { /* ignore */ } }
    // 任务结束之后同一个 taskId 可以复用
    const reuse = await call({ command: "'DUP-REUSE'", background: true, taskId });
    assert(/status=background /.test(reuse.text), `任务结束后 taskId 应可复用: ${JSON.stringify(reuse.text.split('\n').slice(0, 3))}`);
    bgPids.push(reuse.parsed.result.meta.pid);
    const kl = await call({ action: 'kill', taskId });
    assert(/killed=true/.test(kl.text) && kl.parsed.result.meta.killed === true, `kill 不符: ${JSON.stringify(kl.text)}`);
    return `original pid ${pid} kept, reuse pid ${reuse.parsed.result.meta.pid}`;
  });

  await testCase('11f boot gate: entry older than boot → exited + note, never terminates by pid', async () => {
    const taskId = `test-bg-boot-${process.pid}`;
    const start = await call({ command: "'BOOT-START'; Start-Sleep 60", background: true, taskId });
    assert(/status=background /.test(start.text), `状态行不符: ${JSON.stringify(start.text.split('\n').slice(0, 2))}`);
    const pid = start.parsed.result.meta.pid;
    bgPids.push(pid);
    try {
      // 模拟“登记之后系统重启过”：登记时间早于本次开机；pid/childPid 指向确定存活的无关进程 —— 本测试进程自己。
      // 实现若凭登记 pid 终止，被杀的就是这个测试进程（整份测试随之消失），所以这条断言不需要额外检查对象
      const file = path.join(PLUGIN_DIR, 'tmp', 'bg', 'tasks.json');
      const table = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert(table.tasks[taskId], '登记缺失');
      table.tasks[taskId].startedAt = new Date(Date.now() - os.uptime() * 1000 - 3600 * 1000).toISOString();
      table.tasks[taskId].pid = process.pid;
      table.tasks[taskId].childPid = process.pid;
      fs.writeFileSync(file, JSON.stringify(table, null, 2), 'utf8');
      // 先 kill 再 status：kill 面对的是一条仍为 running 的过期登记（最危险的情形）
      const kl = await call({ action: 'kill', taskId });
      assert(/killed=false/.test(kl.text) && kl.parsed.result.meta.killed === false, `开机闸后 kill 不得终止: ${JSON.stringify(kl.text)}`);
      assert(/系统已重启/.test(kl.text), `kill 缺少系统已重启说明: ${JSON.stringify(kl.text.split('\n').slice(2, 12))}`);
      assert(pidAlive(process.pid), 'unreachable: 测试进程仍存活');
      const st = await call({ action: 'status', taskId });
      // 过期登记已被上一步 kill 结算：status 直接报已结束、不再运行（开机闸说明在 kill 的结果里，见上）
      assert(/taskStatus=exited/.test(st.text) && /running=false/.test(st.text), `开机闸后 status 不符: ${JSON.stringify(st.text)}`);
    } finally {
      // 被判“已结束”的任务其实还活着（模拟重启没有真的发生）：由测试自己收掉，避免残留给用例 17
      try { CORE.taskkillTree(pid); } catch (_) { /* ignore */ }
    }
    return `stale entry settled, pid ${pid} (live sitter) not killed by the tool, cleaned by test`;
  });

  await testCase('11g attribution: pipe answered by a pid ≠ registered sitter pid → not alive, kill refused, nobody killed', async () => {
    const taskId = `test-bg-squat-${process.pid}`;
    const bgDir = path.join(PLUGIN_DIR, 'tmp', 'bg');
    const file = path.join(bgDir, 'tasks.json');
    const logPath = path.join(bgDir, `${taskId}.log`);
    const uuid = `squat-${process.pid}`;
    const spawnInnocent = () => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 60'], { windowsHide: true, stdio: 'ignore' });
    // 两个无关的存活进程：登记里的 pid / childPid，以及冒名应答里自称的 pid 各指向其一 —— 谁都不该被终止
    const innocent = spawnInnocent();
    const innocent2 = spawnInnocent();
    const squatter = net.createServer((c) => { c.end(JSON.stringify({ taskId, uuid, pid: innocent2.pid, childPid: null, startedAt: Date.now(), state: 'running', error: null }) + '\n'); });
    const table = JSON.parse(fs.readFileSync(file, 'utf8'));
    const saved = table.tasks[taskId];
    try {
      table.tasks[taskId] = { taskId, uuid, pid: innocent.pid, childPid: null, pipe: `\\\\.\\pipe\\vcp-psbg-${taskId}`, logPath, textFile: null, commandCount: 1, cmdHash: '0'.repeat(12), cwd: bgDir, startedAt: new Date().toISOString(), state: 'running', exitCode: null, endedAt: null };
      fs.writeFileSync(logPath, `[VCP bg ${taskId}] started ${new Date().toISOString()} cwd=${bgDir} commands=1\n`, 'utf8');
      fs.writeFileSync(file, JSON.stringify(table, null, 2), 'utf8');
      await new Promise((res, rej) => { squatter.once('error', rej); squatter.listen(`\\\\.\\pipe\\vcp-psbg-${taskId}`, res); });
      const kl = await call({ action: 'kill', taskId });
      assert(/killed=false/.test(kl.text) && kl.parsed.result.meta.killed === false, `归属不符时 kill 必须拒绝: ${JSON.stringify(kl.text)}`);
      assert(/pid 与登记不符/.test(kl.text), `kill 缺少归属不符说明: ${JSON.stringify(kl.text.split('\n').slice(2, 14))}`);
      await sleep(300);
      assert(pidAlive(innocent.pid), `登记里的无关 pid ${innocent.pid} 被终止`);
      assert(pidAlive(innocent2.pid), `冒名应答里的无关 pid ${innocent2.pid} 被终止`);
      const st = await call({ action: 'status', taskId });
      assert(/taskStatus=exited/.test(st.text) && /running=false/.test(st.text), `冒名应答不得被判为运行中: ${JSON.stringify(st.text)}`);
    } finally {
      await new Promise((res) => squatter.close(() => res()));
      for (const c of [innocent, innocent2]) { try { c.kill(); } catch (_) { /* ignore */ } }
      const t2 = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved) t2.tasks[taskId] = saved; else delete t2.tasks[taskId];
      fs.writeFileSync(file, JSON.stringify(t2, null, 2), 'utf8');
      try { fs.unlinkSync(logPath); } catch (_) { /* ignore */ }
    }
    return `registered ${innocent.pid}, claimed ${innocent2.pid}: both alive, killed=false`;
  });

  await testCase('12 empty / no command → usage text, {status:error}, exit 0; bad JSON → error', async () => {
    const a = await call({});
    assert(!a.parseError && a.parsed.status === 'error', `{} 应 status=error: ${a.parseError || a.parsed.status}`);
    assert(/缺少必需参数/.test(String(a.parsed.error)), `error 字段不符: ${a.parsed.error}`);
    assert(/用法/.test(a.text) && /command/.test(a.text), '缺少用法文本');
    assert(a.code === 0, `exit code ${a.code}`);
    const b = await call({ command: '   ' });
    assert(b.parsed.status === 'error' && /缺少必需参数/.test(String(b.parsed.error)), '空 command 应报缺少参数');
    const c = await call('{bad json');
    assert(c.parsed.status === 'error' && c.code === 0, `坏 JSON 应 status=error/exit 0: ${c.parsed.status}/${c.code}`);
    const d = await call({ command: "'x'", executionType: 'sideways' });
    assert(d.parsed.status === 'error' && /executionType/.test(String(d.parsed.error)), `非法 executionType 应报错: ${d.parsed.error}`);
  });

  await testCase('13 child env whitelist (no secrets, PATH kept)', async () => {
    const r = await call({ command: '$env:DECRYPTED_AUTH_CODE -eq $null; $env:PATH.Length; @(Get-ChildItem env: | Where-Object { $_.Name -match "PASSWORD|AUTH|CODE|KEY|TOKEN" }).Count' });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    const lines = stdoutSection(r.text).trim().split(/\r?\n/);
    assert(lines[0] === 'True', `DECRYPTED_AUTH_CODE 应不可见，实际第 1 行: ${JSON.stringify(lines[0])}`);
    assert(/^\d+$/.test(lines[1]) && Number(lines[1]) > 0, `PATH 应存在: ${JSON.stringify(lines[1])}`);
    assert(lines[2] === '0', `子进程不应有敏感环境变量: ${JSON.stringify(lines[2])}`);
  });

  await testCase('14 marker lines (__VCP_MULTI__/__VCP_SYNTAX__/__VCP_SEC__) never leak', async () => {
    const r = await call({ command1: "'A1'", command2: "'A2'", command3: "'A3'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    const s = stdoutSection(r.text).trim().split(/\r?\n/);
    assert(s.join(',') === 'A1,A2,A3', `stdout 不符: ${JSON.stringify(s)}`);
    assert(/exitCodes=\[0,0,0\]/.test(r.text), 'exitCodes 应为 [0,0,0]');
    assert(JSON.stringify(r.parsed.result.meta.exitCodes) === '[0,0,0]', `meta.exitCodes 应为 [0,0,0]: ${JSON.stringify(r.parsed.result.meta)}`);
    const leaks = rawStdouts.filter((o) => o.includes('__VCP_'));
    assert(leaks.length === 0, `${leaks.length} 次 stdout 含 __VCP_ 标记: ${JSON.stringify(leaks[0] && leaks[0].slice(0, 200))}`);
    return `${rawStdouts.length} raw stdouts scanned`;
  });

  await testCase('15 multi-command chain keeps variables in one process', async () => {
    const r = await call({ command1: '$x = 21', command2: '$x * 2' });
    assert(stdoutSection(r.text).trim() === '42', `stdout 应为 42: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(/exitCodes=\[0,0\]/.test(r.text), 'exitCodes=[0,0]');
    assert(JSON.stringify(r.parsed.result.meta.exitCodes) === '[0,0]', `meta.exitCodes=[0,0]: ${JSON.stringify(r.parsed.result.meta)}`);
  });

  await testCase('16 legacy executionType=background + timeout cap note', async () => {
    const r = await call({ command: "'cap-ok'", timeoutMs: 999999 });
    assert(/status=success exit=0/.test(r.text) && stdoutSection(r.text).trim() === 'cap-ok', ' capped 运行应成功');
    assert(/timeout 已限制为 \d+ 秒/.test(r.text), '缺少 timeout 上限说明');
    const bg = await call({ command: "'legacy-bg'", executionType: 'background', taskId: `test-legacy-${process.pid}` });
    assert(/status=background /.test(bg.text), `旧写法 executionType=background 应返回后台任务: ${JSON.stringify(bg.text.split('\n').slice(0, 2))}`);
    bgPids.push(bg.parsed.result.meta.pid);
    const kl = await call({ action: 'kill', taskId: `test-legacy-${process.pid}` });
    assert(/status=background/.test(kl.text), 'kill 应成功');
  });

  // ---- v1.3.0：错误记录语义（只算用户真看到的）/ 名单双重匹配 / -File 启动 / 核对键严格配对 ----
  const noClixml = (t) => !/#< CLIXML/i.test(t) && !/_x00[0-9A-F]{2}_/i.test(t) && !/<Objs\b/i.test(t);
  const linesOf = (s) => s.trim().split(/\r?\n/);
  const section = (name, text) => { const m = new RegExp(`--- ${name} ---\\r?\\n([\\s\\S]*?)(?:\\r?\\n--- |$)`).exec(text); return m ? m[1] : null; };
  const linesOfSection = (name, text) => { const s = section(name, text); return s === null ? null : s.split(/\r?\n/).filter((l) => l !== '' && !/^\(共 \d+ 条错误记录/.test(l)); };
  const noInternalPath = (t) => !/[A-Za-z]:\\[^\s]*tmp\\script/i.test(t);
  const noDir = 'C:\\__vcp_no_such_dir_xyz__'; // 约定不存在的路径（只读探测，不产生任何副作用）
  // 直接调内核（不经包装器）：用于要看内核原始字段 / 自定输出上限的用例
  const coreRun = (commands, extra) => CORE.runCommand(Object.assign({ commands, pluginDir: PLUGIN_DIR, env: Object.assign({}, process.env, { DECRYPTED_AUTH_CODE: AUTH_CODE }) }, extra || {}));

  await testCase('18a non-terminating error (Write-Error) → status=error / errorType=errorRecords, exit code kept (0), stdout kept', async () => {
    const r = await call({ command: "'before'; Write-Error 'BOOM-ERR'; 'after'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=0: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'before|after', `stdout 应保留 before/after: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(JSON.stringify(linesOfSection('errors', r.text)) === JSON.stringify(['#1 BOOM-ERR']), `errors 段不符: ${JSON.stringify(r.text)}`);
    // -File 启动后错误首行是「脚本名 : 消息」；内部临时脚本名已净化成 script.ps1
    assert(/^script\.ps1 : BOOM-ERR\r?$/m.test(section('stderr', r.text) || ''), `stderr 段应以错误文本开头: ${JSON.stringify(section('stderr', r.text))}`);
    assert(noInternalPath(r.text), 'stderr 不得泄漏内部临时脚本路径');
    assert(noClixml(r.text), `stderr 是 CLIXML 而非纯文本: ${JSON.stringify(r.text.slice(0, 400))}`);
    assert(/status 记为 error；退出码 0 是进程的真实退出码（非终止性错误不改变它）/.test(r.text), '缺少“非终止性错误”说明');
    const m = r.parsed.result.meta;
    assert(m.status === 'error' && m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[1]' && m.exitCode === 0 && m.suppressedErrorCount === undefined, `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18b cmdlet non-terminating error (Get-ChildItem <missing path>) → errorRecords, message intact, plain-text stderr', async () => {
    const r = await call({ command: `Get-ChildItem -LiteralPath '${noDir}'; 'after-gci'` });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=0: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'after-gci', `命令链应照常执行到最后一行: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(linesOfSection('errors', r.text) && linesOfSection('errors', r.text).length === 1 && /^#1 [^\n]*__vcp_no_such_dir_xyz__/.test(linesOfSection('errors', r.text)[0]), `errors 段应含出错路径: ${JSON.stringify(r.text.slice(0, 700))}`);
    assert(/--- stderr ---\r?\n[^\n]*__vcp_no_such_dir_xyz__/.test(r.text), 'stderr 应含错误原文');
    assert(!/\uFFFD/.test(r.text), '输出含替换字符（编码损坏）');
    assert(noClixml(r.text), `stderr 是 CLIXML 而非纯文本: ${JSON.stringify(r.text.slice(0, 400))}`);
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[1]' && m.exitCode === 0, `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18c NOT errors: -ErrorAction SilentlyContinue + native stderr → status=success; the suppressed one reported (suppressedErrorCount=1)', async () => {
    const r = await call({ command: `Get-ChildItem -LiteralPath '${noDir}' -ErrorAction SilentlyContinue | Out-Null; cmd /c "echo nat-err 1>&2"; 'done'`, tool_password: AUTH_CODE });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=success exit=0 time=\d+ms/m.test(r.text), `显式压掉的错误 / 原生 stderr 不应记成错误: ${JSON.stringify(r.text.split('\n').slice(1, 9))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'done', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(/^nat-err\r?$/m.test(section('stderr', r.text) || ''), '原生命令 stderr 应原样透传');
    assert(section('errors', r.text) === null, '不应出现 --- errors --- 段');
    // 被压掉的错误不得出现在输出流里（--- commands --- 段是命令原文的回显，自然含这个路径，不在检查范围）
    const out = `${section('stdout', r.text) || ''}\n${section('stderr', r.text) || ''}`;
    assert(!/__vcp_no_such_dir/.test(out), '被压掉的错误不得出现在输出流里');
    assert(/另有 1 条错误被命令显式压掉.*不计入 status：#1 找不到路径/.test(r.text), '说明里应列出被压掉的那条');
    const m = r.parsed.result.meta;
    assert(m.errorType === undefined && m.errorCount === 0 && JSON.stringify(m.errorCounts) === '[0]' && m.suppressedErrorCount === 1 && JSON.stringify(m.suppressedErrorCounts) === '[1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18d self-handled try/catch (-ErrorAction Stop) → the user was never shown an error: status=success, suppressed=1, said so in notes', async () => {
    const r = await call({ command: `try { Get-ChildItem -LiteralPath '${noDir}' -ErrorAction Stop | Out-Null } catch { 'handled' }` });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=success exit=0 time=\d+ms/m.test(r.text), `脚本自己处理掉的错误不应记成 status=error: ${JSON.stringify(r.text.split('\n').slice(1, 9))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'handled', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(section('errors', r.text) === null && section('stderr', r.text) === null, '脚本自己处理掉的错误不应出现在 errors / stderr 段');
    assert(/另有 1 条错误被命令显式压掉（-ErrorAction SilentlyContinue \/ 2>\$null \/ 命令自己 try\/catch 处理过等）.*：#1 找不到路径/.test(r.text), '说明里应列出被压掉的那条并提到 try/catch');
    const m = r.parsed.result.meta;
    assert(m.errorType === undefined && m.errorCount === 0 && m.suppressedErrorCount === 1 && JSON.stringify(m.suppressedErrorCounts) === '[1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18e terminating error (throw) in a command chain → exit=1, chain aborted, later commands not run, failing command marked', async () => {
    const r = await call({ command1: "'x'", command2: "throw 'TERM-BOOM'", command3: "'NEVER'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=1 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=1: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'x', `stdout 只应有第一段的输出: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(/命令链在第 2 条发生终止性错误/.test(r.text), '缺少“命令链中断”说明');
    assert(/TERM-BOOM/.test(section('stderr', r.text) || ''), 'stderr 应含异常文本');
    assert(JSON.stringify(linesOfSection('errors', r.text)) === JSON.stringify(['#2 TERM-BOOM']), `errors 段应标出第 2 条命令: ${JSON.stringify(r.text)}`);
    // exitCodes / errorCounts 只含实际执行过的命令：第 3 条没跑，就不占位
    assert(/exitCodes=\[0,1\]/.test(r.text), `exitCodes 应为 [0,1]: ${JSON.stringify(r.text.split('\n').slice(-4))}`);
    const m = r.parsed.result.meta;
    assert(m.errorType === undefined && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[0,1]' && m.exitCode === 1, `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18f errorCounts per command: [0,1,0], exitCodes all 0 → status=error', async () => {
    const r = await call({ command1: "'a'", command2: "Write-Error 'E2'", command3: "'c'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=0: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(/exitCodes=\[0,0,0\]/.test(r.text), 'exitCodes 应为 [0,0,0]');
    assert(linesOf(stdoutSection(r.text)).join('|') === 'a|c', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(/--- errors ---\r?\n#2 E2/.test(r.text), `errors 段应标出第 2 条命令出错: ${JSON.stringify(r.text)}`);
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[0,1,0]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18g 300 errors + $Error full + $Error.Clear(): counts [300,1,0,0]; 60-group quota shared fairly; 2nd command not starved', async () => {
    const r = await call({ command1: "1..300 | ForEach-Object { Write-Error ('fill-' + $_) }", command2: "Write-Error 'AFTER-FULL'", command3: "$Error.Clear()", command4: "'ok'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=0: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'ok', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 301 && JSON.stringify(m.errorCounts) === '[300,1,0,0]', `计数不符（$Error 存满后被挤掉 / 被 Clear 的情形）: ${JSON.stringify(m)}`);
    const errs = linesOfSection('errors', r.text);
    assert(errs.length === 60 && errs[0] === '#1 fill-1' && errs[58] === '#1 fill-59' && errs[59] === '#2 AFTER-FULL', `errors 段应按时间顺序列出 59 组 fill + 第 2 条命令的错: ${JSON.stringify(errs.slice(0, 3))}…${JSON.stringify(errs.slice(-3))}`);
    assert(/\(共 301 条错误记录，这里按同类归并列出 60 组；“#数字”是出错的命令序号，完整文本见 stderr\)/.test(r.text), '应说明总数与列出的组数');
    // 第 3 条命令清空了 $Error：没排进带回名额的 241 条无法逐条核对，按“已报出”计 —— 宁可多报不可漏报
    assert(/有 241 条错误无法逐条核对/.test(r.text), '应说明无法逐条核对的条数');
    assert(!/对不上带回的错误记录/.test(r.text), '不应出现“对不上”的兜底说明');
    assert(!/__VCP_/.test(r.text), '标记行不得泄漏到正文');
  });

  await testCase('18h ERR marker present but unparsable → status=error, never falls back to success, counts unknown (null), no marker leak', async () => {
    // 直接利用脚本内变量伪造一枚“出现了但解析不出”的 ERR 标记，模拟标记行被截断的情形
    const r = await call({ command: "Write-Output ('__VCP_ERR__' + $__uuid + '{broken'); 'after-fake'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `标记解析不出时不得报 success: ${JSON.stringify(r.text.split('\n').slice(1, 6))}`);
    assert(/标记行不完整.*错误数量未知，按出错处理/.test(r.text), '应说明“标记行不完整，错误数量未知，按出错处理”');
    // 标记不得泄漏到输出 / 说明里（--- commands --- 段回显命令原文，不在检查范围）
    const shown = ['stdout', 'stderr', 'errors', 'notes'].map((n) => section(n, r.text) || '').join('\n');
    assert(!/__VCP_/.test(shown), '标记行不得泄漏到正文');
    assert(!/after-fake/.test(shown), '标记行不完整时其余输出不带回（伪造的标记文本不得借正文泄漏）');
    const m = r.parsed.result.meta;
    assert(m.status === 'error' && m.errorType === 'errorRecords' && m.errorCount === null && m.errorCounts === null && m.suppressedErrorCount === undefined, `meta 不符（数量未知 = null）: ${JSON.stringify(m)}`);
  });

  await testCase('18i shown + suppressed in ONE command: only the shown one counts as error; the suppressed one is listed in notes', async () => {
    const r = await call({ command: `Write-Error 'SHOWN-1'; Get-ChildItem -LiteralPath '${noDir}' -ErrorAction SilentlyContinue | Out-Null; 'done'` });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=0: ${JSON.stringify(r.text.split('\n')[1])}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'done', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(JSON.stringify(linesOfSection('errors', r.text)) === JSON.stringify(['#1 SHOWN-1']), `errors 段应只有报出来的那条: ${JSON.stringify(r.text)}`);
    const err = section('stderr', r.text) || '';
    assert(/^script\.ps1 : SHOWN-1\r?$/m.test(err) && !/__vcp_no_such_dir/.test(err), `stderr 应只有报出来的那条: ${JSON.stringify(err.slice(0, 300))}`);
    assert(/另有 1 条错误被命令显式压掉.*不计入 status：#1 找不到路径/.test(r.text), '说明里应列出被压掉的那条');
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[1]' && m.suppressedErrorCount === 1 && JSON.stringify(m.suppressedErrorCounts) === '[1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18j 2>&1 merges the error stream into stdout: | Out-String → user saw it → error; | Out-Null → suppressed → success', async () => {
    const a = await call({ command: `Get-ChildItem -LiteralPath '${noDir}' 2>&1 | Out-String; 'done-a'` });
    assert(!a.parseError, `stdout 不是合法 JSON: ${a.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(a.text), `并进 stdout 的错误用户同样看得到，应为 status=error: ${JSON.stringify(a.text.split('\n').slice(1, 9))}`);
    assert(/__vcp_no_such_dir_xyz__/.test(section('stdout', a.text) || '') && section('stderr', a.text) === null, `错误文本应并进了 stdout: ${JSON.stringify(a.text.slice(0, 500))}`);
    assert(linesOfSection('errors', a.text).length === 1 && /^#1 /.test(linesOfSection('errors', a.text)[0]) && /PowerShell 报出了 1 条错误记录/.test(a.text), `errors 段不符: ${JSON.stringify(a.text.slice(0, 700))}`);
    const b = await call({ command: `Get-ChildItem -LiteralPath '${noDir}' 2>&1 | Out-Null; 'done-b'` });
    assert(!b.parseError, `stdout 不是合法 JSON: ${b.parseError}`);
    assert(/^status=success exit=0 time=\d+ms/m.test(b.text), `被 Out-Null 吞掉的错误用户没看到，应为 status=success: ${JSON.stringify(b.text.split('\n').slice(1, 9))}`);
    assert(linesOf(stdoutSection(b.text)).join('|') === 'done-b' && section('errors', b.text) === null && section('stderr', b.text) === null, `输出不符: ${JSON.stringify(b.text.slice(0, 500))}`);
    assert(/另有 1 条错误被命令显式压掉/.test(b.text), '说明里应列出被压掉的那条');
    const m = b.parsed.result.meta;
    assert(m.errorType === undefined && m.errorCount === 0 && m.suppressedErrorCount === 1 && JSON.stringify(m.suppressedErrorCounts) === '[1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18k stderr error block matching no returned record ($Error.Clear()) → still an error, attributed to the LAST command, said so', async () => {
    const r = await call({ command1: "Write-Error 'H-HIDDEN' 2>$null; $Error.Clear()", command2: "Write-Error 'H-SHOWN'; $Error.Clear()", command3: "'ok'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `清空过 $Error 也漏不掉 stderr 里的错误块: ${JSON.stringify(r.text.split('\n').slice(1, 9))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'ok', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(JSON.stringify(linesOfSection('errors', r.text)) === JSON.stringify(['#3 （stderr 里有 1 处错误格式的输出，对不上带回的错误记录）']), `errors 段不符: ${JSON.stringify(r.text)}`);
    const err = section('stderr', r.text) || '';
    assert(/H-SHOWN/.test(err) && !/H-HIDDEN/.test(err), `stderr 应只有报出来的那条: ${JSON.stringify(err.slice(0, 300))}`);
    assert(/stderr 里有 1 处错误格式的输出对不上带回的错误记录.*按“已报出”处理/.test(r.text), '应说明兜底归因');
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[0,0,1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18l forged error-formatted text on stderr (no error record at all) → treated as an error (conservative direction)', async () => {
    const r = await call({ command: "[Console]::Error.WriteLine('forged: x'); [Console]::Error.WriteLine('    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException'); 'after'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `伪造的错误格式文本不得报 success: ${JSON.stringify(r.text.split('\n').slice(1, 9))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'after', `stdout 应照常带回: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(JSON.stringify(linesOfSection('errors', r.text)) === JSON.stringify(['#1 （stderr 里有 1 处错误格式的输出，对不上带回的错误记录）']), `errors 段不符: ${JSON.stringify(r.text)}`);
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18m $Error.Clear() alone (no error output at all) → success, no error notes, errorCount absent', async () => {
    const r = await call({ command: "'a'; $Error.Clear(); 'b'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=success exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=success: ${JSON.stringify(r.text.split('\n').slice(1, 6))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'a|b', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(section('errors', r.text) === null && section('stderr', r.text) === null, '不应出现 errors / stderr 段');
    assert(!/错误记录|错误格式|压掉/.test(r.text), '不应有任何错误相关说明');
    const m = r.parsed.result.meta;
    assert(m.errorType === undefined && m.errorCount === undefined && m.suppressedErrorCount === undefined, `meta 不应带错误字段: ${JSON.stringify(m)}`);
  });

  await testCase('18n $ErrorView=CategoryView → still an error; cannot be checked line by line and says so', async () => {
    const r = await call({ command: "$ErrorView = 'CategoryView'; Write-Error 'CAT-BOOM'; 'after'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `改了 $ErrorView 也漏不掉错误: ${JSON.stringify(r.text.split('\n').slice(1, 9))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === 'after', `stdout 不符: ${JSON.stringify(stdoutSection(r.text))}`);
    assert(JSON.stringify(linesOfSection('errors', r.text)) === JSON.stringify(['#1 CAT-BOOM']), `errors 段不符: ${JSON.stringify(r.text)}`);
    assert(/有 1 条错误无法逐条核对/.test(r.text), '应说明无法逐条核对');
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 1 && JSON.stringify(m.errorCounts) === '[1]', `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18o more distinct messages than the 60-group quota: total = records (150); rest counted as records, not groups', async () => {
    const r = await call({ command: "1..150 | ForEach-Object { Write-Error ('d-' + $_) }; 'end'" });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=error exit=0 time=\d+ms/m.test(r.text), `状态行应为 status=error exit=0: ${JSON.stringify(r.text.split('\n')[1])}`);
    const errs = linesOfSection('errors', r.text);
    assert(errs.length === 60 && errs[0] === '#1 d-1' && errs[59] === '#1 d-60', `应列出前 60 组: ${JSON.stringify(errs.slice(0, 2))}…${JSON.stringify(errs.slice(-2))}`);
    assert(/\(共 150 条错误记录，这里按同类归并列出 60 组/.test(r.text), '应说明总数与列出的组数');
    assert(/有 90 条错误无法逐条核对/.test(r.text), '没排进名额的 90 条应按条数计入并说明');
    const m = r.parsed.result.meta;
    assert(m.errorType === 'errorRecords' && m.errorCount === 150 && JSON.stringify(m.errorCounts) === '[150]' && m.suppressedErrorCount === undefined, `meta 不符: ${JSON.stringify(m)}`);
  });

  await testCase('18p key/block pairing is strict: fill-1 never pairs with fill-10; a 1-record group never swallows the next command\'s block', async () => {
    const a = await coreRun(['foreach ($n in 1,10,11,12) { Write-Error "q-$n" }', "Write-Error 'x-1'", "Write-Error 'x-1'"]);
    assert(a.status === 'error' && a.errorType === 'errorRecords', `status=${a.status} errorType=${a.errorType}`);
    assert(a.errorCount === 6 && JSON.stringify(a.errorCounts) === '[4,1,1]', `计数不符（同键跨命令被上一组吃掉 / 前缀键误配）: ${JSON.stringify(a.errorCounts)}`);
    assert(JSON.stringify(a.errors) === JSON.stringify(['#1 q-1', '#1 q-10', '#1 q-11', '#1 q-12', '#2 x-1', '#3 x-1']), `errors 不符: ${JSON.stringify(a.errors)}`);
    assert(a.suppressedErrorCount === undefined && !a.notes.some((n) => /对不上|无法逐条/.test(n)), `不应有压掉 / 对不上 / 无法核对的说明: ${JSON.stringify(a.notes)}`);
    // 折行的长消息（超过控制台宽度）与“块前夹杂原生命令的 stderr 输出”同样配得准
    const b = await coreRun(["Write-Error ('W-' + ('长' * 150))", `cmd /c "echo junk-line 1>&2"; Get-ChildItem -LiteralPath '${noDir}'`], { preAuthorized: true });
    assert(b.status === 'error' && b.errorCount === 2 && JSON.stringify(b.errorCounts) === '[1,1]', `status=${b.status} ${JSON.stringify(b.errorCounts)}`);
    assert(/^#1 W-长{20,}/.test(b.errors[0]) && /^#2 找不到路径/.test(b.errors[1]), `归因不符: ${JSON.stringify(b.errors).slice(0, 300)}`);
    assert(b.suppressedErrorCount === undefined && !b.notes.some((n) => /对不上|无法逐条/.test(n)), `不应有压掉 / 对不上 / 无法核对的说明: ${JSON.stringify(b.notes)}`);
    return 'prefix keys, same key across commands, wrapped long message, junk before block';
  });

  await testCase('18q stderr truncated (4K cap) + interleaved commands: spill read-back keeps per-command counts and chronological order', async () => {
    const r = await coreRun(["1..300 | ForEach-Object { Write-Error ('fill-' + $_) }", "Write-Error 'AFTER-FULL'", "Write-Error 'tail'"], { maxOutputBytes: 4096 });
    assert(r.truncated === true && r.status === 'error' && r.errorType === 'errorRecords', `status=${r.status} truncated=${r.truncated}`);
    assert(r.errorCount === 302 && JSON.stringify(r.errorCounts) === '[300,1,1]', `计数不符: ${JSON.stringify(r.errorCounts)}`);
    // 三条命令都有错 → 名额轮流派：58 + 1 + 1（18g 里后两条命令没错，所以是 59 + 1）
    assert(r.errors.length === 60 && r.errors[0] === '#1 fill-1' && r.errors[57] === '#1 fill-58' && r.errors[58] === '#2 AFTER-FULL' && r.errors[59] === '#3 tail', `errors 不符: ${JSON.stringify(r.errors.slice(0, 2))}…${JSON.stringify(r.errors.slice(-3))}`);
    assert(r.suppressedErrorCount === undefined, `截断不得把报出的错误误判成压掉: ${r.suppressedErrorCount}`);
    assert(!r.notes.some((n) => /对不上带回的错误记录/.test(n)), `不应出现“对不上”的兜底说明: ${JSON.stringify(r.notes)}`);
    assert(r.notes.some((n) => /有 242 条错误无法逐条核对/.test(n)), `没排进名额的 241 条 + 名额外的 tail 共 242 条: ${JSON.stringify(r.notes)}`);
    const text = CORE.formatResult(r, 'x');
    assert(!/__VCP_/.test(text) && noInternalPath(text) && noClixml(text), '展示文本不得带标记 / 内部路径 / CLIXML');
    assert(/truncated=true/.test(text), '正文应标明 truncated=true');
  });

  await testCase('19 alias typed-name matching: typed AND alias-resolved names both matched; forbidden wins; list entries not alias-expanded', async () => {
    const run = (command, security, extra = {}) => CORE.runCommand(Object.assign({ command, pluginDir: PLUGIN_DIR, security, maxOutputBytes: 4096, env: Object.assign({}, process.env, { DECRYPTED_AUTH_CODE: AUTH_CODE }) }, extra));
    const pa = probe('alias-a.txt');
    const pb = probe('alias-b.txt');
    const rmThen = (p, tail) => `rm -LiteralPath ${psQuote(p)} -ErrorAction SilentlyContinue; ${tail}`;
    // (a) 名单写 rm、命令也写 rm —— 旧版只比对“别名解析名 remove-item”，于是照样放行
    const a = await run(rmThen(pa, `Set-Content -LiteralPath ${psQuote(pa)} -Value 'x'`), { forbidden: ['rm'] });
    assert(a.status === 'rejected' && a.errorType === 'forbidden', `(a) status=${a.status} errorType=${a.errorType}`);
    assert(a.matched[0] && a.matched[0].typed === 'rm' && a.matched[0].command === 'remove-item', `(a) matched 不符: ${JSON.stringify(a.matched)}`);
    assert(/forbidden: rm（即 remove-item）/.test(CORE.formatResult(a, 'x')), '(a) 正文应同时显示键入名与解析名');
    assert(!fs.existsSync(pa), '(a) 被拒绝的命令不得执行');
    // (b) 名单写本名 Remove-Item（大小写变体）、命令写别名 rm —— 解析名比对（原有行为，回归）
    const b = await run(rmThen(pb, `Set-Content -LiteralPath ${psQuote(pb)} -Value 'x'`), { forbidden: ['Remove-Item'] });
    assert(b.status === 'rejected' && b.errorType === 'forbidden' && b.matched[0].typed === 'rm', `(b) status=${b.status} errorType=${b.errorType}`);
    assert(!fs.existsSync(pb), '(b) 被拒绝的命令不得执行');
    // (c) 名单项带路径与 .exe、大小写不同 → 归一化后按“键入名”命中
    const c = await run('C:\\Windows\\System32\\CMD.EXE /c echo hi', { forbidden: ['c:\\windows\\system32\\cmd.exe'] });
    assert(c.status === 'rejected' && c.errorType === 'forbidden' && c.matched[0].typed === 'cmd', `(c) status=${c.status} errorType=${c.errorType} matched=${JSON.stringify(c.matched)}`);
    // (d) 非禁用命令不误伤；名单项不做别名展开（写 gci 只拦 gci，不拦 Get-ChildItem）——两条都是明确的设计，不是疏漏
    const d1 = await run("Get-Date | Out-Null; 'ok-date'", { forbidden: ['rm'] });
    assert(d1.status === 'success' && d1.stdout.trim() === 'ok-date', `(d1) 误伤: status=${d1.status}`);
    const d2 = await run(`Get-ChildItem -LiteralPath '${noDir}' -ErrorAction SilentlyContinue | Out-Null; 'ok-gci'`, { forbidden: ['gci'] });
    assert(d2.status === 'success' && d2.stdout.trim() === 'ok-gci' && d2.suppressedErrorCount === 1, `(d2) 名单项不应做别名展开: status=${d2.status}`);
    // (e) 授权名单写别名 rm：不给密码 → rejected/auth；密码正确 → 执行
    const pc = probe('alias-c.txt');
    fs.writeFileSync(pc, 'x', 'utf8');
    const rmCmd = rmThen(pc, "'RAN-RM'");
    const e1 = await run(rmCmd, { auth: ['rm'] });
    assert(e1.status === 'rejected' && e1.errorType === 'auth' && e1.auth[0] && e1.auth[0].typed === 'rm', `(e1) status=${e1.status} errorType=${e1.errorType}`);
    assert(/auth-required: rm（即 remove-item）/.test(CORE.formatResult(e1, 'x')), '(e1) 正文应列出授权要求');
    assert(fs.existsSync(pc), '(e1) 未授权不得执行');
    const e2 = await run(rmCmd, { auth: ['rm'] }, { tool_password: AUTH_CODE });
    assert(e2.status === 'success' && e2.stdout.trim() === 'RAN-RM', `(e2) 授权后应执行: status=${e2.status} ${JSON.stringify((e2.stderr || '').slice(0, 200))}`);
    assert(!fs.existsSync(pc), '(e2) 授权后 rm 应真的执行');
    // (f) 禁止优先于授权
    const f = await run(rmCmd, { forbidden: ['rm'], auth: ['remove-item'] });
    assert(f.status === 'rejected' && f.errorType === 'forbidden' && f.needsAuth !== true, `(f) status=${f.status} errorType=${f.errorType}`);
    // (g) 调用运算符 / 嵌套启动 shell 属于动态执行形态：名单为空也一律要授权，授权后照常执行（既有设计）
    const g1 = await coreRun(["& 'C:\\Windows\\System32\\whoami.exe' /user | Out-Null; 'ok-amp'"]);
    assert(g1.status === 'rejected' && g1.errorType === 'auth' && g1.dynamic[0], `(g1) status=${g1.status} errorType=${g1.errorType}`);
    const g2 = await coreRun(["& 'C:\\Windows\\System32\\whoami.exe' /user | Out-Null; 'ok-amp'"], { preAuthorized: true });
    assert(g2.status === 'success' && g2.stdout.trim() === 'ok-amp', `(g2) 授权后应执行: status=${g2.status} ${JSON.stringify((g2.stderr || '').slice(0, 200))}`);
    return 'a–g all matched as designed';
  });

  const scriptDir = path.join(PLUGIN_DIR, 'tmp', 'script');

  await testCase('20 -File launch: $PSCommandPath / $PSScriptRoot both empty under Invoke-Expression (documented); script deleted; stale purged, fresh kept', async () => {
    fs.mkdirSync(scriptDir, { recursive: true });
    const stale = path.join(scriptDir, '00000000-0000-0000-0000-staletest.ps1');
    fs.writeFileSync(stale, "'stale'\n", 'utf8');
    const past = new Date(Date.now() - (STALE_MIN + 1) * 60 * 1000);
    fs.utimesSync(stale, past, past);
    const fresh = path.join(scriptDir, '00000000-0000-0000-0000-freshtest.ps1');
    fs.writeFileSync(fresh, "'fresh'\n", 'utf8');
    try {
      const r = await call({ command: '[bool]$PSCommandPath; [bool]$PSScriptRoot' });
      assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
      // 命令文本是经 Invoke-Expression 跑的：$PSCommandPath / $PSScriptRoot 都为空（内联命令没有“脚本所在目录”，与交互式控制台一致）
      // 1.2.0 的用例把 $PSCommandPath 写成临时脚本路径，与实测相反
      assert(linesOf(stdoutSection(r.text)).join('|') === 'False|False', `$PSCommandPath / $PSScriptRoot 不符: ${JSON.stringify(stdoutSection(r.text))}`);
      const m = r.parsed.result.meta;
      assert(!fs.existsSync(path.join(scriptDir, `${m.requestId}.ps1`)), '跑完后本次脚本文件仍在');
      assert(!fs.existsSync(stale), '超过 60 分钟的残留脚本未被清扫');
      assert(fs.existsSync(fresh), '未过期的脚本被误删');
    } finally { try { fs.unlinkSync(fresh); } catch (_) { /* ignore */ } }
  });

  await testCase('20b spawn args are exactly [-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <existing tmp\\script\\<uuid>.ps1>] on the configured exe', async () => {
    const cp = require('child_process');
    const realSpawn = cp.spawn;
    const seen = [];
    cp.spawn = function (cmd, args) { seen.push({ cmd, args, existed: fs.existsSync(args[args.length - 1]) }); return realSpawn.apply(this, arguments); };
    const resolved = require.resolve('./psExecutorCore');
    delete require.cache[resolved];
    const CORE2 = require('./psExecutorCore');
    cp.spawn = realSpawn;
    assert(CORE2.CORE_VERSION === CORE.CORE_VERSION, `重新加载的内核版本不符: ${CORE2.CORE_VERSION}`);
    const r = await CORE2.runCommand({ command: "'spawn-args-ok'", pluginDir: PLUGIN_DIR, maxOutputBytes: 4096 });
    assert(seen.length === 1, `应恰好 spawn 一次，实际 ${seen.length}`);
    const a = seen[0].args;
    assert(a.length === 6 && a.slice(0, 5).join(' ') === '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File', `spawn 参数不符: ${JSON.stringify(a)}`);
    assert(seen[0].cmd && seen[0].cmd.toLowerCase().endsWith('powershell.exe'), `可执行文件不符: ${seen[0].cmd}`);
    assert(a[5] === path.join(scriptDir, `${r.requestId}.ps1`), `脚本路径不符: ${a[5]}`);
    assert(seen[0].existed, 'spawn 时脚本文件不存在');
    assert(!fs.existsSync(a[5]), '跑完后脚本文件仍在');
    assert(r.status === 'success' && r.stdout.trim() === 'spawn-args-ok', `执行结果不符: status=${r.status}`);
  });

  await testCase('20c command text > 32K (no command-line length limit with -File)', async () => {
    const big = 'x'.repeat(60000);
    const r = await call({ command: `$big = '${big}'; $big.Length; 'big-ok'` });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/^status=success exit=0 time=\d+ms/m.test(r.text), `状态行不符: ${JSON.stringify(r.text.split('\n').slice(1, 6))}`);
    assert(linesOf(stdoutSection(r.text)).join('|') === '60000|big-ok', `stdout 不符: ${JSON.stringify(stdoutSection(r.text).slice(0, 200))}`);
  });

  await testCase('20d non-ASCII list entry: forbidden 「删除」 matches a CJK command name (script file must be UTF-8 with BOM)', async () => {
    const r = await CORE.runCommand({ command: `删除 -LiteralPath ${psQuote(probe('cjk.txt'))}`, pluginDir: PLUGIN_DIR, security: { forbidden: ['删除'] }, maxOutputBytes: 4096 });
    assert(r.status === 'rejected' && r.errorType === 'forbidden', `status=${r.status} errorType=${r.errorType}（脚本无 BOM 时 CJK 名单会变乱码而失配）`);
    assert(r.matched[0] && r.matched[0].command === '删除', `matched 不符: ${JSON.stringify(r.matched)}`);
  });

  const bgErrId = `test-bg-err-${process.pid}`;
  await testCase('21 background: bg log is plain text (no CLIXML) and carries both streams; temp script deleted after natural exit', async () => {
    const r = await call({ command: "Write-Error 'BG-ERR'; Start-Sleep -Milliseconds 800; 'bg-ok'", background: true, taskId: bgErrId });
    assert(!r.parseError, `stdout 不是合法 JSON: ${r.parseError}`);
    assert(/status=background /.test(r.text) && /taskStatus=running/.test(r.text), `启动不符: ${JSON.stringify(r.text.split('\n').slice(1, 6))}`);
    const pid = r.parsed.result.meta.pid;
    bgPids.push(pid);
    let st = '';
    for (let i = 0; i < 80; i++) { await sleep(250); st = (await call({ action: 'status', taskId: bgErrId })).text; if (/taskStatus=exited/.test(st)) break; }
    assert(/taskStatus=exited/.test(st) && /running=false/.test(st), `任务未自然结束: ${JSON.stringify(st.split('\n').slice(1, 9))}`);
    const rd = (await call({ action: 'read', taskId: bgErrId })).text;
    // 后台日志是 stdout / stderr 写进同一个文件带回来的（read 动作只有 stdout 段），不是分开的 stderr 段 —— 1.2.0 的用例写反了
    const log = section('stdout', rd) || '';
    assert(/taskStatus=exited/.test(rd) && /exit=0/.test(rd), `状态不符: ${JSON.stringify(rd.split('\n').slice(1, 10))}`);
    assert(/BG-ERR/.test(log) && /bg-ok/.test(log), `后台日志缺输出: ${JSON.stringify(rd.slice(0, 500))}`);
    assert(section('stderr', rd) === null && section('errors', rd) === null, `read 动作不应另起 stderr / errors 段: ${JSON.stringify(rd.slice(0, 500))}`);
    assert(noClixml(rd) && !/\uFFFD/.test(rd), `后台日志含 CLIXML / 替换字符: ${JSON.stringify(rd.slice(0, 500))}`);
    assert(noInternalPath(rd) && !/__VCP_/.test(rd), `后台日志不得带内部路径 / 标记: ${JSON.stringify(rd.slice(0, 500))}`);
    for (let i = 0; i < 40 && pidAlive(pid); i++) await sleep(100);
    assert(!pidAlive(pid), `任务结束后保姆进程 ${pid} 仍在`);
    assert(!fs.existsSync(scriptDir) || fs.readdirSync(scriptDir).length === 0, `后台任务结束后 tmp\\script 应为空: ${fs.readdirSync(scriptDir).join(', ')}`);
  });

  // ---- v1.4.0：临时文件保留期 / 登记表条数上限 / 登记表写不进去就不启动 ----
  const spillDir = path.join(PLUGIN_DIR, 'tmp', 'spill');
  const bgDir = path.join(PLUGIN_DIR, 'tmp', 'bg');
  const regFile = path.join(bgDir, 'tasks.json');
  const logOf = (id) => path.join(bgDir, `${id}.log`);
  const readReg = () => JSON.parse(fs.readFileSync(regFile, 'utf8'));
  const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
  const restoreReg = (saved) => { if (saved === null) { try { fs.unlinkSync(regFile); } catch (_) { /* ignore */ } } else fs.writeFileSync(regFile, saved, 'utf8'); };
  // 登记表只在测试进程里替换 / 还原：期间没有别的写者（生产路径用的是分布式版目录自己的登记表）
  const withRegistry = async (tasks, fn) => {
    const saved = fs.existsSync(regFile) ? fs.readFileSync(regFile, 'utf8') : null;
    fs.mkdirSync(bgDir, { recursive: true });
    fs.writeFileSync(regFile, JSON.stringify({ version: 1, tasks }, null, 2), 'utf8');
    try { return await fn(); } finally { restoreReg(saved); }
  };
  const bgViaCore = (commands, taskId) => coreRun(commands, { background: true, taskId });
  const waitExited = async (taskId) => { let r; for (let i = 0; i < 80; i++) { r = await coreRun([], { action: 'status', taskId }); if (r.taskStatus !== 'running') break; await sleep(250); } return r; };
  // 一条“早就结束”的假登记：字段齐全，时间按需要改
  const fakeTask = (id, fields) => Object.assign({ taskId: id, uuid: '00000000-0000-4000-8000-000000000000', pid: 999999, childPid: null, pipe: 'x', logPath: logOf(id), commandCount: 1, cmdHash: 'x', cwd: null, startedAt: isoAgo(9 * 86400e3), state: 'exited', exitCode: 0, endedAt: isoAgo(8 * 86400e3) }, fields);
  // 名为 name、命令行含 needle 的进程数（一次 CIM 查询）
  const countProcs = (name, needle) => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter "Name='${name}'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${needle}') }).Count`], { encoding: 'utf8', windowsHide: true });
    return Number(String(r.stdout || '').trim() || 0);
  };

  await testCase('22 spill retention: <id>.<stream>.log older than 24h is purged before a run; fresh ones and other file names are untouched', async () => {
    fs.mkdirSync(spillDir, { recursive: true });
    const mk = (name, mtime) => { const p = path.join(spillDir, name); fs.writeFileSync(p, 'x'); fs.utimesSync(p, mtime / 1000, mtime / 1000); return p; };
    const files = [
      mk('00000000-0000-4000-8000-00000000staleA.stdout.log', Date.now() - 3 * 86400e3),
      mk('00000000-0000-4000-8000-00000000staleB.stderr.log', Date.now() - 3 * 86400e3),
      mk('00000000-0000-4000-8000-00000000freshA.stdout.log', Date.now()),
      mk('keep-me.log', Date.now() - 3 * 86400e3), // 名字格式不吻合：不是内核落的文件，不动
    ];
    try {
      const r = await coreRun(["'purge-probe'"]);
      assert(r.status === 'success' && /purge-probe/.test(r.stdout), `探针命令不符: ${r.status} ${JSON.stringify(r.stderr || r.notes)}`);
      assert(!fs.existsSync(files[0]) && !fs.existsSync(files[1]), '超过 24 小时的 spill 文件没有被清扫');
      assert(fs.existsSync(files[2]) && fs.existsSync(files[3]), '保留期内的 spill 文件 / 名字不吻合的文件被误删');
    } finally { for (const p of files) { try { fs.unlinkSync(p); } catch (_) { /* ignore */ } } }
  });

  await testCase('22b task retention: a finished task older than 7 days (entry + its own log) is removed on the next registry write; a recent one and a running one stay; a log outside tmp\\bg is never deleted', async () => {
    const trig = `test-bg-ret-${process.pid}`;
    const outside = path.join(PROBE_DIR, 'outside.log');
    fs.mkdirSync(PROBE_DIR, { recursive: true });
    fs.writeFileSync(outside, 'keep');
    const mk = {
      old: fakeTask('test-ret-old', {}),
      fresh: fakeTask('test-ret-fresh', { startedAt: isoAgo(3600e3), endedAt: isoAgo(1800e3) }),
      run: fakeTask('test-ret-run', { state: 'running', exitCode: null, endedAt: null }), // 比 7 天老得多，但在跑
      out: fakeTask('test-ret-outside', { logPath: outside }), // 登记表被改动过的情况：日志路径指向别处
    };
    const ids = Object.keys(mk);
    const tasks = {};
    for (const t of Object.values(mk)) tasks[t.taskId] = t; // 登记表以 taskId 为键
    try {
      await withRegistry(tasks, async () => {
        for (const t of Object.values(mk)) fs.writeFileSync(t.logPath, `log ${t.taskId}\n`);
        const st = await bgViaCore(["'ret-probe'"], trig);
        assert(st.status === 'background' && st.taskId === trig, `后台启动不符: ${st.status} ${JSON.stringify(st.notes)}`);
        const done = await waitExited(trig);
        assert(done.taskStatus === 'exited', `触发用的任务没有结束: ${done.taskStatus}`);
        const now = readReg().tasks;
        assert(Object.keys(now).sort().join(',') === ['test-ret-fresh', 'test-ret-run', trig].sort().join(','), `登记表内容不符: ${Object.keys(now).join(',')}`);
        assert(!now['test-ret-old'] && !fs.existsSync(logOf('test-ret-old')), '超过 7 天的已结束任务（登记 + 日志）没有被清掉');
        assert(!!now['test-ret-fresh'] && fs.existsSync(logOf('test-ret-fresh')), '保留期内的已结束任务被误清');
        assert(!!now['test-ret-run'], 'running 的任务按年龄被清掉了');
        assert(!now['test-ret-outside'], '条目本身没有被清');
        assert(fs.existsSync(outside), 'tmp\\bg 之外的文件被删了');
        assert(!!now[trig] && now[trig].state === 'exited', `触发任务自己的登记不符: ${JSON.stringify(now[trig])}`);
      });
    } finally { for (const p of ids.map(logOf).concat([logOf(trig), outside])) { try { fs.unlinkSync(p); } catch (_) { /* ignore */ } } }
  });

  await testCase('22c registry cap: 205 finished + 1 running + 1 new → 200; the oldest finished go first (logs removed), the running one and the new one stay', async () => {
    const trig = `test-bg-cap-${process.pid}`;
    const tasks = {};
    const N = 205;
    for (let i = 0; i < N; i++) { const id = `test-cap-${String(i).padStart(3, '0')}`; tasks[id] = fakeTask(id, { pid: 900000 + i, startedAt: isoAgo(7200e3 - i * 1000), endedAt: isoAgo(3600e3) }); }
    tasks['test-cap-run'] = fakeTask('test-cap-run', { state: 'running', exitCode: null, endedAt: null, startedAt: isoAgo(90000e3) }); // 全表最老，但在跑
    const wrote = [];
    try {
      await withRegistry(tasks, async () => {
        for (const id of ['test-cap-000', 'test-cap-010', 'test-cap-200', 'test-cap-run']) { fs.writeFileSync(logOf(id), 'log\n'); wrote.push(logOf(id)); }
        const st = await bgViaCore(["'cap-probe'"], trig);
        assert(st.status === 'background', `后台启动不符: ${st.status} ${JSON.stringify(st.notes)}`);
        const now = readReg().tasks;
        const ids = Object.keys(now);
        assert(ids.length === 200, `登记表条数应为 200，实际 ${ids.length}`);
        assert(ids.includes('test-cap-run') && ids.includes(trig), '在跑的 / 刚登记的被清掉了');
        for (let i = 0; i < 7; i++) assert(!ids.includes(`test-cap-${String(i).padStart(3, '0')}`), `最老的已结束条目 test-cap-${String(i).padStart(3, '0')} 没被清`);
        for (let i = 7; i < N; i++) assert(ids.includes(`test-cap-${String(i).padStart(3, '0')}`), `没超限的条目 test-cap-${i} 被误清`);
        assert(!fs.existsSync(logOf('test-cap-000')) && fs.existsSync(logOf('test-cap-010')), '被清条目的日志处理不符（000 应删、010 应留）');
        assert(fs.existsSync(logOf('test-cap-run')), '在跑任务的日志被删了');
      });
    } finally { for (const p of wrote.concat([logOf(trig)])) { try { fs.unlinkSync(p); } catch (_) { /* ignore */ } } }
  });

  await testCase('22d background start when the registry cannot be written (tasks.json replaced by a directory) → error/spawn, task NOT started (sitter killed), no *.tmp leftover, its log removed', async () => {
    const id = `test-bg-regfail-${process.pid}`;
    const saved = fs.existsSync(regFile) ? fs.readFileSync(regFile, 'utf8') : null;
    fs.mkdirSync(bgDir, { recursive: true });
    try { fs.unlinkSync(regFile); } catch (_) { /* ignore */ }
    fs.mkdirSync(regFile);
    try {
      const r = await bgViaCore(['Start-Sleep -Seconds 30'], id);
      assert(r.status === 'error' && r.errorType === 'spawn' && r.taskStatus === 'spawn-error' && r.running === false, `应如实报启动失败: ${JSON.stringify([r.status, r.errorType, r.taskStatus, r.running])}`);
      assert(r.pid === null && /登记失败/.test(r.notes.join(' ')), `返回内容不符: ${JSON.stringify([r.pid, r.notes])}`);
      await sleep(500);
      const leftovers = fs.readdirSync(bgDir).filter((n) => /^tasks\.json\..+\.tmp$/.test(n));
      assert(leftovers.length === 0, `登记表写失败后留下半成品: ${leftovers.join(', ')}`);
      assert(!fs.existsSync(logOf(id)), '启动失败后任务日志仍在');
      assert(countProcs('node.exe', id) === 0, '登记失败后保姆进程仍在');
      assert(fs.statSync(regFile).isDirectory(), '测试前提被破坏：tasks.json 应仍是目录');
    } finally {
      try { fs.rmdirSync(regFile); } catch (_) { /* ignore */ }
      restoreReg(saved);
    }
  });

  // ---- 收尾检查 ----
  await testCase('17 no leftover powershell children of any wrapper spawned by this test', async () => {
    if (bgKillPid) { try { CORE.taskkillTree(bgKillPid); } catch (_) { /* ignore */ } }
    await sleep(500);
    // v1.0.0 里 powershell 的父是包装进程；v1.1.0 起是 node 保姆进程 —— 两类父 pid 都要查，且保姆进程自身不得残留
    const total = powershellChildrenOf(wrapperPids.concat(bgPids));
    assert(total === 0, `${total} 个残留 powershell 子进程（wrapper pid: ${wrapperPids.join(',')}; 保姆 pid: ${bgPids.join(',')}）`);
    const liveSitters = bgPids.filter(pidAlive);
    assert(liveSitters.length === 0, `残留后台保姆进程: ${liveSitters.join(',')}`);
    return `${wrapperPids.length} wrapper pids + ${bgPids.length} sitter pids checked, one CIM query`;
  });

  // ---- 清理本测试产生的临时文件 ----
  for (const p of [syntaxProbe, authProbe, authProbe2, authProbe3, path.join(PROBE_DIR, 'auth4.txt'), path.join(PROBE_DIR, 'auth5.txt'), path.join(PROBE_DIR, 'forbidden.txt')]) { if (p) { try { fs.unlinkSync(p); } catch (_) { /* ignore */ } } }
  // 兜底：清掉 PROBE_DIR 里剩下的一切（alias-*.txt / cjk.txt 等），目录必须能被删空
  try { for (const f of fs.readdirSync(PROBE_DIR)) fs.unlinkSync(path.join(PROBE_DIR, f)); } catch (_) { /* ignore */ }
  try { fs.rmdirSync(PROBE_DIR); } catch (_) { /* ignore */ }
  if (spillPath) { try { fs.unlinkSync(spillPath); } catch (_) { /* ignore */ } }
  for (const id of [`test-bg-kill-${process.pid}`, `test-bg-exit-${process.pid}`, `test-bg-live-${process.pid}`, `test-bg-sittererr-${process.pid}`, `test-bg-dup-${process.pid}`, `test-bg-boot-${process.pid}`, `test-bg-squat-${process.pid}`, `test-bg-err-${process.pid}`, `test-legacy-${process.pid}`]) {
    try { for (const f of [path.join(PLUGIN_DIR, 'tmp', 'bg', `${id}.log`), path.join(PLUGIN_DIR, 'tmp', 'bg', `.${id}.handoff.json`)]) fs.unlinkSync(f); } catch (_) { /* ignore */ }
  }
  // v1.3.0+ 用例可能留下的 spill 文件：内核不删保留期（24h）内的文件，测试兜底只清本测试进程启动之后生成的
  try {
    const startedAt = Date.now() - 3600 * 1000;
    for (const dir of [path.join(PLUGIN_DIR, 'tmp', 'spill')]) {
      for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); try { if (fs.statSync(p).mtimeMs >= startedAt) fs.unlinkSync(p); } catch (_) { /* ignore */ } }
    }
  } catch (_) { /* ignore */ }
  // 登记表里本套测试留下的条目（含以前几次运行留下的 test-bg-* / test-legacy-*）：测试自己清，不等 7 天保留期
  try {
    const t = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    let removed = 0;
    for (const id of Object.keys(t.tasks || {})) {
      if (!/^test-(bg|legacy|ret|cap)-/.test(id)) continue;
      delete t.tasks[id]; removed++;
      try { fs.unlinkSync(logOf(id)); } catch (_) { /* ignore */ }
    }
    if (removed) fs.writeFileSync(regFile, JSON.stringify(t, null, 2), 'utf8');
  } catch (_) { /* ignore */ }
  // 22b 的夹具条目在用例里随登记表还原而不在表里了：它们的日志按文件名兜底清掉（只认 test-* 前缀）
  try {
    for (const f of fs.readdirSync(path.join(PLUGIN_DIR, 'tmp', 'bg'))) {
      if (!/^test-(bg|legacy|ret|cap)-/.test(f)) continue;
      try { fs.unlinkSync(path.join(PLUGIN_DIR, 'tmp', 'bg', f)); } catch (_) { /* ignore */ }
    }
  } catch (_) { /* ignore */ }

  // ---- 汇总 ----
  const failed = results.filter((x) => !x.ok);
  console.log('');
  console.log('case'.padEnd(80), 'result', '   ms');
  for (const r of results) console.log(r.name.padEnd(80), r.ok ? 'PASS ' : 'FAIL ', String(r.ms).padStart(6));
  console.log('');
  console.log(`${results.length - failed.length}/${results.length} passed${failed.length ? `, FAILED: ${failed.map((f) => f.name).join(' | ')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('TEST HARNESS ERROR', e); process.exit(2); });
