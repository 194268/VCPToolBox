// Plugin/ImageProcessor/image-processor.js
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
let mediaBase64Cache = {};

/**
 * 将 file:// 路径或本地文件路径读取并转为 data:mime;base64,... 格式。
 * 也支持 http(s):// URL 的下载。
 */
async function resolveFileToBase64(fileUri) {
    // 修复：file:///D:/... 格式的路径解析 Bug
    // 之前 file:///D:/... 会被解析成 /D:/...，然后 path.resolve 拼上 cwd 变成 D:\D:\...
    // 现在检测到 /<盘符>:/ 开头时，去掉前面的 /
    // 已经是 data: URI
    if (/^data:/i.test(fileUri)) return fileUri;

    let filePath = fileUri;
    let mimeType = 'application/octet-stream';

    // 处理 file:// 协议
    if (/^file:\/\//i.test(fileUri)) {
        filePath = decodeURIComponent(fileUri.replace(/^file:\/\//i, ''));
    }
    // 处理 http(s):// URL — 下载后转 base64
    else if (/^https?:\/\//i.test(fileUri)) {
        try {
            const { default: fetch } = await import('node-fetch');
            const resp = await fetch(fileUri);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const buf = Buffer.from(await resp.arrayBuffer());
            mimeType = resp.headers.get('content-type') || 'image/png';
            return `data:${mimeType};base64,${buf.toString('base64')}`;
        } catch (e) {
            console.error(`[MultiModalProcessor] 下载远程图片失败 ${fileUri}:`, e.message);
            return null;
        }
    }

    // BugFix: 修复 file:// 处理后残留的前导斜杠导致 Windows 路径重复盘符
    if (filePath.charAt(0) === '/' && filePath.length > 2 && filePath.charAt(2) === ':') {
        filePath = filePath.substring(1);
    }

    // 根据扩展名推断 MIME
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
        '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
        '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'audio/ogg',
    };
    mimeType = mimeMap[ext] || 'application/octet-stream';

    try {
        const buf = await fs.readFile(filePath);
        return `data:${mimeType};base64,${buf.toString('base64')}`;
    } catch (e) {
        console.error(`[MultiModalProcessor] 读取文件失败 ${filePath}:`, e.message);
        return null;
    }
}

/**
 * 判断一个 URI 是否为可解析的媒体来源（data: / file: / http(s): / Windows 绝对路径）
 */
function isResolvableMedia(uri) {
    if (typeof uri !== 'string') return false;
    return /^data:/i.test(uri) ||
           /^file:\/\//i.test(uri) ||
           /^https?:\/\//i.test(uri) ||
           /^[A-Za-z]:[\\/]/.test(uri);
}
// Cache file will be stored inside the plugin's directory for better encapsulation
const mediaCacheFilePath = path.join(__dirname, 'multimodal_cache.json');
let pluginConfig = {}; // To store config passed from Plugin.js

// --- Debug logging (simplified for plugin) ---
function debugLog(message, data) {
    if (pluginConfig.DebugMode) {
        console.log(`[MultiModalProcessor][Debug] ${message}`, data !== undefined ? JSON.stringify(data, null, 2) : '');
    }
}

async function loadMediaCacheFromFile() {
    try {
        const data = await fs.readFile(mediaCacheFilePath, 'utf-8');
        mediaBase64Cache = JSON.parse(data);
        console.log(`[MultiModalProcessor] Loaded ${Object.keys(mediaBase64Cache).length} media cache entries from ${mediaCacheFilePath}`);
    } catch (error) {
        if (error.code === 'ENOENT') {
            console.log(`[MultiModalProcessor] Cache file ${mediaCacheFilePath} not found. Initializing new cache.`);
            mediaBase64Cache = {};
            await saveMediaCacheToFile(); // Create an empty cache file
        } else {
            console.error(`[MultiModalProcessor] Error reading media cache file ${mediaCacheFilePath}:`, error);
            mediaBase64Cache = {}; // Fallback to empty cache
        }
    }
}

async function saveMediaCacheToFile() {
    try {
        await fs.writeFile(mediaCacheFilePath, JSON.stringify(mediaBase64Cache, null, 2));
        debugLog(`Media cache saved to ${mediaCacheFilePath}`);
    } catch (error) {
        console.error(`[MultiModalProcessor] Error saving media cache to ${mediaCacheFilePath}:`, error);
    }
}

async function translateMediaAndCacheInternal(base64DataWithPrefix, mediaIndexForLabel, currentConfig) {
    const { default: fetch } = await import('node-fetch');
    const base64PrefixPattern = /^data:(image|audio|video)\/[^;]+;base64,/;
    const pureBase64Data = base64DataWithPrefix.replace(base64PrefixPattern, '');
    const mediaMimeType = (base64DataWithPrefix.match(base64PrefixPattern) || ['data:application/octet-stream;base64,'])[0].replace('base64,', '');

    const cachedEntry = mediaBase64Cache[pureBase64Data];
    if (cachedEntry) {
        const description = typeof cachedEntry === 'string' ? cachedEntry : cachedEntry.description; // Handle old and new cache format
        console.log(`[MultiModalProcessor] Cache hit for media ${mediaIndexForLabel + 1}.`);
        return `[MULTIMODAL_DATA_${mediaIndexForLabel + 1}_Info: ${description}]`;
    }

    console.log(`[MultiModalProcessor] Translating media ${mediaIndexForLabel + 1}...`);
    if (!currentConfig.MultiModalModel || !currentConfig.MultiModalPrompt || !currentConfig.API_Key || !currentConfig.API_URL) {
        console.error('[MultiModalProcessor] Multimodal translation config incomplete.');
        return `[MULTIMODAL_DATA_${mediaIndexForLabel + 1}_Info: 多模态数据转译服务配置不完整]`;
    }

    const maxRetries = currentConfig.APIRetryMaxAttempts || 5;
    const retryDelay = currentConfig.APIRetryDelayMs || 2000;
    let attempt = 0;
    let lastError = null;

    while (attempt < maxRetries) {
        attempt++;
        try {
            const payload = {
                model: currentConfig.MultiModalModel,
                messages: [{
                    role: "user",
                    content: [
                        { type: "text", text: currentConfig.MultiModalPrompt },
                        { type: "image_url", image_url: { url: `${mediaMimeType}base64,${pureBase64Data}` } }
                    ]
                }],
                max_tokens: currentConfig.MultiModalModelOutputMaxTokens || 50000,
            };

            const requestUrl = currentConfig.API_URL.includes('/v1/chat/completions')
                ? currentConfig.API_URL
                : `${currentConfig.API_URL}/v1/chat/completions`;
            debugLog(`API Request URL: ${requestUrl}`);
            debugLog(`API Request Payload (simplified):`, {
                model: payload.model,
                content_types: payload.messages[0].content.map(c => c.type),
                max_tokens: payload.max_tokens,
                has_thinking_config: !!payload.extra_body
            });
            
            const fetchResponse = await fetch(requestUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${currentConfig.API_Key}` },
                body: JSON.stringify(payload),
            });

            if (!fetchResponse.ok) {
                const errorText = await fetchResponse.text();
                throw new Error(`API call failed (attempt ${attempt}/${maxRetries}): ${fetchResponse.status} - ${errorText}`);
            }

            const result = await fetchResponse.json();
            const description = result.choices?.[0]?.message?.content?.trim();

            if (description && description.length >= 50) {
                const cleanedDescription = description.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
                const newCacheEntry = {
                    id: crypto.randomUUID(),
                    description: cleanedDescription,
                    timestamp: new Date().toISOString(),
                    mimeType: mediaMimeType
                };
                mediaBase64Cache[pureBase64Data] = newCacheEntry;
                await saveMediaCacheToFile();
                return `[MULTIMODAL_DATA_${mediaIndexForLabel + 1}_Info: ${cleanedDescription}]`;
            } else if (description) {
                lastError = new Error(`Description too short (length: ${description.length}, attempt ${attempt}/${maxRetries}).`);
            } else {
                lastError = new Error(`No description found in API response (attempt ${attempt}/${maxRetries}).`);
            }
        } catch (error) {
            lastError = error;
            console.error(`[MultiModalProcessor] Error translating media ${mediaIndexForLabel + 1} (attempt ${attempt}/${maxRetries}):`, error.message);
        }
        if (attempt < maxRetries) {
            console.log(`[MultiModalProcessor] Waiting ${retryDelay}ms before retry...`);
            await new Promise(resolve => setTimeout(resolve, retryDelay));
        }
    }
    console.error(`[MultiModalProcessor] Failed to translate media ${mediaIndexForLabel + 1} after ${maxRetries} attempts.`);
    return `[MULTIMODAL_DATA_${mediaIndexForLabel + 1}_Info: 多模态数据转译失败: ${lastError ? lastError.message.substring(0,100) : '未知错误'}]`;
}

module.exports = {
    // Called by Plugin.js when loading the plugin
    async initialize(initialConfig = {}) {
        pluginConfig = initialConfig; // Store base config (like DebugMode)
        await loadMediaCacheFromFile();
        console.log('[MultiModalProcessor] Initialized and cache loaded.');
    },

    // Called by Plugin.js for each relevant request
    async processMessages(messages, requestConfig = {}) {
        // Merge base config with request-specific config
        const currentConfig = { ...pluginConfig, ...requestConfig };
        let globalMediaIndexForLabel = 0;
        const processedMessages = JSON.parse(JSON.stringify(messages)); // Deep copy

        for (let i = 0; i < processedMessages.length; i++) {
            const msg = processedMessages[i];
            
            // 处理数组格式的消息（标准 OpenAI 多模态格式）
            if (msg.role === 'user' && Array.isArray(msg.content)) {
                const mediaPartsToTranslate = [];
                const contentWithoutMedia = [];

                for (const part of msg.content) {
                    if (part.type === 'image_url' && part.image_url &&
                        typeof part.image_url.url === 'string') {
                        const url = part.image_url.url;
                        // 匹配 base64 data URI
                        if (/^data:(image|audio|video)\/[^;]+;base64,/.test(url)) {
                            mediaPartsToTranslate.push(url);
                            continue;
                        }
                        // 匹配 file:// / http(s):// / Windows 绝对路径（异步解析为 base64）
                        if (isResolvableMedia(url) && !/^data:/i.test(url)) {
                            const base64Url = await resolveFileToBase64(url);
                            if (base64Url) {
                                mediaPartsToTranslate.push(base64Url);
                                continue;
                            }
                        }
                    }
                    contentWithoutMedia.push(part);
                }

                if (mediaPartsToTranslate.length > 0) {
                    const allTranslatedMediaTexts = [];
                    const asyncLimit = currentConfig.MultiModalModelAsynchronousLimit || 1;

                    for (let j = 0; j < mediaPartsToTranslate.length; j += asyncLimit) {
                        const chunkToTranslate = mediaPartsToTranslate.slice(j, j + asyncLimit);
                        const translationPromisesInChunk = chunkToTranslate.map((base64Url) =>
                            translateMediaAndCacheInternal(base64Url, globalMediaIndexForLabel++, currentConfig)
                        );
                        const translatedTextsInChunk = await Promise.all(translationPromisesInChunk);
                        allTranslatedMediaTexts.push(...translatedTextsInChunk);
                    }

                    let userTextPart = contentWithoutMedia.find(p => p.type === 'text');
                    if (!userTextPart) {
                        userTextPart = { type: 'text', text: '' };
                        contentWithoutMedia.unshift(userTextPart);
                    }
                    const insertPrompt = currentConfig.MediaInsertPrompt || "[多模态数据信息已提取:]";
                    userTextPart.text = (userTextPart.text ? userTextPart.text.trim() + '\n' : '') +
                                        insertPrompt + '\n' +
                                        allTranslatedMediaTexts.join('\n');
                    msg.content = contentWithoutMedia;
                }
            }
            // 处理字符串格式的消息（可能包含 base64 图片数据或文件路径）
            else if (msg.role === 'user' && typeof msg.content === 'string') {
                const mediaPartsToTranslate = [];
                // 1. 匹配 base64 data URI
                const base64Regex = /data:(image|audio|video)\/[^;]+;base64,([A-Za-z0-9+/=]+)/g;
                let match;
                while ((match = base64Regex.exec(msg.content)) !== null) {
                    mediaPartsToTranslate.push(match[0]);
                }
                // 2. 匹配 file:// 路径和 Windows 绝对路径
                const filePathRegex = /((?:file:\/\/|[A-Za-z]:[\\/])[^\s"'<>]+\.(?:png|jpe?g|gif|webp|bmp|svg|mp3|wav|mp4|webm|ogg))/gi;
                while ((match = filePathRegex.exec(msg.content)) !== null) {
                    const base64Url = await resolveFileToBase64(match[1]);
                    if (base64Url) mediaPartsToTranslate.push(base64Url);
                }

                if (mediaPartsToTranslate.length > 0) {
                    const allTranslatedMediaTexts = [];
                    const asyncLimit = currentConfig.MultiModalModelAsynchronousLimit || 1;

                    for (let j = 0; j < mediaPartsToTranslate.length; j += asyncLimit) {
                        const chunkToTranslate = mediaPartsToTranslate.slice(j, j + asyncLimit);
                        const translationPromisesInChunk = chunkToTranslate.map((base64Url) =>
                            translateMediaAndCacheInternal(base64Url, globalMediaIndexForLabel++, currentConfig)
                        );
                        const translatedTextsInChunk = await Promise.all(translationPromisesInChunk);
                        allTranslatedMediaTexts.push(...translatedTextsInChunk);
                    }

                    const insertPrompt = currentConfig.MediaInsertPrompt || "[多模态数据信息已提取:]";
                    msg.content = msg.content.trim() + '\n' +
                                  insertPrompt + '\n' +
                                  allTranslatedMediaTexts.join('\n');
                }
            }
        }
        return processedMessages;
    },

    // Called by Plugin.js on shutdown (optional)
    async shutdown() {
        await saveMediaCacheToFile();
        console.log('[MultiModalProcessor] Shutdown complete, cache saved.');
    }
};