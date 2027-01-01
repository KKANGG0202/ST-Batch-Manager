/*
 * Extension Cart (확장 장바구니)
 *
 * Pick an action for many extensions at once (install / update / enable / disable / delete / reinstall),
 * apply them in one go, and reload the page only once at the end.
 *
 * What this file talks to:
 *   - SillyTavern's own server endpoints under /api/extensions/* (same ones the Manage dialog uses)
 *   - SillyTavern settings (extension_settings.disabledExtensions, and this extension's own settings)
 *   - localStorage of this browser (remembered update-check results)
 * It never contacts any other server itself and never reads API keys or chats. For an install, the
 * SillyTavern server downloads the repository from the address the user entered.
 */

import {
    enableExtension,
    disableExtension,
    extension_settings,
    extensionNames,
    extensionTypes,
    getExtensionManifest,
} from '../../../extensions.js';
import { saveSettings, getRequestHeaders } from '../../../../script.js';
import { isAdmin } from '../../../user.js';

const MODULE_NAME = 'ext_cart';
const LOG = '[ext-cart]';
const CACHE_KEY = 'extcart_version_cache_v1';
const THIRD_PARTY = 'third-party/';
const POOL_SIZE = 3;  // how many updates run at the same time
// Browsers open at most 6 connections to one server. The full check uses 5, so that one stays free
// for a check the user asks for in the meantime. A check that never answers is dropped after CHECK_TIMEOUT.
const CHECK_POOL_SIZE = 5;
const CHECK_TIMEOUT = 40000;      // give up on one update check after 40s
const WORK_TIMEOUT = 300000;      // update / install / delete: 5 minutes
const PLUGIN_BASE = '/api/plugins/ext-cart'; // optional server plugin (server-plugin folder)
const VIEW_KEY = 'extcart_view_v1'; // remembered filter of this browser
const HOOK_TIMEOUT = 5000;

/** Internal name of this extension, e.g. "third-party/ext-cart" (taken from where this file was loaded from). */
const SELF = (() => {
    try {
        const path = decodeURIComponent(new URL(import.meta.url).pathname);
        const match = path.match(/\/scripts\/extensions\/(.+)\/[^/]+$/);
        return match ? match[1] : `${THIRD_PARTY}ext-cart`;
    } catch {
        return `${THIRD_PARTY}ext-cart`;
    }
})();

const ACTION_LABEL = Object.freeze({
    install: '설치',
    update: '업데이트',
    enable: '켜기',
    disable: '끄기',
    delete: '삭제',
    force: '강제 업데이트',
    rollback: '이전 버전으로',
    reinstall: '다시 설치',
});

const defaultSettings = Object.freeze({
    autoReload: false, // false: show a reload button, true: reload 3s after a clean run
    ttlHours: 6,       // how long update-check results are remembered
    autoCheck: true,   // check for updates in the background when the cart opens
    notes: {},         // the user's own memo per extension: { extension name: text }
    favorites: [],     // extension names the user starred
    folders: [],       // the user's folders in display order: [{ id, name, closed, color }]
    folderOf: {},      // which folder an extension is in: { extension name: folder id }
    sort: 'default',   // order of the list, a key of SORTS
    groupDefault: true, // group by folder while the default order is used
    groupSorted: false, // the same for every other order, where one continuous list is easier to follow
    addedAt: {},       // when each extension was received: { extension name: time }
    looseClosed: false, // whether the "no folder" group is folded
    deleted: [],       // recently deleted: [{ title, folder, url, branch, global, at }], newest first
});

const state = {
    open: false,
    busy: false,
    checking: false,
    checkDone: 0,
    checkTotal: 0,
    items: [],
    cart: new Map(),      // extension name -> action
    installs: new Map(),  // folder name in lower case -> { url, branch, folder, title, global } waiting to be installed
    installGlobal: false, // "install for all users" in the install sheet; off again after each use
    installText: '',      // what was typed in the install sheet, kept when the sheet is closed by accident
    installedNow: new Set(), // folders installed during this page session (ST lists them only after a reload)
    progress: new Map(),  // extension name -> 'run' | 'ok' | 'fail'
    removed: new Set(),   // deleted during this page session (still listed by ST until reload)
    versions: {},         // extension name -> version info
    asking: new Map(),    // extension name -> promise of the update check that is running for it
    touched: new Map(),   // extension name -> when its files last changed on disk (read when a sort needs it)
    quick: new Set(),     // extension names the user asked to check right now
    plugin: null,         // probe answer of the optional server plugin, or null when it is not installed
    pluginProbed: false,
    filter: 'all',        // 'all' | 'update' | 'cart'
    showOn: true,         // show enabled extensions
    showOff: true,        // show disabled extensions
    showSystem: false,
    onlyFolders: new Set(), // ids of the folders to look at ('' = no folder); empty: everything is shown
    search: '',
    needsReload: false,
    sheet: '',            // title of the open sheet, '' when none is open
};

let root = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE_NAME] || typeof extensionSettings[MODULE_NAME] !== 'object') {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const settings = extensionSettings[MODULE_NAME];
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(settings, key)) {
            settings[key] = structuredClone(defaultSettings[key]);
        }
    }
    if (!settings.notes || typeof settings.notes !== 'object' || Array.isArray(settings.notes)) settings.notes = {};
    if (!Array.isArray(settings.favorites)) settings.favorites = [];
    if (!Array.isArray(settings.deleted)) settings.deleted = [];
    if (!Array.isArray(settings.folders)) settings.folders = [];
    if (!settings.addedAt || typeof settings.addedAt !== 'object' || Array.isArray(settings.addedAt)) settings.addedAt = {};
    if (!Object.hasOwn(SORTS, settings.sort)) settings.sort = 'default';
    if (!settings.folderOf || typeof settings.folderOf !== 'object' || Array.isArray(settings.folderOf)) settings.folderOf = {};
    return settings;
}

const NOTE_MAX = 200;

function getNote(name) {
    const note = getSettings().notes[name];
    return typeof note === 'string' ? note : '';
}

function setNote(name, text) {
    const settings = getSettings();
    const value = String(text || '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
    if (value) settings.notes[name] = value;
    else delete settings.notes[name];
    SillyTavern.getContext().saveSettingsDebounced();
}

function isFav(name) {
    return getSettings().favorites.includes(name);
}

function toggleFav(name) {
    const settings = getSettings();
    settings.favorites = isFav(name) ? settings.favorites.filter(n => n !== name) : [...settings.favorites, name];
    SillyTavern.getContext().saveSettingsDebounced();
}

// Folders only group rows inside the cart. Nothing on disk and nothing in SillyTavern's own menus changes.

const FOLDER_NAME_MAX = 40;
// Version 1.5.0 stored color names; they are still understood
const OLD_FOLDER_COLORS = Object.freeze({
    red: '#e05252', orange: '#e08a2e', yellow: '#c9a227', green: '#3fa66a',
    teal: '#2a9d9d', blue: '#4a86d8', purple: '#9468d0', pink: '#d8659a',
});

/** "#rrggbb" of a folder, or '' when it has no color. */
function folderColor(folder) {
    const color = String(folder?.color || '');
    if (/^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
    return Object.hasOwn(OLD_FOLDER_COLORS, color) ? OLD_FOLDER_COLORS[color] : '';
}

function hexToRgb(hex) {
    return [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
}

/** h: 0-360, s and v: 0-1 */
function hsvToHex(h, s, v) {
    const channel = (n) => {
        const k = (n + h / 60) % 6;
        return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255).toString(16).padStart(2, '0');
    };
    return `#${channel(5)}${channel(3)}${channel(1)}`;
}

function hexToHsv(hex) {
    const [r, g, b] = hexToRgb(hex).map(value => value / 255);
    const v = Math.max(r, g, b);
    const range = v - Math.min(r, g, b);
    let h = 0;
    if (range > 0) {
        if (v === r) h = ((g - b) / range) % 6;
        else if (v === g) h = (b - r) / range + 2;
        else h = (r - g) / range + 4;
    }
    return { h: (h * 60 + 360) % 360, s: v > 0 ? range / v : 0, v };
}

/** Gives an element the color of a folder (used by the style sheet as --xc-folder). */
function paintFolder(node, folder) {
    const color = folderColor(folder);
    node.classList.toggle('extcart-colored', Boolean(color));
    if (color) {
        const [r, g, b] = hexToRgb(color);
        node.style.setProperty('--xc-folder', color);
        // Text on top of the color: black on light colors, white on dark ones
        node.style.setProperty('--xc-on-folder', r * 0.299 + g * 0.587 + b * 0.114 > 160 ? '#111' : '#fff');
    } else {
        node.style.removeProperty('--xc-folder');
        node.style.removeProperty('--xc-on-folder');
    }
    return node;
}

function getFolder(name) {
    const settings = getSettings();
    return settings.folders.find(folder => folder.id === settings.folderOf[name]) || null;
}

function setFolder(name, id) {
    const settings = getSettings();
    if (id) settings.folderOf[name] = id;
    else delete settings.folderOf[name];
    SillyTavern.getContext().saveSettingsDebounced();
}

function folderItems(id) {
    return state.items.filter(item => getFolder(item.name)?.id === id);
}

function esc(text) {
    return String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[ch]));
}

/** Creates an element. `props.text` sets textContent, `props.cls` the class, others are attributes. */
function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'text') node.textContent = String(value);
        else if (key === 'cls') node.className = String(value);
        else if (key === 'onclick') node.addEventListener('click', value);
        else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of [].concat(children)) {
        if (child) node.append(child);
    }
    return node;
}

function icon(name) {
    return el('i', { cls: `fa-solid ${name} fa-fw`, 'aria-hidden': 'true' });
}

function timeAgo(timestamp) {
    if (!timestamp) return '없음';
    const minutes = Math.floor((Date.now() - timestamp) / 60000);
    if (minutes < 1) return '방금';
    if (minutes < 60) return `${minutes}분 전`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours}시간 전`;
    return `${Math.floor(hours / 24)}일 전`;
}

/** Runs `worker` over `list` with at most `limit` running at once. */
async function runPool(list, limit, worker) {
    const queue = list.slice();
    const runners = [];
    for (let i = 0; i < Math.min(limit, queue.length); i++) {
        runners.push((async () => {
            while (queue.length > 0) {
                const entry = queue.shift();
                await worker(entry);
            }
        })());
    }
    await Promise.all(runners);
}

function loadCache() {
    try {
        const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
        state.versions = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        state.versions = {};
    }
}

function saveCache() {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(state.versions));
    } catch (error) {
        console.warn(LOG, 'Could not save the version cache', error);
    }
}

function loadView() {
    try {
        const saved = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
        if (['all', 'fav', 'update', 'cart'].includes(saved.filter)) state.filter = saved.filter;
        state.showOn = saved.showOn !== false;
        state.showOff = saved.showOff !== false;
        // older versions stored "on" / "off" as the filter itself
        if (saved.filter === 'on') state.showOff = false;
        if (saved.filter === 'off') state.showOn = false;
        if (!state.showOn && !state.showOff) state.showOn = state.showOff = true;
        state.showSystem = Boolean(saved.showSystem);
        state.onlyFolders = new Set(Array.isArray(saved.onlyFolders) ? saved.onlyFolders.map(String) : []);
    } catch { /* keep defaults */ }
}

function saveView() {
    try {
        localStorage.setItem(VIEW_KEY, JSON.stringify({ filter: state.filter, showOn: state.showOn, showOff: state.showOff, showSystem: state.showSystem, onlyFolders: [...state.onlyFolders] }));
    } catch { /* not important */ }
}

function isStale(name) {
    const info = state.versions[name];
    if (!info || !info.at) return true;
    const ttl = Math.max(0, Number(getSettings().ttlHours) || 0) * 3600000;
    return Date.now() - info.at > ttl;
}

// ---------------------------------------------------------------------------
// Extension list
// ---------------------------------------------------------------------------

function buildItems() {
    const disabledList = Array.isArray(extension_settings.disabledExtensions) ? extension_settings.disabledExtensions : [];
    const admin = isAdmin();
    state.items = extensionNames
        .filter(name => !state.removed.has(name))
        .map(name => {
            const manifest = getExtensionManifest(name) || {};
            const thirdParty = name.startsWith(THIRD_PARTY);
            const folder = thirdParty ? name.slice(THIRD_PARTY.length) : name;
            const type = extensionTypes[name] || '';
            return {
                name,
                folder,
                manifest,
                type,
                thirdParty,
                title: String(manifest.display_name || folder),
                disabled: disabledList.includes(name),
                isSelf: name === SELF,
                // Global extensions can only be changed on disk by an admin (the server enforces this too)
                canManage: thirdParty && (type !== 'global' || admin),
            };
        })
        .sort((a, b) => a.title.localeCompare(b.title, 'ko'));
}

function findItem(name) {
    return state.items.find(item => item.name === name);
}

function hasUpdate(item) {
    const info = state.versions[item.name];
    return Boolean(info && !info.error && !info.noGit && info.isUpToDate === false);
}

/** Whether `action` makes sense for this extension right now. */
function can(item, action) {
    const info = state.versions[item.name];
    switch (action) {
        case 'update': return item.canManage && !(info && info.noGit);
        case 'force': return item.canManage && Boolean(state.plugin) && !(info && info.noGit);
        case 'rollback': return item.canManage && Boolean(state.plugin) && Boolean(info && info.canRollback);
        case 'enable': return item.disabled;
        case 'disable': return !item.disabled && !item.isSelf;
        case 'delete': return item.canManage;
        case 'reinstall': return item.canManage && !item.isSelf && Boolean(info && info.remoteUrl);
        default: return false;
    }
}

function whyNot(item, action) {
    const info = state.versions[item.name];
    if (!item.thirdParty && action !== 'enable' && action !== 'disable') return '기본 내장 확장은 켜고 끄기만 돼요';
    if (item.thirdParty && !item.canManage) return '글로벌 확장은 관리자만 바꿀 수 있어요';
    if ((action === 'force' || action === 'rollback') && !state.plugin) return '서버 플러그인이 있을 때만 쓸 수 있어요';
    if (action === 'rollback') return '되돌아갈 이전 버전 기록이 없어요';
    if ((action === 'update' || action === 'force') && info && info.noGit) return 'git으로 받은 확장이 아니라서 업데이트할 수 없어요';
    if (action === 'disable' && item.isSelf) return '장바구니 자신은 여기서 끌 수 없어요';
    if (action === 'reinstall' && item.isSelf) return '장바구니 자신은 다시 설치할 수 없어요';
    if (action === 'reinstall') return '원격 주소를 몰라요. 먼저 업데이트 확인을 해 주세요';
    return '';
}

/** The folders picked for viewing, without ids of folders that no longer exist. Empty: no limit. */
function pickedFolders() {
    const { folders } = getSettings();
    if (folders.length === 0) return new Set();
    return new Set([...state.onlyFolders].filter(id => id === '' || folders.some(folder => folder.id === id)));
}

function matchesState(item) {
    const only = pickedFolders();
    if (only.size > 0 && !only.has(getFolder(item.name)?.id || '')) return false;
    return item.disabled ? state.showOff : state.showOn;
}

const byTime = (read, step) => (a, b) => {
    const [x, y] = [read(a), read(b)];
    if (!x || !y) return Number(!x) - Number(!y); // no date known: always at the end
    return (x - y) * step;
};
const addedTime = (item) => (item.thirdParty && Number(getSettings().addedAt[item.name])) || 0;
const touchedTime = (item) => (item.thirdParty && state.touched.get(item.name)) || 0;

/** Ways to order the list. `date` is the date shown on each row while that order is used. */
const SORTS = Object.freeze({
    default: { label: '기본', hint: '즐겨찾기 → 업데이트 있는 것 → 이름', compare: (a, b) => (Number(isFav(b.name)) - Number(isFav(a.name))) || (Number(hasUpdate(b)) - Number(hasUpdate(a))) },
    name: { label: '이름순', hint: '가나다 → ABC', compare: () => 0 },
    nameDesc: { label: '이름 거꾸로', hint: 'ZYX → 하파타', compare: (a, b) => b.title.localeCompare(a.title, 'ko') },
    added: { label: '최근에 받은 순', hint: '', compare: byTime(addedTime, -1), date: ['받음', addedTime] },
    addedOld: { label: '오래전에 받은 순', hint: '', compare: byTime(addedTime, 1), date: ['받음', addedTime] },
    touched: { label: '최근에 업데이트한 순', hint: '', compare: byTime(touchedTime, -1), date: ['업데이트', touchedTime] },
});

/** When the files of an extension changed on disk, oldest and newest, from the dates the SillyTavern server sends. */
async function readFileDates(item, files) {
    const dates = [];
    for (const file of new Set(files)) {
        try {
            const path = file.split('/').map(encodeURIComponent).join('/');
            const response = await fetch(`/scripts/extensions/${item.name}/${path}`, { method: 'HEAD', cache: 'no-store' });
            const time = response.ok ? Date.parse(response.headers.get('Last-Modified') || '') : NaN;
            if (time > 0) dates.push(time);
        } catch { /* no date from this file */ }
    }
    return dates.length > 0 ? { oldest: Math.min(...dates), newest: Math.max(...dates) } : null;
}

const ownFiles = (item) => ['manifest.json', item.manifest.js, item.manifest.css].filter(file => typeof file === 'string' && file);

/**
 * Notes when each extension was received. An update rewrites only the files it changes, so the oldest
 * file is a close guess for extensions that were there before this version; it is made once and kept.
 */
async function fillAdded() {
    const settings = getSettings();
    for (const name of Object.keys(settings.addedAt)) {
        // Deleted somewhere else: a later install counts as new
        if (!extensionNames.includes(name) && !state.installedNow.has(name.replace(THIRD_PARTY, '').toLowerCase())) delete settings.addedAt[name];
    }
    const missing = state.items.filter(item => item.thirdParty && !settings.addedAt[item.name]);
    if (missing.length === 0) return;
    await runPool(missing, 4, async (item) => {
        const dates = await readFileDates(item, [...ownFiles(item), 'LICENSE', 'README.md']);
        if (dates) settings.addedAt[item.name] = dates.oldest;
    });
    SillyTavern.getContext().saveSettingsDebounced();
    if (state.open && !state.busy && SORTS[settings.sort].date) renderList();
}

/** Reads the last change of every extension, only while the list is ordered by it. */
async function fillTouched() {
    if (getSettings().sort !== 'touched') return;
    const missing = state.items.filter(item => item.thirdParty && !state.touched.has(item.name));
    if (missing.length === 0) return;
    await runPool(missing, 4, async (item) => {
        const dates = await readFileDates(item, ownFiles(item));
        state.touched.set(item.name, dates ? dates.newest : 0);
    });
    if (state.open && !state.busy) renderList();
}

function shortDate(time) {
    const date = new Date(time);
    const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}.`;
    return `${year}${date.getMonth() + 1}.${date.getDate()}`;
}

function visibleItems() {
    const query = state.search.trim().toLowerCase();
    return state.items.filter(item => {
        if (query && !item.title.toLowerCase().includes(query) && !item.folder.toLowerCase().includes(query) && !getNote(item.name).toLowerCase().includes(query)) return false;
        // "in the cart" always shows everything that was picked, whatever the other switches say
        if (state.filter === 'cart') return state.cart.has(item.name);
        if (!item.thirdParty && !state.showSystem) return false;
        if (!matchesState(item)) return false;
        if (state.filter === 'fav') return isFav(item.name);
        if (state.filter === 'update') return hasUpdate(item);
        return true;
    }).sort(SORTS[getSettings().sort].compare); // the sort is stable and state.items is in name order, so ties stay in name order
}

// ---------------------------------------------------------------------------
// Repository addresses (install, export, recently deleted)
// ---------------------------------------------------------------------------

const DELETED_MAX = 30;
const REPO_HOSTS = ['github.com', 'gitlab.com', 'codeberg.org', 'bitbucket.org', 'gitee.com'];
// First path parts that are site pages, not accounts
const NOT_OWNERS = ['orgs', 'topics', 'settings', 'sponsors', 'marketplace', 'features', 'search', 'explore', 'login', 'about', 'users', 'apps'];

function safeDecode(text) {
    try { return decodeURIComponent(text); } catch { return text; }
}

/** Turns one address into { url, branch, folder, title }, or null when it does not point to a repository. */
function parseRepoUrl(raw) {
    let text = String(raw || '').trim();
    const ssh = text.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/i);
    if (ssh) text = `https://${ssh[1]}/${ssh[2]}`;
    let parsed;
    try { parsed = new URL(text); } catch { return null; }
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;

    const host = parsed.host.toLowerCase().replace(/^www\./, '');
    const known = REPO_HOSTS.includes(host);
    const parts = parsed.pathname.split('/').filter(Boolean);
    let branch = '';
    let repo;

    if (known) {
        if (parts.length < 2 || NOT_OWNERS.includes(parts[0].toLowerCase())) return null;
        // GitLab may nest groups: everything before "/-/" is the project path
        const dash = parts.indexOf('-');
        const size = host === 'gitlab.com' ? (dash > 1 ? dash : parts.length) : 2;
        repo = parts.slice(0, size);
        let rest = parts.slice(size);
        if (rest[0] === '-') rest = rest.slice(1);
        if (rest[0] === 'tree' && rest.length > 1) branch = rest.slice(1).join('/');
        else if (host === 'codeberg.org' && rest[0] === 'src' && rest[1] === 'branch') branch = rest.slice(2).join('/');
    } else {
        // Unknown site: only an address that clearly names a git repository
        if (parts.length === 0 || !/\.git$/i.test(parts[parts.length - 1])) return null;
        repo = parts;
    }

    const wanted = parsed.hash.match(/^#branch=(.+)$/); // written by our own export
    if (wanted) branch = wanted[1];
    const folder = safeDecode(repo[repo.length - 1]).replace(/\.git$/i, '');
    if (!folder || folder.startsWith('.')) return null;
    const path = known ? repo.join('/').replace(/\.git$/i, '') : repo.join('/');
    return { url: `${known ? 'https:' : parsed.protocol}//${known ? host : parsed.host}/${path}`, branch: safeDecode(branch), folder, title: folder };
}

/** Finds repository addresses in free text, whatever stands between them (new lines, spaces, commas, words). */
function findRepoUrls(text) {
    const found = [];
    const unknown = [];
    const tokens = String(text || '')
        .replace(/https?:\/\//gi, ' $&')
        .split(/[^A-Za-z0-9\-._~:/?#@%+=&]+/);
    for (let token of tokens) {
        token = token.replace(/[.:;!?&=#]+$/, '');
        const bare = token.toLowerCase().replace(/^www\./, '');
        if (REPO_HOSTS.some(host => bare.startsWith(`${host}/`))) token = `https://${token}`;
        if (!/^(https?:\/\/.|(ssh:\/\/)?git@.)/i.test(token)) continue;
        const repo = parseRepoUrl(token);
        if (repo) found.push(repo);
        else if (!unknown.includes(token)) unknown.push(token);
    }
    return { found, unknown };
}

function sameRepo(a, b) {
    const key = (url) => (parseRepoUrl(url)?.url || String(url || '')).replace(/\.git$/i, '').toLowerCase();
    return Boolean(a && b) && key(a) === key(b);
}

/** Last known address and branch of an installed extension ('' when never seen). */
function knownSource(name) {
    const info = state.versions[name] || {};
    return { url: info.remoteUrl || info.lastUrl || '', branch: (info.remoteUrl ? info.branch : info.lastBranch) || '' };
}

/** Why this repository cannot be put in the cart, or '' when it can. */
function installBlock(repo) {
    const key = repo.folder.toLowerCase();
    if (state.installedNow.has(key)) return '방금 설치했어요';
    const thirdParty = state.items.filter(item => item.thirdParty);
    if (thirdParty.some(item => sameRepo(knownSource(item.name).url, repo.url))) return '이미 설치돼 있어요';
    const twin = thirdParty.find(item => item.folder.toLowerCase() === key);
    if (twin) {
        return knownSource(twin.name).url
            ? '폴더 이름이 같은 다른 확장이 설치돼 있어요. 먼저 그 확장을 지워야 해요'
            : '같은 이름의 폴더가 이미 있어요';
    }
    const waiting = state.installs.get(key);
    if (waiting) return sameRepo(waiting.url, repo.url) ? '이미 담겨 있어요' : '폴더 이름이 같은 다른 확장이 담겨 있어요';
    return '';
}

/** Sorts pasted text into what can be installed and what cannot (with the reason). */
function readInstallText(text) {
    const { found, unknown } = findRepoUrls(text);
    const ready = [];
    const skipped = [];
    for (const repo of found) {
        const twin = ready.find(other => other.folder.toLowerCase() === repo.folder.toLowerCase());
        if (twin && sameRepo(twin.url, repo.url) && twin.branch === repo.branch) continue; // the same line twice
        const reason = installBlock(repo) || (twin ? (sameRepo(twin.url, repo.url) ? '같은 저장소를 두 번 적었어요 (브랜치가 달라요)' : '폴더 이름이 같은 주소가 위에 있어요') : '');
        if (reason) skipped.push({ label: repo.url, reason });
        else ready.push(repo);
    }
    for (const url of unknown) skipped.push({ label: url, reason: '저장소 주소가 아닌 것 같아요. 맞다면 끝에 .git 을 붙여 보세요' });
    return { ready, skipped };
}

function addInstall(repo) {
    state.installs.set(repo.folder.toLowerCase(), { url: repo.url, branch: repo.branch || '', folder: repo.folder, title: repo.title || repo.folder, global: Boolean(repo.global) });
}

/** Stand-in for a list item, so an install can go through the same steps as the other actions. */
function installItem(entry) {
    return { ...entry, name: `install:${entry.folder.toLowerCase()}`, install: entry, manifest: {}, thirdParty: true };
}

/** Remembers where a deleted extension came from. Returns false when its address is not known. */
function rememberDeleted(item, source) {
    const repo = parseRepoUrl(source.url);
    if (!repo) return false;
    const settings = getSettings();
    const entry = { title: item.title, folder: repo.folder, url: repo.url, branch: source.branch || '', global: item.type === 'global', at: Date.now() };
    settings.deleted = [entry, ...settings.deleted.filter(old => old && !sameRepo(old.url, repo.url))].slice(0, DELETED_MAX);
    return true;
}

function forgetDeleted(url) {
    const settings = getSettings();
    settings.deleted = settings.deleted.filter(old => old && !sameRepo(old.url, url));
}

// ---------------------------------------------------------------------------
// Server calls
// ---------------------------------------------------------------------------

/** POST with a time limit, so one request the server never answers cannot block the others. */
async function postJson(url, body, timeout = WORK_TIMEOUT) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        return await fetch(url, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(body),
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timer);
    }
}

function connectError(error) {
    return error && error.name === 'AbortError'
        ? '시간 초과 — 서버가 대답하지 않았어요. 저장소가 지워졌거나 인터넷이 느릴 수 있어요'
        : '서버에 연결하지 못했어요';
}

function serverBody(item, extra = {}) {
    return { extensionName: item.folder, global: item.type === 'global', ...extra };
}

/** Our plugin when it is installed, otherwise SillyTavern's own endpoint of the same name. */
function api(name) {
    return state.plugin ? `${PLUGIN_BASE}/${name}` : `/api/extensions/${name}`;
}

/** Looks for the optional server plugin once per page load. Without it everything works as before. */
async function probePlugin() {
    if (state.pluginProbed) return;
    state.pluginProbed = true;
    try {
        const response = await fetch(`${PLUGIN_BASE}/probe`, { method: 'GET', headers: getRequestHeaders() });
        const data = response.ok ? await response.json() : null;
        state.plugin = data && data.ok === true ? data : null;
    } catch {
        state.plugin = null;
    }
}

/** Puts the most common git messages into plain words; the original text stays after it. */
function explainGit(message) {
    const text = String(message || '');
    if (/unrelated histories|Not possible to fast-forward|diverg/i.test(text)) {
        return `원격 저장소와 내 폴더의 기록이 서로 어긋났어요. ⋯ 단추의 「강제 업데이트」로 맞출 수 있어요. (${text})`;
    }
    if (/would be overwritten|local changes/i.test(text)) {
        return `확장 폴더 안의 파일이 직접 고쳐져 있어서 멈췄어요. 「강제 업데이트」는 고친 폴더를 백업해 두고 덮어써요. (${text})`;
    }
    if (/Could not read from remote|not found|does not appear to be a git repository|Authentication|could not read Username/i.test(text)) {
        return `원격 저장소에 닿지 못했어요. 저장소가 지워졌거나 비공개가 됐을 수 있어요. (${text})`;
    }
    if (/Could not resolve host|timed out|did not answer in time|Failed to connect/i.test(text)) {
        return `인터넷 연결 문제로 보여요. 잠시 뒤에 다시 해 보세요. (${text})`;
    }
    return text;
}

async function failText(response) {
    let text = '';
    try { text = (await response.text()).trim(); } catch { /* ignore */ }
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === 'string') return explainGit(parsed.error);
    } catch { /* not JSON: SillyTavern's own endpoint */ }
    if (response.status === 500) {
        return '서버 오류 — 자세한 이유는 실리태번 서버 창(검은 창)에 나와요';
    }
    return `${response.status} ${text || response.statusText}`.trim();
}

/** Checks one extension. A second request for the same one waits for the check that is already running. */
function fetchVersion(item) {
    if (!state.asking.has(item.name)) {
        state.asking.set(item.name, requestVersion(item).finally(() => state.asking.delete(item.name)));
    }
    return state.asking.get(item.name);
}

/** Checks only the given extensions, right away, even while the full check is still running. */
async function checkNow(items) {
    const list = items.filter(item => item.thirdParty && !state.quick.has(item.name));
    if (list.length === 0) return;
    for (const item of list) {
        state.quick.add(item.name);
        updateRow(item.name);
    }
    await runPool(list, CHECK_POOL_SIZE, async (item) => {
        try {
            await fetchVersion(item);
        } finally {
            state.quick.delete(item.name);
        }
        saveCache();
        if (state.open) updateRow(item.name);
    });
    if (state.open && !state.busy) {
        renderChips();
        renderStatus();
        renderList();
    }
}

async function requestVersion(item) {
    // A failed check forgets the result but keeps the last known address (for export and "recently deleted").
    // It is kept under other names on purpose: "reinstall" must not trust an address that just failed.
    const known = knownSource(item.name);
    try {
        const response = await postJson(api('version'), serverBody(item), CHECK_TIMEOUT);
        if (!response.ok) {
            state.versions[item.name] = { error: await failText(response), lastUrl: known.url, lastBranch: known.branch, at: Date.now() };
            return;
        }
        const data = await response.json();
        state.versions[item.name] = {
            isUpToDate: data.isUpToDate !== false,
            remoteUrl: String(data.remoteUrl || ''),
            branch: String(data.currentBranchName || ''),
            commit: String(data.currentCommitHash || ''),
            noGit: Boolean(data.noGit) || (!data.currentCommitHash && !data.remoteUrl),
            canRollback: Boolean(data.canRollback),
            prevCommit: String(data.prevCommit || ''),
            dirty: Boolean(data.dirty),
            at: Date.now(),
        };
    } catch (error) {
        console.warn(LOG, 'Version check failed for', item.name, error);
        state.versions[item.name] = { error: connectError(error), lastUrl: known.url, lastBranch: known.branch, at: Date.now() };
    }
}

/** Checks for updates. `force` re-checks everything, otherwise only entries older than the remember time. */
async function checkVersions(force, onlyItems = null) {
    if (state.checking) return;
    const candidates = (onlyItems || state.items)
        .filter(item => item.thirdParty && (force || isStale(item.name)))
        .sort((a, b) => Number(isFav(b.name)) - Number(isFav(a.name))); // starred extensions are checked first
    if (candidates.length === 0) return;
    const startedAt = Date.now();
    state.checking = true;
    state.checkDone = 0;
    state.checkTotal = candidates.length;
    renderStatus();
    try {
        await runPool(candidates, CHECK_POOL_SIZE, async (item) => {
            // Skip the ones the user already checked by hand since this full check began
            const info = state.versions[item.name];
            if (!info || info.error || !(info.at >= startedAt)) await fetchVersion(item);
            state.checkDone++;
            saveCache();
            if (state.open) {
                updateRow(item.name);
                renderStatus();
            }
        });

        // A short network stall makes every check that was running at that moment fail together.
        // Give the failed ones one more calm try (two at a time) before showing them as failed.
        const failed = candidates.filter(item => state.versions[item.name] && state.versions[item.name].error);
        if (failed.length > 0 && failed.length < candidates.length) {
            state.checkDone = candidates.length - failed.length;
            renderStatus();
            await runPool(failed, 2, async (item) => {
                await fetchVersion(item);
                state.checkDone++;
                saveCache();
                if (state.open) {
                    updateRow(item.name);
                    renderStatus();
                }
            });
        }
    } finally {
        state.checking = false;
        if (state.open) {
            renderChips();
            renderStatus();
            renderList();
        }
    }
}

/**
 * Calls a lifecycle hook (update / delete) that an extension declares in its manifest.
 * Only for extensions that are currently enabled, so a disabled extension's code is never started by us.
 */
async function callHook(item, hookName) {
    try {
        const hooks = item.manifest && item.manifest.hooks;
        if (item.disabled || !hooks || typeof hooks !== 'object' || !Object.hasOwn(hooks, hookName)) return;
        const functionName = hooks[hookName];
        if (typeof functionName !== 'string' || !functionName || !item.manifest.js) return;
        const module = await import(`/scripts/extensions/${item.name}/${item.manifest.js}`);
        if (typeof module[functionName] !== 'function') return;
        await Promise.race([
            Promise.resolve(module[functionName]()),
            new Promise(resolve => setTimeout(resolve, HOOK_TIMEOUT)),
        ]);
    } catch (error) {
        console.warn(LOG, `Hook "${hookName}" failed for`, item.name, error);
    }
}

// Each do* function returns { status: 'ok' | 'same' | 'fail', detail: string }

async function doUpdate(item, force = false) {
    try {
        const response = await postJson(api('update'), serverBody(item, force ? { force: true } : {}));
        if (!response.ok) {
            return { status: 'fail', detail: await failText(response) };
        }
        const data = await response.json();
        const previous = state.versions[item.name] || {};
        const changed = !data.isUpToDate;
        state.versions[item.name] = {
            ...previous,
            isUpToDate: true,
            error: undefined,
            remoteUrl: String(data.remoteUrl || previous.remoteUrl || ''),
            canRollback: state.plugin ? (changed || Boolean(previous.canRollback)) : false,
            dirty: false,
            at: Date.now(),
        };
        if (!changed) {
            return { status: 'same', detail: '이미 최신이에요' };
        }
        await callHook(item, 'update');
        const backup = data.backupPath ? ` · 고친 폴더 백업: ${data.backupPath}` : '';
        return { status: 'ok', detail: `→ ${data.shortCommitHash || '새 버전'}${backup}` };
    } catch (error) {
        console.error(LOG, 'Update failed', item.name, error);
        return { status: 'fail', detail: connectError(error) };
    }
}

/** Installs one repository. SillyTavern loads it after the page reload. */
async function doInstall(item) {
    const { url, branch, folder, global } = item.install;
    try {
        const response = await postJson('/api/extensions/install', { url, global, branch });
        if (response.status === 409) {
            return { status: 'fail', detail: '같은 이름의 폴더가 이미 있어요' };
        }
        if (response.status === 500) {
            return { status: 'fail', detail: `설치하지 못했어요. 주소${branch ? '나 브랜치' : ''}가 틀렸거나, 비공개·삭제된 저장소거나, 실리태번 확장이 아닐 수 있어요. 자세한 이유는 서버 창(검은 창)에 나와요` };
        }
        if (!response.ok) {
            return { status: 'fail', detail: await failText(response) };
        }
        const data = await response.json();
        const folderName = String(data.folderName || folder);
        const name = `${THIRD_PARTY}${folderName}`;
        state.installedNow.add(folderName.toLowerCase());
        getSettings().addedAt[name] = Date.now();
        state.removed.delete(name);
        forgetDeleted(url);

        const manifest = await readManifest(name);
        const disabled = (extension_settings.disabledExtensions || []).includes(name);
        await callHook({ name, manifest, disabled }, 'install');
        return {
            status: 'ok',
            title: String(data.display_name || folderName),
            installedName: name,
            dependencies: Array.isArray(manifest.dependencies) ? manifest.dependencies.map(String) : [],
            detail: disabled ? '예전에 꺼 둔 확장이라 꺼진 상태예요' : '',
        };
    } catch (error) {
        console.error(LOG, 'Install failed', url, error);
        return { status: 'fail', detail: error && error.name === 'AbortError' ? '시간 초과 — 서버가 5분 동안 대답하지 않았어요. 새로고침한 뒤 설치됐는지 먼저 확인해 주세요' : connectError(error) };
    }
}

async function readManifest(name) {
    try {
        const response = await fetch(`/scripts/extensions/${name}/manifest.json`, { cache: 'no-store' });
        const manifest = response.ok ? await response.json() : null;
        return manifest && typeof manifest === 'object' ? manifest : {};
    } catch {
        return {};
    }
}

/** Extensions that the newly installed ones need but that are missing or turned off. */
function missingDependencies(results) {
    const installed = new Set(results.map(r => r.installedName).filter(Boolean));
    const disabledList = extension_settings.disabledExtensions || [];
    const lines = [];
    for (const r of results) {
        for (const dep of r.dependencies || []) {
            const here = installed.has(dep) || state.items.some(item => item.name === dep);
            const short = dep.replace(THIRD_PARTY, '');
            if (!here) lines.push(`「${r.title}」에 필요한 ${short} 이(가) 설치돼 있지 않아요.`);
            else if (disabledList.includes(dep)) lines.push(`「${r.title}」에 필요한 ${short} 이(가) 꺼져 있어요.`);
        }
    }
    return lines;
}

/** Server plugin only: go back to the commit the extension was on before its last update. */
async function doRollback(item) {
    try {
        const response = await postJson(`${PLUGIN_BASE}/rollback`, serverBody(item));
        if (!response.ok) {
            return { status: 'fail', detail: await failText(response) };
        }
        const data = await response.json();
        const previous = state.versions[item.name] || {};
        state.versions[item.name] = { ...previous, isUpToDate: false, canRollback: true, dirty: false, at: Date.now() };
        await callHook(item, 'update');
        const backup = data.backupPath ? ` · 고친 폴더 백업: ${data.backupPath}` : '';
        return { status: 'ok', detail: `→ ${data.shortCommitHash || '이전 버전'}${backup}` };
    } catch (error) {
        console.error(LOG, 'Rollback failed', item.name, error);
        return { status: 'fail', detail: connectError(error) };
    }
}

async function doToggle(item, enable) {
    try {
        const disabledList = extension_settings.disabledExtensions;
        const isDisabled = disabledList.includes(item.name);
        if (enable && isDisabled) {
            await enableExtension(item.name, false);
        } else if (!enable && !isDisabled) {
            await disableExtension(item.name, false);
        } else {
            return { status: 'same', detail: enable ? '이미 켜져 있어요' : '이미 꺼져 있어요' };
        }
        return { status: 'ok', detail: '' };
    } catch (error) {
        console.error(LOG, 'Toggle failed', item.name, error);
        return { status: 'fail', detail: '설정을 저장하지 못했어요' };
    }
}

async function doDelete(item) {
    try {
        await callHook(item, 'delete');
        const response = await postJson(api('delete'), serverBody(item));
        if (!response.ok) {
            return { status: 'fail', detail: await failText(response) };
        }
        const kept = rememberDeleted(item, knownSource(item.name));
        delete state.versions[item.name];
        state.removed.add(item.name);
        delete getSettings().addedAt[item.name];
        state.installedNow.delete(item.folder.toLowerCase());
        return { status: 'ok', detail: kept ? '「최근 삭제한 확장」에 주소를 남겨 뒀어요' : '' };
    } catch (error) {
        console.error(LOG, 'Delete failed', item.name, error);
        return { status: 'fail', detail: connectError(error) };
    }
}

/** Delete the folder, then install again from the same address and branch. */
async function doReinstall(item) {
    const info = state.versions[item.name];
    if (!info || !info.remoteUrl) {
        return { status: 'fail', detail: '원격 주소를 몰라서 건너뛰었어요 (지워지지 않았어요)' };
    }
    const url = info.remoteUrl;
    try {
        const deleted = await postJson(api('delete'), serverBody(item));
        if (!deleted.ok) {
            return { status: 'fail', detail: `삭제 단계에서 실패: ${await failText(deleted)}` };
        }
    } catch (error) {
        console.error(LOG, 'Reinstall (delete step) failed', item.name, error);
        return { status: 'fail', detail: '삭제 단계에서 서버에 연결하지 못했어요' };
    }
    try {
        const installed = await postJson('/api/extensions/install', { url, global: item.type === 'global', branch: info.branch || '' });
        if (!installed.ok) {
            rememberDeleted(item, { url, branch: info.branch });
            state.removed.add(item.name);
            delete state.versions[item.name];
            return { status: 'fail', critical: true, detail: `폴더는 지워졌는데 설치에 실패했어요. 「확장 설치」의 「최근 삭제한 확장」에서 다시 담을 수 있어요: ${url} (${await failText(installed)})` };
        }
        const data = await installed.json();
        state.versions[item.name] = { ...info, isUpToDate: true, at: Date.now() };
        const note = data.folderName && data.folderName !== item.folder ? `폴더 이름이 ${data.folderName} (으)로 바뀌었어요` : '';
        return { status: 'ok', detail: note };
    } catch (error) {
        console.error(LOG, 'Reinstall (install step) failed', item.name, error);
        rememberDeleted(item, { url, branch: info.branch });
        state.removed.add(item.name);
        return { status: 'fail', critical: true, detail: `폴더는 지워졌는데 설치 요청이 끊겼어요. 「확장 설치」의 「최근 삭제한 확장」에서 다시 담을 수 있어요: ${url}` };
    }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/** Warnings about dependencies between extensions, based on what the cart will do. */
function collectWarnings() {
    const warnings = [];
    const finalOff = (item) => {
        const action = state.cart.get(item.name);
        if (action === 'delete') return true;
        if (action === 'disable') return true;
        if (action === 'enable') return false;
        return item.disabled;
    };
    for (const item of state.items) {
        const deps = Array.isArray(item.manifest.dependencies) ? item.manifest.dependencies : [];
        if (deps.length === 0 || finalOff(item)) continue;
        const beingEnabled = state.cart.get(item.name) === 'enable';
        for (const depName of deps) {
            const dep = findItem(depName);
            if (!dep) {
                if (beingEnabled) warnings.push(`「${item.title}」에 필요한 확장 ${depName} 이(가) 설치돼 있지 않아요.`);
                continue;
            }
            const depAction = state.cart.get(dep.name);
            const depTurnedOff = depAction === 'delete' || depAction === 'disable';
            if (depTurnedOff || (beingEnabled && finalOff(dep))) {
                warnings.push(`「${item.title}」은(는) 「${dep.title}」이(가) 켜져 있어야 해요.`);
            }
        }
    }
    return warnings;
}

function cartEntries() {
    const picked = [...state.cart.entries()]
        .map(([name, action]) => ({ item: findItem(name), action }))
        .filter(entry => entry.item && can(entry.item, entry.action));
    const installs = [...state.installs.values()].map(entry => ({ item: installItem(entry), action: 'install' }));
    return [...installs, ...picked];
}

function cartSummary() {
    const counts = {};
    for (const { action } of cartEntries()) counts[action] = (counts[action] || 0) + 1;
    return Object.keys(ACTION_LABEL).filter(key => counts[key]).map(key => `${ACTION_LABEL[key]} ${counts[key]}`).join(' · ');
}

async function confirmApply(entries) {
    const risky = entries.filter(entry => ['delete', 'disable', 'reinstall', 'force', 'rollback'].includes(entry.action));
    const warnings = collectWarnings();
    const installs = entries.filter(entry => entry.action === 'install').map(entry => entry.item.install);
    if (risky.length === 0 && warnings.length === 0 && installs.length === 0) return true;

    const { Popup, POPUP_RESULT } = SillyTavern.getContext();
    const parts = [];
    if (installs.length > 0) {
        const lines = installs.map(entry => esc(`${entry.url}${entry.branch ? ` (브랜치 ${entry.branch})` : ''}${entry.global ? ' (글로벌)' : ''}`));
        parts.push(`<p style="text-align:left;overflow-wrap:anywhere"><b>${ACTION_LABEL.install} ${installs.length}개</b><br>${lines.join('<br>')}</p>`);
        parts.push('<p style="text-align:left">확장은 채팅·설정·API 키에 접근할 수 있어요. 믿을 수 있는 곳에서 만든 것만 설치하세요.</p>');
    }
    for (const action of ['delete', 'reinstall', 'force', 'rollback', 'disable']) {
        const names = risky.filter(entry => entry.action === action).map(entry => esc(entry.item.title));
        if (names.length > 0) {
            parts.push(`<p style="text-align:left"><b>${ACTION_LABEL[action]} ${names.length}개</b><br>${names.join(', ')}</p>`);
        }
    }
    if (risky.some(entry => entry.action === 'delete')) {
        parts.push('<p style="text-align:left">확장 폴더 안에 저장된 파일은 되돌릴 수 없어요. 확장 자체는 「최근 삭제한 확장」에서 다시 설치할 수 있어요.</p>');
        const lost = risky.filter(entry => entry.action === 'delete' && !parseRepoUrl(knownSource(entry.item.name).url)).map(entry => esc(entry.item.title));
        if (lost.length > 0) {
            parts.push(`<p style="text-align:left"><b>다시 받을 주소를 모르는 확장</b><br>${lost.join(', ')}<br>지우면 「최근 삭제한 확장」에도 남지 않아요.</p>`);
        }
    }
    if (risky.some(entry => entry.action === 'reinstall')) {
        parts.push('<p style="text-align:left">다시 설치는 폴더를 지우고 새로 받아요. 폴더 안에 따로 저장된 파일은 사라지고, 설치가 실패하면 확장이 지워진 채로 남아요.</p>');
    }
    if (risky.some(entry => entry.action === 'force' || entry.action === 'rollback')) {
        parts.push('<p style="text-align:left">강제 업데이트와 이전 버전으로 되돌리기는 확장 폴더 안에서 직접 고친 내용을 버려요. 고친 파일이 있으면 먼저 backups/ext-cart 폴더에 통째로 복사해 둬요.</p>');
    }
    if (warnings.length > 0) {
        parts.push(`<p style="text-align:left"><b>주의</b><br>${warnings.map(esc).join('<br>')}</p>`);
    }
    const result = await Popup.show.confirm('이대로 적용할까요?', parts.join(''));
    return result === POPUP_RESULT.AFFIRMATIVE;
}

function blockUnload(event) {
    event.preventDefault();
    event.returnValue = '';
}

async function applyCart() {
    if (state.busy) return;
    const entries = cartEntries();
    if (entries.length === 0) {
        toastr.info('담은 것이 없어요.', '확장 장바구니');
        return;
    }
    if (!(await confirmApply(entries))) return;

    state.busy = true;
    state.progress.clear();
    root.classList.add('extcart-busy');
    window.addEventListener('beforeunload', blockUnload);

    const results = [];
    let done = 0;
    const total = entries.length;
    const foot = root.querySelector('.extcart-foot-text');

    const run = async (entry, worker) => {
        state.progress.set(entry.item.name, 'run');
        updateRow(entry.item.name);
        foot.textContent = `진행 중 ${done + 1}/${total} · ${entry.item.title} ${ACTION_LABEL[entry.action]}`;
        let result;
        try {
            result = await worker(entry.item);
        } catch (error) {
            console.error(LOG, 'Unexpected error', entry, error);
            result = { status: 'fail', detail: '알 수 없는 오류 (F12 콘솔 확인)' };
        }
        done++;
        results.push({ ...entry, ...result });
        state.progress.set(entry.item.name, result.status === 'fail' ? 'fail' : 'ok');
        updateRow(entry.item.name);
    };

    try {
        const others = entries.filter(entry => !entry.item.isSelf);
        const mine = entries.filter(entry => entry.item.isSelf);

        // 1) updates, a few at a time
        await runPool(others.filter(entry => entry.action === 'update' || entry.action === 'force'), POOL_SIZE, entry => run(entry, item => doUpdate(item, entry.action === 'force')));
        for (const entry of others.filter(e => e.action === 'rollback')) await run(entry, doRollback);
        // 2) enable / disable, one by one (each call saves settings)
        for (const entry of others.filter(e => e.action === 'enable')) await run(entry, item => doToggle(item, true));
        for (const entry of others.filter(e => e.action === 'disable')) await run(entry, item => doToggle(item, false));
        // 3) reinstall, then delete
        for (const entry of others.filter(e => e.action === 'reinstall')) await run(entry, doReinstall);
        for (const entry of others.filter(e => e.action === 'delete')) await run(entry, doDelete);
        // 4) new installs, a few at a time
        await runPool(others.filter(entry => entry.action === 'install'), POOL_SIZE, entry => run(entry, doInstall));
        // 5) this extension itself goes last
        for (const entry of mine) {
            if (entry.action === 'update' || entry.action === 'force') await run(entry, item => doUpdate(item, entry.action === 'force'));
            else if (entry.action === 'rollback') await run(entry, doRollback);
            else if (entry.action === 'enable') await run(entry, item => doToggle(item, true));
            else if (entry.action === 'delete') await run(entry, doDelete);
        }

        saveCache();
        foot.textContent = '설정 저장 중…';
        try {
            await saveSettings();
        } catch (error) {
            console.error(LOG, 'saveSettings failed', error);
        }
    } finally {
        window.removeEventListener('beforeunload', blockUnload);
        state.busy = false;
        root.classList.remove('extcart-busy');
    }

    state.cart.clear();
    state.installs.clear();
    state.progress.clear();
    if (results.some(result => result.status === 'ok')) state.needsReload = true;
    state.touched.clear(); // the files may have changed
    buildItems();
    renderAll();
    void fillTouched();
    showResult(results);
}

// ---------------------------------------------------------------------------
// UI: main panel
// ---------------------------------------------------------------------------

function createRoot() {
    if (root) return;
    root = el('div', { id: 'extcart_root', cls: 'extcart-overlay', 'data-bl-native-ext-colors': true, role: 'dialog', 'aria-label': '확장 장바구니' });
    root.hidden = true;

    const head = el('div', { cls: 'extcart-head' }, [
        el('div', { cls: 'extcart-title', text: '확장 장바구니' }),
        el('button', { cls: 'extcart-btn extcart-install-open', type: 'button', title: '확장 여러 개 설치 · 목록 내보내기 · 최근 삭제', onclick: () => showInstall() }, [icon('fa-plus'), el('span', { text: '확장 설치' })]),
        el('button', { cls: 'extcart-btn extcart-icononly', type: 'button', title: '설정', 'aria-label': '설정', onclick: () => showSettings() }, [icon('fa-gear')]),
        el('button', { cls: 'extcart-btn extcart-icononly', type: 'button', title: '닫기', 'aria-label': '닫기', onclick: () => closeCart() }, [icon('fa-xmark')]),
    ]);

    const search = el('input', { cls: 'text_pole extcart-search', type: 'search', placeholder: '확장 이름·메모 검색', 'aria-label': '확장 이름 또는 메모 검색' });
    search.addEventListener('input', () => {
        state.search = search.value;
        renderList();
    });

    const tools = el('div', { cls: 'extcart-tools' }, [
        el('div', { cls: 'extcart-line' }, [
            search,
            el('button', { cls: 'extcart-btn extcart-small extcart-recheck', type: 'button', onclick: () => recheck() }, [icon('fa-rotate'), el('span')]),
        ]),
        el('div', { cls: 'extcart-chips' }),
        el('div', { cls: 'extcart-line' }, [
            el('div', { cls: 'extcart-checks' }),
            el('button', { cls: 'extcart-btn extcart-small extcart-sort', type: 'button', onclick: () => showSort() }, [icon('fa-arrow-down-wide-short')]),
            el('button', { cls: 'extcart-btn extcart-small', type: 'button', title: '폴더 만들기 · 순서', 'aria-label': '폴더 만들기, 순서 바꾸기', onclick: () => openFolders() }, [icon('fa-folder-plus')]),
        ]),
        el('div', { cls: 'extcart-folder-chips' }),
        el('div', { cls: 'extcart-line' }, [
            el('div', { cls: 'extcart-status' }),
            el('button', { cls: 'extcart-btn extcart-small', type: 'button', title: '업데이트가 있는 확장을 모두 담아요', onclick: () => addUpdates(false) }, [icon('fa-circle-up'), el('span', { text: '업데이트 담기' })]),
            el('button', { cls: 'extcart-btn extcart-small', type: 'button', title: '업데이트가 있는지와 상관없이 전부 업데이트로 담아요', onclick: () => addUpdates(true) }, [el('span', { text: '전부 담기' })]),
        ]),
    ]);

    const panel = el('div', { cls: 'extcart-panel' }, [
        head,
        el('div', { cls: 'extcart-reload-banner' }),
        tools,
        el('div', { cls: 'extcart-list' }),
        el('div', { cls: 'extcart-foot' }, [
            el('div', { cls: 'extcart-foot-text' }),
            el('button', { cls: 'extcart-btn extcart-small extcart-clear', type: 'button', title: '담은 것 모두 빼기', onclick: () => { if (!state.busy) { state.cart.clear(); state.installs.clear(); renderAll(); } } }, [el('span', { text: '비우기' })]),
            el('button', { cls: 'extcart-btn extcart-primary extcart-apply', type: 'button', onclick: () => applyCart() }, [el('span', { text: '적용' })]),
        ]),
        el('div', { cls: 'extcart-sheet-wrap' }),
    ]);
    panel.querySelector('.extcart-sheet-wrap').hidden = true;

    root.append(panel);
    // Tap on the dimmed background closes the cart
    root.addEventListener('click', (event) => {
        if (event.target === root) closeCart();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || !state.open || state.busy) return;
        // Leave Escape to ST popups (confirm / input) when one is open on top of the cart
        if (document.querySelector('dialog[open]')) return;
        if (!closeSheet()) closeCart();
    });
    document.body.append(root);
}

/**
 * Text on top of the theme's accent color ("apply" button, selected chip): pick black or white,
 * whichever is easier to read on that accent. Themes that state their own on-accent color keep it.
 */
function fitAccentText() {
    try {
        root.style.removeProperty('--xc-on-accent');
        if (getComputedStyle(document.body).getPropertyValue('--salty-on-accent').trim()) return;
        const probe = el('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--xc-accent)';
        root.append(probe);
        const colorText = getComputedStyle(probe).color;
        probe.remove();
        const isFraction = colorText.startsWith('color(');
        const parts = (colorText.replace(/^color\(\s*[\w-]+/, '').match(/[\d.]+%?/g) || []).slice(0, 3);
        if (parts.length < 3) return;
        const channel = (value) => {
            let v = value.endsWith('%') ? parseFloat(value) / 100 : parseFloat(value) / (isFraction ? 1 : 255);
            v = Math.min(1, Math.max(0, v));
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        };
        const luminance = 0.2126 * channel(parts[0]) + 0.7152 * channel(parts[1]) + 0.0722 * channel(parts[2]);
        // contrast against white vs. against black
        const withWhite = 1.05 / (luminance + 0.05);
        const withBlack = (luminance + 0.05) / 0.05;
        root.style.setProperty('--xc-on-accent', withBlack > withWhite ? '#111' : '#fff');
    } catch (error) {
        console.warn(LOG, 'Could not fit the accent text color', error);
    }
}

function openCart() {
    createRoot();
    loadCache();
    buildItems();
    // Forget remembered results of extensions that are no longer installed
    const installed = new Set(state.items.map(item => item.name));
    for (const name of Object.keys(state.versions)) {
        if (!installed.has(name)) delete state.versions[name];
    }
    state.open = true;
    root.hidden = false;
    fitAccentText();
    renderAll();
    void fillAdded();
    void fillTouched();
    void probePlugin().then(() => {
        if (!state.open) return;
        if (state.plugin) renderList();
        if (getSettings().autoCheck) void checkVersions(false);
    });
}

function closeCart() {
    if (!root || state.busy) return;
    closeSheet();
    state.open = false;
    root.hidden = true;
}

function renderAll() {
    renderBanner();
    renderChips();
    renderStatus();
    renderList();
    renderFoot();
}

function renderBanner() {
    const banner = root.querySelector('.extcart-reload-banner');
    banner.replaceChildren();
    banner.hidden = !state.needsReload;
    if (!state.needsReload) return;
    banner.append(
        el('span', { text: '바뀐 내용은 새로고침해야 반영돼요.' }),
        el('button', { cls: 'extcart-btn extcart-primary', type: 'button', onclick: () => location.reload() }, [el('span', { text: '새로고침' })]),
    );
}

function renderChips() {
    const base = state.items.filter(item => item.thirdParty || state.showSystem);
    const shown = base.filter(matchesState);
    const box = root.querySelector('.extcart-chips');
    const chips = [
        ['all', '전체', shown.length],
        ['update', '업데이트', shown.filter(hasUpdate).length],
        ['fav', '즐겨찾기', base.filter(item => isFav(item.name)).length],
        ['cart', '담음', state.cart.size + state.installs.size],
    ];
    box.replaceChildren();
    for (const [key, label, count] of chips) {
        box.append(el('button', {
            cls: `extcart-chip${state.filter === key ? ' extcart-on' : ''}`,
            type: 'button',
            'aria-pressed': state.filter === key ? 'true' : 'false',
            text: `${label} ${count}`,
            onclick: () => { state.filter = key; saveView(); renderChips(); renderList(); },
        }));
    }

    renderFolderChips(base);

    // Check boxes that combine with the chips above (for example: "has update" + only enabled ones)
    const checks = root.querySelector('.extcart-checks');
    const check = (label, checked, onToggle) => el('button', {
        cls: `extcart-check${checked ? ' extcart-on' : ''}`,
        type: 'button',
        role: 'checkbox',
        'aria-checked': checked ? 'true' : 'false',
        onclick: () => { onToggle(); saveView(); renderChips(); renderList(); },
    }, [el('span', { cls: 'extcart-box', 'aria-hidden': 'true' }, checked ? [el('i', { cls: 'fa-solid fa-check' })] : []), el('span', { text: label })]);
    checks.replaceChildren(
        check(`켜짐 ${base.filter(item => !item.disabled).length}`, state.showOn, () => {
            state.showOn = !state.showOn;
            if (!state.showOn && !state.showOff) state.showOff = true; // never hide both
        }),
        check(`꺼짐 ${base.filter(item => item.disabled).length}`, state.showOff, () => {
            state.showOff = !state.showOff;
            if (!state.showOn && !state.showOff) state.showOn = true;
        }),
        check('기본 내장', state.showSystem, () => { state.showSystem = !state.showSystem; }),
    );
}

/** One chip per folder: tap to look at that folder only, tap more to add them, tap again to take it off. */
function renderFolderChips(base) {
    const box = root.querySelector('.extcart-folder-chips');
    const { folders } = getSettings();
    const scrolled = box.scrollLeft;
    box.replaceChildren();
    box.hidden = folders.length === 0;
    if (box.hidden) return;
    const only = pickedFolders();
    const shown = base.filter(item => item.disabled ? state.showOff : state.showOn);
    const redraw = () => { saveView(); renderChips(); renderList(); };
    for (const folder of [...folders, null]) {
        const id = folder ? folder.id : '';
        const on = only.has(id);
        const count = shown.filter(item => (getFolder(item.name)?.id || '') === id).length;
        box.append(paintFolder(el('button', {
            cls: `extcart-chip extcart-chip-folder${on ? ' extcart-on' : ''}`, type: 'button', 'aria-pressed': on ? 'true' : 'false',
            onclick: () => {
                state.onlyFolders = only;
                if (on) only.delete(id);
                else {
                    only.add(id);
                    // Picking a folder means looking into it, so unfold it
                    if (folder) folder.closed = false;
                    else getSettings().looseClosed = false;
                    SillyTavern.getContext().saveSettingsDebounced();
                }
                redraw();
            },
        }, [folder ? icon('fa-folder') : null, el('span', { text: `${folder ? folder.name : '폴더 없음'} ${count}` })]), folder));
    }
    if (only.size > 0) {
        box.append(el('button', {
            cls: 'extcart-chip extcart-chip-all', type: 'button', title: '모두 보기', 'aria-label': '모두 보기',
            onclick: () => { state.onlyFolders = new Set(); redraw(); },
        }, [icon('fa-xmark'), el('span', { text: '모두 보기' })]));
    }
    box.scrollLeft = scrolled;
}

function renderStatus() {
    if (!root) return;
    const box = root.querySelector('.extcart-status');
    if (state.checking) {
        box.textContent = `확인 중 ${state.checkDone}/${state.checkTotal}…`;
        return;
    }
    const times = state.items.filter(item => item.thirdParty).map(item => state.versions[item.name]?.at).filter(Boolean);
    box.textContent = times.length > 0 ? `${timeAgo(Math.min(...times))} 확인함` : '아직 확인 안 함';
}

/** While searching, on the favorites chip, or with folders picked, only the extensions on screen are checked. */
function recheckTargets() {
    if (!state.search.trim() && state.filter !== 'fav' && pickedFolders().size === 0) return null;
    return visibleItems().filter(item => item.thirdParty);
}

function recheck() {
    const targets = recheckTargets();
    if (targets) void checkNow(targets);
    else void checkVersions(true);
}

function renderSort() {
    const { sort } = getSettings();
    const button = root.querySelector('.extcart-sort');
    button.classList.toggle('extcart-on', sort !== 'default');
    button.title = `정렬: ${SORTS[sort].label}`;
    button.setAttribute('aria-label', `정렬 방법 고르기, 지금 ${SORTS[sort].label}`);
}

function showSort() {
    const settings = getSettings();
    openSheet('정렬', [
        el('div', { cls: 'extcart-sheet-actions', role: 'radiogroup', 'aria-label': '정렬 방법' }, Object.entries(SORTS).map(([key, sort]) => {
            const on = settings.sort === key;
            return el('button', {
                cls: `extcart-btn extcart-wide${on ? ' extcart-primary' : ''}`, type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false',
                onclick: () => {
                    settings.sort = key;
                    SillyTavern.getContext().saveSettingsDebounced();
                    closeSheet();
                    renderList();
                    root.querySelector('.extcart-list').scrollTop = 0;
                    void fillTouched();
                },
            }, [icon(on ? 'fa-check' : 'fa-arrow-down-wide-short'), el('span', { text: sort.hint ? `${sort.label} (${sort.hint})` : sort.label })]);
        })),
        settings.folders.length > 0 ? el('button', {
            cls: `extcart-check${settings[groupKey()] ? ' extcart-on' : ''}`, type: 'button', role: 'checkbox', 'aria-checked': settings[groupKey()] ? 'true' : 'false',
            onclick: () => {
                settings[groupKey()] = !settings[groupKey()];
                SillyTavern.getContext().saveSettingsDebounced();
                renderList();
                showSort();
            },
        }, [
            el('span', { cls: 'extcart-box', 'aria-hidden': 'true' }, settings[groupKey()] ? [el('i', { cls: 'fa-solid fa-check' })] : []),
            el('span', { text: settings.sort === 'default' ? '폴더끼리 묶어 보기' : '이름순·받은 순 등에서도 폴더끼리 묶어 보기' }),
        ]) : null,
        el('div', { cls: 'extcart-hint', text: '고른 방법은 기억해요. 받은 날짜는 이 기능이 생기기 전에 받은 확장이면 파일 날짜로 짐작한 것이라 실제와 다를 수 있어요.' }),
    ]);
}

function renderRecheck() {
    const targets = recheckTargets();
    const button = root.querySelector('.extcart-recheck');
    const label = targets ? `보이는 ${targets.length}개만 업데이트 확인` : '전체 업데이트 다시 확인';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.querySelector('span').textContent = targets ? `${targets.length}개` : '전체';
}

function renderFoot() {
    const summary = cartSummary();
    root.querySelector('.extcart-foot-text').textContent = summary || '할 일을 담아 주세요.';
    root.querySelector('.extcart-apply').disabled = !summary;
    root.querySelector('.extcart-clear').hidden = state.cart.size + state.installs.size === 0;
}

function renderList() {
    const list = root.querySelector('.extcart-list');
    const items = visibleItems();
    renderRecheck();
    renderSort();
    list.replaceChildren();
    // Extensions waiting to be installed are shown on top
    const query = state.search.trim().toLowerCase();
    const installs = ['all', 'cart'].includes(state.filter)
        ? [...state.installs.values()].filter(entry => !query || entry.title.toLowerCase().includes(query) || entry.url.toLowerCase().includes(query))
        : [];
    for (const entry of installs) list.append(buildInstallRow(entry));
    if (items.length === 0 && installs.length === 0 && !isGrouped()) {
        list.append(el('div', { cls: 'extcart-empty', text: '여기에 해당하는 확장이 없어요.' }));
        return;
    }
    if (!isGrouped()) {
        for (const item of items) list.append(buildRow(item));
        return;
    }
    const settings = getSettings();
    const only = pickedFolders();
    for (const folder of settings.folders) {
        if (only.size > 0 && !only.has(folder.id)) continue;
        const inside = items.filter(item => getFolder(item.name)?.id === folder.id);
        list.append(buildFolderHead(folder, inside));
        if (!folder.closed) for (const item of inside) list.append(paintFolder(buildRow(item), folder));
    }
    const loose = items.filter(item => !getFolder(item.name));
    if (loose.length > 0) {
        list.append(buildFolderHead(null, loose));
        if (!settings.looseClosed) for (const item of loose) list.append(buildRow(item));
    }
}

/** The setting that says whether the order in use is grouped by folder. */
function groupKey() {
    return getSettings().sort === 'default' ? 'groupDefault' : 'groupSorted';
}

/** Folders are shown on the "all" chip only; searches and the other chips stay one flat list, so no match is hidden. */
function isGrouped() {
    const settings = getSettings();
    return state.filter === 'all' && !state.search.trim() && settings.folders.length > 0 && Boolean(settings[groupKey()]);
}

/** Heading of a folder. `folder` is null for the group of extensions without a folder. */
function buildFolderHead(folder, inside) {
    const settings = getSettings();
    const closed = folder ? Boolean(folder.closed) : Boolean(settings.looseClosed);
    const updates = inside.filter(hasUpdate).length;
    const picked = inside.filter(item => state.cart.has(item.name)).length;
    const head = el('div', { cls: 'extcart-folder' }, [
        el('button', {
            cls: 'extcart-folder-toggle', type: 'button', 'aria-expanded': closed ? 'false' : 'true',
            onclick: () => {
                if (folder) folder.closed = !closed;
                else settings.looseClosed = !closed;
                SillyTavern.getContext().saveSettingsDebounced();
                const list = root.querySelector('.extcart-list');
                const top = list.scrollTop;
                renderList();
                list.scrollTop = top;
            },
        }, [
            icon(closed ? 'fa-chevron-right' : 'fa-chevron-down'),
            folder ? icon(closed ? 'fa-folder' : 'fa-folder-open') : null,
            el('span', { cls: 'extcart-folder-name', text: folder ? folder.name : '폴더 없음' }),
            el('span', { cls: 'extcart-folder-count', text: String(inside.length) }),
            updates > 0 ? el('span', { cls: 'extcart-tag extcart-tag-up', text: `업데이트 ${updates}` }) : null,
            picked > 0 ? el('span', { cls: 'extcart-tag extcart-tag-pick', text: `담음 ${picked}` }) : null,
        ]),
        folder ? el('button', { cls: 'extcart-act', type: 'button', title: '폴더 메뉴', 'aria-label': `${folder.name} 폴더 메뉴`, onclick: () => showFolder(folder.id) }, [icon('fa-ellipsis')]) : null,
    ]);
    head.dataset.folder = folder ? folder.id : '';
    return paintFolder(head, folder);
}

/** Redraws only the headings, so their numbers follow the rows. */
function renderFolderHeads() {
    if (!root || !isGrouped()) return;
    const items = visibleItems();
    for (const old of [...root.querySelectorAll('.extcart-folder')]) {
        const id = old.dataset.folder;
        const folder = id ? getSettings().folders.find(entry => entry.id === id) : null;
        if (id && !folder) continue;
        old.replaceWith(buildFolderHead(folder, items.filter(item => (getFolder(item.name)?.id || '') === id)));
    }
}

function updateRow(name) {
    if (!root) return;
    const old = [...root.querySelectorAll('.extcart-row')].find(row => row.dataset.name === name);
    if (name.startsWith('install:')) {
        const entry = state.installs.get(name.slice('install:'.length));
        if (old && entry) old.replaceWith(buildInstallRow(entry));
        return;
    }
    const item = findItem(name);
    if (old && item) old.replaceWith(isGrouped() ? paintFolder(buildRow(item), getFolder(name)) : buildRow(item));
    renderFolderHeads();
}

function actionButton(item, action, iconName, label) {
    const allowed = can(item, action);
    const selected = state.cart.get(item.name) === action;
    return el('button', {
        cls: `extcart-act extcart-act-${action}${selected ? ' extcart-on' : ''}${action === 'update' && allowed && hasUpdate(item) ? ' extcart-has-update' : ''}`,
        type: 'button',
        title: allowed ? label : (whyNot(item, action) || label),
        'aria-label': `${item.title} ${label}`,
        'aria-pressed': selected ? 'true' : 'false',
        disabled: !allowed,
        onclick: () => pick(item.name, action),
    }, [icon(iconName)]);
}

function progressTag(progress) {
    const text = { run: '진행 중…', ok: '완료', fail: '실패' }[progress];
    return el('span', { cls: `extcart-tag extcart-tag-${progress}`, text });
}

/** Row of an extension that is in the cart but not installed yet. */
function buildInstallRow(entry) {
    const key = entry.folder.toLowerCase();
    const progress = state.progress.get(`install:${key}`);
    const row = el('div', { cls: 'extcart-row extcart-picked' }, [
        el('div', { cls: 'extcart-info' }, [
            el('div', { cls: 'extcart-name', title: entry.folder, text: entry.title }),
            el('div', { cls: 'extcart-meta' }, [
                progress ? progressTag(progress) : el('span', { cls: 'extcart-tag extcart-tag-pick', text: `담음: ${ACTION_LABEL.install}` }),
                entry.branch ? el('span', { cls: 'extcart-tag', text: `브랜치 ${entry.branch}` }) : null,
                entry.global ? el('span', { cls: 'extcart-tag', text: '글로벌' }) : null,
            ]),
            el('div', { cls: 'extcart-note', text: entry.url, title: entry.url }),
        ]),
        el('div', { cls: 'extcart-acts' }, [
            el('button', {
                cls: 'extcart-act', type: 'button', title: '빼기', 'aria-label': `${entry.title} 빼기`,
                onclick: () => {
                    if (state.busy) return;
                    state.installs.delete(key);
                    renderAll();
                },
            }, [icon('fa-xmark')]),
        ]),
    ]);
    row.dataset.name = `install:${key}`;
    return row;
}

function buildRow(item) {
    const info = state.versions[item.name];
    const action = state.cart.get(item.name);
    const progress = state.progress.get(item.name);

    const meta = el('div', { cls: 'extcart-meta' });
    if (item.manifest.version) meta.append(el('span', { text: `v${item.manifest.version}` }));
    const { date } = SORTS[getSettings().sort];
    if (date && date[1](item)) meta.append(el('span', { text: `${date[0]} ${shortDate(date[1](item))}` }));
    if (item.disabled) meta.append(el('span', { cls: 'extcart-tag extcart-tag-off', text: '꺼짐' }));
    if (state.quick.has(item.name)) meta.append(el('span', { cls: 'extcart-tag extcart-tag-run', text: '확인 중…' }));
    if (hasUpdate(item)) meta.append(el('span', { cls: 'extcart-tag extcart-tag-up' }, [icon('fa-circle-up'), el('span', { text: '업데이트 있음' })]));
    if (info && info.noGit && item.thirdParty) meta.append(el('span', { cls: 'extcart-tag', text: 'git 아님' }));
    if (info && info.error) meta.append(el('span', { cls: 'extcart-tag extcart-tag-fail', text: '확인 실패' }));
    const folder = isGrouped() ? null : getFolder(item.name);
    if (folder) meta.append(paintFolder(el('span', { cls: 'extcart-tag extcart-tag-folder' }, [icon('fa-folder'), el('span', { text: folder.name })]), folder));
    if (item.type === 'global') meta.append(el('span', { cls: 'extcart-tag', text: '글로벌' }));
    if (!item.thirdParty) meta.append(el('span', { cls: 'extcart-tag', text: '내장' }));
    if (item.isSelf) meta.append(el('span', { cls: 'extcart-tag', text: '이 확장' }));
    if (progress) meta.append(progressTag(progress));
    else if (action) meta.append(el('span', { cls: `extcart-tag extcart-tag-pick extcart-pick-${action}`, text: `담음: ${ACTION_LABEL[action]}` }));

    const note = getNote(item.name);
    const toggleAction = item.disabled ? 'enable' : 'disable';
    const acts = el('div', { cls: 'extcart-acts' }, [
        actionButton(item, 'update', 'fa-arrow-up', '업데이트'),
        actionButton(item, toggleAction, 'fa-power-off', item.disabled ? '켜기' : '끄기'),
        actionButton(item, 'delete', 'fa-trash-can', '삭제'),
        el('button', { cls: `extcart-act extcart-act-more${['reinstall', 'force', 'rollback'].includes(action) ? ' extcart-on' : ''}`, type: 'button', title: '자세히 / 그 밖의 일', 'aria-label': `${item.title} 자세히`, onclick: () => showDetails(item.name) }, [icon('fa-ellipsis')]),
    ]);

    const row = el('div', { cls: `extcart-row${hasUpdate(item) ? ' extcart-row-update' : ''}${action ? ' extcart-picked' : ''}${item.disabled ? ' extcart-row-off' : ''}` }, [
        el('div', { cls: 'extcart-info' }, [
            el('div', { cls: 'extcart-name', title: item.folder }, [
                isFav(item.name) ? el('span', { cls: 'extcart-star', text: '★', 'aria-label': '즐겨찾기' }) : null,
                item.title,
            ]),
            meta,
            note ? el('div', { cls: 'extcart-note', text: note, title: note }) : null,
        ]),
        acts,
    ]);
    row.dataset.name = item.name;
    return row;
}

/** Put an action in the cart, or take it out when the same one is tapped again. */
function pick(name, action) {
    if (state.busy) return;
    const item = findItem(name);
    if (!item || !can(item, action)) return;
    if (state.cart.get(name) === action) state.cart.delete(name);
    else state.cart.set(name, action);
    updateRow(name);
    renderChips();
    renderFoot();
    if (state.filter === 'cart') renderList();
}

function addUpdates(all) {
    if (state.busy) return;
    let added = 0;
    for (const item of state.items) {
        if (!item.thirdParty || !can(item, 'update') || state.cart.has(item.name)) continue;
        // "add the ones with updates" follows the enabled / disabled check boxes; "add all" ignores them
        if (!all && (!hasUpdate(item) || !matchesState(item))) continue;
        state.cart.set(item.name, 'update');
        added++;
    }
    renderAll();
    if (added === 0) {
        toastr.info(all ? '더 담을 확장이 없어요.' : '지금 보이는 확장 중에는 더 담을 업데이트가 없어요.', '확장 장바구니');
    }
}

// ---------------------------------------------------------------------------
// UI: sheets (details, presets, result)
// ---------------------------------------------------------------------------

function openSheet(title, body, { closable = true } = {}) {
    const wrap = root.querySelector('.extcart-sheet-wrap');
    const closeButton = closable
        ? el('button', { cls: 'extcart-btn extcart-icononly', type: 'button', title: '닫기', 'aria-label': '닫기', onclick: () => closeSheet() }, [icon('fa-xmark')])
        : null;
    const sheet = el('div', { cls: 'extcart-sheet' }, [
        el('div', { cls: 'extcart-head' }, [el('div', { cls: 'extcart-title', text: title }), closeButton]),
        el('div', { cls: 'extcart-sheet-body' }, body),
    ]);
    wrap.replaceChildren(sheet);
    wrap.dataset.closable = closable ? '1' : '0';
    wrap.hidden = false;
    state.sheet = title;
    wrap.onclick = (event) => {
        if (event.target === wrap && closable) closeSheet();
    };
}

/** Closes the open sheet. Returns true when there was one to close. */
function closeSheet() {
    if (!root) return false;
    const wrap = root.querySelector('.extcart-sheet-wrap');
    if (wrap.hidden) return false;
    if (wrap.dataset.closable === '0') return true;
    wrap.hidden = true;
    state.sheet = '';
    wrap.replaceChildren();
    return true;
}

function infoLine(label, value) {
    return el('div', { cls: 'extcart-kv' }, [el('span', { cls: 'extcart-k', text: label }), el('span', { cls: 'extcart-v' }, [value])]);
}

function showDetails(name) {
    const item = findItem(name);
    if (!item) return;
    const info = state.versions[item.name] || {};
    const body = [];

    const note = getNote(item.name);
    if (note) body.push(infoLine('메모', note));
    body.push(infoLine('폴더', item.folder));
    if (item.manifest.version) body.push(infoLine('버전', `v${item.manifest.version}`));
    if (item.manifest.author) body.push(infoLine('만든 이', String(item.manifest.author)));
    body.push(infoLine('상태', item.disabled ? '꺼짐' : '켜짐'));
    if (info.branch) body.push(infoLine('브랜치', `${info.branch}${info.commit ? ` · ${info.commit.slice(0, 7)}` : ''}`));
    if (info.remoteUrl && /^https?:\/\//i.test(info.remoteUrl)) {
        body.push(infoLine('원격 주소', el('a', { href: info.remoteUrl, target: '_blank', rel: 'noopener noreferrer', text: info.remoteUrl })));
    } else if (info.remoteUrl) {
        body.push(infoLine('원격 주소', info.remoteUrl));
    }
    if (item.thirdParty) {
        const checkText = info.error ? `실패 — ${info.error}` : info.at ? `${timeAgo(info.at)} · ${info.noGit ? 'git 아님' : info.isUpToDate ? '최신' : '업데이트 있음'}` : '아직 안 함';
        body.push(infoLine('업데이트 확인', checkText));
    }
    if (info.dirty) body.push(infoLine('직접 고친 파일', '있음 (강제 업데이트·되돌리기 때 백업해 둬요)'));
    if (state.plugin && info.canRollback && info.prevCommit) body.push(infoLine('이전 버전', info.prevCommit.slice(0, 7)));
    const deps = Array.isArray(item.manifest.dependencies) ? item.manifest.dependencies : [];
    if (deps.length > 0) body.push(infoLine('필요한 확장', deps.join(', ')));

    const buttons = el('div', { cls: 'extcart-sheet-actions' });
    const toggleAction = item.disabled ? 'enable' : 'disable';
    const options = [
        ['update', 'fa-arrow-up', '업데이트'],
        [toggleAction, 'fa-power-off', item.disabled ? '켜기' : '끄기'],
        ...(state.plugin ? [
            ['force', 'fa-bolt', '강제 업데이트 (원격 최신 상태로 맞추기)'],
            ['rollback', 'fa-clock-rotate-left', '이전 버전으로 되돌리기'],
        ] : []),
        ['reinstall', 'fa-rotate-right', '다시 설치 (지우고 새로 받기)'],
        ['delete', 'fa-trash-can', '삭제'],
    ];
    for (const [action, iconName, label] of options) {
        const allowed = can(item, action);
        const selected = state.cart.get(item.name) === action;
        const button = el('button', {
            cls: `extcart-btn extcart-wide${selected ? ' extcart-primary' : ''}`,
            type: 'button',
            disabled: !allowed,
            'aria-pressed': selected ? 'true' : 'false',
            onclick: () => { pick(item.name, action); closeSheet(); },
        }, [icon(iconName), el('span', { text: selected ? `${label} — 담음 (다시 누르면 빼기)` : label })]);
        buttons.append(button);
        if (!allowed) {
            const reason = whyNot(item, action);
            if (reason) buttons.append(el('div', { cls: 'extcart-hint', text: reason }));
        }
    }
    // older copies of the plugin do not know this request yet
    if (state.plugin && Array.isArray(state.plugin.features) && state.plugin.features.includes('changes') && item.thirdParty && !info.noGit) {
        buttons.append(el('button', { cls: 'extcart-btn extcart-wide', type: 'button', onclick: () => showChanges(item.name) }, [icon('fa-list-ul'), el('span', { text: '바뀐 내용 보기' })]));
    }
    if (item.thirdParty) {
        const checkLabel = el('span', { text: '이 확장만 업데이트 확인' });
        const checkButton = el('button', {
            cls: 'extcart-btn extcart-wide',
            type: 'button',
            onclick: async () => {
                checkButton.disabled = true;
                checkLabel.textContent = '확인 중…';
                await checkNow([item]);
                // Show the answer, unless the user has moved on to something else
                if (state.open && checkButton.isConnected) showDetails(item.name);
            },
        }, [icon('fa-rotate'), checkLabel]);
        // First in the list: this is the quick way to look at a single extension
        buttons.prepend(checkButton);
    }
    const folder = getFolder(item.name);
    buttons.append(el('button', {
        cls: 'extcart-btn extcart-wide',
        type: 'button',
        onclick: () => showMoveTo(item.name),
    }, [icon('fa-folder'), el('span', { text: folder ? `폴더 옮기기 (지금: ${folder.name})` : '폴더에 넣기' })]));
    const starred = isFav(item.name);
    buttons.append(el('button', {
        cls: 'extcart-btn extcart-wide',
        type: 'button',
        'aria-pressed': starred ? 'true' : 'false',
        onclick: () => {
            toggleFav(item.name);
            renderChips();
            renderList();
            if (state.open) showDetails(item.name);
        },
    }, [icon('fa-star'), el('span', { text: starred ? '즐겨찾기 빼기' : '즐겨찾기' })]));
    // Memo is optional, so it only takes one button here; the text is typed in a small popup
    buttons.append(el('button', {
        cls: 'extcart-btn extcart-wide',
        type: 'button',
        onclick: async () => {
            const { Popup } = SillyTavern.getContext();
            const value = await Popup.show.input('메모', `${esc(item.title)} — 뭐 하는 확장인지 적어 두세요. 비워서 저장하면 메모가 지워져요.`, getNote(item.name));
            if (typeof value !== 'string') return; // cancelled
            setNote(item.name, value);
            updateRow(item.name);
            if (state.open) showDetails(item.name);
        },
    }, [icon('fa-pen'), el('span', { text: note ? '메모 고치기' : '메모 적기' })]));
    body.push(buttons);
    openSheet(item.title, body);
}

/** Server plugin only: the author's commit notes for what an update brings / what the last one brought. */
async function showChanges(name) {
    const item = findItem(name);
    if (!item || !state.plugin) return;
    const back = () => el('button', { cls: 'extcart-btn extcart-wide', type: 'button', onclick: () => showDetails(name) }, [icon('fa-arrow-left'), el('span', { text: '돌아가기' })]);
    openSheet(`${item.title} — 바뀐 내용`, [el('div', { cls: 'extcart-hint', text: '불러오는 중…' })]);

    let data = null;
    let problem = '';
    try {
        const response = await postJson(`${PLUGIN_BASE}/changes`, serverBody(item), CHECK_TIMEOUT + 10000);
        if (response.ok) data = await response.json();
        else problem = await failText(response);
    } catch (error) {
        problem = connectError(error);
    }
    if (!state.open) return;

    const body = [];
    if (!data) {
        body.push(el('div', { cls: 'extcart-result-list extcart-result-fail', text: problem || '불러오지 못했어요.' }));
    } else {
        const section = (title, commits, emptyText) => {
            const box = el('div', { cls: 'extcart-result-list' }, [el('div', { cls: 'extcart-result-head', text: `${title}${commits.length > 0 ? ` (${commits.length}${commits.length >= (data.max || 30) ? '개 이상' : '개'})` : ''}` })]);
            if (commits.length === 0) box.append(el('div', { cls: 'extcart-hint', text: emptyText }));
            for (const commit of commits) {
                box.append(el('div', { cls: 'extcart-change' }, [
                    el('div', { text: commit.subject || '(메모 없음)' }),
                    el('div', { cls: 'extcart-hint', text: `${commit.date || ''} · ${commit.hash || ''}` }),
                ]));
            }
            return box;
        };
        if (data.fetchError) body.push(el('div', { cls: 'extcart-hint', text: `원격 확인에 실패해서 이미 받아 둔 정보만 보여요. (${explainGit(data.fetchError)})` }));
        body.push(section('업데이트하면 받게 될 내용', Array.isArray(data.incoming) ? data.incoming : [], '새로 받을 내용이 없어요. 이미 최신이에요.'));
        body.push(section('지난 업데이트 때 바뀐 내용', Array.isArray(data.last) ? data.last : [], data.hasPrev ? '기록된 변경이 없어요.' : '이 플러그인으로 업데이트한 기록이 아직 없어요.'));
        body.push(el('div', { cls: 'extcart-hint', text: '여기 글은 확장을 만든 사람이 올릴 때 적은 메모 그대로예요.' }));
    }
    body.push(back());
    openSheet(`${item.title} — 바뀐 내용`, body);
}

// ---------------------------------------------------------------------------
// UI: folders
// ---------------------------------------------------------------------------

/** Asks for a folder name. Returns '' when cancelled, left empty, or already taken. */
async function askFolderName(title, current = '') {
    const { Popup } = SillyTavern.getContext();
    const value = await Popup.show.input(title, '폴더 이름을 적어 주세요.', current);
    if (typeof value !== 'string') return '';
    const name = value.replace(/\s+/g, ' ').trim().slice(0, FOLDER_NAME_MAX);
    if (!name || name === current) return '';
    if (getSettings().folders.some(folder => folder.name === name)) {
        toastr.info('같은 이름의 폴더가 이미 있어요.', '확장 장바구니');
        return '';
    }
    return name;
}

async function createFolder() {
    const name = await askFolderName('새 폴더');
    if (!name) return null;
    const folder = { id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, closed: false };
    getSettings().folders.push(folder);
    if (state.onlyFolders.size > 0) state.onlyFolders.add(folder.id); // or the new folder would be hidden
    SillyTavern.getContext().saveSettingsDebounced();
    // Folders are visible on the "all" chip, so go there
    state.filter = 'all';
    saveView();
    renderChips();
    renderList();
    return folder;
}

/** The "folder" button: the first folder is made right away, later it opens the list of folders. */
async function openFolders() {
    if (state.busy) return;
    if (getSettings().folders.length > 0) {
        showFolders();
        return;
    }
    const created = await createFolder();
    if (created) showFolderPicker(created.id);
}

/** All folders on one screen: order, color dot, and the way into each folder's menu. */
function showFolders() {
    const { folders } = getSettings();
    const move = (index, step) => {
        const [folder] = folders.splice(index, 1);
        folders.splice(index + step, 0, folder);
        SillyTavern.getContext().saveSettingsDebounced();
        renderChips();
        renderList();
        const top = root.querySelector('.extcart-sheet-body').scrollTop;
        showFolders();
        root.querySelector('.extcart-sheet-body').scrollTop = top;
        // Keep the keyboard on the folder that was moved
        const row = root.querySelectorAll('.extcart-folder-line')[index + step];
        [...row.querySelectorAll('.extcart-act:not(:disabled)')][step < 0 || row.querySelectorAll('.extcart-act:disabled').length > 0 ? 0 : 1]?.focus({ preventScroll: true });
    };
    const lines = folders.map((folder, index) => paintFolder(el('div', { cls: 'extcart-preset extcart-folder-line' }, [
        icon('fa-folder'),
        el('div', { cls: 'extcart-info' }, [el('b', { text: folder.name }), el('span', { cls: 'extcart-hint', text: ` ${folderItems(folder.id).length}` })]),
        el('button', { cls: 'extcart-act', type: 'button', title: '위로', 'aria-label': `${folder.name} 위로`, disabled: index === 0, onclick: () => move(index, -1) }, [icon('fa-chevron-up')]),
        el('button', { cls: 'extcart-act', type: 'button', title: '아래로', 'aria-label': `${folder.name} 아래로`, disabled: index === folders.length - 1, onclick: () => move(index, 1) }, [icon('fa-chevron-down')]),
        el('button', { cls: 'extcart-act', type: 'button', title: '색 · 이름 · 그 밖의 일', 'aria-label': `${folder.name} 폴더 메뉴`, onclick: () => showFolder(folder.id) }, [icon('fa-ellipsis')]),
    ]), folder));
    openSheet('폴더', [
        ...lines,
        el('div', { cls: 'extcart-sheet-actions' }, [
            wideButton('fa-folder-plus', '새 폴더 만들기', async () => {
                const created = await createFolder();
                if (created && state.open) showFolderPicker(created.id);
            }),
        ]),
    ]);
}

function wideButton(iconName, text, onclick, disabled = false) {
    return el('button', { cls: 'extcart-btn extcart-wide', type: 'button', disabled, onclick }, [icon(iconName), el('span', { text })]);
}

/** Puts one action in the cart for a whole folder. Extensions that already wait for something else are left alone. */
function pickFolder(id, action) {
    if (state.busy) return;
    const fits = folderItems(id).filter(item => can(item, action) && (action !== 'update' || hasUpdate(item)));
    let added = 0;
    let kept = 0;
    for (const item of fits) {
        const waiting = state.cart.get(item.name);
        if (waiting === action) continue;
        if (waiting) { kept++; continue; }
        state.cart.set(item.name, action);
        added++;
    }
    closeSheet();
    renderAll();
    toastr.info(`${ACTION_LABEL[action]} ${added}개를 담았어요.${kept > 0 ? ` 이미 다른 일을 담아 둔 ${kept}개는 그대로 뒀어요.` : ''}`, '확장 장바구니');
}

function showFolder(id) {
    if (state.busy) return;
    const settings = getSettings();
    const folder = settings.folders.find(entry => entry.id === id);
    if (!folder) return;
    const inside = folderItems(id);
    const updates = inside.filter(item => can(item, 'update') && hasUpdate(item)).length;
    const toEnable = inside.filter(item => can(item, 'enable')).length;
    const toDisable = inside.filter(item => can(item, 'disable')).length;
    const checkable = inside.filter(item => item.thirdParty);
    const { saveSettingsDebounced } = SillyTavern.getContext();

    openSheet(folder.name, [
        el('div', { cls: 'extcart-hint', text: `확장 ${inside.length}개` }),
        el('div', { cls: 'extcart-sheet-actions' }, [
            wideButton('fa-list-check', '확장 넣고 빼기', () => showFolderPicker(id)),
            paintFolder(wideButton('fa-palette', '색 고르기', () => showFolderColor(id)), folder),
            wideButton('fa-rotate', '이 폴더만 업데이트 확인', () => { closeSheet(); void checkNow(checkable); }, checkable.length === 0),
            wideButton('fa-arrow-up', `업데이트 있는 것 담기 (${updates})`, () => pickFolder(id, 'update'), updates === 0),
            wideButton('fa-power-off', `모두 켜기 담기 (${toEnable})`, () => pickFolder(id, 'enable'), toEnable === 0),
            wideButton('fa-power-off', `모두 끄기 담기 (${toDisable})`, () => pickFolder(id, 'disable'), toDisable === 0),
            wideButton('fa-pen', '이름 바꾸기', async () => {
                const name = await askFolderName('이름 바꾸기', folder.name);
                if (!name) return;
                folder.name = name;
                saveSettingsDebounced();
                renderChips();
                renderList();
                if (state.open) showFolder(id);
            }),
            wideButton('fa-arrow-down-up-across-line', '폴더 순서 바꾸기', () => showFolders(), settings.folders.length < 2),
            wideButton('fa-folder-minus', '폴더 없애기 (확장은 안 지워져요)', async () => {
                const { Popup, POPUP_RESULT } = SillyTavern.getContext();
                const result = await Popup.show.confirm('폴더를 없앨까요?', `「${esc(folder.name)}」 폴더만 없어져요. 안에 있던 확장 ${inside.length}개는 지워지지 않고 「폴더 없음」으로 가요.`);
                if (result !== POPUP_RESULT.AFFIRMATIVE) return;
                settings.folders = settings.folders.filter(entry => entry.id !== id);
                for (const name of Object.keys(settings.folderOf)) {
                    if (settings.folderOf[name] === id) delete settings.folderOf[name];
                }
                saveSettingsDebounced();
                closeSheet();
                renderChips();
                renderList();
            }),
        ]),
    ]);
}

/** Color wheel: the angle is the hue, the distance from the middle is how strong the color is. */
function showFolderColor(id) {
    const folder = getSettings().folders.find(entry => entry.id === id);
    if (!folder || state.busy) return;
    const hsv = hexToHsv(folderColor(folder) || '#4a86d8');

    const disc = el('div', { cls: 'extcart-wheel-disc' });
    const handle = el('div', { cls: 'extcart-wheel-handle' });
    const wheel = el('div', { cls: 'extcart-wheel', tabindex: '0', role: 'application', 'aria-label': '색상판. 왼쪽·오른쪽 화살표로 색, 위·아래 화살표로 진하기를 바꿔요' }, [disc, handle]);
    const light = el('input', { cls: 'extcart-light', type: 'range', min: '10', max: '100', step: '1', 'aria-label': '밝기' });
    const code = el('input', { cls: 'text_pole extcart-hex', type: 'text', maxlength: '7', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': '색 코드' });
    const sample = el('div', { cls: 'extcart-folder extcart-color-sample' }, [icon('fa-folder'), el('span', { cls: 'extcart-folder-name', text: folder.name })]);

    const draw = (typing = false) => {
        const color = folderColor(folder);
        const angle = hsv.h * Math.PI / 180;
        handle.style.left = `${50 + Math.sin(angle) * hsv.s * 50}%`;
        handle.style.top = `${50 - Math.cos(angle) * hsv.s * 50}%`;
        handle.style.backgroundColor = hsvToHex(hsv.h, hsv.s, hsv.v);
        disc.style.filter = `brightness(${hsv.v})`;
        light.value = String(Math.round(hsv.v * 100));
        if (!typing) code.value = color;
        paintFolder(sample, folder);
    };
    const save = () => {
        SillyTavern.getContext().saveSettingsDebounced();
        renderChips();
        renderList();
    };
    const use = () => {
        folder.color = hsvToHex(hsv.h, hsv.s, hsv.v);
        draw();
    };
    const setHex = (hex, typing = false) => {
        Object.assign(hsv, hexToHsv(hex));
        folder.color = hex.toLowerCase();
        draw(typing);
        save();
    };

    const point = (event) => {
        const box = wheel.getBoundingClientRect();
        const x = (event.clientX - box.left) / box.width * 2 - 1;
        const y = (event.clientY - box.top) / box.height * 2 - 1;
        hsv.h = (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360;
        hsv.s = Math.min(1, Math.hypot(x, y));
        use();
    };
    let dragging = false;
    wheel.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        dragging = true;
        try { wheel.setPointerCapture(event.pointerId); } catch { /* dragging still works inside the wheel */ }
        point(event);
    });
    wheel.addEventListener('pointermove', (event) => { if (dragging) point(event); });
    const stop = () => {
        if (!dragging) return;
        dragging = false;
        save();
    };
    wheel.addEventListener('pointerup', stop);
    wheel.addEventListener('pointercancel', stop);
    wheel.addEventListener('keydown', (event) => {
        const step = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 0.05], ArrowDown: [0, -0.05] }[event.key];
        if (!step) return;
        event.preventDefault();
        event.stopPropagation(); // SillyTavern uses the arrow keys for swipes
        hsv.h = (hsv.h + step[0] + 360) % 360;
        hsv.s = Math.min(1, Math.max(0, hsv.s + step[1]));
        use();
        save();
    });
    light.addEventListener('input', () => { hsv.v = Number(light.value) / 100; use(); });
    light.addEventListener('change', save);
    code.addEventListener('input', () => {
        const hex = `#${code.value.trim().replace(/^#/, '')}`;
        if (/^#[0-9a-f]{6}$/i.test(hex)) setHex(hex, true);
    });
    code.addEventListener('change', () => draw());

    draw();
    openSheet(`${folder.name} — 색`, [
        sample,
        wheel,
        el('label', { cls: 'extcart-setting extcart-light-row' }, [el('span', { text: '밝기' }), light]),
        el('label', { cls: 'extcart-setting' }, [el('span', { text: '색 코드' }), code]),
        el('div', { cls: 'extcart-sheet-actions' }, [
            // Picks a color from anywhere on the screen; only desktop browsers offer this
            typeof window.EyeDropper === 'function' ? wideButton('fa-eye-dropper', '화면에서 색 따오기', async () => {
                try {
                    const picked = await new window.EyeDropper().open();
                    if (/^#[0-9a-f]{6}$/i.test(picked.sRGBHex) && code.isConnected) setHex(picked.sRGBHex);
                } catch { /* cancelled */ }
            }) : null,
            wideButton('fa-eraser', '색 없애기', () => {
                delete folder.color;
                save();
                showFolder(id);
            }),
            el('button', { cls: 'extcart-btn extcart-wide extcart-primary', type: 'button', onclick: () => closeSheet() }, [icon('fa-check'), el('span', { text: '완료' })]),
        ]),
    ]);
}

/** Tick many extensions at once to put them in a folder. Every tap is saved right away. */
function showFolderPicker(id) {
    const folder = getSettings().folders.find(entry => entry.id === id);
    if (!folder || state.busy) return;
    const before = new Map(state.items.map(item => [item.name, getFolder(item.name)?.id || ''])); // to put a wrong tap back
    const choices = state.items
        .filter(item => item.thirdParty || state.showSystem || before.get(item.name) === id)
        .sort((a, b) => Number(before.get(b.name) === id) - Number(before.get(a.name) === id));

    const search = el('input', { cls: 'text_pole extcart-search', type: 'search', placeholder: '확장 이름·메모 검색', 'aria-label': '넣을 확장 검색' });
    const box = el('div', { cls: 'extcart-preview' });
    const doneLabel = el('span');
    const buildChoice = (item) => {
        const now = getFolder(item.name);
        const on = now?.id === id;
        const button = el('button', {
            cls: `extcart-check extcart-check-row${on ? ' extcart-on' : ''}`, type: 'button', role: 'checkbox', 'aria-checked': on ? 'true' : 'false',
            onclick: () => {
                const old = before.get(item.name);
                setFolder(item.name, on ? (old === id ? '' : old) : id);
                const fresh = buildChoice(item);
                button.replaceWith(fresh);
                fresh.focus({ preventScroll: true });
                count();
                renderChips();
                renderList();
            },
        }, [
            el('span', { cls: 'extcart-box', 'aria-hidden': 'true' }, on ? [el('i', { cls: 'fa-solid fa-check' })] : []),
            el('span', { cls: 'extcart-info' }, [
                el('b', { text: item.title }),
                now && !on ? el('span', { cls: 'extcart-hint extcart-block', text: `지금은 「${now.name}」에 있어요` }) : null,
            ]),
        ]);
        return button;
    };
    const count = () => { doneLabel.textContent = `완료 (${folderItems(id).length}개)`; };
    const draw = () => {
        const query = search.value.trim().toLowerCase();
        const shown = choices.filter(item => !query || item.title.toLowerCase().includes(query) || item.folder.toLowerCase().includes(query) || getNote(item.name).toLowerCase().includes(query));
        box.replaceChildren(...shown.map(buildChoice));
        if (shown.length === 0) box.append(el('div', { cls: 'extcart-hint', text: '찾는 확장이 없어요.' }));
    };
    search.addEventListener('input', draw);
    draw();
    count();
    openSheet(`${folder.name} — 넣을 확장 고르기`, [
        search,
        box,
        el('div', { cls: 'extcart-sheet-stick' }, [
            el('button', { cls: 'extcart-btn extcart-wide extcart-primary', type: 'button', onclick: () => closeSheet() }, [icon('fa-check'), doneLabel]),
        ]),
    ]);
}

/** Choose a folder for one extension. */
function showMoveTo(name) {
    const item = findItem(name);
    if (!item) return;
    const now = getFolder(name);
    const go = (id) => {
        setFolder(name, id);
        renderChips();
        renderList();
        showDetails(name);
    };
    openSheet(`${item.title} — 폴더`, [
        el('div', { cls: 'extcart-sheet-actions' }, [
            ...getSettings().folders.map(folder => wideButton('fa-folder', `${folder.name}${now?.id === folder.id ? ' — 지금 여기' : ''}`, () => go(folder.id), now?.id === folder.id)),
            wideButton('fa-folder-plus', '새 폴더 만들어서 넣기', async () => {
                const created = await createFolder();
                if (created && state.open) go(created.id);
            }),
            now ? wideButton('fa-folder-minus', '폴더에서 빼기', () => go('')) : null,
            wideButton('fa-arrow-left', '돌아가기', () => showDetails(name)),
        ]),
    ]);
}

// ---------------------------------------------------------------------------
// UI: install, export, recently deleted
// ---------------------------------------------------------------------------

function showInstall() {
    if (state.busy) return;
    const picked = new Map(); // address + branch -> false when the user unticked it
    const keyOf = (repo) => `${repo.url}#${repo.branch}`;

    const input = el('textarea', {
        cls: 'text_pole extcart-textarea', rows: '5', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
        'aria-label': '설치할 확장 주소',
        placeholder: 'https://github.com/이름/확장1\nhttps://github.com/이름/확장2',
    });
    input.value = state.installText;
    const preview = el('div', { cls: 'extcart-preview', 'aria-live': 'polite' });
    const addLabel = el('span', { text: '담기' });
    const addButton = el('button', { cls: 'extcart-btn extcart-wide extcart-primary', type: 'button' }, [icon('fa-cart-plus'), addLabel]);

    const chosen = () => readInstallText(input.value).ready.filter(repo => picked.get(keyOf(repo)) !== false);

    const draw = () => {
        const { ready, skipped } = readInstallText(input.value);
        preview.replaceChildren();
        for (const repo of ready) {
            const on = picked.get(keyOf(repo)) !== false;
            preview.append(el('button', {
                cls: `extcart-check extcart-check-row${on ? ' extcart-on' : ''}`, type: 'button', role: 'checkbox', 'aria-checked': on ? 'true' : 'false',
                onclick: () => { picked.set(keyOf(repo), !on); draw(); },
            }, [
                el('span', { cls: 'extcart-box', 'aria-hidden': 'true' }, on ? [el('i', { cls: 'fa-solid fa-check' })] : []),
                el('span', { cls: 'extcart-info' }, [
                    el('b', { text: repo.folder }),
                    el('span', { cls: 'extcart-hint extcart-block', text: `${repo.url}${repo.branch ? ` · 브랜치 ${repo.branch}` : ''}` }),
                ]),
            ]));
        }
        if (skipped.length > 0) {
            const box = el('div', { cls: 'extcart-result-list' }, [el('div', { cls: 'extcart-result-head', text: `담지 않는 주소 ${skipped.length}개` })]);
            for (const entry of skipped) {
                box.append(el('div', { cls: 'extcart-result-line' }, [el('div', { text: entry.label }), el('div', { cls: 'extcart-hint', text: entry.reason })]));
            }
            preview.append(box);
        }
        if (ready.length === 0 && skipped.length === 0 && input.value.trim()) {
            preview.append(el('div', { cls: 'extcart-hint', text: '글에서 저장소 주소를 찾지 못했어요.' }));
        }
        const count = chosen().length;
        addLabel.textContent = count > 0 ? `${count}개 담기` : '담기';
        addButton.disabled = count === 0;
    };

    let timer = null;
    input.addEventListener('input', () => {
        state.installText = input.value;
        clearTimeout(timer);
        timer = setTimeout(draw, 200);
    });
    addButton.addEventListener('click', () => {
        clearTimeout(timer);
        const repos = chosen();
        if (repos.length === 0) { draw(); return; }
        for (const repo of repos) addInstall({ ...repo, global: state.installGlobal && isAdmin() });
        state.installGlobal = false;
        state.installText = '';
        closeSheet();
        state.filter = 'cart';
        renderAll();
    });

    // Only an admin may install for everyone (the server enforces this too)
    const globalBox = el('input', { type: 'checkbox', id: 'extcart_install_global' });
    globalBox.checked = state.installGlobal;
    globalBox.addEventListener('change', () => { state.installGlobal = globalBox.checked; });

    openSheet('확장 설치', [
        el('div', { cls: 'extcart-hint', text: '주소를 한꺼번에 붙여넣으세요. 줄바꿈·띄어쓰기·쉼표 아무거로나 나눠도 되고, 다른 글이 섞여 있어도 주소만 찾아요.' }),
        input,
        preview,
        isAdmin() ? el('label', { cls: 'extcart-setting', for: 'extcart_install_global' }, [globalBox, el('span', {}, [
            '모든 계정에 설치 (글로벌)',
            el('span', { cls: 'extcart-hint extcart-block', text: '끄면 내 계정에만 설치해요. 혼자 쓰면 꺼 두면 돼요.' }),
        ])]) : null,
        addButton,
        el('div', { cls: 'extcart-sheet-actions' }, [
            el('button', { cls: 'extcart-btn extcart-wide', type: 'button', onclick: () => showExport() }, [icon('fa-file-export'), el('span', { text: '설치된 확장 목록 내보내기' })]),
            el('button', { cls: 'extcart-btn extcart-wide', type: 'button', onclick: () => showDeleted() }, [icon('fa-trash-arrow-up'), el('span', { text: `최근 삭제한 확장 ${getSettings().deleted.length}` })]),
        ]),
    ]);
    draw();
}

function backToInstall() {
    return el('button', { cls: 'extcart-btn extcart-wide', type: 'button', onclick: () => showInstall() }, [icon('fa-arrow-left'), el('span', { text: '돌아가기' })]);
}

async function copyText(text, field) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch { /* not allowed on plain http addresses: use the old way below */ }
    try {
        field.focus();
        field.select();
        return document.execCommand('copy');
    } catch {
        return false;
    }
}

const EXPORT_TITLE = '확장 목록 내보내기';

function showExport(withDisabled = true) {
    const targets = state.items.filter(item => item.thirdParty && (withDisabled || !item.disabled));
    const lines = [];
    const noAddress = []; // no usable address: has to be copied by hand
    const unchecked = [];
    for (const item of targets) {
        const source = knownSource(item.name);
        const repo = parseRepoUrl(source.url);
        const info = state.versions[item.name];
        if (repo) lines.push(`${item.title.replace(/https?:\/\//gi, '').replace(/\s+/g, ' ')}\n${repo.url}${source.branch ? `#branch=${encodeURIComponent(source.branch).replace(/%2F/gi, '/')}` : ''}`);
        else if (!info || info.error) unchecked.push(item);
        else noAddress.push(item);
    }

    const field = el('textarea', { cls: 'text_pole extcart-textarea', rows: '9', readonly: true, spellcheck: 'false', 'aria-label': '확장 주소 목록' });
    field.value = lines.join('\n\n');
    const copyLabel = el('span', { text: `${lines.length}개 복사` });
    const body = [
        el('div', { cls: 'extcart-hint', text: '복사해서 다른 실리태번의 「확장 설치」 칸에 그대로 붙여넣으면 돼요. 그쪽에 이미 있는 확장은 알아서 빠져요. 확장 설정은 옮겨지지 않아요.' }),
        el('button', {
            cls: `extcart-check${withDisabled ? ' extcart-on' : ''}`, type: 'button', role: 'checkbox', 'aria-checked': withDisabled ? 'true' : 'false',
            onclick: () => showExport(!withDisabled),
        }, [el('span', { cls: 'extcart-box', 'aria-hidden': 'true' }, withDisabled ? [el('i', { cls: 'fa-solid fa-check' })] : []), el('span', { text: '꺼진 확장도 넣기' })]),
        field,
        el('button', {
            cls: 'extcart-btn extcart-wide extcart-primary', type: 'button', disabled: lines.length === 0,
            onclick: async () => {
                copyLabel.textContent = await copyText(field.value, field) ? '복사했어요' : '복사가 막혔어요. 위 글을 길게 눌러 직접 복사해 주세요';
            },
        }, [icon('fa-copy'), copyLabel]),
    ];
    if (unchecked.length > 0) {
        const label = el('span', { text: `주소를 아직 모르는 확장 ${unchecked.length}개 확인하기` });
        const button = el('button', {
            cls: 'extcart-btn extcart-wide', type: 'button',
            onclick: async () => {
                button.disabled = true;
                label.textContent = '주소 확인 중… 조금 걸릴 수 있어요';
                while (state.checking) await new Promise(resolve => setTimeout(resolve, 300));
                await checkVersions(true, unchecked.filter(item => !knownSource(item.name).url));
                if (state.open && state.sheet === EXPORT_TITLE && button.isConnected) showExport(withDisabled);
            },
        }, [icon('fa-rotate'), label]);
        body.push(button, el('div', { cls: 'extcart-hint', text: unchecked.map(item => item.title).join(', ') }));
    }
    if (noAddress.length > 0) {
        body.push(el('div', { cls: 'extcart-result-list' }, [
            el('div', { cls: 'extcart-result-head', text: `주소가 없어서 빠진 것 ${noAddress.length}개` }),
            el('div', { text: noAddress.map(item => item.title).join(', ') }),
            el('div', { cls: 'extcart-hint', text: 'git으로 받지 않은 확장이에요. 옮기려면 폴더를 직접 복사해야 해요.' }),
        ]));
    }
    body.push(backToInstall());
    openSheet(EXPORT_TITLE, body);
}

function showDeleted() {
    const settings = getSettings();
    const body = [el('div', { cls: 'extcart-hint', text: `장바구니에서 지운 확장의 주소를 최근 ${DELETED_MAX}개까지 기억해요. 폴더 안에 저장돼 있던 파일은 돌아오지 않아요.` })];
    if (settings.deleted.length === 0) body.push(el('div', { cls: 'extcart-empty', text: '아직 지운 확장이 없어요.' }));
    for (const entry of settings.deleted) {
        const reason = installBlock(entry);
        body.push(el('div', { cls: 'extcart-preset' }, [
            el('div', { cls: 'extcart-info' }, [
                el('b', { text: entry.title }),
                el('div', { cls: 'extcart-hint', text: `${timeAgo(entry.at)} · ${entry.url}` }),
                reason ? el('div', { cls: 'extcart-hint', text: reason }) : null,
            ]),
            el('button', {
                cls: 'extcart-btn extcart-small', type: 'button', disabled: Boolean(reason), 'aria-label': `${entry.title} 다시 담기`,
                onclick: () => {
                    if (state.busy || installBlock(entry)) return;
                    addInstall({ ...entry, global: entry.global && isAdmin() });
                    renderAll();
                    showDeleted();
                },
            }, [el('span', { text: '담기' })]),
            el('button', {
                cls: 'extcart-act', type: 'button', title: '기록 지우기', 'aria-label': `${entry.title} 기록 지우기`,
                onclick: () => {
                    forgetDeleted(entry.url);
                    SillyTavern.getContext().saveSettingsDebounced();
                    showDeleted();
                },
            }, [icon('fa-xmark')]),
        ]));
    }
    body.push(backToInstall());
    openSheet('최근 삭제한 확장', body);
}

function showResult(results) {
    const settings = getSettings();
    const okCount = (action) => results.filter(r => r.action === action && r.status !== 'fail').length;
    const failed = results.filter(r => r.status === 'fail');
    const changed = results.some(r => r.status === 'ok');

    const summary = Object.keys(ACTION_LABEL)
        .filter(action => results.some(r => r.action === action))
        .map(action => `${ACTION_LABEL[action]} ${okCount(action)}`)
        .join(' · ');

    const body = [el('div', { cls: 'extcart-result-sum', text: `${summary || '한 일이 없어요'}${failed.length > 0 ? ` · 실패 ${failed.length}` : ''}` })];

    if (failed.length > 0) {
        const box = el('div', { cls: 'extcart-result-list extcart-result-fail' }, [el('div', { cls: 'extcart-result-head', text: '실패한 것' })]);
        for (const r of failed) {
            box.append(el('div', { cls: 'extcart-result-line' }, [
                el('b', { text: `${r.item.title} (${ACTION_LABEL[r.action]})` }),
                r.item.install ? el('div', { cls: 'extcart-hint', text: r.item.install.url }) : null,
                el('div', { text: r.detail || '이유를 알 수 없어요' }),
            ]));
        }
        if (failed.some(r => r.action === 'update') && !failed.every(r => /강제 업데이트/.test(r.detail || ''))) {
            box.append(el('div', { cls: 'extcart-hint', text: state.plugin ? '업데이트가 계속 실패하는 확장은 ⋯ 단추의 「강제 업데이트」를 써 볼 수 있어요.' : '업데이트가 계속 실패하는 확장은 ⋯ 단추의 「다시 설치」를 써 볼 수 있어요.' }));
        }
        body.push(box);
    }

    const fine = results.filter(r => r.status !== 'fail');
    if (fine.length > 0) {
        const box = el('div', { cls: 'extcart-result-list' }, [el('div', { cls: 'extcart-result-head', text: '된 것' })]);
        for (const r of fine) {
            box.append(el('div', { cls: 'extcart-result-line', text: `${r.title || r.item.title} — ${ACTION_LABEL[r.action]}${r.detail ? ` (${r.detail})` : ''}` }));
        }
        body.push(box);
    }

    const missing = missingDependencies(results);
    if (missing.length > 0) {
        body.push(el('div', { cls: 'extcart-result-list extcart-result-fail' }, [
            el('div', { cls: 'extcart-result-head', text: '필요한 확장이 없거나 꺼져 있어요' }),
            ...missing.map(text => el('div', { text })),
            el('div', { cls: 'extcart-hint', text: '이대로면 그 확장이 제대로 안 켜질 수 있어요.' }),
        ]));
    }

    const actions = el('div', { cls: 'extcart-sheet-actions' });
    let timer = null;
    const failedInstalls = failed.filter(r => r.action === 'install').map(r => r.item.install);
    const closeButton = el('button', {
        cls: 'extcart-btn extcart-wide', type: 'button',
        onclick: () => {
            if (timer) clearInterval(timer);
            const wrap = root.querySelector('.extcart-sheet-wrap');
            wrap.dataset.closable = '1';
            closeSheet();
        },
    }, [el('span', { text: changed ? '나중에 새로고침' : '닫기' })]);

    if (changed) {
        const label = el('span', { text: '새로고침' });
        actions.append(el('button', { cls: 'extcart-btn extcart-wide extcart-primary', type: 'button', onclick: () => location.reload() }, [icon('fa-rotate-right'), label]));
        if (settings.autoReload && failed.length === 0 && missing.length === 0) {
            let left = 3;
            label.textContent = `새로고침 (${left}초 뒤 자동)`;
            timer = setInterval(() => {
                left--;
                if (left <= 0) {
                    clearInterval(timer);
                    location.reload();
                } else {
                    label.textContent = `새로고침 (${left}초 뒤 자동)`;
                }
            }, 1000);
        }
    } else {
        body.push(el('div', { cls: 'extcart-hint', text: '바뀐 것이 없어서 새로고침은 필요 없어요.' }));
    }
    if (failedInstalls.length > 0) {
        actions.append(el('button', {
            cls: 'extcart-btn extcart-wide', type: 'button',
            onclick: () => {
                for (const entry of failedInstalls) addInstall(entry);
                closeButton.click();
                state.filter = 'cart';
                renderAll();
            },
        }, [icon('fa-cart-plus'), el('span', { text: `실패한 설치 ${failedInstalls.length}개 다시 담기` })]));
    }
    actions.append(closeButton);
    body.push(actions);

    openSheet('적용 결과', body, { closable: false });
}

// ---------------------------------------------------------------------------
// Entry points: settings drawer, wand menu, slash command
// ---------------------------------------------------------------------------

/** Settings live inside the cart (gear button), not in the Extensions panel. */
function showSettings() {
    if (state.busy) return;
    const settings = getSettings();
    const { saveSettingsDebounced } = SillyTavern.getContext();

    const autoReload = el('input', { type: 'checkbox', id: 'extcart_auto_reload' });
    autoReload.checked = Boolean(settings.autoReload);
    autoReload.addEventListener('change', () => { settings.autoReload = autoReload.checked; saveSettingsDebounced(); });

    const autoCheck = el('input', { type: 'checkbox', id: 'extcart_auto_check' });
    autoCheck.checked = Boolean(settings.autoCheck);
    autoCheck.addEventListener('change', () => { settings.autoCheck = autoCheck.checked; saveSettingsDebounced(); });

    const ttl = el('input', { type: 'number', id: 'extcart_ttl', cls: 'text_pole extcart-number', min: '0', max: '720', step: '1', inputmode: 'numeric' });
    ttl.value = String(settings.ttlHours);
    ttl.addEventListener('change', () => {
        const value = Math.min(720, Math.max(0, Number(ttl.value) || 0));
        settings.ttlHours = value;
        ttl.value = String(value);
        saveSettingsDebounced();
    });

    openSheet('설정', [
        el('label', { cls: 'extcart-setting', for: 'extcart_auto_reload' }, [autoReload, el('span', { text: '적용 후 자동 새로고침 (실패가 없을 때 3초 뒤)' })]),
        el('label', { cls: 'extcart-setting', for: 'extcart_auto_check' }, [autoCheck, el('span', { text: '열 때 오래된 업데이트 확인을 자동으로 다시 하기' })]),
        el('label', { cls: 'extcart-setting', for: 'extcart_ttl' }, [el('span', { text: '업데이트 확인 결과 기억 시간 (시간)' }), ttl]),
        el('div', { cls: 'extcart-hint', text: '0으로 두면 열 때마다 전부 다시 확인해요. 바꾼 값은 바로 저장돼요.' }),
        el('div', { cls: 'extcart-hint', text: state.plugin ? `서버 플러그인: 연결됨 (v${state.plugin.version || '?'}${state.plugin.gitAvailable === false ? ', 서버에 git 없음' : ''})` : '서버 플러그인: 없음 (선택 사항 — 없어도 기본 기능은 다 돼요)' }),
        el('div', { cls: 'extcart-hint', text: '여는 곳: 입력창 왼쪽 햄버거(≡) 메뉴 맨 아래, 또는 슬래시 명령 /extcart' }),
    ]);
}

/** Adds the opener to the hamburger (options) menu at the left of the input bar. */
function addOptionsItem() {
    const menu = document.querySelector('#options .options-content');
    if (!menu || document.getElementById('extcart_option')) return;
    const entry = el('a', { id: 'extcart_option', cls: 'interactable', tabindex: '0', role: 'button' }, [
        el('i', { cls: 'fa-lg fa-solid fa-cart-shopping' }),
        el('span', { text: '확장 장바구니' }),
    ]);
    entry.addEventListener('click', () => {
        // Close the menu the same way a tap on the hamburger button does, so ST's own open/closed state stays right
        const options = document.getElementById('options');
        const button = document.getElementById('options_button');
        if (options && button && getComputedStyle(options).display !== 'none') button.click();
        openCart();
    });
    menu.append(el('hr'), entry);
}

function addSlashCommand() {
    try {
        const { SlashCommandParser, SlashCommand } = SillyTavern.getContext();
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'extcart',
            callback: () => {
                openCart();
                return '';
            },
            helpString: '<div>확장 장바구니를 열어요. 확장을 골라 한 번에 설치·업데이트·켜기·끄기·삭제할 수 있어요.</div>',
        }));
    } catch (error) {
        console.warn(LOG, 'Could not register /extcart', error);
    }
}

(function init() {
    const { eventSource, event_types } = SillyTavern.getContext();
    getSettings();
    loadView();
    addSlashCommand();
    // APP_READY also fires for listeners attached after the app is already ready
    eventSource.on(event_types.APP_READY, () => {
        try {
            addOptionsItem();
        } catch (error) {
            console.error(LOG, 'UI setup failed', error);
        }
    });
    console.log(LOG, 'Loaded as', SELF);
})();
