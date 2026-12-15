// routes/taskScheduler.js
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const schedule = require('node-schedule');

let pluginManager;
let webSocketServer;
let DEBUG_MODE = false;

const TIMED_CONTACTS_DIR = path.join(__dirname, '..', 'VCPTimedContacts');
const scheduledJobs = new Map();

// === 新增：将 AI 回复写入当前话题的 history.json ===
async function appendToActiveHistory(replyText, senderName) {
    try {
        const userDataBase = path.join(__dirname, '..', '..', 'VCPChat', 'AppData', 'UserData');
        if (!fsSync.existsSync(userDataBase)) return;
        
        const userDirs = fsSync.readdirSync(userDataBase).filter(d => d.startsWith('_Agent_'));
        let latestHistoryPath = null;
        let latestMtime = 0;
        
        for (const userDir of userDirs) {
            const topicsDir = path.join(userDataBase, userDir, 'topics');
            if (!fsSync.existsSync(topicsDir)) continue;
            
            const topicDirs = fsSync.readdirSync(topicsDir);
            for (const topicDir of topicDirs) {
                const historyPath = path.join(topicsDir, topicDir, 'history.json');
                if (fsSync.existsSync(historyPath)) {
                    const stat = fsSync.statSync(historyPath);
                    if (stat.mtimeMs > latestMtime) {
                        latestMtime = stat.mtimeMs;
                        latestHistoryPath = historyPath;
                    }
                }
            }
        }
        
        if (latestHistoryPath) {
            const content = fsSync.readFileSync(latestHistoryPath, 'utf-8');
            let history = JSON.parse(content);
            if (!Array.isArray(history)) history = [];
            
            const now = new Date();
            const timestamp = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}T${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
            
            // 添加用户消息（系统触发）
            history.push({
                role: 'user',
                content: `[⏰ 定时提醒触发]`,
                timestamp: timestamp,
                timed_trigger: true
            });
            
            // 添加 AI 回复
            history.push({
                role: 'assistant',
                content: replyText,
                timestamp: timestamp,
                model: 'scheduled-task',
                agentName: senderName || '露西亚'
            });
            
            fsSync.writeFileSync(latestHistoryPath, JSON.stringify(history, null, 2), 'utf-8');
            console.log(`[TaskScheduler] AI 回复已写入聊天历史: ${latestHistoryPath}`);
        }
    } catch (err) {
        console.error(`[TaskScheduler] 写入聊天历史失败:`, err.message);
    }
}

async function executeTimedContact(task, filePath) {
    try {
        const scheduledTime = new Date(task.scheduledLocalTime);
        const formattedTime = `${scheduledTime.getFullYear()}-${(scheduledTime.getMonth() + 1).toString().padStart(2, '0')}-${scheduledTime.getDate().toString().padStart(2, '0')} ${scheduledTime.getHours().toString().padStart(2, '0')}:${scheduledTime.getMinutes().toString().padStart(2, '0')}:${scheduledTime.getSeconds().toString().padStart(2, '0')}`;
        
        if (!task.tool_call || !task.tool_call.tool_name || !task.tool_call.arguments) {
            console.error(`[TaskScheduler] 任务文件 ${path.basename(filePath)} 格式无效。`);
            webSocketServer.broadcast({
                type: 'vcp_log',
                data: {
                    tool_name: 'TaskScheduler',
                    status: 'error',
                    content: `执行定时任务 ${task.taskId} 失败: 无效的任务格式。`,
                    source: 'task_scheduler_executor_error'
                }
            }, 'VCPLog');
            return;
        }

        const { tool_name, arguments: toolArgs } = task.tool_call;

        if (tool_name === 'AgentAssistant' && toolArgs.prompt) {
            toolArgs.prompt = `[预定通讯: ${formattedTime}] ${toolArgs.prompt}`;
        }

        console.log(`[TaskScheduler] 正在执行任务 ${task.taskId}: 调用插件 '${tool_name}'...`);
        const result = await pluginManager.processToolCall(tool_name, toolArgs);
        
        console.log(`[TaskScheduler] 任务 ${task.taskId} (${tool_name}) 已处理。`);
        
        let resultSummary = `[无法从插件获取明确的回复内容]`;
        if (result) {
            resultSummary = typeof result === 'object' ? JSON.stringify(result) : String(result);
        }

        webSocketServer.broadcast({
            type: 'vcp_log',
            data: {
                tool_name: `${tool_name} (Timed)`,
                status: 'success',
                content: `定时任务 ${task.taskId} 已成功执行。\n插件响应: ${resultSummary.substring(0, 500)}`,
                source: 'task_scheduler_executor'
            }
        }, 'VCPLog');

        // 提取AI回复内容
        let replyText = '';
        if (result && result.result && result.result.content && result.result.content[0] && result.result.content[0].text) {
            replyText = result.result.content[0].text;
        } else {
            replyText = resultSummary.substring(0, 2000);
        }

        // 通过 plugin_callback_notification 推送到前端通知区域
        webSocketServer.broadcast({
            type: 'plugin_callback_notification',
            data: {
                requestId: task.taskId,
                pluginName: `${tool_name} (Timed)`,
                status: 'Succeed',
                message: `### ⏰ 定时任务触发通知\n\n${replyText}`
            }
        });

        // === 新增：将 AI 回复写入聊天历史 ===
        const senderName = toolArgs.agent_name || '露西亚';
        await appendToActiveHistory(replyText, senderName);
        
        // 通知前端刷新聊天历史
        webSocketServer.broadcast({
            type: 'reload_history',
            data: { reason: 'timed_task' }
        });
        // === 新增结束 ===

    } catch (error) {
        console.error(`[TaskScheduler] 执行任务 ${task.taskId} 时发生错误:`, error);
        webSocketServer.broadcast({
            type: 'vcp_log',
            data: {
                tool_name: `${task.tool_call?.tool_name || 'UnknownPlugin'} (Timed)`,
                status: 'error',
                content: `执行定时任务 ${task.taskId} 失败: ${error.message || '未知错误'}`,
                details: error.stack || JSON.stringify(error),
                source: 'task_scheduler_executor_error'
            }
        }, 'VCPLog');
    } finally {
        try {
            await fs.unlink(filePath);
            console.log(`[TaskScheduler] 已删除任务文件: ${path.basename(filePath)}`);
        } catch (unlinkError) {
            console.error(`[TaskScheduler] 删除任务文件 ${path.basename(filePath)} 失败:`, unlinkError);
        }
    }
}

async function scheduleTaskFromFile(filePath) {
    try {
        const content = await fs.readFile(filePath, 'utf-8');
        const task = JSON.parse(content);
        if (!task.scheduledLocalTime || !task.taskId) {
            console.error(`[TaskScheduler] 任务文件 ${path.basename(filePath)} 格式错误。`);
            return;
        }

        if (scheduledJobs.has(task.taskId)) {
            if (DEBUG_MODE) console.log(`[TaskScheduler] 任务 ${task.taskId} 已被调度。`);
            return;
        }

        const scheduledTime = new Date(task.scheduledLocalTime);

        if (scheduledTime.getTime() <= Date.now()) {
            console.warn(`[TaskScheduler] 任务 ${task.taskId} 已过期，立即执行...`);
            executeTimedContact(task, filePath);
        } else {
            const job = schedule.scheduleJob(scheduledTime, () => {
                console.log(`[TaskScheduler] 正在执行定时任务: ${task.taskId}`);
                executeTimedContact(task, filePath);
                scheduledJobs.delete(task.taskId);
            });
            
            scheduledJobs.set(task.taskId, job);
            console.log(`[TaskScheduler] 已调度任务 ${task.taskId} 在 ${scheduledTime.toLocaleString()} 执行。`);
        }
    } catch (e) {
        if (e.code !== 'ENOENT') {
            console.error(`[TaskScheduler] 处理任务文件 ${path.basename(filePath)} 失败:`, e);
        }
    }
}

function startTimedContactWatcher() {
    console.log(`[TaskScheduler] 启动目录监视: ${TIMED_CONTACTS_DIR}`);
    try {
        fsSync.watch(TIMED_CONTACTS_DIR, (eventType, filename) => {
            if (filename && filename.endsWith('.json')) {
                const filePath = path.join(TIMED_CONTACTS_DIR, filename);
                const taskId = filename.replace('.json', '');

                fs.access(filePath, fsSync.constants.F_OK)
                  .then(() => {
                      if (DEBUG_MODE) console.log(`[TaskScheduler] 监视器发现文件变更: ${filename}`);
                      scheduleTaskFromFile(filePath);
                  })
                  .catch(() => {
                      if (scheduledJobs.has(taskId)) {
                          console.log(`[TaskScheduler] 监视器发现文件删除: ${filename}。取消已调度的任务。`);
                          const job = scheduledJobs.get(taskId);
                          if (job) job.cancel();
                          scheduledJobs.delete(taskId);
                      }
                  });
            }
        });
    } catch (error) {
        console.error(`[TaskScheduler] 启动目录监视失败:`, error);
    }
}

async function scheduleAllPendingTasks() {
    try {
        await fs.mkdir(TIMED_CONTACTS_DIR, { recursive: true });
        const files = await fs.readdir(TIMED_CONTACTS_DIR);
        const jsonFiles = files.filter(f => f.endsWith('.json'));
        
        if (jsonFiles.length > 0) {
            console.log(`[TaskScheduler] 发现 ${jsonFiles.length} 个待处理的定时任务，开始调度...`);
            for (const file of jsonFiles) {
                const filePath = path.join(TIMED_CONTACTS_DIR, file);
                await scheduleTaskFromFile(filePath);
            }
        } else {
            console.log(`[TaskScheduler] 未发现待处理的定时任务。调度器将保持待命。`);
        }
    } catch (error) {
        console.error('[TaskScheduler] 初始化定时任务调度器失败:', error);
    }
}

function initialize(_pluginManager, _webSocketServer, _debugMode) {
    pluginManager = _pluginManager;
    webSocketServer = _webSocketServer;
    DEBUG_MODE = _debugMode;
    
    console.log('正在初始化通用任务调度器...');
    scheduleAllPendingTasks();
    startTimedContactWatcher();
    console.log('通用任务调度器已初始化并开始监视任务。');
}

function shutdown() {
    if (scheduledJobs.size > 0) {
        console.log(`[TaskScheduler] 正在清除 ${scheduledJobs.size} 个已调度的任务...`);
        for (const [taskId, job] of scheduledJobs.entries()) {
            if (job) {
                job.cancel();
                console.log(`  - 已取消任务ID: ${taskId}`);
            }
        }
        scheduledJobs.clear();
    }
}

module.exports = {
    initialize,
    shutdown
};