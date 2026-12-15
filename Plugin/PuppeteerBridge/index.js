// Plugin/PuppeteerBridge/index.js
// hybridservice插件：puppeteer-extra+stealth 常驻浏览器实例
// 接口: initialize / registerRoutes / processToolCall / shutdown (对齐ChromeBridge真身)

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');

puppeteer.use(StealthPlugin());

const PROFILE_DIR = 'D:/VCP/BrowserProfile';
const SHOT_DIR = 'D:/VCP/BrowserShots';

let browser = null;
let page = null;
const elementRegistry = new Map(); // ref -> {tag,type,text,id,name,selector}
let refCounter = 0;

function initialize(config) {
    console.log('[PuppeteerBridge] ✅ Initialized. Profile: ' + PROFILE_DIR + ' Stealth: on');
}

function registerRoutes(app, config, projectBasePath) {
    // 无自定义路由需求
}

// --- 浏览器生命周期 ---
async function getBrowser() {
    if (browser && browser.connected) return browser;
    let executablePath = null;
    const candidates = [
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        (process.env.LOCALAPPDATA || '') + '/Google/Chrome/Application/chrome.exe'
    ];
    for (const c of candidates) { if (c && fs.existsSync(c)) { executablePath = c; break; } }
    console.log('[PuppeteerBridge] 🚀 Launching browser. exe=' + (executablePath || 'bundled chromium'));
    browser = await puppeteer.launch({
        headless: false,
        executablePath,
        userDataDir: PROFILE_DIR,
        defaultViewport: null,
        args: ['--start-maximized', '--lang=zh-CN', '--disable-blink-features=AutomationControlled']
    });
    browser.on('disconnected', () => {
        console.log('[PuppeteerBridge] ⚠️ Browser disconnected');
        browser = null; page = null; elementRegistry.clear();
    });
    const pages = await browser.pages();
    page = pages.length > 0 ? pages[0] : await browser.newPage();
    return browser;
}

async function getPage() {
    await getBrowser();
    if (!page) {
        const pages = await browser.pages();
        page = pages[0] || await browser.newPage();
    }
    return page;
}

// --- 命令实现 ---
async function cmdTabs() {
    await getBrowser();
    const pages = await browser.pages();
    const list = [];
    for (let i = 0; i < pages.length; i++) {
        list.push({
            index: i,
            url: pages[i].url(),
            title: await pages[i].title().catch(() => '')
        });
    }
    return { tabs: list, note: '单页模式,所有命令作用于page[0]' };
}

async function cmdNavigate(url) {
    if (!url || !/^https?:\/\//.test(url)) throw new Error('INVALID_URL: ' + url);
    const p = await getPage();
    let note = '';
    try {
        await p.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
    } catch (e) {
        note = 'goto等待中断(' + String(e.message).split('\n')[0] + ')——页面可能已可用,建议snapshot确认';
    }
    elementRegistry.clear();
    return { url: p.url(), title: await p.title().catch(() => ''), note };
}

async function cmdSnapshot() {
    const p = await getPage();
    elementRegistry.clear(); refCounter = 0;
    const elements = await p.evaluate(() => {
        const sels = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]';
        const nodes = Array.from(document.querySelectorAll(sels));
        const out = [];
        for (const el of nodes) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 40);
            if (!text && el.tagName === 'A') continue;
            out.push({
                tag: el.tagName.toLowerCase(),
                type: (el.type || '').toLowerCase(),
                text,
                id: el.id || '',
                name: el.name || '',
                selector: el.id ? '#' + CSS.escape(el.id) : null
            });
        }
        return out.slice(0, 120);
    });
    const map = [];
    for (const el of elements) {
        const ref = 'e' + (++refCounter);
        elementRegistry.set(ref, el);
        map.push({ ref, tag: el.tag, type: el.type, text: el.text, id: el.id, name: el.name });
    }
    return { url: p.url(), title: await p.title().catch(() => ''), elements: map };
}

async function resolveElement(ref) {
    const info = elementRegistry.get(ref);
    if (!info) throw new Error('ELEMENT_STALE: ref=' + ref + ' 不在注册表,请重新snapshot');
    const p = await getPage();
    if (info.selector) {
        const handle = await p.$(info.selector).catch(() => null);
        if (handle) {
            const visible = await handle.evaluate(el => { const r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0; }).catch(() => false);
            if (visible) return handle;
        }
    }
    // 兜底: 按tag+text重新匹配(应对无id元素)
    const handles = await p.$$(info.tag).catch(() => []);
    for (const h of handles) {
        const t = await h.evaluate(el => (el.innerText || el.value || el.placeholder || '').trim().slice(0, 40)).catch(() => '');
        if (t === info.text) {
            const visible = await h.evaluate(el => { const r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0; }).catch(() => false);
            if (visible) return h;
        }
    }
    throw new Error('ELEMENT_STALE: ref=' + ref + ' (tag=' + info.tag + ' text=' + info.text + ') 元素已离开DOM或不可见,请重新snapshot');
}

async function cmdClick(ref) {
    const handle = await resolveElement(ref);
    await handle.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await new Promise(r => setTimeout(r, 200));
    await handle.click({ timeout: 5000 });
    await new Promise(r => setTimeout(r, 600));
    const p = await getPage();
    return { clicked: ref, url: p.url() };
}

async function cmdType(ref, text, submit) {
    if (text === undefined || text === null) throw new Error('MISSING_TEXT');
    const handle = await resolveElement(ref);
    await handle.click({ timeout: 5000 });
    await handle.evaluate(el => el.focus());
    const p = await getPage();
    await p.keyboard.type(String(text), { delay: 60 });
    if (submit === 'true') {
        await p.keyboard.press('Enter');
        await new Promise(r => setTimeout(r, 1200));
    }
    return { typed: String(text).length + ' chars', ref, url: p.url() };
}

async function cmdScroll(direction, amount) {
    const p = await getPage();
    const amt = parseInt(amount || '600', 10);
    const dy = direction === 'up' ? -amt : amt;
    await p.evaluate(v => window.scrollBy(0, v), dy);
    await new Promise(r => setTimeout(r, 600));
    return { scrolled: (direction || 'down') + ' ' + amt + 'px', url: p.url() };
}

async function cmdWait(selector, timeout) {
    const p = await getPage();
    if (selector) {
        await p.waitForSelector(selector, { timeout: parseInt(timeout || '10000', 10) });
        return { waited: 'selector appeared: ' + selector };
    }
    const ms = parseInt(timeout || '2000', 10);
    await new Promise(r => setTimeout(r, ms));
    return { waited: ms + 'ms' };
}

async function cmdScreenshot(fullPage) {
    const p = await getPage();
    if (!fs.existsSync(SHOT_DIR)) fs.mkdirSync(SHOT_DIR, { recursive: true });
    const file = 'pb_shot_' + Date.now() + '.png';
    const localPath = path.join(SHOT_DIR, file);
    await p.screenshot({ path: localPath, fullPage: fullPage === 'true' });
    return { localPath };
}

// --- Direct调用核心接口 ---
async function processToolCall(params) {
    const command = params.command;
    if (!command) throw new Error('未提供command参数');
    let result;
    switch (command) {
        case 'tabs': result = await cmdTabs(); break;
        case 'navigate': result = await cmdNavigate(params.url); break;
        case 'snapshot': result = await cmdSnapshot(); break;
        case 'click': result = await cmdClick(params.ref); break;
        case 'type': result = await cmdType(params.ref, params.text, params.submit); break;
        case 'scroll': result = await cmdScroll(params.direction, params.amount); break;
        case 'wait': result = await cmdWait(params.selector, params.timeout); break;
        case 'screenshot': result = await cmdScreenshot(params.fullPage); break;
        default: throw new Error('UNKNOWN_COMMAND: ' + command);
    }
    return { success: true, command, data: result, timestamp: new Date().toISOString() };
}

function shutdown() {
    console.log('[PuppeteerBridge] Shutdown. Closing browser...');
    if (browser) { browser.close().catch(() => {}); }
}

module.exports = { initialize, registerRoutes, processToolCall, shutdown };