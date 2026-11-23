"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.setAuthLogger = setAuthLogger;
exports.setPreferredHost = setPreferredHost;
exports.jwtExpiry = jwtExpiry;
exports.jwtNickname = jwtNickname;
exports.invalidateAuth = invalidateAuth;
exports.resetAutoReadBlock = resetAutoReadBlock;
exports.useTokenStore = useTokenStore;
exports.avatarUsable = avatarUsable;
exports.getAuth = getAuth;
exports.authHeaders = authHeaders;
const child_process_1 = require("child_process");
const util_1 = require("util");
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const sqlite_reader_1 = require("./sqlite-reader");
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
/**
 * CodeBuddy 登录态读取（accessToken 模式）
 * ============================================================
 * 目标：从本机 CodeBuddy 登录态里拿到 `accessToken`（JWT），以 `Authorization: Bearer`
 * 调用 workbuddy.cn 接口，彻底摆脱 Cookie。
 *
 * 本地登录态是 VS Code 的 SecretStorage（state.vscdb 里的密文），由 Electron safeStorage
 * 加密，各平台机制不同：
 *  - macOS：密钥在 Keychain（`<Product> Safe Storage` / `<Product> Key`），
 *           派生 PBKDF2(password, "saltysalt", 1003)，密文 `v10` + AES-128-CBC；
 *  - Windows：密钥在 `<userData>/Local State` 的 `os_crypt.encrypted_key`（DPAPI 保护），
 *           密文 `v10` + AES-256-GCM（12B nonce + 16B tag）。
 * 解密本地登录态必须访问系统凭据存储（macOS 钥匙串 / Windows DPAPI），这是系统安全模型，
 * 无法绕过；因此这里把访问压到最低频率：
 *  1. 先看「持久化缓存」（宿主注入的 TokenStore，通常是扩展自己的 SecretStorage，
 *     读写不触发任何授权）：token 未过期且剩余有效期充足 → 直接用；
 *  2. 缓存不可用或临近过期 → 读取登录态解密一次，成功后写回持久化缓存（约 60 天一次）；
 *  3. 读取失败 → 本次会话不再重试，避免反复干扰，交由「手动输入的 accessToken」兜底。
 *
 * 注意：绝不主动调用 refreshToken —— 那会与 CodeBuddy 自身的刷新互相轮换，
 * 反而把 IDE 的登录态挤掉。token 由 CodeBuddy 负责刷新，我们只在需要时重读。
 */
/** CodeBuddy 会话在 SecretStorage 中的键名 */
const SECRET_KEY = "Tencent-Cloud.coding-copilot.new.accessToken";
/** Electron safeStorage 密文前缀 */
const ENC_PREFIX = "v10";
/** 内存缓存时长，避免同一轮刷新内重复读取 */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** 持久化缓存的 token 剩余有效期低于该值时，才重新去读系统凭据（CodeBuddy 可能已刷新） */
const REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
/** 头像签名 URL 剩余有效期低于该值时，顺手重读一次登录态换新 URL（约 7 天窗口） */
const PROFILE_MARGIN_MS = 2 * 24 * 60 * 60 * 1000;
/** 头像刷新失败后的冷却时间，避免反复访问系统凭据 */
const PROFILE_RETRY_MS = 12 * 60 * 60 * 1000;
const PRODUCT_NAMES = [
    "Code",
    "Code - Insiders",
    "CodeBuddy",
    "CodeBuddy CN",
    "Trae",
    "Trae CN",
    "Cursor",
    "Kiro",
    "Qoder",
];
let logSink;
/**
 * 注入鉴权诊断日志出口。
 * 读取登录态涉及「多 IDE 并存 / DPAPI / WAL」等系统细节，出问题时必须能在输出面板看到具体卡在哪一步。
 */
function setAuthLogger(sink) {
    logSink = sink;
}
/** 写一条诊断日志；日志本身失败不影响鉴权主流程 */
function logAuth(message) {
    try {
        logSink?.(message);
    }
    catch {
        /* 忽略日志异常 */
    }
}
/** 把毫秒时间戳格式化为便于阅读的 ISO 字符串（无值时返回 "-"） */
function fmtTime(ms) {
    return ms == null ? "-" : new Date(ms).toISOString();
}
/**
 * 当前 IDE 对应的产品目录名（例如 "Trae CN"）。
 * 由扩展在 activate 时用 `vscode.env.appName` 映射后注入，用于优先读取**当前 IDE** 的登录态，
 * 避免机器上同时装着 VS Code / CodeBuddy / Trae 时读到别处残留的旧 token。
 */
let preferredHostLabel;
/** 注入当前 IDE 的产品目录名（见 hostCandidates 的 label） */
function setPreferredHost(label) {
    preferredHostLabel = label;
}
/** 取文件最后修改时间；不存在时返回 0 */
function fileMtime(filePath) {
    try {
        return fs.statSync(filePath).mtimeMs;
    }
    catch {
        return 0;
    }
}
/**
 * 候选宿主排序：当前 IDE 永远排第一，其余按 `state.vscdb` / `-wal` 的最近写入时间倒序。
 *
 * 为什么呢：Windows 用户经常同时装着 VS Code 和 CodeBuddy / Trae，每个产品目录下都可能有
 * 一份 CodeBuddy 残留登录态。旧实现固定按 PRODUCT_NAMES 顺序取「第一个能读出 token 的宿主」，
 * 一旦 Code 目录里留着过期 token，就永远轮不到真正在用的 IDE。
 */
function orderHosts(hosts) {
    if (hosts.length <= 1)
        return hosts;
    const preferred = preferredHostLabel?.toLowerCase();
    const rest = [...hosts];
    rest.sort((a, b) => {
        if (preferred) {
            const pa = a.label.toLowerCase() === preferred ? 1 : 0;
            const pb = b.label.toLowerCase() === preferred ? 1 : 0;
            if (pa !== pb)
                return pb - pa;
        }
        const ta = Math.max(fileMtime(a.dbPath), fileMtime(`${a.dbPath}-wal`));
        const tb = Math.max(fileMtime(b.dbPath), fileMtime(`${b.dbPath}-wal`));
        return tb - ta;
    });
    return rest;
}
function hostCandidates() {
    if (process.platform === "darwin") {
        const base = path.join(os.homedir(), "Library/Application Support");
        return orderHosts(PRODUCT_NAMES.map((app) => ({
            label: app,
            dbPath: path.join(base, app, "User/globalStorage/state.vscdb"),
            keychainService: `${app} Safe Storage`,
            keychainAccount: `${app} Key`,
        })));
    }
    if (process.platform === "win32") {
        // Windows 上登录态与密钥都在 %APPDATA%\<Product> 下
        const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
        return orderHosts(PRODUCT_NAMES.map((app) => ({
            label: app,
            dbPath: path.join(appData, app, "User", "globalStorage", "state.vscdb"),
            localStatePath: path.join(appData, app, "Local State"),
        })));
    }
    // Linux 的 safeStorage 走 keyring（libsecret / kwallet），尚未适配，先走手动 accessToken
    return [];
}
/** 用 Node 内置 node:sqlite 读取所有命中行（Node 22.5+；部分宿主未启用则抛错） */
function readValuesViaNodeSqlite(dbPath, sql) {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require("node:sqlite");
        const db = new mod.DatabaseSync(dbPath, { readOnly: true });
        try {
            const rows = db.prepare(sql).all() ?? [];
            return rows
                .map((row) => (row?.value != null ? String(row.value) : ""))
                .filter((value) => value.length > 0);
        }
        finally {
            db.close?.();
        }
    }
    catch {
        return [];
    }
}
/** 用系统 sqlite3 命令读取所有命中行（macOS / 多数 Linux 自带；Windows 通常没有） */
async function readValuesViaCli(dbPath, sql) {
    try {
        const { stdout } = await execFileAsync("sqlite3", [dbPath, sql], {
            maxBuffer: 64 * 1024 * 1024,
            timeout: 30000,
        });
        return String(stdout)
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
    }
    catch {
        return [];
    }
}
/**
 * 只按「尾部键名」模糊匹配，不再拼 `"}` 之类与 key 字段顺序强相关的后缀：
 * 不同 VS Code 衍生产品写 SecretStorage 的 JSON 字段顺序并不完全一致，
 * 旧 SQL 在部分宿主上会一条都匹配不到（随后退回内置解析器，Windows 上尤其明显）。
 */
const SECRET_SQL = `select value from ItemTable where key like '%new.accessToken%' order by rowid`;
/**
 * 依次尝试三种方式读取 state.vscdb 中所有匹配的密文原文：
 * 官方 node:sqlite → 系统 sqlite3 命令 → 内置最小解析器（Windows 上通常走这条）。
 */
async function readSecretRaws(dbPath) {
    if (!fs.existsSync(dbPath))
        return [];
    const viaNode = readValuesViaNodeSqlite(dbPath, SECRET_SQL);
    if (viaNode.length > 0)
        return viaNode;
    const viaCli = await readValuesViaCli(dbPath, SECRET_SQL);
    if (viaCli.length > 0)
        return viaCli;
    return (0, sqlite_reader_1.readValuesByKeyMatch)(dbPath, (key) => key.includes(SECRET_KEY));
}
/**
 * 读取加密后的 secret（Buffer），按「最近写入」倒序返回：
 * 同一台机器上可能残留多条同名 secret（换过扩展 ID / 历史写入），
 * 先试最新的那条，避免一上来就拿到过期 token。
 */
async function readEncryptedSecrets(dbPath) {
    const raws = await readSecretRaws(dbPath);
    const out = [];
    for (const raw of raws.reverse()) {
        try {
            const parsed = JSON.parse(raw.trim());
            if (parsed && Array.isArray(parsed.data))
                out.push(Buffer.from(parsed.data));
        }
        catch {
            /* 非常规数据，忽略 */
        }
    }
    return out;
}
/**
 * macOS：从钥匙串取 safeStorage 密钥并派生 AES key。
 * 需要区分「条目根本不存在」（errSecItemNotFound，正常情况，继续试下一个宿主）
 * 与「用户拒绝了授权」（不可继续，否则会连环弹框）。
 */
async function readMacKey(service, account) {
    try {
        const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", service, "-a", account, "-w"], 
        // 首次会弹出系统授权框（可能要求输入开机密码），给足等待时间但不无限挂起
        { timeout: 180000 });
        const password = String(stdout).trim();
        if (!password)
            return {};
        // 实测：safeStorage 的 AES key = PBKDF2(钥匙串密码, "saltysalt", 1003, SHA1, 16)
        return { key: crypto.pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1") };
    }
    catch (e) {
        // `security` 在条目不存在时以 44 退出（errSecItemNotFound），此时并未弹过授权框
        return { notFound: e?.code === 44 || e?.code === "44" };
    }
}
/** PowerShell 可执行文件路径（优先系统目录，避免 PATH 缺失） */
function powershellPath() {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    const full = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return fs.existsSync(full) ? full : "powershell.exe";
}
/**
 * Windows：读取 `<userData>/Local State` 里的 `os_crypt.encrypted_key`，
 * 用 DPAPI（CurrentUser）解出 32 字节 AES 密钥。
 * 通过 PowerShell 调 `ProtectedData.Unprotect` 完成，无需原生模块。
 *
 * 注意：`ProtectedData` 位于 System.Security 程序集，Windows PowerShell 5.1 默认**未加载**，
 * 必须先 `Add-Type -AssemblyName System.Security`，否则会报「找不到类型」。
 */
async function readWindowsKey(localStatePath) {
    if (!localStatePath || !fs.existsSync(localStatePath)) {
        return { error: `Local State not found: ${localStatePath || "-"}` };
    }
    let protectedKey;
    try {
        const state = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
        const b64 = state?.os_crypt?.encrypted_key;
        if (typeof b64 !== "string" || !b64)
            return { error: "os_crypt.encrypted_key missing" };
        const raw = Buffer.from(b64, "base64");
        const prefix = Buffer.from("DPAPI", "ascii");
        protectedKey = raw.subarray(0, 5).equals(prefix) ? raw.subarray(5) : raw;
    }
    catch (e) {
        return { error: `Local State parse failed: ${String(e?.message ?? e).slice(0, 100)}` };
    }
    // 用 -EncodedCommand（UTF-16LE + base64）传脚本，彻底规避引号转义问题
    const script = [
        "$ErrorActionPreference='Stop'",
        "Add-Type -AssemblyName System.Security",
        `$b=[Convert]::FromBase64String('${protectedKey.toString("base64")}')`,
        "$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([Convert]::ToBase64String($k))",
    ].join(";");
    try {
        const encoded = Buffer.from(script, "utf16le").toString("base64");
        // -ExecutionPolicy Bypass：部分企业机把 PowerShell 策略设为 AllSigned/Restricted，
        // 会直接拒绝执行 -EncodedCommand 传进来的脚本，表现为「拿到了 Local State 却解不开密钥」。
        const { stdout } = await execFileAsync(powershellPath(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { timeout: 60000 });
        const key = Buffer.from(String(stdout).trim(), "base64");
        if (!key.length)
            return { error: "DPAPI returned empty key" };
        return { key };
    }
    catch (e) {
        const detail = String(e?.stderr ?? e?.message ?? e)
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-1)[0];
        return { error: `DPAPI failed: ${(detail ?? "").slice(0, 120)}` };
    }
}
/** macOS：v10 = AES-128-CBC，IV 取密文前 16 字节 */
function decryptV10Cbc(enc, key) {
    if (enc.length <= 3 + 16)
        return undefined;
    try {
        const decipher = crypto.createDecipheriv("aes-128-cbc", key, enc.subarray(3, 19));
        return Buffer.concat([decipher.update(enc.subarray(19)), decipher.final()]).toString("utf8");
    }
    catch {
        return undefined;
    }
}
/** Windows：v10 = AES-256-GCM（12 字节 nonce 在前，16 字节 tag 在尾部） */
function decryptV10Gcm(enc, key) {
    if (enc.length <= 3 + 12 + 16)
        return undefined;
    try {
        const nonce = enc.subarray(3, 15);
        const tag = enc.subarray(enc.length - 16);
        const data = enc.subarray(15, enc.length - 16);
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    }
    catch {
        return undefined;
    }
}
function decryptSecret(enc, key) {
    if (enc.subarray(0, 3).toString() !== ENC_PREFIX)
        return undefined;
    return process.platform === "win32" ? decryptV10Gcm(enc, key) : decryptV10Cbc(enc, key);
}
/**
 * 从解密后的会话明文里取 auth.accessToken。
 * 明文头部可能因分片存储被截断（JSON 不完整），故用正则而非 JSON.parse。
 */
function extractAccessToken(plain) {
    // 兼容 camelCase / snake_case 两种会话字段命名；登录态明文可能被分片截断，不能用 JSON.parse
    const m = plain.match(/"(?:accessToken|access_token)":"([^"]+)"/);
    return m?.[1];
}
/**
 * 从 COS 签名 URL 里取签名截止时间（`q-sign-time=<start>;<end>`，秒级）。
 * 到期后该 URL 不可再用，需要重读登录态换一个新签名。
 */
function avatarExpiry(url) {
    if (!url)
        return undefined;
    const raw = url.split("?")[1];
    if (!raw)
        return undefined;
    // 实际 URL 里分号是编码过的（`q-sign-time=1792736988%3B1793341788`），先解码
    let query = raw;
    try {
        query = decodeURIComponent(raw);
    }
    catch {
        /* 保留原串继续用正则匹配 */
    }
    const m = query.match(/(?:^|&)q-sign-time=(\d+)[;%3B]*(\d+)/i);
    if (!m)
        return undefined;
    const end = Number(m[2]);
    return Number.isFinite(end) && end > 0 ? end * 1000 : undefined;
}
/**
 * 从会话明文里取账号信息（昵称 / 头像）。
 * 登录态里本来就有 `nickname`、`avatarUrl`、`uid`、`uin` 等字段，
 * 因此展示账号信息不需要额外请求任何接口。
 */
function extractProfile(plain) {
    const nickname = plain.match(/"nickname":"([^"]*)"/)?.[1];
    const avatarUrl = plain.match(/"avatarUrl":"([^"]*)"/)?.[1];
    if (!nickname && !avatarUrl)
        return undefined;
    return { nickname, avatarUrl, avatarExpiresAt: avatarExpiry(avatarUrl) };
}
/** 解析 JWT payload；非 JWT 或解析失败返回 undefined */
function jwtPayload(token) {
    const segment = token.split(".")[1];
    if (!segment)
        return undefined;
    try {
        return JSON.parse(Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    }
    catch {
        return undefined;
    }
}
/** 解析 JWT 的 exp（毫秒时间戳）；非 JWT 或解析失败返回 undefined */
function jwtExpiry(token) {
    const exp = jwtPayload(token)?.exp;
    return typeof exp === "number" ? exp * 1000 : undefined;
}
/**
 * 从 JWT 里取昵称（用于「只拿到手动 token」的场景，此时读不到会话明文）。
 * id_token / accessToken 的 payload 里都带 nickname。
 */
function jwtNickname(token) {
    const nickname = jwtPayload(token)?.nickname;
    return typeof nickname === "string" && nickname ? nickname : undefined;
}
/** token 是否可用：拿不到 exp（非 JWT）时交给服务端 401 兜底判定 */
function tokenUsable(expiresAt, now) {
    return expiresAt == null || expiresAt > now;
}
/**
 * 自动读取 CodeBuddy 登录态里的 accessToken（顺带取账号信息）。
 *
 * 关键策略：
 *  - 先读当前 IDE（preferredHost 排第一），再按最近写入时间读其它产品目录；
 *  - 同一宿主里有多条同名 secret 时，从最近写入的一条开始尝试；
 *  - **遇到过期 token 不立刻返回**，继续找下一个宿主，直到拿到未过期 token；
 *  - 全部过期时返回 exp 最大的那条，仅用于给出「auto token expired (宿主)」的明确提示。
 *
 * 旧实现「第一个读出 token 的宿主即返回」在 Windows 上很容易命中 VS Code 目录里
 * 早已失效的残留 token，而真正在用的 CodeBuddy / Trae 里的新 token 永远读不到，
 * 表现就是 CodeBuddy 本身登录正常、这里点「重新读取」却怎么都修不好。
 */
async function readAutoToken() {
    const hosts = hostCandidates();
    if (hosts.length === 0) {
        logAuth(`auto-read unsupported on platform=${process.platform}`);
        return { note: "auto-read unsupported on this platform" };
    }
    logAuth(`auto-read start: platform=${process.platform} preferred=${preferredHostLabel ?? "-"} ` +
        `hosts=${hosts.map((h) => h.label).join(",")}`);
    const now = Date.now();
    let sawSecret = false;
    /** 记录最后一个失败原因，便于用户/排查时看到具体卡在哪一步 */
    let lastError;
    /** 全部宿主都过期时的兜底：取 exp 最大的一条 */
    let expiredBest;
    for (const host of hosts) {
        try {
            const encs = await readEncryptedSecrets(host.dbPath);
            if (encs.length === 0) {
                logAuth(`host ${host.label}: no secret (${host.dbPath})`);
                continue;
            }
            sawSecret = true;
            logAuth(`host ${host.label}: found ${encs.length} secret(s)`);
            let key;
            if (process.platform === "win32") {
                // DPAPI 不会弹窗，失败时可以安全地继续尝试其它宿主
                const r = await readWindowsKey(host.localStatePath ?? "");
                if (r.error) {
                    lastError = r.error;
                    logAuth(`host ${host.label}: ${r.error}`);
                    continue;
                }
                key = r.key;
            }
            else {
                const r = await readMacKey(host.keychainService ?? "", host.keychainAccount ?? "");
                // 条目不存在（该宿主没登录过 / 未启用 safeStorage）：静默换下一个宿主，
                // 这一步不会弹授权框，因此不会造成连环弹窗
                if (r.notFound) {
                    lastError = "keychain item not found";
                    logAuth(`host ${host.label}: keychain item not found`);
                    continue;
                }
                key = r.key;
                // 条目存在但被拒（用户点了「拒绝」/ 超时）：立即停止，避免连环弹授权框
                if (!key) {
                    logAuth(`host ${host.label}: keychain access denied`);
                    // 已经拿到别的宿主的过期 token 时，优先把已知信息带回去
                    if (expiredBest)
                        break;
                    return { note: "keychain access denied" };
                }
            }
            if (!key) {
                lastError = "credential store unavailable";
                logAuth(`host ${host.label}: credential store unavailable`);
                continue;
            }
            for (const enc of encs) {
                const plain = decryptSecret(enc, key);
                if (!plain) {
                    lastError = "failed to decrypt CodeBuddy session";
                    logAuth(`host ${host.label}: decrypt failed (${enc.length} bytes)`);
                    continue;
                }
                const token = extractAccessToken(plain);
                if (!token) {
                    lastError = "accessToken not found in session";
                    logAuth(`host ${host.label}: accessToken not found in decrypted session`);
                    continue;
                }
                const expiresAt = jwtExpiry(token);
                const hit = {
                    token,
                    expiresAt,
                    profile: extractProfile(plain),
                    host: host.label,
                };
                logAuth(`host ${host.label}: token exp=${fmtTime(expiresAt)} usable=${tokenUsable(expiresAt, now)}`);
                if (tokenUsable(expiresAt, now)) {
                    // 找到可用 token 立即返回：当前 IDE 优先，跨宿主只作为兜底
                    return { token, profile: hit.profile };
                }
                if (!expiredBest || (expiresAt ?? 0) > (expiredBest.expiresAt ?? 0)) {
                    expiredBest = hit;
                }
            }
        }
        catch (e) {
            lastError = String(e?.message ?? e).slice(0, 120);
            logAuth(`host ${host.label}: ${lastError}`);
        }
    }
    if (expiredBest) {
        logAuth(`auto-read: all tokens expired, newest from ${expiredBest.host}`);
        return {
            token: expiredBest.token,
            profile: expiredBest.profile,
            note: `auto token expired (${expiredBest.host})`,
        };
    }
    if (!sawSecret) {
        logAuth("auto-read: no CodeBuddy session found in any known host");
        return { note: "no CodeBuddy session found" };
    }
    logAuth(`auto-read failed: ${lastError ?? "failed to read CodeBuddy session"}`);
    return { note: lastError ?? "failed to read CodeBuddy session" };
}
let cache;
let cacheAt = 0;
let storeRef;
/** 自动读取失败后置位：本次会话不再尝试系统凭据，避免反复弹授权窗 */
let autoReadBlocked = false;
let lastAutoNote;
/**
 * 下一次 getAuth 必须绕过持久化缓存的标记。
 *
 * 为什么不能只靠删除 SecretStorage：`secrets.delete()` 是异步的，
 * 旧实现 `void storeRef.set(undefined)` 后立刻 update，下一次 getAuth 很可能又把
 * 还没删干净的旧 token 读回来——于是「重新读取登录态」看起来毫无作用。
 */
let forceReloadOnce = false;
/**
 * 清空鉴权缓存。
 * @param allowCredentialRetry 是否允许下次再尝试读取系统凭据（默认否：失败过就不再打扰用户）
 */
async function invalidateAuth(allowCredentialRetry = false) {
    cache = undefined;
    cacheAt = 0;
    forceReloadOnce = true;
    if (allowCredentialRetry)
        autoReadBlocked = false;
    // 丢弃持久化缓存，强制重新判断（401 时旧 token 已不可信）
    if (storeRef) {
        try {
            await storeRef.set(undefined);
        }
        catch {
            /* 删除失败不阻塞：forceReloadOnce 仍保证本次会重读登录态 */
        }
    }
    logAuth(`auth cache invalidated (allowCredentialRetry=${allowCredentialRetry})`);
}
/** 用户手动输入 token 后调用：解除封锁，允许下次重新尝试自动读取 */
function resetAutoReadBlock() {
    autoReadBlocked = false;
    lastAutoNote = undefined;
}
/** 注册持久化缓存实现（在 activate 时注入扩展的 SecretStorage） */
function useTokenStore(store) {
    storeRef = store;
}
/** 头像签名是否即将/已经过期（过期后 markdown 会渲染成破图，干脆不展示） */
function avatarUsable(profile, now = Date.now()) {
    if (!profile?.avatarUrl)
        return false;
    if (profile.avatarExpiresAt == null)
        return true;
    return profile.avatarExpiresAt > now;
}
/** 头像签名临近过期：需要重读登录态换新 URL */
function profileStale(profile, now = Date.now()) {
    if (!profile?.avatarUrl || profile.avatarExpiresAt == null)
        return false;
    return profile.avatarExpiresAt - now < PROFILE_MARGIN_MS;
}
/** 上次尝试刷新头像的时间，用于冷却（每 12 小时最多一次） */
let profileRefreshAt = 0;
/**
 * 补一次账号信息（头像 / 昵称）。
 *
 * 触发时机：持久化缓存里没有头像（从旧版本升级上来的缓存）、或头像签名临近过期
 * （签名只有约 7 天，比 token 短得多）。失败完全静默——旧数据还能用，最坏也只是不显示头像；
 * 12 小时冷却，避免反复访问系统凭据。
 */
async function refreshProfile(state) {
    if (autoReadBlocked)
        return;
    if (Date.now() - profileRefreshAt < PROFILE_RETRY_MS)
        return;
    profileRefreshAt = Date.now();
    const auto = await readAutoToken().catch(() => undefined);
    if (!auto?.profile)
        return;
    state.profile = auto.profile;
    if (storeRef && state.token) {
        await storeRef
            .set({ token: state.token, expiresAt: state.expiresAt, profile: auto.profile })
            .catch(() => undefined);
    }
}
/**
 * 获取当前生效的鉴权状态（带内存缓存）。
 * 优先级：持久化缓存（未临近过期）→ 自动读取系统登录态 → 手动输入 token。
 */
async function getAuth(cfg) {
    const now = Date.now();
    // 一次性消费「强制重读」标记：本次调用即使持久化缓存还在也必须重新读登录态
    const forcedReload = forceReloadOnce;
    forceReloadOnce = false;
    if (cache && now - cacheAt < CACHE_TTL_MS) {
        if (!cache.profile?.avatarUrl || profileStale(cache.profile, now)) {
            await refreshProfile(cache);
        }
        return cache;
    }
    const manualToken = (cfg.manualToken ?? "").trim();
    // 1. 持久化缓存：未临近过期就直接用，完全不需要访问系统凭据
    if (storeRef && !forcedReload) {
        const cached = await storeRef.get().catch(() => undefined);
        if (cached?.token) {
            const expiresAt = cached.expiresAt ?? jwtExpiry(cached.token);
            if (expiresAt == null || expiresAt > now + REFRESH_MARGIN_MS) {
                logAuth(`persistent cache hit: exp=${fmtTime(expiresAt)}`);
                cache = {
                    mode: "token-auto",
                    token: cached.token,
                    expiresAt,
                    profile: cached.profile ?? { nickname: jwtNickname(cached.token) },
                };
                // 旧版本缓存里没有头像：补一次（12 小时冷却）
                if (!cache.profile?.avatarUrl)
                    await refreshProfile(cache);
                cacheAt = now;
                return cache;
            }
            logAuth(`persistent cache ignored (near expiry): exp=${fmtTime(expiresAt)}`);
        }
    }
    else if (forcedReload) {
        logAuth("persistent cache bypassed by force-reload");
    }
    // 2. 自动读取（失败过一次后本会话跳过）
    if (!autoReadBlocked) {
        const auto = await readAutoToken();
        if (auto.token) {
            const expiresAt = jwtExpiry(auto.token);
            if (expiresAt == null || expiresAt > now) {
                const profile = auto.profile ?? { nickname: jwtNickname(auto.token) };
                if (storeRef) {
                    await storeRef.set({ token: auto.token, expiresAt, profile }).catch(() => undefined);
                }
                logAuth(`auto token accepted: exp=${fmtTime(expiresAt)}`);
                cache = { mode: "token-auto", token: auto.token, expiresAt, profile };
                cacheAt = now;
                return cache;
            }
            lastAutoNote = auto.note ?? "auto token expired";
        }
        else {
            lastAutoNote = auto.note;
        }
        if (!auto.token)
            autoReadBlocked = true;
    }
    // 3. 手动输入的 token
    if (manualToken) {
        const expiresAt = jwtExpiry(manualToken);
        if (expiresAt == null || expiresAt > now) {
            cache = {
                mode: "token-manual",
                token: manualToken,
                expiresAt,
                note: lastAutoNote,
                // 手动 token 读不到会话明文，只能从 JWT 里取昵称（没有头像）
                profile: { nickname: jwtNickname(manualToken) },
            };
            cacheAt = now;
            return cache;
        }
        lastAutoNote = "manual token expired";
    }
    cache = { mode: "none", note: lastAutoNote };
    cacheAt = now;
    logAuth(`no usable credentials: ${lastAutoNote ?? "-"}`);
    return cache;
}
/** 由鉴权状态生成请求头 */
function authHeaders(auth) {
    return auth.token ? { authorization: `Bearer ${auth.token}` } : {};
}
