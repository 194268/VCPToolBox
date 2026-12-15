'use strict';
/*
 * SHARED CORE v1.4.1 — keep identical in both plugin dirs
 *
 * psExecutorCore —— 无状态 oneshot PowerShell 执行内核
 * （VCPToolBox stdio 版与 VCPDistributedServer 直连版共用同一份代码，只做薄协议封装）
 *
 * 设计要点：
 *   1. 无状态：每条请求 spawn 一个全新的 powershell.exe
 *      (-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <plugin>/tmp/script/<uuid>.ps1)，
 *      不用 PTY，没有持久会话。脚本文件 UTF-8 带 BOM、跑完即删（另有 1 小时过期清扫兜底）。
 *      命令文本经 UTF-8 Base64 原样送入脚本（解码后逐字节相同，不做反引号/引号转义）。
 *      用 -File 而不用 -EncodedCommand：5.1 的 -EncodedCommand 会把 stderr 序列化成 CLIXML（人读不了、-OutputFormat Text
 *      也压不住），-File 给的是与控制台一致的纯文本错误；且不再受 32K 命令行长度限制。
 *   2. 编码前导：脚本开头设置 UTF-8 全家桶（Console 输出/输入、$OutputEncoding、chcp 65001、$PSDefaultParameterValues）。
 *      执行前先对整段命令做 Parser::ParseInput 语法检查，有语法错误则不执行，返回 status='syntax'。
 *   3. 退出码：单命令脚本末尾 exit <code>（$LASTEXITCODE 非零则取之，否则看 $?）；
 *      多命令在同一进程内顺序执行，每条后记录退出码并重置 $global:LASTEXITCODE，
 *      最后以 __VCP_MULTI__<uuid><json> 标记行输出到 stdout 末尾再 exit。内核只接受带本次 UUID 的标记行。
 *   4. 错误即数据：内核不因命令级失败 reject；status ∈ success | error | timeout | background | syntax | rejected。
 *      status='error' 当且仅当退出码非 0，或命令把错误记录报到了 stderr（后者 errorType='errorRecords'，退出码保持真实值）。
 *      $? 在 Invoke-Expression 之后恒为 True，不能作为命令成败的依据：每条命令执行后数 $Error 的增量
 *      （$Error 是“最新在前”的列表：新记录在 [0..n-1]，时间顺序 = 索引从大到小）。
 *      但“进了 $Error”不等于“用户看到了”：-ErrorAction SilentlyContinue、2>$null、脚本自己 try/catch 掉的错误都进 $Error
 *      而不出现在 stderr。所以脚本把每条错误记录的核对键（消息去空白后的前若干字符）按时间顺序经 __VCP_ERR__<uuid><json>
 *      带回，内核把 stderr（必要时连同 stdout）切成错误块、去空白后按游标顺序比对：比对到的 = 确实报给了用户 → 计入 errorCount / status；
 *      比对不到的 = 被显式压掉 → 只记 suppressedErrorCount，不改 status。stderr 里有对不上任何记录的错误块也算报过
 *      （命令清空过 $Error、改过 $ErrorView、嵌套的子 PowerShell 报错）。拿不准的一律按“报过”处理（保守方向）：
 *      输出被截断且 spill 读不回、没排进带回名额的条数（名额在各命令之间轮流派，一条刷屏的命令挤不掉后面命令的错）、
 *      $ErrorView 不是 NormalView、标记行解析不出。
 *      核对键与 stderr 按同一张空白表去空白（.NET \s + U+FEFF），控制台折行、行首缩进都不影响。
 *      SEC / SYNTAX / ERR 标记“出现了却解析不出”一律 fail-closed（rejected / syntax / error），绝不退回 success；
 *      标记行只要出现就从 stdout 剥掉，绝不外泄。
 *   4c. 结果的 stdoutBytes 只算命令自己的输出：内部标记行不是命令的输出，不计入（被拒绝的命令 stdout 为空 → 0 字节）。
 *      stderrBytes 是子进程 stderr 管道收到的字节数（净化前的原始量）。两者都是“实际产出量”，截断时大于结果里留下的文本。
 *   4b. stderr 净化：PowerShell 报错时会带出内部临时脚本的真实路径和包装器自己的调用行（Invoke-Expression 那一帧），
 *      对用户既无意义又泄露目录结构。结果里的 stderr / 后台日志把路径换成中性的 script.ps1，并去掉包装器帧的位置块；
 *      用户自己代码的位置（“所在位置 行:N”）原样保留。
 *   5. 超时：到点 taskkill /T /F 整树击杀，status='timeout' 并返回已捕获的部分输出。默认 570s，上限 600s。
 *   6. 完成：以子进程 'exit' 事件 + 2s 排空宽限期判定（不用 'close'，孙进程可能继承句柄）。
 *      stdout/stderr 各自限幅（默认 256KiB），超出部分落盘 <plugin>/tmp/spill/<uuid>.<stream>.log，
 *      结果只保留头 16KiB + 尾 16KiB，truncated=true。spill 文件不是执行必需品（结果里的 spillPath 供调用方事后读全文），
 *      保留 24 小时，之后在下一次执行前清扫。
 *   6b. 临时文件保留期（每次执行前顺手清扫，只动 <plugin>/tmp 下、名字格式吻合的文件）：
 *      script 残留脚本 1 小时；spill 截断全文 24 小时；已结束后台任务的登记 + 日志自结束起 7 天（登记表每次写入时清）。
 *      留着它们只为“事后还能查”，没有保留期就是只增不减的磁盘占用。
 *   7. 流式：onChunk({stream:'stdout'|'stderr', chunk}) 供 GUI 转发。
 *   8. 真后台：background:true → 起一个 detached 的 node “保姆”进程（脚本内嵌于 BABYSITTER_SRC），
 *      由它以 windowsHide 新建隐藏控制台并启动 powershell（Windows PowerShell 5.1 需要控制台；控制台归创建它的
 *      进程所有，一次性包装进程一退控制台即毁，所以不能由包装进程直接起 powershell）。交接经临时 JSON 文件
 *      （读后即删），日志落 <plugin>/tmp/bg/<taskId>.log；action=status|read|kill + taskId 管理任务；
 *      任务表持久化于 <plugin>/tmp/bg/tasks.json。task.pid 为保姆进程 pid（寿命 == 任务寿命）。
 *      登记表写不进去就不启动（启动了却查不到、停不掉的任务是假成功）；登记表最多留 MAX_TASKS 条。
 *      判活与终止只认两样东西：保姆进程持有的每任务命名管道（\\.\pipe\vcp-psbg-<taskId>，连得上并在应答里
 *      报告自己的 pid）与开机时刻闸（登记早于本次开机的 running 必然已死，判为结束、永不据此终止任何进程）。
 *      终止的前提：管道应答的 pid == 当初 spawn 得到的保姆进程 pid。pid 会被复用，登记表里的 pid 只作展示。
 *      日志标记行 “[VCP bg:<uuid>] …” 以任务 uuid 锚定解析，任务输出里伪造/串扰的标记行不算数。
 *      Electron 宿主下（process.execPath 是 electron.exe）只给保姆进程设 ELECTRON_RUN_AS_NODE=1 让它按 node 行为执行 -e。
 *      已知局限：包装进程若运行在带 KILL_ON_JOB_CLOSE 的 Windows 作业对象里，保姆进程会继承该作业并随作业关闭而死。
 *   9. 安全（内核内、配置驱动）：FORBIDDEN_COMMANDS 命中 → 拒绝；AUTH_REQUIRED_COMMANDS 命中或
 *      AST 识别出的动态执行形态（Invoke-Expression/iex、& 或 . 调用、-enc/-EncodedCommand、Start-Process、cmd、rundll32、regsvr32 等）
 *      → needsAuth，需 tool_password 与 DECRYPTED_AUTH_CODE 一致。密码只以布尔量进入脚本，绝不进入子进程 env；
 *      子进程 env 走白名单。命令名匹配同时看“键入名”（小写、去路径、去 .exe）与“别名解析名”（Get-Alias）：
 *      只看解析名时，禁了 rm 却因为解析成 remove-item 而放行的漏洞已堵；禁止命中优先于授权要求。
 *      注意：名单只来自配置（+ 内置动态执行形态清单），内核没有内置的危险命令黑名单。
 *      结果里对授权失败的解释只在“确实因为需要授权而被拒”时给出，且如实区分两种原因：
 *      进程里没有 DECRYPTED_AUTH_CODE / 有但与给出的密码不一致；命中 FORBIDDEN 或命令本不需要授权（已照常执行）时不解释授权。
 *  10. 结构化日志：<plugin>/tmp/ps_executor.jsonl，超过 5MB 轮转。
 */

const CORE_VERSION = '1.4.1';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');

const DEFAULT_TIMEOUT_MS = 570000; // Plugin.js 600s 超时之前留出余量
const MAX_TIMEOUT_MS = 600000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const HEAD_TAIL_BYTES = 16 * 1024;
// stdout 尾部原始窗口：只用来找标记行。ERR 标记最多带 60 组 × (40 字核对键 + 200 字消息样本)，非 ASCII 转成 \uXXXX 后
// 每字 6 字节，极端可达 100KiB 左右 —— 窗口必须稳稳装得下，否则标记被截断
const MARKER_TAIL_BYTES = 256 * 1024;
const DRAIN_GRACE_MS = 2000;
const KILL_FALLBACK_MS = 3000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const MAX_TASKS = 200;
const STALE_SCRIPT_MINUTES = 60; // tmp/script 下残留脚本（包装进程被硬杀时留下的）超过这个时间即清扫
const SPILL_RETENTION_HOURS = 24; // tmp/spill 下截断落盘的全文保留多久（调用方可能稍后按 spillPath 读），超过即清扫
const TASK_RETENTION_HOURS = 24 * 7; // 已结束后台任务的登记 + 日志自结束起保留多久；running 的不受它约束
const MAX_ERROR_GROUPS = 60; // ERR 标记里最多带回多少组错误（同一条命令里连续且消息相同算一组）。名额在各命令之间轮流派；没排上的只带回条数，内核按保守处理
const ERROR_KEY_CHARS = 40; // 每组带回的核对键长度：消息去掉全部空白后的前若干字符，内核用它到 stderr 里按顺序找
const ERROR_MSG_CHARS = 200; // 每组带回的消息样本长度（完整文本在 stderr 里）
const STDERR_MATCH_MAX_BYTES = 32 * 1024 * 1024; // stderr 被截断时，为核对“错误是否真的报给了用户”最多从 spill 文件读回多少字节
const ENV_WHITELIST = ['PATH', 'SystemRoot', 'TEMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'COMSPEC', 'PATHEXT'];
const SENSITIVE_KEY_RE = /PASSWORD|AUTH|CODE|KEY|TOKEN/i;
const MARKER_PREFIXES = ['__VCP_MULTI__', '__VCP_SYNTAX__', '__VCP_SEC__', '__VCP_ERR__'];
// 始终视为动态执行形态的命令（别名在 PowerShell 内经 Get-Alias 归一化，如 iex/saps/start）
const DYNAMIC_COMMANDS = [
  'invoke-expression', 'start-process', 'cmd', 'rundll32', 'regsvr32',
  'powershell', 'pwsh', 'wscript', 'cscript', 'mshta', 'add-type', 'invoke-command',
];
const TRUNC_NOTICE = (bytes, spill) => `\n<<…truncated: ${bytes} bytes total; full output: ${spill || 'n/a (spill failed)'}…>>\n`;

class ArgError extends Error {
  constructor(message) { super(message); this.name = 'ArgError'; this.isArgError = true; }
}

// ---------------------------------------------------------------------------
// 配置 / 环境
// ---------------------------------------------------------------------------

function parseEnvText(text) {
  const out = Object.create(null);
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '');
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
      v = v.slice(1, -1);
    } else {
      v = v.replace(/\s+#.*$/, '');
    }
    out[m[1]] = v;
  }
  return out;
}

/**
 * 读取插件目录下 config.env（纯解析，不污染 process.env，不打印任何敏感值）。
 * 返回 { pluginDir, tmpDir, forbidden[], auth[], returnMode, exe, authCode(仅内存), sensitiveKeys[] }
 */
function loadConfig(pluginDir = __dirname, env = process.env) {
  const dir = path.resolve(pluginDir);
  const fileValues = Object.create(null);
  const file = path.join(dir, 'config.env');
  const hasFile = fs.existsSync(file);
  if (hasFile) {
    try { Object.assign(fileValues, parseEnvText(fs.readFileSync(file, 'utf8'))); } catch (_) { /* 忽略读取失败 */ }
  }
  const get = (k) => (fileValues[k] !== undefined && fileValues[k] !== '' ? fileValues[k] : env[k]);
  const splitList = (v) => (v == null ? [] : String(v).split(',').map((s) => s.trim()).filter(Boolean));
  return {
    version: CORE_VERSION,
    pluginDir: dir,
    tmpDir: path.join(dir, 'tmp'),
    configFile: hasFile ? file : null,
    forbidden: splitList(get('FORBIDDEN_COMMANDS')),
    auth: splitList(get('AUTH_REQUIRED_COMMANDS')),
    returnMode: get('POWERSHELL_RETURN_MODE') || 'delta',
    exe: get('POWERSHELL_EXE') || null,
    authCode: env.DECRYPTED_AUTH_CODE, // 只驻留内存，绝不进入子进程 env
    sensitiveKeys: Object.keys(fileValues).filter((k) => SENSITIVE_KEY_RE.test(k)),
  };
}

/**
 * 从 env 对象中删除敏感变量（只删不读不打印）。
 *   scope='all'    : 删除所有名字匹配 PASSWORD|AUTH|CODE|KEY|TOKEN 的变量（插件私有子进程用）
 *   scope='plugin' : 只删 DECRYPTED_AUTH_CODE 与本插件 config.env 里的敏感键（共享的 Electron 主进程用，避免误伤其他插件）
 * 返回被删除的键名列表。
 */
function purgeSensitiveEnv(env = process.env, { keys = [], scope = 'plugin' } = {}) {
  const removed = [];
  for (const k of Object.keys(env)) {
    const hit = k === 'DECRYPTED_AUTH_CODE' || (scope === 'all' ? SENSITIVE_KEY_RE.test(k) : keys.includes(k));
    if (!hit) continue;
    try { delete env[k]; removed.push(k); } catch (_) { /* ignore */ }
  }
  return removed;
}

function buildChildEnv(env = process.env) {
  const out = {};
  for (const k of ENV_WHITELIST) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  return out;
}

function winDir(env = process.env) {
  return (env && (env.SystemRoot || env.SYSTEMROOT)) || process.env.SystemRoot || 'C:\\Windows';
}

function systemTool(name, env = process.env) {
  return path.join(winDir(env), 'System32', name);
}

function resolveExe(cfg, env = process.env) {
  if (cfg && cfg.exe) return cfg.exe;
  return path.join(winDir(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function parseBool(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0 || v == null) return false;
  return /^(true|1|yes|on)$/i.test(String(v).trim());
}

function normalizeName(name) {
  let n = String(name).trim().toLowerCase();
  if (n.includes('\\')) n = n.slice(n.lastIndexOf('\\') + 1); // 模块限定名 / 路径
  if (n.includes('/')) n = n.slice(n.lastIndexOf('/') + 1);
  return n.replace(/\.exe$/, '');
}

/** 把配置项分成「命令名」与「多 token 短语」两类 */
function classifyItems(items) {
  const names = new Set();
  const phrases = [];
  for (const raw of items || []) {
    const item = String(raw).trim().toLowerCase();
    if (!item) continue;
    if (/\s/.test(item)) phrases.push({ first: normalizeName(item.split(/\s+/)[0]), text: item });
    else names.add(normalizeName(item));
  }
  return { names: [...names], phrases };
}

function buildSecurity(cfg, override) {
  const forbidden = override && override.forbidden ? override.forbidden : (cfg ? cfg.forbidden : []);
  const auth = override && override.auth ? override.auth : (cfg ? cfg.auth : []);
  return { forbidden: classifyItems(forbidden), auth: classifyItems(auth), dynamic: DYNAMIC_COMMANDS };
}

const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const psHashOfNames = (names) => '@{' + names.map((n) => `${psq(n)}=$true`).join(';') + '}';
const psArrayOfPhrases = (phrases) => '@(' + phrases.map((p) => `@{first=${psq(p.first)};text=${psq(p.text)}}`).join(',') + ')';

/** 在不切断 UTF-8 多字节序列的前提下截取前 n 字节 */
function safeCut(buf, n) {
  if (n >= buf.length) return buf;
  let i = n;
  while (i > 0 && (buf[i] & 0xC0) === 0x80) i--;
  return buf.subarray(0, i);
}

/** 跳过开头残缺的 UTF-8 续字节 */
function skipPartialLead(buf) {
  let i = 0;
  while (i < 3 && i < buf.length && (buf[i] & 0xC0) === 0x80) i++;
  return buf.subarray(i);
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (_) { return 0; }
}

function readTail(file, n) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - n);
    const buf = Buffer.alloc(size - start);
    if (buf.length) fs.readSync(fd, buf, 0, buf.length, start);
    return { text: skipPartialLead(buf).toString('utf8'), size };
  } catch (_) {
    return { text: '', size: 0 };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  }
}

class Ring {
  constructor(cap) { this.cap = cap; this.parts = []; this.bytes = 0; }
  push(chunk) {
    this.parts.push(chunk); this.bytes += chunk.length;
    while (this.parts.length > 1 && this.bytes - this.parts[0].length >= this.cap) { this.bytes -= this.parts[0].length; this.parts.shift(); }
  }
  toBuffer() { return Buffer.concat(this.parts); }
  get length() { return this.bytes; }
}

// ---------------------------------------------------------------------------
// PowerShell 脚本模板
// ---------------------------------------------------------------------------

const PS_PREAMBLE = [
  "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }",
  "try { [Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false) } catch { }",
  "try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }",
  "try { chcp 65001 | Out-Null } catch { }",
  "try { $ProgressPreference = 'SilentlyContinue' } catch { }",
  "try { $PSDefaultParameterValues['*:Encoding'] = $(if ($PSVersionTable.PSVersion.Major -ge 7) { 'utf8NoBOM' } else { 'utf8' }) } catch { }",
  // $Error 默认只留 256 条：一条命令刷出 300 条错误时增量只能数到 256。放宽到 4096；真装满时脚本按“下限 + capped”如实上报
  "try { $MaximumErrorCount = 4096 } catch { }",
].join('\n');

const PS_HELPERS = [
  // 标记行必须是纯 ASCII：内核从 stdout 尾部窗口取回时按 latin1 解码，非 ASCII（比如中文命中项）会变乱码。
  // 所以 ConvertTo-Json 之后把 0x20-0x7E 以外的字符统一转成 \uXXXX。序列化或写出失败时退回 {"broken":true}，
  // 内核据此 fail-closed；返回 $true/$false 供调用方知道有没有写成（调用处用 $null = 吞掉返回值，别污染 stdout）
  "function __VcpEmit([string]$kind, $obj) {",
  "  try {",
  "    $__json = ConvertTo-Json -InputObject $obj -Compress -Depth 6",
  "    if ([string]::IsNullOrEmpty($__json)) { throw 'empty json' }",
  "    $__json = [regex]::Replace($__json, '[^\\x20-\\x7E]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value })",
  "    [Console]::Out.WriteLine('__VCP_' + $kind + '__' + $__uuid + $__json)",
  "    return $true",
  "  } catch {",
  "    try { [Console]::Out.WriteLine('__VCP_' + $kind + '__' + $__uuid + '{\"broken\":true}') } catch { }",
  "    return $false",
  "  }",
  "}",
  // 只做归一化（小写、去首尾空白、去目录部分、去 .exe），不看别名 —— 这是“键入名”，安全名单要对它匹配一次
  "function __VcpNorm([string]$n) {",
  "  if ([string]::IsNullOrEmpty($n)) { return $null }",
  "  $__x = $n.ToLowerInvariant().Trim()",
  "  if ($__x.Contains('\\')) { $__x = $__x.Substring($__x.LastIndexOf('\\') + 1) }",
  "  if ($__x.Contains('/')) { $__x = $__x.Substring($__x.LastIndexOf('/') + 1) }",
  "  return ($__x -replace '\\.exe$', '')",
  "}",
  // 归一化之后再解析一层别名（Get-Alias）—— 这是“解析名”
  "function __VcpResolve([string]$n) {",
  "  $__x = __VcpNorm $n",
  "  if ($null -eq $__x) { return $null }",
  "  if ($__alias.ContainsKey($__x)) { $__x = __VcpNorm $__alias[$__x] }",
  "  return $__x",
  "}",
  // 错误记录的核对键：消息去掉全部空白后的前若干字符。内核用同一张空白表（.NET \s + U+FEFF）处理 stderr，
  // 所以控制台折行、缩进、中英文混排都不影响比对
  "function __VcpKey([string]$m) {",
  "  if ($__keyCache.ContainsKey($m)) { return $__keyCache[$m] }",
  "  $__k = [regex]::Replace($m, '[\\s\\uFEFF]', '')",
  `  if ($__k.Length -gt ${ERROR_KEY_CHARS}) { $__k = $__k.Substring(0, ${ERROR_KEY_CHARS}) }`,
  "  $__keyCache[$m] = $__k",
  "  return $__k",
  "}",
].join('\n');

const PS_SECURITY = [
  "$__alias = @{}",
  "try { Get-Alias -ErrorAction Stop | ForEach-Object { $__alias[$_.Name.ToLowerInvariant()] = $_.Definition.ToLowerInvariant() } } catch { }",
  "$__syntaxErrs = New-Object System.Collections.Generic.List[object]",
  "$__forbidHits = New-Object System.Collections.Generic.List[object]",
  "$__authHits = New-Object System.Collections.Generic.List[object]",
  "$__dynHits = New-Object System.Collections.Generic.List[object]",
  "for ($__i = 0; $__i -lt $__texts.Count; $__i++) {",
  "  $__tok = $null; $__err = $null; $__ast = $null",
  "  try { $__ast = [System.Management.Automation.Language.Parser]::ParseInput($__texts[$__i], [ref]$__tok, [ref]$__err) } catch { $__dynHits.Add(@{ index = $__i; kind = 'parse-failed'; detail = $___.Exception.Message }); continue }",
  "  if ($__err -and $__err.Count -gt 0) {",
  "    foreach ($__e in $__err) { $__syntaxErrs.Add(@{ index = $__i; message = $__e.Message; line = $__e.Extent.StartLineNumber; column = $__e.Extent.StartColumnNumber; extent = $__e.Extent.Text }) }",
  "    continue",
  "  }",
  "  if ($__null -eq $__ast) { $__dynHits.Add(@{ index = $__i; kind = 'parse-returned-null' }); continue }",
  "  $__cmds = $__ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)",
  "  foreach ($__c in $__cmds) {",
  "    $__rawName = $null",
  "    try { $__rawName = $__c.GetCommandName() } catch { $__rawName = $null }",
  "    $__typed = [string](__VcpNorm $__rawName)",
  "    $__name = __VcpResolve $__rawName",
  "    $__isOp = ($__c.InvocationOperator -ne [System.Management.Automation.Language.TokenKind]::Unknown)",
  "    $__ext = [string]$__c.Extent.Text",
  "    if ($__ext.Length -gt 200) { $__ext = $__ext.Substring(0, 200) + '…' }",
  "    if ($__isOp) { $__dynHits.Add(@{ index = $__i; kind = 'invocation-operator'; extent = $__ext }) }",
  "    elseif ([string]::IsNullOrEmpty($__name)) { $__dynHits.Add(@{ index = $__i; kind = 'dynamic-command-name'; extent = $__ext }) }",
  "    else {",
  // 键入名与解析名都要过名单：只看解析名时，禁了 rm 却因为它解析成 remove-item 而被放行
  "      if ($__forbidNames.ContainsKey($__name) -or $__forbidNames.ContainsKey($__typed)) { $__forbidHits.Add(@{ index = $__i; command = $__name; typed = $__typed; extent = $__ext }) }",
  "      foreach ($__p in $__forbidPhrases) { if (($__p.first -eq $__name -or $__p.first -eq $__typed) -and $__ext.ToLowerInvariant().Contains($__p.text)) { $__forbidHits.Add(@{ index = $__i; command = $__name; typed = $__typed; phrase = $__p.text; extent = $__ext }) } }",
  "      if ($__authNames.ContainsKey($__name) -or $__authNames.ContainsKey($__typed)) { $__authHits.Add(@{ index = $__i; command = $__name; typed = $__typed; extent = $__ext }) }",
  "      if ($__dynNames.ContainsKey($__name) -or $__dynNames.ContainsKey($__typed)) { $__dynHits.Add(@{ index = $__i; kind = 'dynamic-command'; command = $__name; typed = $__typed; extent = $__ext }) }",
  "    }",
  "    foreach ($__el in $__c.CommandElements) {",
  "      if ($__el -is [System.Management.Automation.Language.CommandParameterAst]) {",
  "        $__pn = $__el.ParameterName.ToLowerInvariant()",
  "        if ($__pn -eq 'enc' -or $__pn -eq 'ec' -or $__pn -eq 'encodedcommand') { $__dynHits.Add(@{ index = $__i; kind = 'encoded-command-param'; extent = $__ext }) }",
  "      }",
  "    }",
  "  }",
  "}",
  // 判定行：$null = 吞掉 __VcpEmit 的返回值（否则 True 会作为一行混进 stdout）。
  // 写失败时 __VcpEmit 自己补一行 {"broken":true}，内核按“有标记但解析不出” fail-closed；随后 exit 0，命令绝不执行
  "if ($__syntaxErrs.Count -gt 0) { $null = __VcpEmit 'SYNTAX' @{ kind = 'syntax'; errors = @($__syntaxErrs.ToArray()) }; exit 0 }",
  "if ($__forbidHits.Count -gt 0) { $null = __VcpEmit 'SEC' @{ kind = 'security'; verdict = 'forbidden'; matched = @($__forbidHits.ToArray()) }; exit 0 }",
  "if (-not $__authorized -and ($__authHits.Count -gt 0 -or $__dynHits.Count -gt 0)) { $null = __VcpEmit 'SEC' @{ kind = 'security'; verdict = 'needsAuth'; auth = @($__authHits.ToArray()); dynamic = @($__dynHits.ToArray()) }; exit 0 }",
].join('\n');

const PS_EXEC = [
  "$__codes = New-Object System.Collections.Generic.List[int]",
  "$__errCounts = New-Object System.Collections.Generic.List[int]",
  // ERR 标记的载荷：按“同一条命令里连续且消息相同”归并的错误组（命令序号 / 核对键 / 消息样本）、各组条数、
  // 没排进带回名额的条数（按命令）、执行后 $ErrorView 已不是 NormalView 的命令序号。
  // 组先按命令分开放、不设上限；汇总时再在各命令之间轮流派名额（见下方），免得一条刷屏的命令把后面命令的错挤掉
  "$__groupsByCmd = @{}",
  "$__keyCache = @{}", // __VcpKey 的缓存：同一条消息只算一次核对键
  "$__viewBad = New-Object System.Collections.Generic.List[int]",
  `$__maxGroups = ${MAX_ERROR_GROUPS}`,
  "$__cappedAny = $false",
  "$__aborted = $false",
  "$__abortedAt = -1",
  "for ($__i = 0; $__i -lt $__texts.Count; $__i++) {",
  "  $global:LASTEXITCODE = $null",
  "  $__term = $false",
  // 命令成败以 $Error 的增量为准（$? 在 Invoke-Expression 之后恒为 True，不可用）。
  // $Error 是“最新在前”的列表：新记录在 [0 .. n-1]，时间顺序 = 索引从大到小；只增不减，存满 $MaximumErrorCount 后挤掉最旧的
  "  $__errBase = $global:Error.Count",
  "  $__errFirst = $(if ($__errBase -gt 0) { $global:Error[0] } else { $null })",
  "  try { Invoke-Expression $__texts[$__i] } catch { $__term = $true; try { [Console]::Error.WriteLine(($_ | Out-String).TrimEnd()) } catch { } }",
  "  $__ok = $?",
  "  if ($__term) { $__code = 1 }",
  "  elseif ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $__code = [int]$global:LASTEXITCODE }",
  "  elseif (-not $__ok) { $__code = 1 }",
  "  else { $__code = 0 }",
  "  $__codes.Add($__code)",
  "  $__nErr = $global:Error.Count - $__errBase",
  "  $__capped = $false",
  // 命令自己清空了 $Error（数量反而变少）：以当前数量为准，当作清空之后的错误数
  "  if ($__nErr -lt 0) { $__nErr = $global:Error.Count }",
  "  if ($__errBase -ge $MaximumErrorCount) {",
  // 进命令前就已存满：数量不会变，只能看首元素有没有被挤掉 —— 换过 = 至少新增 1 条，取下限 1
  "    $__nErr = 0",
  "    if ($null -ne $__errFirst -and $global:Error.Count -gt 0 -and -not [object]::ReferenceEquals($global:Error[0], $__errFirst)) { $__nErr = 1; $__capped = $true }",
  "  } elseif ($__nErr -gt 0 -and $global:Error.Count -ge $MaximumErrorCount) {",
  // 命令执行途中存满：旧记录被挤掉，增量只是下限
  "    $__capped = $true",
  "  }",
  "  if ($__capped) { $__cappedAny = $true }",
  "  $__errCounts.Add([int]$__nErr)",
  "  if ($__nErr -gt 0 -and $__emitMeta) {",
  "    if ([string]$ErrorView -ne 'NormalView') { $__viewBad.Add($__i + 1) }",
  // 从旧到新走一遍新记录（索引从大到小），连续且消息相同的记成一组；本命令的组全收，名额到汇总时再分
  "    $__lastIdx = -1",
  "    $__cg = New-Object System.Collections.Generic.List[object]",
  "    $__cc = New-Object System.Collections.Generic.List[int]",
  "    for ($__k = $__nErr - 1; $__k -ge 0; $__k--) {",
  "      $__rec = $global:Error[$__k]",
  "      if ($null -eq $__rec) { continue }",
  "      $__m = [string]$__rec",
  "      $__key = __VcpKey $__m",
  "      if ($__lastIdx -ge 0 -and $__cg[$__lastIdx][1] -ceq $__key) {",
  "        $__cc[$__lastIdx] = $__cc[$__lastIdx] + 1",
  "      } else {",
  `        if ($__m.Length -gt ${ERROR_MSG_CHARS}) { $__m = $__m.Substring(0, ${ERROR_MSG_CHARS}) + '…' }`,
  "        $__cg.Add(@(($__i + 1), $__key, $__m)); $__cc.Add(1); $__lastIdx = $__cg.Count - 1",
  "      }",
  "    }",
  "    $__groupsByCmd[$__i + 1] = @($__cg.ToArray(), $__cc.ToArray())",
  "  }",
  "  if ($__term) { $__aborted = $true; $__abortedAt = $__i; break }",
  "}",
  "$__first = 0",
  "foreach ($__c2 in $__codes) { if ($__c2 -ne 0) { $__first = $__c2; break } }",
  "$__errTotal = 0",
  "foreach ($__e2 in $__errCounts) { $__errTotal += $__e2 }",
  "if ($__emitMeta -and $__errTotal -gt 0) {",
  // groups / rest 是扁平数组（[命令序号, 条数, 核对键, 消息样本, …] / [命令序号, 条数, …]）：嵌套对象数组经
  // ConvertTo-Json 体积更大、层级更深，扁平数组最稳
  "  $__flat = New-Object System.Collections.Generic.List[object]",
  "  $__restFlat = New-Object System.Collections.Generic.List[object]",
  // 带回名额（$__maxGroups 组）在各命令之间轮流派：每轮每条命令各取一组，取满为止 ——
  // 一条刷屏的命令占不满名额，后面命令的错也列得出来。派完仍按时间顺序（命令序号 → 组先后）排好带回
  "  $__cmdKeys = @($__groupsByCmd.Keys | Sort-Object)",
  "  $__take = @{}",
  "  foreach ($__ck in $__cmdKeys) { $__take[$__ck] = 0 }",
  "  $__used = 0",
  "  $__more = $true",
  "  while ($__more -and $__used -lt $__maxGroups) {",
  "    $__more = $false",
  "    foreach ($__ck in $__cmdKeys) {",
  "      if ($__take[$__ck] -lt $__groupsByCmd[$__ck][0].Count -and $__used -lt $__maxGroups) { $__take[$__ck] = $__take[$__ck] + 1; $__used++; $__more = $true }",
  "    }",
  "  }",
  "  foreach ($__ck in $__cmdKeys) {",
  "    $__pair = $__groupsByCmd[$__ck]",
  "    $__left = 0",
  "    for ($__g = 0; $__g -lt $__pair[0].Count; $__g++) {",
  "      if ($__g -lt $__take[$__ck]) {",
  "        $__e = $__pair[0][$__g]",
  "        $__flat.Add($__e[0]); $__flat.Add([int]$__pair[1][$__g]); $__flat.Add($__e[1]); $__flat.Add($__e[2])",
  "      } else { $__left += [int]$__pair[1][$__g] }",
  "    }",
  "    if ($__left -gt 0) { $__restFlat.Add([int]$__ck); $__restFlat.Add([int]$__left) }",
  "  }",
  "  try { $null = __VcpEmit 'ERR' @{ kind = 'errors'; total = $__errTotal; capped = $__cappedAny; counts = @($__errCounts.ToArray()); groups = @($__flat.ToArray()); rest = @($__restFlat.ToArray()); view = @($__viewBad.ToArray()) } } catch { }",
  "}",
  "if ($__emitMeta -and $__multi) { try { [Console]::Out.WriteLine('__VCP_MULTI__' + $__uuid + '{\"exitCodes\":[' + ($__codes -join ',') + '],\"aborted\":' + $(if ($__aborted) { 'true' } else { 'false' }) + ',\"abortedAt\":' + $__abortedAt + '}') } catch { } }",
  "if ($__bg) { try { [Console]::Out.WriteLine('[VCP bg] exit=' + $__first + ' at=' + (Get-Date -Format o)) } catch { } }",
  "exit $__first",
].join('\n');

function renderScript({ loadTexts, uuid, authorized, security, multi, emitMeta, bg }) {
  return [
    PS_PREAMBLE,
    `$__uuid = ${psq(uuid)}`,
    `$__authorized = ${authorized ? '$true' : '$false'}`,
    `$__multi = ${multi ? '$true' : '$false'}`,
    `$__emitMeta = ${emitMeta ? '$true' : '$false'}`,
    `$__bg = ${bg ? '$true' : '$false'}`,
    PS_HELPERS,
    loadTexts,
    `$__forbidNames = ${psHashOfNames(security.forbidden.names)}`,
    `$__forbidPhrases = ${psArrayOfPhrases(security.forbidden.phrases)}`,
    `$__authNames = ${psHashOfNames(security.auth.names)}`,
    `$__dynNames = ${psHashOfNames(security.dynamic)}`,
    PS_SECURITY,
    PS_EXEC,
    '',
  ].join('\n');
}

function loadTextsInline(texts) {
  const lines = ['$__texts = New-Object System.Collections.Generic.List[string]'];
  for (const t of texts) {
    const b64 = Buffer.from(t, 'utf8').toString('base64');
    lines.push(`$__texts.Add([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')))`);
  }
  return lines.join('\n');
}

function buildScript(opts) {
  return renderScript({
    loadTexts: loadTextsInline(opts.texts),
    uuid: opts.uuid, authorized: opts.authorized, security: opts.security,
    multi: !!opts.multi, emitMeta: opts.emitMeta !== false, bg: !!opts.bg,
  });
}

// 启动参数：脚本落盘后用 -File 执行（见文件头第 1 点）。脚本路径经 argv 传入，不再有命令行长度上限
const PS_ARGS = (scriptPath) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];

/** 清扫 tmp/script 下的残留脚本：包装进程被硬杀时会来不及删，留着既占地方也带着命令内容 */
function purgeStaleScripts(cfg) {
  const dir = path.join(cfg.tmpDir, 'script');
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  const cutoff = Date.now() - STALE_SCRIPT_MINUTES * 60 * 1000;
  for (const name of names) {
    if (!/\.(ps1|json)$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(file);
    } catch (_) { /* ignore */ }
  }
}

/** 清扫 tmp/spill 下过期的截断全文：结果里带着 spillPath 供调用方事后读，过了保留期就是纯占用。只认 <uuid>.<stream>.log 形式的文件名 */
function purgeStaleSpills(cfg) {
  const dir = path.join(cfg.tmpDir, 'spill');
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  const cutoff = Date.now() - SPILL_RETENTION_HOURS * 3600 * 1000;
  for (const name of names) {
    if (!/^[A-Za-z0-9_-]{1,80}\.(stdout|stderr)\.log$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(file);
    } catch (_) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 输出收集（限幅 + spill + 头尾保留）
// ---------------------------------------------------------------------------

class StreamSink {
  constructor(name, { maxBytes, spillPath, onChunk, rawTailBytes }) {
    this.name = name;
    this.maxBytes = maxBytes;
    this.spillPath = spillPath;
    this.onChunk = onChunk;
    this.bytes = 0;
    this.head = [];
    this.headBytes = 0;
    this.tail = new Ring(HEAD_TAIL_BYTES);
    this.rawTail = rawTailBytes ? new Ring(rawTailBytes) : null;
    this.spilled = false;
    this.spillFd = null;
    this.decoder = onChunk ? new StringDecoder('utf8') : null;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.bytes += chunk.length;
    if (this.onChunk) {
      try { const s = this.decoder.write(chunk); if (s) this.onChunk({ stream: this.name, chunk: s }); } catch (_) { /* 消费者异常不影响执行 */ }
    }
    if (!this.spilled) {
      this.head.push(chunk);
      this.headBytes += chunk.length;
      if (this.headBytes > this.maxBytes) this._openSpill();
    } else if (this.spillFd !== null) {
      try { fs.writeSync(this.spillFd, chunk); } catch (_) { /* ignore */ }
    }
    this.tail.push(chunk);
    if (this.rawTail) this.rawTail.push(chunk);
  }

  _openSpill() {
    this.spilled = true;
    try {
      fs.mkdirSync(path.dirname(this.spillPath), { recursive: true });
      this.spillFd = fs.openSync(this.spillPath, 'w');
      for (const c of this.head) fs.writeSync(this.spillFd, c);
    } catch (_) {
      this.spillFd = null;
      this.spillPath = null;
    }
  }

  finish() {
    if (this.decoder) {
      try { const s = this.decoder.end(); if (s) this.onChunk({ stream: this.name, chunk: s }); } catch (_) { /* ignore */ }
    }
    if (this.spillFd !== null) { try { fs.closeSync(this.spillFd); } catch (_) { /* ignore */ } this.spillFd = null; }
    if (!this.spilled) {
      return { text: Buffer.concat(this.head).toString('utf8'), truncated: false, spillPath: null, bytes: this.bytes };
    }
    const headText = safeCut(Buffer.concat(this.head), HEAD_TAIL_BYTES).toString('utf8');
    const tailAll = this.tail.toBuffer();
    const tailText = skipPartialLead(tailAll.subarray(Math.max(0, tailAll.length - HEAD_TAIL_BYTES))).toString('utf8');
    return { text: headText + TRUNC_NOTICE(this.bytes, this.spillPath) + tailText, truncated: true, spillPath: this.spillPath, bytes: this.bytes };
  }
}

// ---------------------------------------------------------------------------
// 进程击杀 / 任务表 / 日志
// ---------------------------------------------------------------------------

function taskkillTree(pid, env = process.env, { sync = false } = {}) {
  const exe = systemTool('taskkill.exe', env);
  const args = ['/T', '/F', '/PID', String(pid)];
  if (sync) {
    try { return spawnSync(exe, args, { windowsHide: true, stdio: 'ignore', env: buildChildEnv(env) }).status; } catch (_) { return null; }
  }
  return new Promise((resolve) => {
    try {
      const k = spawn(exe, args, { windowsHide: true, stdio: 'ignore', env: buildChildEnv(env) });
      k.on('error', () => resolve(null));
      k.on('exit', (code) => resolve(code));
    } catch (_) { resolve(null); }
  });
}

const activePids = new Map(); // pid -> { requestId, startedAt, background }

function getActivePids() {
  return [...activePids.entries()].map(([pid, info]) => ({ pid, ...info }));
}

/** 只击杀本内核记录在案的前台子进程（整树），返回处理的 pid 列表 */
function killAll(env = process.env) {
  const done = [];
  for (const [pid, info] of [...activePids.entries()]) {
    if (info.background) continue; // 真后台任务默认放行
    if (isAlive(pid)) taskkillTree(pid, env, { sync: true });
    activePids.delete(pid);
    done.push(pid);
  }
  return done;
}

function tasksFile(cfg) { return path.join(cfg.tmpDir, 'bg', 'tasks.json'); }

function readTasks(cfg) {
  try {
    const t = JSON.parse(fs.readFileSync(tasksFile(cfg), 'utf8'));
    if (t && typeof t.tasks === 'object' && t.tasks) return { version: 1, tasks: t.tasks };
  } catch (_) { /* ignore */ }
  return { version: 1, tasks: {} };
}

function writeTasks(cfg, table) {
  const f = tasksFile(cfg);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // 临时文件名带本进程 pid：ToolBox 与分布式版、或同一目录下的多个包装进程并发写登记表时互不覆盖对方的半成品
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
  try { fs.renameSync(tmp, f); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ } throw e; } // 换不过去就别留半成品
}

const isFinishedTask = (t) => !!t && t.state !== 'running';

/**
 * 按保留期与条数上限清登记表（原地修改 table.tasks），返回被清掉的条目（日志由调用方删）。
 *   - 保留期：已结束的任务自结束时刻起超过 TASK_RETENTION_HOURS 即清；running 的不看年龄。
 *   - 条数上限：超了先清最早已结束的；清完还超（同时存活的后台任务比上限还多）才动最老的 running。
 * 正在更新的这一条（keepId）永远不动 —— 刚结束的老任务也要先把这次的状态写进去。
 */
function pruneTasks(table, keepId) {
  const tasks = table.tasks;
  const dropped = [];
  const ageMs = (t) => { const ms = Date.parse((t && (t.endedAt || t.startedAt)) || ''); return Number.isFinite(ms) ? ms : NaN; };
  const cutoff = Date.now() - TASK_RETENTION_HOURS * 3600 * 1000;
  for (const id of Object.keys(tasks)) {
    if (id === keepId || !isFinishedTask(tasks[id])) continue;
    const ms = ageMs(tasks[id]);
    if (ms < cutoff) { dropped.push(tasks[id]); delete tasks[id]; } // NaN < cutoff 为 false：时间读不出的不动
  }
  let ids = Object.keys(tasks);
  if (ids.length > MAX_TASKS) {
    const startedMs = (t) => { const ms = Date.parse((t && t.startedAt) || ''); return Number.isFinite(ms) ? ms : 0; };
    const finished = ids.filter((id) => id !== keepId && isFinishedTask(tasks[id])).sort((a, b) => startedMs(tasks[a]) - startedMs(tasks[b]));
    for (const id of finished) {
      if (Object.keys(tasks).length <= MAX_TASKS) break;
      dropped.push(tasks[id]); delete tasks[id];
    }
    ids = Object.keys(tasks).sort((a, b) => startedMs(tasks[a]) - startedMs(tasks[b]));
    for (const id of ids) {
      if (Object.keys(tasks).length <= MAX_TASKS) break;
      if (id === keepId) continue;
      dropped.push(tasks[id]); delete tasks[id];
    }
  }
  return dropped;
}

// 只删登记表所在目录（<plugin>/tmp/bg）下、名字是 <taskId>.log 的任务日志：登记表即使被改动过也删不到别处。
// 同一路径还被现存条目引用（taskId 复用）时不删 —— 那份日志属于现在的任务
function removeTaskLog(cfg, task, remaining) {
  try {
    const file = path.resolve(String((task && task.logPath) || ''));
    if (path.dirname(file) !== path.resolve(cfg.tmpDir, 'bg')) return;
    if (!/^[A-Za-z0-9._-]{1,80}\.log$/.test(path.basename(file))) return;
    if (remaining && Object.values(remaining).some((t) => t && t.logPath && path.resolve(t.logPath) === file)) return;
    fs.unlinkSync(file);
  } catch (_) { /* 已删或删不掉：忽略 */ }
}

// strict：登记表写不进去就抛。只有后台任务启动时用 —— 登记不上就不该放它跑（之后查不到也停不掉）。
// 其余调用点写失败不影响执行：状态随时能从日志 / 管道还原，下次再写
function updateTask(cfg, patch, { keepStopped = false, strict = false } = {}) {
  const table = readTasks(cfg);
  const cur = table.tasks[patch.taskId] || {};
  const next = { ...cur, ...patch };
  if (keepStopped && cur.state === 'stopped' && next.state !== 'stopped') next.state = 'stopped';
  table.tasks[patch.taskId] = next;
  const dropped = pruneTasks(table, patch.taskId);
  try { writeTasks(cfg, table); }
  catch (e) { if (strict) throw e; return next; }
  for (const t of dropped) removeTaskLog(cfg, t, table.tasks);
  return next;
}

function sanitizeTaskId(id) {
  const s = String(id).trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return s || `bg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function appendLog(cfg, entry) {
  try {
    fs.mkdirSync(cfg.tmpDir, { recursive: true });
    const f = path.join(cfg.tmpDir, 'ps_executor.jsonl');
    try { if (fs.statSync(f).size > LOG_MAX_BYTES) fs.renameSync(f, f + '.1'); } catch (_) { /* ignore */ }
    fs.appendFileSync(f, JSON.stringify(entry) + '\n', 'utf8');
  } catch (_) { /* 日志失败不影响执行 */ }
}

// ---------------------------------------------------------------------------
// 后台任务管理 (action = status | read | kill)
// ---------------------------------------------------------------------------

async function taskAction(cfg, opts, env) {
  const action = String(opts.action || '').trim().toLowerCase();
  if (!['status', 'read', 'kill'].includes(action)) throw new ArgError(`action 只能是 status|read|kill，收到: ${opts.action}`);
  if (opts.taskId == null || String(opts.taskId).trim() === '') throw new ArgError('action 需要配合 taskId 使用');
  const taskId = sanitizeTaskId(opts.taskId);
  const t0 = Date.now();
  const base = {
    status: 'background', action, taskId, requestId: crypto.randomUUID(), durationMs: 0,
    stdout: '', stderr: '', truncated: false, spillPath: null, stdoutBytes: 0, stderrBytes: 0,
    exitCode: null, exitCodes: null, pid: null, cwd: null, notes: [],
  };
  const task = readTasks(cfg).tasks[taskId];
  if (!task) {
    const r = { ...base, status: 'error', errorType: 'unknownTask', exitCode: null, error: `未找到后台任务 taskId=${taskId}（没登记过、taskId 不对，或已结束超过保留期被清理）`, logPath: null };
    r.durationMs = Date.now() - t0;
    appendLog(cfg, { ts: new Date().toISOString(), requestId: r.requestId, cmdHash: null, kind: 'bg-' + action, taskId, status: r.status, exitCode: null, durationMs: r.durationMs, stdoutBytes: 0, stderrBytes: 0, truncated: false });
    return r;
  }
  let cur = task;
  const notes = [];
  // 开机闸：登记早于本次开机 → 那个进程必然已不在，pid 极可能已被别的进程复用。判为已结束，永不凭它终止任何进程
  const startedMs = Date.parse(cur.startedAt);
  const beforeBoot = Number.isFinite(startedMs) && startedMs < BOOT_TIME;
  if (cur.state === 'running' && beforeBoot) {
    cur = updateTask(cfg, { taskId, state: 'exited', endedAt: cur.endedAt || null });
    notes.push('系统已重启，任务未能收尾（登记的 pid 可能已被其它进程复用，未执行终止）');
  }
  // 权威判活 = 保姆进程的命名管道（taskId 专属）。pid 会被复用，只作展示，不作为终止依据
  const probe = cur.state === 'running' ? await bgPipeProbe(taskId) : null;
  // 归属校验：管道应答里的 pid 必须等于当初 spawn 得到的保姆进程 pid（pid 终身不变，二者一致才能把这次应答
  // 归属到本任务）。不一致 = 管道名被别的进程占了或登记被改过 → 不算活着，也绝不据此终止任何进程
  const attributable = !!probe && typeof probe.pid === 'number' && probe.pid === cur.pid;
  const alive = attributable;
  if (probe && !attributable) notes.push('管道有应答但 pid 与登记不符，无法归属到本任务（未据此判活，也不会据此终止）');
  // 收不到 exit 事件（一次性包装进程早已退出）时：用日志还原 —— 保姆进程写的 pid 表头给 childPid，
  // 脚本自己或保姆进程在子进程 exit 时写的退出行给退出码/结束时间。退出行已出现即视为任务已结束。
  const facts = bgLogFacts(cur);
  if (cur.state === 'running' && (!alive || facts.exitCode !== null)) {
    cur = updateTask(cfg, {
      taskId, state: 'exited',
      exitCode: (cur.exitCode === null || cur.exitCode === undefined) ? facts.exitCode : cur.exitCode,
      endedAt: cur.endedAt || facts.endedAt || new Date().toISOString(),
      childPid: cur.childPid || (probe && probe.childPid) || facts.childPid || undefined,
    });
    if (!alive && !beforeBoot && facts.exitCode === null) notes.push('任务进程已不在运行，日志里没有退出标记行（可能被强制结束），退出码未知');
    forgetScriptFile(cur);
  } else if (alive && attributable && probe.childPid && !cur.childPid) {
    cur = updateTask(cfg, { taskId, childPid: probe.childPid });
  } else if (facts.childPid && !cur.childPid) {
    cur = updateTask(cfg, { taskId, childPid: facts.childPid });
  }
  const childPid = cur.childPid || null;
  const state = cur.state;
  const info = { ...base, pid: cur.pid, logPath: cur.logPath, startedAt: cur.startedAt, endedAt: cur.endedAt, exitCode: cur.exitCode, taskStatus: state, running: state === 'running' && alive, cwd: cur.cwd };
  if (childPid) info.childPid = childPid; // 解析不到就省略
  let r;
  if (action === 'status') {
    r = { ...info, logBytes: fileSize(task.logPath), notes };
  } else if (action === 'read') {
    const n = Number(opts.readBytes) > 0 ? Math.floor(Number(opts.readBytes)) : 8192;
    const t = readTail(task.logPath, n);
    r = { ...info, stdout: scrubPsInternals(t.text), stdoutBytes: t.size, readBytes: n, notes };
  } else {
    let killed = false;
    const kn = [];
    if (alive && state !== 'exited') {
      // 只有管道确认过（这个 taskId 的保姆进程确实还活着）才终止：杀它自己报告的 pid，整树 /T 连带 powershell 子进程
      await taskkillTree(probe.pid, env, { sync: true });
      killed = true;
      // 兜底同样以管道确认为前提（不凭可能被复用的 childPid）：整树终止后 powershell 子进程仍在才单独补杀
      const kid = probe.childPid || childPid;
      if (kid) {
        await bgSleep(200);
        if (isAlive(kid)) { await taskkillTree(kid, env, { sync: true }); kn.push('powershell 子进程在整树终止后仍存活，已单独补杀'); }
      }
    }
    const st = updateTask(cfg, { taskId, state: killed && state === 'running' ? 'stopped' : state, endedAt: task.endedAt || new Date().toISOString() });
    forgetScriptFile(cur);
    r = { ...info, taskStatus: st.state, running: false, killed, notes: killed ? kn.concat(notes) : ['进程已不在运行，无需终止'].concat(kn, notes) };
  }
  r.durationMs = Date.now() - t0;
  appendLog(cfg, { ts: new Date().toISOString(), requestId: r.requestId, cmdHash: null, kind: 'bg-' + action, taskId, status: r.status, exitCode: r.exitCode, durationMs: r.durationMs, stdoutBytes: r.stdoutBytes, stderrBytes: 0, truncated: false });
  return r;
}
// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

function normalizeCommands(opts) {
  let list;
  if (opts.commands !== undefined) list = opts.commands;
  else if (opts.command !== undefined) list = [opts.command];
  else throw new ArgError('缺少必需参数：command（或 commands / command1..N）');
  if (!Array.isArray(list)) list = [list];
  const commands = [];
  for (const c of list) {
    if (typeof c !== 'string' || !c.trim()) throw new ArgError('command 必须是非空字符串');
    commands.push(c);
  }
  if (!commands.length) throw new ArgError('command 不能为空');
  return commands;
}

function resolveTimeoutMs(opts) {
  let ms = opts.timeoutMs;
  if (ms == null && opts.timeout != null) ms = Number(opts.timeout) * 1000;
  if (ms == null) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(ms) || ms <= 0) throw new ArgError('timeout 必须是正数（单位：秒，上限 600）');
  return Math.min(Math.round(ms), MAX_TIMEOUT_MS);
}

function checkPassword(cfg, password) {
  if (password === undefined || password === null || password === '') return false;
  const code = cfg ? cfg.authCode : undefined;
  if (code === undefined || code === null || code === '') return false;
  return String(password) === String(code);
}

/** 当前进程环境里是否配置了授权码（只判断有无，不读值、不打印） */
function hasAuthCode(cfg) {
  const code = cfg ? cfg.authCode : undefined;
  return code !== undefined && code !== null && code !== '';
}

function cmdHashOf(commands) {
  return crypto.createHash('sha256').update(commands.join('\n'), 'utf8').digest('hex').slice(0, 12);
}

function baseResult(fields) {
  return {
    status: 'error', exitCode: null, exitCodes: null, stdout: '', stderr: '', durationMs: 0,
    truncated: false, spillPath: null, stdoutBytes: 0, stderrBytes: 0, pid: null,
    cwd: null, timeoutMs: null, requestId: null, notes: [], ...fields,
  };
}

function prepareScript(cfg, opts) {
  purgeStaleScripts(cfg);
  purgeStaleSpills(cfg);
  // 脚本文件写成 UTF-8 带 BOM：名单里可能有非 ASCII 的词，Windows PowerShell 5.1 读无 BOM 文件按 ANSI 解码会成乱码
  const scriptPath = path.join(cfg.tmpDir, 'script', `${opts.uuid}.ps1`);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, '\ufeff' + buildScript(opts), 'utf8');
  return { scriptPath };
}

/** 从 stdout 尾部取回全部标记（MULTI / SYNTAX / SEC / ERR 可共存），按前缀索引；解析不出 JSON 的前缀不入表 */
function extractMarkers(rawTail, uuid) {
  const s = rawTail.toString('latin1');
  const out = {};
  for (const prefix of MARKER_PREFIXES) {
    const tag = prefix + uuid;
    const idx = s.lastIndexOf(tag);
    if (idx < 0) continue;
    const eol = s.indexOf('\n', idx);
    const line = s.slice(idx, eol < 0 ? undefined : eol).trim();
    try { out[prefix] = JSON.parse(line.slice(tag.length)); } catch (_) { /* ignore */ }
  }
  return out;
}

/** 尾部窗口里出现了这个前缀的标记（不论是否完整可解析）—— ERR 标记“出现了却解析不出”绝不能当成功 */
function hasMarkerTag(rawTail, uuid, prefix) {
  return rawTail.toString('latin1').lastIndexOf(prefix + uuid) >= 0;
}

/** 尾部窗口里内部标记行占的字节数（latin1 字符数即字节数）。标记只在脚本收尾时各输出一次，必然落在尾部窗口里 */
function markerBytesOf(rawTail, uuid) {
  const s = rawTail.toString('latin1');
  let n = 0;
  for (const prefix of MARKER_PREFIXES) {
    const idx = s.lastIndexOf(prefix + uuid);
    if (idx < 0) continue;
    const eol = s.indexOf('\n', idx);
    n += (eol < 0 ? s.length : eol + 1) - idx;
  }
  return n;
}

function stripMarker(text, uuid) {
  const id = String(uuid).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 标记行独占一行，或紧跟在没有换行的最后一段输出之后；JSON 单行，贪婪匹配到行内最后一个 }
  let out = text.replace(new RegExp(`__VCP_(?:MULTI|SYNTAX|SEC|ERR)__${id}\\{.*\\}[ \\t]*\\r?\\n?`, 'g'), '');
  // 尾截断把标记 JSON 切断时正则匹配不到：从标记起点整体截掉，绝不外泄
  for (const prefix of MARKER_PREFIXES) {
    const i = out.lastIndexOf(prefix + uuid);
    if (i >= 0) out = out.slice(0, i);
  }
  return out;
}

// ---- stderr 净化 ----
// PowerShell 报错时会带出内部临时脚本的真实路径和包装器自己的调用行（Invoke-Expression 那一帧），对用户既无意义
// 又泄露目录结构。路径换成中性的 script.ps1；包装器帧的位置块整块去掉。用户自己代码的位置是“所在位置 行:N”（没有文件名），
// 原样保留。包装器帧的识别要求位置行里带的是真实的内部路径，所以用户自己的 script.ps1 的调用帧不会被误删
// PowerShell 按控制台行宽折行，折点可以落在任意两个字符之间（见过 FullyQualifiedErrorId 行被折成 “…e838.p” 和 “   s1” 两行），
// 所以匹配内部名字时允许字符间夹任意空白
const WS_ANY = String.raw`[\s\uFEFF]*`;
const flex = (s) => s.split('').map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(WS_ANY);
const INTERNAL_SCRIPT_PATH_SRC = String.raw`[A-Za-z]:[\\/][^\r\n]*?${flex('tmp\\script\\')}(?:(?:[0-9a-f]|-)${WS_ANY}){36}${flex('.ps1')}`;
const INTERNAL_SCRIPT_PATH_RE = new RegExp(INTERNAL_SCRIPT_PATH_SRC, 'g');
// FullyQualifiedErrorId 行里只带文件名：“,<uuid>.ps1”
const BARE_SCRIPT_NAME_RE = new RegExp(String.raw`,(?:(?:[0-9a-f]|-)${WS_ANY}){36}${flex('.ps1')}`, 'gi');
// “所在位置 <内部路径>:行 …”，其后是包装器自己的调用行（+ 开头）和可选的波浪线行；这些都可能折行（续行缩进 1–3 个空格）。
// 遇到顶格的普通行、空行、或 4 个空格缩进的 “+ CategoryInfo” 行，帧即结束
const WRAPPER_FRAME_RE = new RegExp(String.raw`^[^\r\n]*?${INTERNAL_SCRIPT_PATH_SRC}${WS_ANY}:${WS_ANY}\d+[^\r\n]*(?:\r?\n(?![^\s+])(?=[ \t]{0,3}\S)[^\r\n]*){0,6}\r?\n?`, 'gm');
function scrubPsInternals(text) {
  if (!text || typeof text !== 'string') return text;
  return text.replace(WRAPPER_FRAME_RE, '').replace(INTERNAL_SCRIPT_PATH_RE, 'script.ps1').replace(BARE_SCRIPT_NAME_RE, ',script.ps1');
}

// stderr 被截断时，核对用的全文从 spill 文件读回（上限内）；读不到返回 null = 未知，按保守处理
function readSpillText(sink, maxBytes) {
  if (!sink || !sink.spillPath) return null;
  try {
    if (Number.isFinite(Number(sink.bytes)) && Number(sink.bytes) > maxBytes) return null;
    if (fs.statSync(sink.spillPath).size > maxBytes) return null;
    return scrubPsInternals(fs.readFileSync(sink.spillPath, 'utf8'));
  } catch (_) { return null; }
}

// ---- 错误块 ----
// PS 5.1 把一条错误记录画成一个“错误块”：正常视图以一行 “    + CategoryInfo : …” 收尾（前面是消息行、位置行、调用行、波浪线行），
// 类别视图（$ErrorView='CategoryView'）则是单独一行 “类别: (目标) [类型], FullyQualifiedErrorId”。
// 按块核对而不在全文里找键：调用行会原样重复命令文本（throw 'x' 的键在同一个块里出现两次），全文找会多算；
// 同一条消息先压掉再报出时，也只有按块才数得清各几条。
const BLOCK_END_RE = /^[ \t]*\+[ \t]*CategoryInfo[ \t]*:/;
// “类别: (目标) [来源], FullyQualifiedErrorId”——每一项都限定成标识符的形状，避免把普通输出误当成错误块
const BLOCK_CATEGORY_VIEW_RE = /^[A-Za-z]\w*:[ \t]*\([^\r\n]*?\)[ \t]*\[[^\]\r\n]+\],[ \t]*[A-Za-z]\w+[ \t]*\r?$/;
const BLOCK_INDENT_RE = /^[ \t]/;
// 与 PowerShell 侧 __VcpKey 同一张空白表：.NET 的 \s（含 U+0085 与全部 Z 类）+ U+FEFF
const WS_RE = /[\s\x85\uFEFF]/g;
/** 把一段输出切成错误块（块内去掉全部空白，折行自动接回去）；返回块文本数组 */
function splitErrorBlocks(text) {
  const lines = String(text).split(/\r?\n/);
  const blocks = [];
  let start = 0; // 当前块的起点：上一个块结束后的第一行（块与块之间夹的别的输出一并算进下一个块）
  for (let i = 0; i < lines.length; i++) {
    if (BLOCK_CATEGORY_VIEW_RE.test(lines[i])) {
      blocks.push(lines[i].replace(WS_RE, ''));
      start = i + 1;
      continue;
    }
    if (!BLOCK_END_RE.test(lines[i])) continue;
    let end = i + 1;
    // 块尾：CategoryInfo 之后仍然缩进的非空行（FullyQualifiedErrorId 及其折行）
    while (end < lines.length && BLOCK_INDENT_RE.test(lines[end]) && lines[end].trim() !== '') end++;
    blocks.push(lines.slice(start, end).join('\n').replace(WS_RE, ''));
    start = end;
  }
  return blocks;
}

/**
 * 把 ERR 标记带回的错误组和输出里的错误块做核对，分出“确实报给了用户”与“被命令显式压掉”两类，并兜底检查
 * “stderr 里有错误块报出、却对不上任何带回记录”的情况（命令清空过 $Error、改过 $ErrorView、嵌套启动的子 PowerShell 报错等）。
 * 纯函数，测试可直接喂构造好的 rec / 输出文本。
 * 规则（拿不准一律按“报过”从保守，宁可多报不可漏报）：
 *  - 按时间顺序用游标在 stderr 的错误块里找核对键（块内去空白）：从游标起第一个“消息区以键结尾”的块开始，连续相符的块
 *    都归这一组（消息区以键结尾这一级整段找不到时，才放宽到“消息区含键”“整块含键”）；一组 n 条里匹配到几块就算报出几条，其余算压掉
 *  - stderr 里找不到，再到 stdout 的错误块里找（命令用 2>&1 把错误流并进了标准输出，用户同样看到了）
 *  - 两边都找不到 = 被压掉（-ErrorAction SilentlyContinue / 2>$null / 命令自己 try-catch 处理过）
 *  - 输出流读不到、核对键为空、该命令执行后 $ErrorView 不是 NormalView（块里没有消息原文）、组数超出带回上限的“其余”条数
 *    → 未知，按报过计
 *  - 兜底：stderr 里有没被任何一组消费掉的错误块 → 每块按 1 条报出的错误计（先与“未知”和“压掉”的条数冲抵，不重复计数）
 * @param {object|null} rec ERR 标记解析结果 { total, capped, counts, groups, rest, view }；null = 没有标记
 * @param {{errText: string|null, outText?: string|null}} streams 净化后的 stderr / stdout 全文；null = 未知
 * @param {number} [nCmds=1] 命令条数（没有标记时 errorCounts 按它给出长度）
 */
function correlateErrors(rec, streams, nCmds) {
  const arr = (v) => (Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]));
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const groups = rec ? arr(rec.groups) : [];
  const rest = rec ? arr(rec.rest) : [];
  const viewBad = new Set(rec ? arr(rec.view).map(Number) : []);
  const counts = rec ? arr(rec.counts).map(() => 0) : new Array(Math.max(1, num(nCmds))).fill(0);
  const suppressedCounts = counts.map(() => 0);
  const shown = [];
  const hiddenGroups = []; // 判为压掉的 [命令序号, 剩余条数, 消息]；兜底发现“其实报出了”时从最近的往前冲抵
  let displayed = 0, suppressed = 0, unknown = 0, viaOut = 0;
  const add = (list, cmd, n) => { const i = Math.min(Math.max(cmd, 1), list.length) - 1; if (i >= 0) list[i] += n; };
  const label = (cmd, msg, n) => `#${cmd} ${msg}` + (n > 1 ? `（同类 ${n} 条）` : '');
  const hide = (cmd, n, msg) => { hiddenGroups.push([cmd, n, msg]); };

  const s = streams || {};
  const errBlocks = (typeof s.errText === 'string') ? splitErrorBlocks(s.errText) : null;
  let outBlocks; // undefined = 还没解析；null = 不可用
  const getOutBlocks = () => {
    if (outBlocks === undefined) outBlocks = (typeof s.outText === 'string') ? splitErrorBlocks(s.outText) : null;
    return outBlocks;
  };
  // 块的“消息区”：从块首到第一个位置行 / CategoryInfo 标记之前（空白已剔除）。错误首行是「来源 : 消息」或就是消息本身，
  // 所以严格的配对是“消息区以核对键结尾”；只判“包含”会张冠李戴 —— 键 fill-1 会配到 fill-10 那一块，还把其后连续的块一起吃掉
  const AREA_END_RE = /所在位置|Atline:|\+CategoryInfo/;
  const areaCache = new Map();
  const areaOf = (b) => {
    let a = areaCache.get(b);
    if (a === undefined) { const m = AREA_END_RE.exec(b); a = m ? b.slice(0, m.index) : b; areaCache.set(b, a); }
    return a;
  };
  // 从 from 起，第一个“自己的消息”与键相符的块及其后连续相符的块：[首块下标, 末块下标+1]；找不到返回 null。
  // 三级从严到宽，宽的那级只在严的那级整段都找不到时才用：消息区以键结尾 → 消息区含键 → 整块含键。
  // 一组最多 n 条记录、每条记录画成一块，所以连续相符的块最多只收 n 块：不设这个上限，同键的下一条命令的块会被这一组吃掉
  const keyPreds = (key) => [
    (b) => areaOf(b).endsWith(key),
    (b) => areaOf(b).includes(key),
    (b) => b.includes(key),
  ];
  const findRun = (blocks, key, from, n) => {
    for (const pred of keyPreds(key)) {
      for (let k = from; k < blocks.length; k++) {
        if (!pred(blocks[k])) continue;
        let j = k + 1;
        while (j < blocks.length && j - k < n && pred(blocks[j])) j++;
        return [k, j];
      }
    }
    return null;
  };
  // 核对必须按时间顺序走游标（命令顺序执行，前一条命令的错误块都在后一条的前面）：只按命令序号稳定排一次，
  // 同一命令内保持原先后顺序，不依赖脚本侧的排列（名额是轮流派的，排不好会交错）
  const ordered = [];
  for (let i = 0; i + 3 < groups.length; i += 4) {
    const n = Math.max(0, num(groups[i + 1]));
    if (n === 0) continue;
    ordered.push([num(groups[i]), n,
      (groups[i + 2] === undefined || groups[i + 2] === null) ? '' : String(groups[i + 2]),
      (groups[i + 3] === undefined || groups[i + 3] === null) ? '(无消息文本)' : String(groups[i + 3])]);
  }
  ordered.sort((a, b) => a[0] - b[0]);
  let curE = 0, curO = 0, used = 0;
  for (const [cmd, n, key, msg] of ordered) {
    let cannotCheck = errBlocks === null || key.length === 0 || viewBad.has(cmd);
    let run = cannotCheck ? null : findRun(errBlocks, key, curE, n);
    let inOut = false;
    if (!run && !cannotCheck) {
      run = findRun(getOutBlocks() || [], key, curO, n);
      if (run) inOut = true;
      else if (getOutBlocks() === null) cannotCheck = true; // stdout 不可读：没法排除它经 2>&1 并进了 stdout
    }
    if (run) {
      const d = run[1] - run[0];
      if (inOut) { curO = run[1]; viaOut += d; } else { curE = run[1]; used += d; }
      const hit = Math.min(d, n);
      displayed += hit;
      add(counts, cmd, hit);
      if (shown.length < MAX_ERROR_GROUPS) shown.push(label(cmd, msg, hit));
      if (hit < n) { suppressed += n - hit; add(suppressedCounts, cmd, n - hit); hide(cmd, n - hit, msg); }
    } else if (cannotCheck) {
      unknown += n; displayed += n;
      add(counts, cmd, n);
      if (shown.length < MAX_ERROR_GROUPS) shown.push(label(cmd, msg, n));
    } else {
      suppressed += n;
      add(suppressedCounts, cmd, n);
      hide(cmd, n, msg);
    }
  }
  // 没排进带回名额的条数（按命令；脚本侧记的是记录条数，不是组数）：无法逐条核对，按“已报出”处理
  for (let i = 0; i + 1 < rest.length; i += 2) {
    const cmd = num(rest[i]);
    const n = Math.max(0, num(rest[i + 1]));
    if (n === 0) continue;
    unknown += n; displayed += n;
    add(counts, cmd, n);
  }
  const total = rec ? Math.max(0, num(rec.total)) : 0;
  // 标记说有错误，却一条组/其余条数都没带回（形状不认识）：按全部报过处理
  if (total > 0 && displayed + suppressed === 0) {
    unknown += total; displayed += total;
    add(counts, counts.length, total);
  }
  // 兜底：没被消费的错误块。“未知”的记录可能就是这些块（改过 $ErrorView 时块里没有消息原文），先冲掉，不重复计数
  let orphan = 0;
  if (errBlocks !== null) {
    orphan = Math.max(0, errBlocks.length - used - unknown);
    if (orphan > 0) {
      const cmd = Math.max(1, num(nCmds)); // 归到最后一条命令：对不上的多半是它（或它启动的子进程）报的
      let take = Math.min(orphan, suppressed);
      for (let k = hiddenGroups.length - 1; k >= 0 && take > 0; k--) {
        const t = Math.min(take, hiddenGroups[k][1]);
        hiddenGroups[k][1] -= t; take -= t;
        suppressed -= t;
        add(suppressedCounts, hiddenGroups[k][0], -t);
      }
      displayed += orphan;
      add(counts, cmd, orphan);
      if (shown.length < MAX_ERROR_GROUPS) shown.push(`#${Math.min(Math.max(cmd, 1), Math.max(counts.length, 1))} （stderr 里有 ${orphan} 处错误格式的输出，对不上带回的错误记录）`);
    }
  }
  const hidden = hiddenGroups.filter((g) => g[1] > 0).slice(0, 5).map((g) => label(g[0], g[2], g[1]));
  return { total, displayed, suppressed, unknown, orphan, viaOut, capped: !!(rec && rec.capped), counts, suppressedCounts, errors: shown, hidden };
}

/**
 * 结局判定（纯函数）：进程结局 + 标记 + 输出里的错误块核对 → status / errorType / 附加字段 / 说明。
 *  - status ∈ success | error | timeout | syntax | rejected
 *  - SYNTAX / SEC / ERR 标记“出现了却解析不出”（含 {"broken":true}）一律 fail-closed：syntax / rejected / error，绝不落到 success
 *  - ERR 只把“在输出里核对到错误块”的错误算进 errorCount 并据此把 success 改成 error（errorType='errorRecords'，退出码保持真实值）；
 *    被命令显式压掉的只记 suppressedErrorCount；stderr 里有对不上记录的错误块也算报过（见 correlateErrors）
 * @param {string|null} errText 净化后的 stderr 全文（截断时为 spill 读回的文本）；null = 不可读
 * @param {string|null} outText 净化并剥掉标记的 stdout 全文（只在带了 ERR 标记时提供）；null = 不可读/未提供
 * @param {number} [nCmds=1] 命令条数
 * @returns {{status:string, errorType?:string, exitCode:number|null, exitCodes:number[]|null, extra:object, notes:string[]}}
 */
function judge({ spawnError, timedOut, exitCode, multi, marks, rawTail, requestId, errText, outText, nCmds }) {
  const notes = [];
  const extra = {};
  let status, errorType, exitCodes = null;
  let finalExit = exitCode;
  const tagBroken = (prefix) => !marks[prefix] && hasMarkerTag(rawTail, requestId, prefix);
  if (spawnError) {
    status = 'error'; errorType = 'spawn'; extra.error = spawnError.message;
  } else if (timedOut) {
    status = 'timeout'; finalExit = null;
  } else if (marks.__VCP_SYNTAX__ || tagBroken('__VCP_SYNTAX__')) {
    const syn = (marks.__VCP_SYNTAX__ && marks.__VCP_SYNTAX__.broken !== true) ? marks.__VCP_SYNTAX__ : null;
    status = 'syntax'; errorType = 'syntax'; finalExit = 0;
    extra.errors = (syn && Array.isArray(syn.errors)) ? syn.errors : [];
    if (!syn) notes.push('标记了语法错误，但标记行不完整，详情丢失');
    notes.push('存在语法错误，命令未执行');
  } else if (marks.__VCP_SEC__ || tagBroken('__VCP_SEC__')) {
    const sec = (marks.__VCP_SEC__ && marks.__VCP_SEC__.broken !== true) ? marks.__VCP_SEC__ : null;
    status = 'rejected'; finalExit = 0;
    errorType = sec ? (sec.verdict === 'forbidden' ? 'forbidden' : 'auth') : 'auth';
    extra.matched = (sec && Array.isArray(sec.matched)) ? sec.matched : [];
    extra.auth = (sec && Array.isArray(sec.auth)) ? sec.auth : [];
    extra.dynamic = (sec && Array.isArray(sec.dynamic)) ? sec.dynamic : [];
    extra.needsAuth = errorType === 'auth';
    if (!sec) notes.push('安全检查未通过，但标记行不完整，命中详情丢失');
    notes.push(errorType === 'forbidden' ? '命中 FORBIDDEN_COMMANDS，命令未执行' : '需要授权（AUTH_REQUIRED_COMMANDS 或动态执行形态），命令未执行');
  } else {
    status = (finalExit === 0) ? 'success' : 'error';
    if (finalExit === null) notes.push('进程被终止，未取得退出码');
  }
  if (multi) {
    const m = marks.__VCP_MULTI__;
    const ran = !timedOut && status !== 'rejected' && status !== 'syntax';
    if (m && m.broken === true) {
      if (ran) { finalExit = null; notes.push('退出码标记行不完整，退出码不可用'); }
    } else if (m && Array.isArray(m.exitCodes)) {
      exitCodes = m.exitCodes.map(Number);
      if (ran) {
        finalExit = exitCodes.find((c) => c !== 0) ?? 0;
        status = (finalExit === 0) ? 'success' : 'error';
      }
      if (m.aborted) notes.push(`命令链在第 ${Number(m.abortedAt) + 1} 条发生终止性错误，其后命令未执行`);
    } else if (ran) {
      notes.push('未收到退出码标记（命令内可能调用了 exit），exitCodes 不可用');
    }
  } else {
    exitCodes = (status === 'rejected' || status === 'syntax' || timedOut) ? null : [finalExit];
  }
  // 命令执行过、PowerShell 报了错误 → 不能因为退出码是 0 就报 success；但只有真报给用户的才算，见 correlateErrors。
  // 没带 ERR 标记也要过一遍：命令清空过 $Error（$Error.Clear()）时记录没了，stderr 里的错误块还在
  const parsed = (marks.__VCP_ERR__ && marks.__VCP_ERR__.broken !== true) ? marks.__VCP_ERR__ : null;
  const recBroken = !parsed && hasMarkerTag(rawTail, requestId, '__VCP_ERR__');
  if (!spawnError && !timedOut && status !== 'rejected' && status !== 'syntax') {
    let corr = null;
    try { corr = recBroken ? null : correlateErrors(parsed, { errText, outText }, nCmds); } catch (_) { corr = null; }
    if (!corr) {
      if (status === 'success') { status = 'error'; errorType = 'errorRecords'; }
      extra.errorCount = null; extra.errorCounts = null; extra.errors = [];
      notes.push('PowerShell 报出了错误记录，但标记行不完整（输出被截断，或命令输出里带了伪造的标记文本），错误数量未知，按出错处理');
    } else {
      if (parsed || corr.displayed > 0) {
        extra.errorCount = corr.displayed;
        extra.errorCounts = corr.counts;
        extra.errors = corr.errors;
      }
      if (corr.displayed > 0) {
        if (status === 'success') { status = 'error'; errorType = 'errorRecords'; }
        notes.push(`PowerShell 报出了 ${corr.displayed} 条错误记录，status 记为 error；退出码 ${finalExit} 是进程的真实退出码` + (finalExit === 0 ? '（非终止性错误不改变它）' : ''));
      }
      if (corr.orphan > 0) notes.push(`stderr 里有 ${corr.orphan} 处错误格式的输出对不上带回的错误记录（命令清空过 $Error、改过 $ErrorView，或是嵌套启动的子 PowerShell 报的错），按“已报出”处理`);
      if (corr.capped) notes.push('错误数量达到了 $Error 的保存上限（4096），条数只是下限');
      if (corr.unknown > 0) notes.push(`有 ${corr.unknown} 条错误无法逐条核对（没排进带回名额、$ErrorView 不是 NormalView 或输出流不可读），按“已报出”处理（保守方向）`);
      if (corr.suppressed > 0) {
        extra.suppressedErrorCount = corr.suppressed;
        extra.suppressedErrorCounts = corr.suppressedCounts;
        notes.push(`另有 ${corr.suppressed} 条错误被命令显式压掉（-ErrorAction SilentlyContinue / 2>$null / 命令自己 try/catch 处理过等），没有报给用户，不计入 status` + (corr.hidden.length ? '：' + corr.hidden.join('；') : ''));
      }
    }
  }
  return { status, errorType, exitCode: finalExit, exitCodes, extra, notes };
}

// 后台“保姆”进程脚本：单一文件内核 —— 以字符串内嵌，经 `<node> -e <src> -- <handoffPath>` 启动，不新增第二个需要同步的文件。
// node -e 时 process.argv 没有脚本路径，参数从 argv[1] 开始（argv[1] = 交接文件路径）。
// 职责：读交接 JSON → 打开日志 fd → 监听每任务命名管道（核心的权威判活依据）→ 以 windowsHide 新建隐藏控制台并 spawn powershell
//       → 写表头 “[VCP bg:<uuid>] pid=<pid> at=<iso>” → 子进程 exit 时写 “[VCP bg:<uuid>] exit=<code> at=<iso>”
//       （核心用该任务的 uuid 锚定解析，任务输出里伪造/串扰的标记行不算数）→ 关 fd → exit 0。
//       spawn 失败写 “[VCP bg:<uuid>] spawn-error=<message>” 再按 exit=1 处理；顶层 try/catch + uncaughtException 兜底：
//       写 “[VCP bg:<uuid>] error=...”，若已起子进程先杀掉再退出，绝不留下无人认领的 powershell。
// 已知局限：包装进程若运行在带 KILL_ON_JOB_CLOSE 的 Windows 作业对象里，保姆进程会继承该作业并随作业关闭而死。
const BABYSITTER_SRC = String.raw`
'use strict';
var fs = require('fs'), cp = require('child_process'), net = require('net');
var handoff = process.argv[1], fd = null, child = null, scriptFile = null, pipe = null;
var st = { state: 'starting', error: null }; // 经管道报告：starting = powershell 尚未起来；running = 已起；error = 起动失败
// 任务 uuid 也经 argv[2] 传入：交接文件读不到时，失败标记行仍然带本任务的 uuid（核心只认带 uuid 的标记行）
var tag = process.argv[2] ? '[VCP bg:' + process.argv[2] + ']' : '[VCP bg]';
function now() { return new Date().toISOString(); }
function w(s) { try { if (fd !== null) fs.writeSync(fd, s + '\n'); } catch (e) { /* ignore */ } }
function finish(code) {
  st.state = 'done';
  try { w(tag + ' exit=' + (typeof code === 'number' ? code : 1) + ' at=' + now()); }
  finally {
    // 交接文件含有完整的子进程环境：无论从哪条路径退出（含交接文件读不出/内容非法）都不把它留在磁盘上
    try { if (handoff) fs.unlinkSync(handoff); } catch (e) { /* 已删或删不掉：忽略 */ }
    try { if (pipe) pipe.close(); } catch (e) { /* ignore */ }
    try { if (fd !== null) fs.closeSync(fd); } catch (e) { /* ignore */ }
    // 临时脚本带着命令内容：子进程早已读完，无论从哪条路径退出都不把它留在磁盘上
    try { if (scriptFile) fs.unlinkSync(scriptFile); } catch (e) { /* ignore */ }
    process.exit(0);
  }
}
function fail(msg) {
  st.state = 'error'; st.error = String(msg).replace(/\s+/g, ' ').slice(0, 300);
  try {
    w(tag + ' error=' + String(msg).replace(/\s+/g, ' ').slice(0, 500));
    if (child && child.pid) {
      try { cp.spawnSync((process.env.SystemRoot || 'C:\\Windows') + '\\System32\\taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }); } catch (e) { /* ignore */ }
    }
  } finally { finish(1); }
}
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
try {
  var h = null, lastErr = null;
  for (var i = 0; i < 40 && h === null; i++) {
    try { h = JSON.parse(fs.readFileSync(handoff, 'utf8')); }
    catch (e) { lastErr = e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
  if (!h || typeof h.logPath !== 'string' || typeof h.exe !== 'string' || typeof h.uuid !== 'string') throw new Error('handoff unreadable: ' + handoff + ' ' + (lastErr ? lastErr.message : ''));
  tag = '[VCP bg:' + h.uuid + ']';
  try { fs.unlinkSync(handoff); } catch (e) { /* ignore */ }
  scriptFile = typeof h.scriptPath === 'string' ? h.scriptPath : null;
  fd = fs.openSync(h.logPath, 'a');
  // 每任务命名管道：连得上 = 这个 taskId 的保姆进程还活着。核心只凭它判活/终止（pid 会被复用，不能作依据）；
  // 管道只回一行任务事实，不接收任何指令。管道起不来就整体失败（否则核心会把活着的任务误判为已结束）
  if (typeof h.pipe === 'string' && h.pipe) {
    pipe = net.createServer(function (c) {
      c.end(JSON.stringify({ taskId: h.taskId, uuid: h.uuid, pid: process.pid, childPid: child && typeof child.pid === 'number' ? child.pid : null, startedAt: h.startedAt, state: st.state, error: st.error }) + '\n');
    });
    pipe.on('error', function (e) { fail('pipe: ' + (e && e.message)); });
    pipe.listen(h.pipe);
  }
  child = cp.spawn(h.exe, h.args, { cwd: h.cwd, env: h.env, windowsHide: true, stdio: ['ignore', fd, fd] });
  if (typeof child.pid === 'number') w(tag + ' pid=' + child.pid + ' at=' + now());
  st.state = typeof child.pid === 'number' ? 'running' : 'starting'; // spawn 同步失败时 pid 为空，随后必有 error 事件
  child.on('error', function (e) {
    st.state = 'error'; st.error = String(e && e.message).replace(/\s+/g, ' ').slice(0, 300);
    w(tag + ' spawn-error=' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 500));
    finish(1);
  });
  child.on('exit', function (code) { finish(code); });
} catch (e) { fail(e && e.stack || e); }
`;

/** 标记行的标签正则：锚定到任务的 uuid；没有 uuid 的旧登记退回到无 uuid 的 “[VCP bg]” */
function bgTagRe(uuid) {
  const id = String(uuid || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return id ? `\\[VCP bg:${id}\\]` : '\\[VCP bg\\]';
}

/** 从日志还原后台任务事实（只认本任务 uuid 的标记行）：childPid（保姆进程写的表头）、退出码、结束时间（脚本或保姆进程写的退出行） */
function bgLogFacts(task) {
  const logPath = typeof task === 'string' ? task : task.logPath;
  const tag = bgTagRe(typeof task === 'string' ? null : task.uuid);
  const exitRe = new RegExp(tag + ' exit=(-?\\d+) at=(\\S+)');
  const pidRe = new RegExp(tag + ' pid=(\\d+) at=');
  const tail = readTail(logPath, 4096).text;
  // pid 表头在文件开头：输出多到把表头挤出尾部窗口时，仍要从头部读（只读前 1 KB）
  let head = '';
  try {
    const fd = fs.openSync(logPath, 'r');
    try { const buf = Buffer.alloc(1024); head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, 1024, 0)); } finally { fs.closeSync(fd); }
  } catch (_) { head = ''; }
  const facts = { childPid: null, exitCode: null, endedAt: null };
  const p = pidRe.exec(head) || pidRe.exec(tail);
  if (p) facts.childPid = Number(p[1]);
  const m = exitRe.exec(tail);
  if (m) {
    facts.exitCode = Number(m[1]);
    try { facts.endedAt = new Date(m[2].replace(/(\.\d{3})\d+/, '$1')).toISOString(); } catch (_) { facts.endedAt = null; }
  }
  return facts;
}

/** 任务收尾：删掉它的临时脚本（登记字段 scriptPath；更早的登记里叫 textFile） */
function forgetScriptFile(task) {
  for (const f of [task && task.scriptPath, task && task.textFile]) {
    if (f) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } }
  }
}

/** 保姆进程已结束：把 running 的任务按日志落到 exited（保留已 stopped 的状态） */
function settleBackground(cfg, taskId) {
  const task = readTasks(cfg).tasks[taskId];
  if (!task) return null;
  const facts = bgLogFacts(task);
  const next = updateTask(cfg, {
    taskId, state: 'exited',
    exitCode: (task.exitCode === null || task.exitCode === undefined) ? facts.exitCode : task.exitCode,
    endedAt: task.endedAt || facts.endedAt || new Date().toISOString(),
    childPid: task.childPid || facts.childPid || undefined,
  }, { keepStopped: true });
  forgetScriptFile(next);
  return next;
}

// ---- 后台判活：命名管道（权威）+ 开机闸 ----
// 本次开机时刻（估算，内核加载时算一次）。早于它的 running 登记必然已失效：那个进程不在了，pid 极可能已被别的进程复用。
const BOOT_TIME = Date.now() - os.uptime() * 1000;
const bgSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function bgPipeName(taskId) { return `\\\\.\\pipe\\vcp-psbg-${taskId}`; }

/** 连任务的命名管道：保姆进程还在就会回一行事实 JSON；连不上/超时 = 任务已结束 */
function bgPipeProbe(taskId, timeoutMs = 500) {
  return new Promise((resolve) => {
    let sock;
    try { sock = net.connect(bgPipeName(taskId)); } catch (_) { resolve(null); return; }
    let buf = '';
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) { /* ignore */ }
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => fin(null));
    sock.on('error', () => fin(null));
    sock.on('end', () => fin(null));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try { fin(JSON.parse(buf.slice(0, i))); } catch (_) { fin(null); }
    });
  });
}

/** taskId 是否仍被一个运行中的任务占着。开机前的旧登记不算（进程必然已不在） */
async function bgTaskBusy(cfg, taskId) {
  const t = readTasks(cfg).tasks[taskId];
  if (!t || t.state !== 'running') return false;
  const ms = Date.parse(t.startedAt);
  if (Number.isFinite(ms) && ms < BOOT_TIME) return false;
  if (await bgPipeProbe(taskId, 300)) return true;
  return isAlive(t.pid); // 保姆进程可能还在启动中（管道未就绪）：宁可拒绝，拒绝没有副作用
}
// 启动确认的上限：node 保姆进程冷启动 + spawn powershell 通常 0.2～0.6 s
const BG_READY_MS = 8000;
const BG_PROBE_MS = 40;

async function runBackground(ctx) {
  const { cfg, env, exe, commands, cwd, taskId, authorized, security, requestId, cmdHash } = ctx;
  const t0 = Date.now();
  const bgDir = path.join(cfg.tmpDir, 'bg');
  fs.mkdirSync(bgDir, { recursive: true });
  const logPath = path.join(bgDir, `${taskId}.log`);
  // 交接文件：只放 {exe,args,cwd,env,logPath,scriptPath,uuid,taskId,startedAt,pipe}；保姆进程读到后立刻删除。
  // 子进程环境体积不小，不走 argv 传大对象；argv 只放交接文件路径。
  const handoffPath = path.join(bgDir, `.${taskId}.${requestId}.handoff.json`);
  const pipeName = bgPipeName(taskId);
  const { scriptPath } = prepareScript(cfg, { texts: commands, uuid: requestId, authorized, security, multi: false, emitMeta: false, bg: true });
  // env 走白名单净化（buildChildEnv，不含凭据）：交接文件与保姆进程都用这一份
  const childEnv = buildChildEnv(env);
  const startedAt = new Date().toISOString();
  const cleanupFiles = () => { for (const f of [handoffPath, scriptPath]) { if (f) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } } } };
  // 启动失败：如实返回 error，不留下 running 的登记（“登记成功但进程已死”的假成功在这里被拦下）
  const failStart = (msg) => {
    cleanupFiles();
    appendLog(cfg, { ts: startedAt, requestId, cmdHash, kind: 'background', taskId, status: 'spawn', exitCode: null, durationMs: Date.now() - t0, stdoutBytes: 0, stderrBytes: 0, truncated: false });
    return baseResult({ status: 'error', errorType: 'spawn', error: msg, taskId, taskStatus: 'spawn-error', running: false, cwd, durationMs: Date.now() - t0, requestId, commandCount: commands.length, notes: [msg] });
  };
  try { fs.writeFileSync(handoffPath, JSON.stringify({ exe, args: PS_ARGS(scriptPath), cwd, env: childEnv, logPath, scriptPath, uuid: requestId, taskId, startedAt, pipe: pipeName }), 'utf8'); }
  catch (e) { return failStart(`后台启动失败（交接文件写入失败）: ${e.message}`); }
  const fd = fs.openSync(logPath, 'w');
  fs.writeSync(fd, `[VCP bg ${taskId}] started ${startedAt} cwd=${cwd} commands=${commands.length}\n`);
  fs.closeSync(fd);
  // 旁车：包装进程以 detached 起保姆进程并 unref()，自己可以立即退出。
  // 不能由包装进程直接起 powershell：Windows PowerShell 5.1 需要控制台，windowsHide 给它的新隐藏控制台归
  // “创建它的进程”所有，包装进程一退控制台即毁；而 detached 直起 powershell 是 DETACHED_PROCESS（无控制台）→ 秒退。
  // 保姆进程自己不需要控制台，且能长期持有给 powershell 用的隐藏控制台。
  // 注意 node -e 时 process.argv 没有脚本路径，参数从 argv[1] 开始。
  // Electron 主进程里 process.execPath 是 electron.exe：给它设 ELECTRON_RUN_AS_NODE=1 才按 node 行为执行 -e
  // （对子进程无害；只放进保姆进程自己的 env，交接文件里的 env 仍是纯净的 childEnv）。
  const isElectronHost = !!(process.versions && process.versions.electron) || /^electron\.exe$/i.test(path.basename(process.execPath));
  const sitterEnv = { ...childEnv };
  if (isElectronHost) sitterEnv.ELECTRON_RUN_AS_NODE = '1';
  let pid;
  let sitter;
  let sitterError = null;
  try {
    sitter = spawn(process.execPath, ['-e', BABYSITTER_SRC, '--', handoffPath, requestId], { cwd: cfg.tmpDir, env: sitterEnv, detached: true, windowsHide: true, stdio: 'ignore' });
    pid = sitter.pid;
  } catch (e) {
    pid = undefined;
    sitterError = e;
  }
  if (!pid) return failStart(`后台启动失败（保姆进程未能创建）: ${sitterError ? sitterError.message : 'unknown'}`);
  // task.pid = 保姆进程 pid（仅供展示/排查与归属校验；判活与终止以命名管道为准，见 taskAction）
  const task = { taskId, uuid: requestId, pid, childPid: null, pipe: pipeName, logPath, scriptPath, commandCount: commands.length, cmdHash, cwd, startedAt, state: 'running', exitCode: null, endedAt: null };
  try { updateTask(cfg, task, { strict: true }); }
  catch (e) {
    // 登记不上（tmp/bg/tasks.json 写不进去）= 之后 action=status|read|kill 都找不到它：不放任一个查不到也停不掉的任务在后台跑。
    // 这个 pid 是本进程刚 spawn 出来的直接子进程，整树终止没有 pid 复用问题
    sitter.on('error', () => { /* 已终止，起不来也无所谓 */ });
    sitter.unref();
    activePids.delete(pid);
    try { taskkillTree(pid, env, { sync: true }); } catch (_) { /* ignore */ }
    removeTaskLog(cfg, task, {});
    return failStart(`后台任务登记失败，未启动（tmp/bg/tasks.json 写入失败）: ${e.message}`);
  }
  activePids.set(pid, { requestId, startedAt: Date.now(), background: true, taskId });
  const abandon = (state) => {
    activePids.delete(pid);
    cleanupFiles();
    updateTask(cfg, { taskId, state, endedAt: new Date().toISOString() });
  };
  sitter.on('error', () => abandon('spawn-error'));
  // 仅常驻父进程（分布式版）收得到：保姆进程总以 exit 0 结束，真正的退出码/结束时间从日志还原
  sitter.on('exit', () => {
    activePids.delete(pid);
    settleBackground(cfg, taskId);
  });
  sitter.unref();
  // 启动确认：等保姆进程的命名管道就绪并报告 powershell 已起来。起不来（或已报错）就终止保姆进程并返回 error。
  let info = null;
  const deadline = Date.now() + BG_READY_MS;
  while (Date.now() < deadline) {
    info = await bgPipeProbe(taskId, 300);
    if (info && info.state !== 'starting') break;
    info = null;
    await bgSleep(BG_PROBE_MS);
  }
  if (!info || (info.state !== 'running' && info.state !== 'done')) {
    const why = info && info.error ? info.error : '保姆进程未在限定时间内就绪';
    // 整树终止：这个 pid 是本进程刚 spawn 出来的直接子进程（不存在 pid 复用问题）；万一 powershell 已起也一并收掉
    try { taskkillTree(pid, env, { sync: true }); } catch (_) { /* ignore */ }
    abandon('spawn-error');
    return failStart(`后台任务未能启动: ${why}`);
  }
  const childPid = typeof info.childPid === 'number' ? info.childPid : null;
  if (childPid) updateTask(cfg, { taskId, childPid });
  // 极短的命令：确认时 powershell 已经跑完（保姆进程正要退出）→ 直接按日志报已结束，不报 running
  if (info.state === 'done') {
    const next = settleBackground(cfg, taskId);
    return baseResult({
      status: 'background', taskId, taskStatus: 'exited', running: false, pid, childPid: childPid || undefined, logPath, startedAt,
      endedAt: (next && next.endedAt) || null, exitCode: next ? next.exitCode : null, timeoutMs: null, durationMs: Date.now() - t0, requestId, commandCount: commands.length,
      notes: ['后台任务已启动并在确认期间内运行完毕'],
    });
  }
  const r = baseResult({
    status: 'background', taskId, taskStatus: 'running', running: true, pid, childPid: childPid || undefined, logPath, startedAt, cwd,
    timeoutMs: null, durationMs: Date.now() - t0, requestId, commandCount: commands.length,
    notes: [`后台任务已启动（脱离父进程、无窗口、无超时，启动已确认）；用 action=status|read|kill + taskId=${taskId} 管理`],
  });
  appendLog(cfg, { ts: startedAt, requestId, cmdHash, kind: 'background', taskId, status: 'background', exitCode: null, durationMs: r.durationMs, stdoutBytes: 0, stderrBytes: 0, truncated: false });
  return r;
}
function runForeground(ctx) {
  const { cfg, env, exe, commands, cwd, timeoutMs, maxOutputBytes, authorized, security, requestId, cmdHash, onChunk } = ctx;
  const multi = commands.length > 1;
  return new Promise((resolve) => {
    const t0 = Date.now();
    let scriptPath = null;
    try {
      ({ scriptPath } = prepareScript(cfg, { texts: commands, uuid: requestId, authorized, security, multi, emitMeta: true, bg: false }));
    } catch (e) {
      const r = baseResult({ status: 'error', errorType: 'internal', error: e.message, durationMs: Date.now() - t0, cwd, requestId });
      return resolve(r);
    }
    const spillDir = path.join(cfg.tmpDir, 'spill');
    const out = new StreamSink('stdout', { maxBytes: maxOutputBytes, spillPath: path.join(spillDir, `${requestId}.stdout.log`), onChunk, rawTailBytes: MARKER_TAIL_BYTES });
    const err = new StreamSink('stderr', { maxBytes: maxOutputBytes, spillPath: path.join(spillDir, `${requestId}.stderr.log`), onChunk });

    let child;
    try {
      child = spawn(exe, PS_ARGS(scriptPath), { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const r = baseResult({ status: 'error', errorType: 'spawn', error: e.message, durationMs: Date.now() - t0, cwd, requestId, timeoutMs });
      if (scriptPath) { try { fs.unlinkSync(scriptPath); } catch (_) { /* ignore */ } }
      return resolve(r);
    }
    const pid = child.pid || null;
    if (pid) activePids.set(pid, { requestId, startedAt: Date.now(), background: false });

    let exited = false, exitCode = null, timedOut = false, spawnError = null, done = false;
    const ended = { stdout: false, stderr: false };
    let drainTimer = null, timeoutTimer = null, killTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(drainTimer); clearTimeout(timeoutTimer); clearTimeout(killTimer);
      if (pid) activePids.delete(pid);
      try { child.stdout.destroy(); } catch (_) { /* ignore */ }
      try { child.stderr.destroy(); } catch (_) { /* ignore */ }
      if (scriptPath) { try { fs.unlinkSync(scriptPath); } catch (_) { /* ignore */ } }
      const o = out.finish();
      const e = err.finish();
      // 标记可能同时有多枚（MULTI + ERR）；SYNTAX / SEC 一出现命令就没执行，不会再有别的
      const rawTail = out.rawTail.toBuffer();
      const marks = extractMarkers(rawTail, requestId);
      // stdoutBytes 只算命令自己的输出：内部标记行不是命令输出（被拒绝的命令 stdout 为空时不能报出标记行的字节数）
      const stdoutBytes = Math.max(0, o.bytes - markerBytesOf(rawTail, requestId));
      // 标记“出现了”就从 stdout 剥掉，哪怕解析不出 —— 绝不外泄
      const stdoutText = MARKER_PREFIXES.some((p) => hasMarkerTag(rawTail, requestId, p)) ? stripMarker(o.text, requestId) : o.text;
      const stderrText = scrubPsInternals(e.text);
      // 核对“错误是否真的报给了用户”要看完整输出：被截断时从 spill 文件读回（上限内），读不到就按未知处理（保守）
      const errText = e.truncated ? readSpillText(e, STDERR_MATCH_MAX_BYTES) : stderrText;
      // stdout 只在带了 ERR 标记时才需要全文（核对经 2>&1 并进标准输出的错误）
      let outText = null;
      if (hasMarkerTag(rawTail, requestId, '__VCP_ERR__')) {
        if (o.truncated) { const full = readSpillText(o, STDERR_MATCH_MAX_BYTES); outText = full === null ? null : stripMarker(full, requestId); }
        else outText = stdoutText;
      }
      const verdict = judge({ spawnError, timedOut, exitCode, multi, marks, rawTail, requestId, errText, outText, nCmds: commands.length });
      const { status, errorType, exitCodes, extra, notes } = verdict;
      const finalExit = verdict.exitCode;
      const r = baseResult({
        status, exitCode: finalExit, exitCodes, stdout: stdoutText, stderr: stderrText, durationMs: Date.now() - t0,
        truncated: o.truncated || e.truncated, spillPath: o.spillPath || e.spillPath || null,
        stdoutBytes, stderrBytes: e.bytes, pid, cwd, timeoutMs, requestId, notes,
      });
      if (errorType) r.errorType = errorType;
      Object.assign(r, extra);
      if (r.truncated && e.spillPath && e.spillPath !== r.spillPath) r.stderrSpillPath = e.spillPath;
      if (timedOut) r.partial = true;
      appendLog(cfg, { ts: new Date().toISOString(), requestId, cmdHash, status: r.status, exitCode: r.exitCode, durationMs: r.durationMs, stdoutBytes: r.stdoutBytes, stderrBytes: r.stderrBytes, truncated: r.truncated });
      resolve(r);
    };

    const maybeFinish = () => { if (exited && ended.stdout && ended.stderr) finish(); };
    const scheduleDrain = () => { if (ended.stdout && ended.stderr) finish(); else { clearTimeout(drainTimer); drainTimer = setTimeout(finish, DRAIN_GRACE_MS); } };

    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.stdout.on('end', () => { ended.stdout = true; maybeFinish(); });
    child.stderr.on('end', () => { ended.stderr = true; maybeFinish(); });
    child.stdout.on('error', () => { ended.stdout = true; maybeFinish(); });
    child.stderr.on('error', () => { ended.stderr = true; maybeFinish(); });
    child.on('error', (e) => { spawnError = e; exited = true; clearTimeout(timeoutTimer); scheduleDrain(); });
    child.on('exit', (code) => { exited = true; exitCode = code; clearTimeout(timeoutTimer); scheduleDrain(); });

    timeoutTimer = setTimeout(() => {
      if (done || exited) return;
      timedOut = true;
      if (pid) taskkillTree(pid, env); // 整树击杀
      killTimer = setTimeout(() => { try { child.kill(); } catch (_) { /* ignore */ } finish(); }, KILL_FALLBACK_MS);
    }, timeoutMs);
  });
}

/**
 * 统一入口。
 * @param {object} opts
 *   command | commands   命令（字符串 / 字符串数组；commands 多条时同进程顺序执行）
 *   timeoutMs | timeout  超时（毫秒 | 秒，≤600）
 *   cwd                  工作目录（默认 USERPROFILE）
 *   background           true → 真后台运行
 *   taskId               后台任务 ID（配合 background / action）
 *   action               'status' | 'read' | 'kill'（配合 taskId）
 *   readBytes            action=read 时读取的日志尾字节数（默认 8192）
 *   maxOutputBytes       stdout/stderr 各自限幅（默认 256KiB）
 *   password             tool_password（只在内存里与 DECRYPTED_AUTH_CODE 比对）
 *   preAuthorized        调用方已通过其它方式完成授权（如 GUI 人工确认）
 *   security             { forbidden:[], auth:[] } 覆盖 config.env（测试用）
 *   config               loadConfig() 的结果（省略则自动加载）
 *   onChunk              ({stream, chunk}) => void 流式回调
 *   env                  用于派生子进程 env 的环境（默认 process.env）
 * @returns {Promise<object>} 永不因命令级失败 reject；仅参数非法时 reject(ArgError)
 */
async function runCommand(opts = {}) {
  const t0 = Date.now();
  const env = opts.env || process.env;
  const cfg = opts.config || loadConfig(opts.pluginDir || __dirname, env);
  const requestId = crypto.randomUUID();

  if (opts.action !== undefined && opts.action !== null && opts.action !== '') {
    try { return await taskAction(cfg, opts, env); } catch (e) { if (e.isArgError) throw e; return baseResult({ status: 'error', errorType: 'internal', error: e.message, requestId }); }
  }

  const commands = normalizeCommands(opts); // 参数非法 → throw ArgError
  const cwd = (opts.cwd !== undefined && opts.cwd !== null && String(opts.cwd).trim() !== '')
    ? path.resolve(String(opts.cwd))
    : (env.USERPROFILE || process.cwd());
  let cwdOk = false;
  try { cwdOk = fs.statSync(cwd).isDirectory(); } catch (_) { cwdOk = false; }
  if (!cwdOk) throw new ArgError(`cwd 不存在或不是目录: ${cwd}`);
  const timeoutMs = resolveTimeoutMs(opts);
  const maxOutputBytes = Number(opts.maxOutputBytes) > 0 ? Math.floor(Number(opts.maxOutputBytes)) : DEFAULT_MAX_OUTPUT_BYTES;
  const background = parseBool(opts.background);
  const security = buildSecurity(cfg, opts.security);
  const password = opts.password !== undefined ? opts.password : opts.tool_password;
  const authorized = parseBool(opts.preAuthorized) || checkPassword(cfg, password);
  const cmdHash = cmdHashOf(commands);
  const exe = resolveExe(cfg, env);
  const childEnv = buildChildEnv(env);

  const ctx = { cfg, env, exe, commands, cwd, timeoutMs, maxOutputBytes, authorized, security, requestId, cmdHash, onChunk: typeof opts.onChunk === 'function' ? opts.onChunk : null };

  if (background) {
    if (commands.length > 1) throw new ArgError('background 模式只支持单条命令');
    ctx.taskId = sanitizeTaskId(opts.taskId || `bg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`);
    // 同一 taskId 不允许同时属于两个任务：否则登记被覆盖、日志被截断，旧任务失联且再也无法按 taskId 管理
    if (await bgTaskBusy(cfg, ctx.taskId)) {
      const explicit = opts.taskId !== undefined && opts.taskId !== null && String(opts.taskId).trim() !== '';
      if (explicit) throw new ArgError(`taskId 已被运行中的任务占用: ${ctx.taskId}（请换一个 taskId，或先用 action=kill 结束它）`);
      for (let i = 0; i < 5 && await bgTaskBusy(cfg, ctx.taskId); i++) ctx.taskId = sanitizeTaskId(`bg-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`);
      if (await bgTaskBusy(cfg, ctx.taskId)) throw new ArgError('无法分配空闲的 taskId，请稍后重试');
    }
    return runBackground(ctx);
  }
  const r = await runForeground(ctx);
  // 只在“确实因为需要授权而被拒”时解释：命令本来不需要授权（已照常执行）、或命中 FORBIDDEN（给了密码也拒）时不说这句。
  // 原因如实分两种：进程里没有授权码 / 有授权码但与给出的密码不一致
  if (password && !authorized && !parseBool(opts.preAuthorized) && r.status === 'rejected' && r.errorType === 'auth') {
    r.notes.push(hasAuthCode(cfg)
      ? '提供了 tool_password，但与 DECRYPTED_AUTH_CODE 不一致，授权未通过'
      : '提供了 tool_password，但当前进程没有可用的 DECRYPTED_AUTH_CODE，无法完成授权');
  }
  void t0;
  return r;
}

// ---------------------------------------------------------------------------
// 结果格式化（两个封装共用；无 markdown 围栏）
// ---------------------------------------------------------------------------

function truncateForLog(s, n = 300) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function formatResult(r, title) {
  const L = [];
  L.push(`=== ${title} ===`);
  const ex = (r.exitCode === null || r.exitCode === undefined) ? 'n/a' : r.exitCode;
  L.push(`status=${r.status} exit=${ex} time=${r.durationMs}ms cwd=${r.cwd || ''}`);
  if (r.errorType === 'syntax') {
    L.push('--- syntax errors ---');
    for (const [i, e] of (r.errors || []).entries()) L.push(`#${i + 1} line ${e.line} col ${e.column}: ${e.message}  [${truncateForLog(e.extent, 120)}]`);
    L.push('(语法检查未通过，命令未执行)');
  } else if (r.status === 'rejected') {
    L.push('--- security ---');
    L.push(`reason=${r.errorType}`);
    // 键入名与解析名不同（走了别名）时两个都显示：rm（即 remove-item）
    const cmdLabel = (m) => (m.typed && m.typed !== m.command ? `${m.typed}（即 ${m.command}）` : m.command);
    for (const m of (r.matched || [])) L.push(`forbidden: ${cmdLabel(m)}${m.phrase ? ` (phrase: ${m.phrase})` : ''}  [${truncateForLog(m.extent, 120)}]`);
    for (const m of (r.auth || [])) L.push(`auth-required: ${cmdLabel(m)}  [${truncateForLog(m.extent, 120)}]`);
    for (const m of (r.dynamic || [])) L.push(`dynamic: ${m.kind}${m.command ? ` ${cmdLabel(m)}` : ''}  [${truncateForLog(m.extent, 120)}]`);
    L.push(r.errorType === 'forbidden' ? '(命中 FORBIDDEN_COMMANDS，命令未执行)' : '(需要授权：请提供与 DECRYPTED_AUTH_CODE 一致的 tool_password，或在分布式版中通过交互确认)');
  } else if (r.errorType === 'spawn' || r.errorType === 'internal' || r.errorType === 'unknownTask') {
    L.push('--- error ---');
    L.push(r.error || '(unknown)');
  }
  // PowerShell 错误记录摘要（错误文本本体在 stderr；这里按命令编号归拢，便于对上是第几条命令出的错）
  if (r.errorType !== 'syntax' && r.status !== 'rejected' && Array.isArray(r.errors) && r.errors.length) {
    L.push('--- errors ---');
    L.push(...r.errors.map((m) => String(m)));
    // errors 里是“连续同类归并”后的组，组数 ≤ 列出的行数，条数在 errorCount；同类多条的行尾已标“（同类 n 条）”
    if (r.errorCount > r.errors.length) L.push(`(共 ${r.errorCount} 条错误记录，这里按同类归并列出 ${r.errors.length} 组；“#数字”是出错的命令序号，完整文本见 stderr)`);
  }
  if (r.status === 'background') {
    L.push('--- task ---');
    L.push(`taskId=${r.taskId}`);
    if (r.action) L.push(`action=${r.action}`);
    L.push(`taskStatus=${r.taskStatus || 'running'}`);
    L.push(`running=${r.running === undefined ? 'n/a' : r.running}`);
    if (r.pid) L.push(`pid=${r.pid}`); // 保姆进程 pid（寿命 == 任务寿命）
    if (r.childPid) L.push(`childPid=${r.childPid}`); // powershell 子进程 pid（从日志表头解析，解析不到则省略）
    if (r.logPath) L.push(`log=${r.logPath}`);
    if (r.logBytes !== undefined) L.push(`logBytes=${r.logBytes}`);
    if (r.startedAt) L.push(`startedAt=${r.startedAt}`);
    if (r.endedAt) L.push(`endedAt=${r.endedAt}`);
    if (r.exitCode !== null && r.exitCode !== undefined) L.push(`exit=${r.exitCode}`);
    if (r.killed !== undefined) L.push(`killed=${r.killed}`);
  }
  if (r.status !== 'background' || r.action === 'read') {
    L.push('--- stdout ---');
    L.push(r.stdout && r.stdout.length ? r.stdout.replace(/\s+$/, '') : '(empty)');
  }
  if (r.stderr && r.stderr.trim()) {
    L.push('--- stderr ---');
    L.push(r.stderr.replace(/\s+$/, ''));
  }
  L.push('--- notes ---');
  L.push(`truncated=${!!r.truncated} spill=${r.spillPath || 'none'} exitCodes=${r.exitCodes === null ? 'n/a' : JSON.stringify(r.exitCodes)} stdoutBytes=${r.stdoutBytes} stderrBytes=${r.stderrBytes} requestId=${r.requestId || 'n/a'}`);
  if (r.notes && r.notes.length) L.push(...r.notes);
  return L.join('\n');
}

module.exports = {
  CORE_VERSION,
  ArgError,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  ENV_WHITELIST,
  DYNAMIC_COMMANDS,
  loadConfig,
  purgeSensitiveEnv,
  buildChildEnv,
  resolveExe,
  buildScript,
  runCommand,
  formatResult,
  getActivePids,
  killAll,
  isAlive,
  taskkillTree,
  scrubPsInternals,
  correlateErrors,
  judge,
  BABYSITTER_SRC,
  bgLogFacts,
};
