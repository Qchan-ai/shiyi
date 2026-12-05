/**
 * 拾忆（shiyi）—— 记忆库构建插件（三合一：自动笔记 + 2/3 自动压缩 + 定时蒸馏）
 *
 * 功能说明：
 *   · 只用于在当前会话的工作区里创建并维护记忆库；
 *   · 不写死任何盘符，记忆库根 = `<当前会话工作区>\记忆库`；
 *   · 定时蒸馏时间可配置（`distill_at`，本地时间，默认 00:00）。
 *
 * 一块插件，三件事：
 *  A. 自动笔记：监听 session/event，把对话全链路（问答/思考/工具调用/工具输出/系统注入）
 *     实时追加到 `<当前会话工作区>\记忆库\缓存命中\<年>\<节气>\<日>.jsonl`（单条时间线，每条带 kind）；
 *     附件与产出不写；不注入 prompt、不注册工具。
 *  B. 2/3 自动压缩（上下文到 66% 时执行 /compact）：
 *     压缩前：从「缓存命中 + AGENTS.md 全局会话 + 项目倾向」生成 `记忆库\上下文\回忆.md`（≤32KB）。
 *     压缩后：注入 `记忆库\上下文\约束.md` + `回忆.md`（合计必须 <64KB，全文不截断）。
 *     不备份上下文原文（上下文目录只放：约束.md / 回忆.md / 约束历史\）。
 *  C. 定时蒸馏：每天 `distill_at`（默认 00:00）向最近活跃会话投一条蒸馏任务提示，
 *     由 agent 执行三件事（缓存命中完检+蒸馏对齐+清单 / 约束更新 / 工作区整理）。
 *
 * 首次在工作区见到会话时，自动创建记忆库骨架（记忆库根 = `<工作区>\记忆库`）。
 * 回环口：GET /shiyi/ping | /status；POST /shiyi/run {"sid"} | /distill
 * 日志：<工作区>\回收站\运行日志\shiyi.log（解析不到工作区时退 ~/.dsh/logs/shiyi.log）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'shiyi';

export const inject = ['tokenMeter', 'llm', 'webServer', 'commands', 'agents', 'sessionController'];

const RATIO = 0.66;   // 默认触发线；可由配置项 ratio 覆盖
const RESET_BELOW = 0.5;
const RETRY_MS = 3000;
const CONSTRAINT_MAX_BYTES = 32768;
const RECALL_MAX_BYTES = 32768;
const INJECT_MAX_BYTES = 65536;
const GATE_MAX_BYTES = 3000;

const MEM_DIR = '记忆库';
const MEM_SUBDIR = [MEM_DIR, '缓存命中'];
const LOG_SUBDIR = ['回收站', '运行日志'];
const CONSTRAINT_REL = path.join(MEM_DIR, '上下文', '约束.md');
const RECALL_REL = path.join(MEM_DIR, '上下文', '回忆.md');

const TERMS = [
  ['2026-09-23', '秋分'],
  ['2026-10-08', '寒露'],
  ['2026-10-23', '霜降'],
  ['2026-11-07', '立冬'],
  ['2026-11-22', '小雪'],
  ['2026-12-07', '大雪'],
  ['2026-12-21', '冬至'],
];

// 定时蒸馏任务模板：{WS}=当前工作区，{MEM}=<工作区>\memory；不含任何写死的盘符
const ZERO_PROMPT = [
  '定时蒸馏任务（只操作当前工作区与记忆库，按最新记录为准）。按顺序完成：',
  '',
  '1. 核对并重算全部产物清单：全局账在 `{WS}\\AGENTS.md` 的「资产账 · 全局部分」节与「全局产出」表；项目账在各 `{MEM}\\项目倾向\\<项目>\\<项目>.md` 的「本项目清单」节。**每次按磁盘重算**：各项目清单重建为文件级全量（相对路径+大小+状态）+ 目录级（9 分类计数/大小）+ 程序级（脚本清单）；AGENTS「全局产出」表按项目同步文件数与大小；只写事实，不臆造来源与日期；`全局\\历史\\archive` 按目录记账；旧版清单写前先存该项目 `历史\\`；逐条核对时存在→更新体积，不存在→标「已删」并补缓存命中删除依据（日期+文件），被删条目保留记录仅更新状态；新增下载与产出补进对应账；',
  '2. 核对缓存命中完整性：缓存命中是**单条时间线**（`{MEM}\\缓存命中\\<年>\\<节气>\\<日>.jsonl`），六类 kind（用户原话/我的回复/思考/工具调用/工具输出/系统注入）都要在；缺的补、重复的去、按 ts 排序、按日历日切，不摘要不压缩；',
  '3. 校正记忆：全局层写 `{WS}\\AGENTS.md`，项目层写 `{MEM}\\项目倾向\\<项目>\\<项目>.md`；同一事项只保留一处，冲突以最新记录为准；',
  '4. 更新约束：只写「允许」与「不允许」两节，仅针对特定项目的条目需标注项目，文件不超过 32KB；每条可附依据位置（日期 + 文件），便于回查上下文；',
  '5. 整理归类：附件库每个项目下固定 9 个分类文件夹（图片、视频、音频、文档、下载、脚本、工程、数据、建模），按文件类型归位，空文件夹保留；同一文件存在历史版本时，建立以「文件名（含扩展名）」命名的文件夹，其中仅存放该文件与其历史版本；日志、临时与可删除文件统一移入 `{WS}\\回收站\\`；移动前更新台账中的路径；整理范围限于当前工作区；',
  '',
  '输出：一行任务摘要 + 资产账新增/已删条目数 + 当前约束的允许/不允许条款列表。',
].join('\n');

const MEMORY_FRAMEWORK = [
  '## 0. 记忆库框架与找回方法（注入后先看这节）',
  '- 记忆库根：`{MEM}`',
  '- 结构：',
  '  - `上下文\\约束.md`：最新约束（≤32KB；旧版在 `上下文\\约束历史\\`）；`上下文\\回忆.md`：本文件（压缩前蒸馏，≤32KB）',
  '  - `缓存命中\\<年>\\<节气>\\<日>.jsonl`：**单条时间线**，一条记录一个 kind（用户原话/我的回复/思考/工具调用/工具输出/系统注入），按 ts 排，每条带 refs',
  '  - 全局层：`{WS}\\AGENTS.md`（含「资产账 · 全局部分」与全局会话记忆）；`项目倾向\\<项目>\\<项目>.md`：每项目蒸馏（含本项目清单与附件链接）',
  '  - 唯一留档区：按 `AGENTS.md` 与 `约束.md` 里的口径（refs 指这里）',
  '  - 工作区结构：根下只有 `AGENTS.md`、`记忆库\\`、`附件库\\`、`回收站\\`；附件库每个项目固定 9 类（图片/视频/音频/文档/下载/脚本/工程/数据/建模，空夹保留），日志/临时/可删件进 `回收站\\`',
  '  - 怎么用记忆库：全局事实/资产账读 `AGENTS.md`；项目口径读 `记忆库\\项目倾向\\<项目>\\<项目>.md`（含本项目清单）；对话细节按日期读 `记忆库\\缓存命中\\<年>\\<节气>\\<日>.jsonl`；原文按 refs 去留档',
  '  - 写文件前先看约束门：位置与撰写规矩以 `记忆库\\上下文\\约束.md` 为准',
  '- 找回方法：先看本回忆 → 要细节按日期读缓存命中当日时间线（按 kind 找那一条）→ 要全局事实读 `AGENTS.md` → 要项目口径读 `记忆库\\项目倾向\\<项目>\\<项目>.md` → 要原文按 refs 去留档。',
].join('\n');

// ─────────────────────────── 通用 ───────────────────────────
let LOG = '';
function ensureLog(ws) {
  try {
    const cand = ws ? path.join(ws, ...LOG_SUBDIR) : path.join(os.homedir(), '.dsh', 'logs');
    fs.mkdirSync(cand, { recursive: true });
    LOG = path.join(cand, 'shiyi.log');
  } catch { LOG = ''; }
}

function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return {
    year: String(d.getFullYear()),
    day: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()),
    ts: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()),
  };
}

function log(msg) {
  try {
    if (!LOG) return;
    fs.appendFileSync(LOG, stamp(Date.now()).ts + ' ' + msg + '\n', 'utf8');
  } catch { /* 日志失败不影响 */ }
}

function readTextSafe(fp) {
  try { return fs.readFileSync(fp, 'utf8'); } catch { return ''; }
}

function workspaceOf(ctx, session) {
  let ws = '';
  try {
    const svc = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory;
    if (svc && typeof svc.get === 'function' && session) ws = String(svc.get(session) || '');
  } catch { /* 回落 header */ }
  if (!ws && session && session.header && session.header.cwd) ws = String(session.header.cwd);
  return ws;
}

function termOf(day) {
  let cur = '';
  for (const [d, t] of TERMS) if (day >= d) cur = t;
  return cur || '未定';
}

function clampBytes(text, maxBytes) {
  const s = String(text || '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo) + '\n…（已按上限截断）';
}

function appendLine(fp, rec) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.appendFileSync(fp, JSON.stringify(rec) + '\n', 'utf8');
}

// ─────────────────────────── 工作区里建记忆库 ───────────────────────────
const BOOTED = new Set();

function ensureMemoryLibrary(ws) {
  if (!ws || BOOTED.has(ws)) return;
  try {
    if (fs.existsSync(path.join(ws, MEM_DIR, 'README.md'))) { BOOTED.add(ws); return; }
    const mem = path.join(ws, MEM_DIR);
    const dirs = [
      path.join(mem, '上下文'),
      path.join(mem, '上下文', '约束历史'),
      path.join(mem, '缓存命中'),
      path.join(mem, '项目倾向'),
    ];
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    const cons = path.join(mem, '上下文', '约束.md');
    if (!fs.existsSync(cons)) {
      fs.writeFileSync(cons, '# 约束\n\n## 允许\n\n- \n\n## 不允许\n\n- \n', 'utf8');
    }
    const rec = path.join(mem, '上下文', '回忆.md');
    if (!fs.existsSync(rec)) {
      fs.writeFileSync(rec, '# 回忆（待压缩前自动更新）\n', 'utf8');
    }
    const readme = path.join(mem, 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(readme, '# 记忆库（拾忆在工作区里创建）\n\n- 上下文\\（约束.md / 回忆.md / 约束历史\\）\n- 缓存命中\\（单条时间线：<年>\\<节气>\\<日>.jsonl，每条带 kind）\n- 项目倾向\\（<项目>\\<项目>.md，含本项目清单）\n', 'utf8');
    }
    BOOTED.add(ws);
    log('已在工作区创建记忆库骨架：' + mem);
  } catch (e) {
    log('创建记忆库骨架失败：' + ((e && e.message) || String(e)));
  }
}

// ─────────────────────────── A. 自动笔记 ───────────────────────────
function partsOf(data) {
  const m = data && data.message;
  if (m && Array.isArray(m.content)) return m.content;
  if (data && Array.isArray(data.content)) return data.content;
  return [];
}

function partsText(parts, want, maxText) {
  const out = [];
  let left = maxText;
  for (const p of parts) {
    if (left <= 0) break;
    if (!p || typeof p !== 'object' || typeof p.text !== 'string') continue;
    if (want && p.type !== want) continue;
    const s = p.text.trim();
    if (!s) continue;
    out.push(s);
    left -= s.length;
  }
  return out.join('\n').trim();
}

function textOf(data, maxText) {
  const budget = { left: maxText };
  const out = [];
  (function collect(obj, depth) {
    if (depth > 6 || obj === null || obj === undefined || budget.left <= 0) return;
    if (typeof obj === 'string') {
      const s = obj.trim();
      if (s) { out.push(s); budget.left -= s.length; }
      return;
    }
    if (Array.isArray(obj)) { for (const x of obj) collect(x, depth + 1); return; }
    if (typeof obj === 'object') {
      for (const k of ['text', 'content', 'arguments', 'message', 'error', 'meta']) {
        if (k in obj) collect(obj[k], depth + 1);
      }
    }
  })(data, 0);
  let s = out.join('\n').trim();
  if (!s) { try { s = JSON.stringify(data); } catch { s = String(data); } }
  return s;
}

function isInjection(data) {
  const src = data && data.source;
  if (src === null || src === undefined) return false;
  if (typeof src === 'string') return !/^(user|human)$/i.test(src);
  try { return !/"(user|human)"/i.test(JSON.stringify(src)); } catch { return true; }
}

// ─────────────────────────── 注入与回忆生成 ───────────────────────────
function loadConstraints(ctx, session) {
  try {
    const ws = workspaceOf(ctx, session);
    if (!ws) return '';
    const text = String(readTextSafe(path.join(ws, CONSTRAINT_REL)) || '').trim();
    if (!text) return '';
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > CONSTRAINT_MAX_BYTES) { log('约束.md 超过 32KB（' + bytes + ' 字节）→ 不合规，不注入'); return ''; }
    return text;
  } catch (e) { log('读约束失败：' + ((e && e.message) || String(e))); return ''; }
}

function loadRecall(ctx, session) {
  try {
    const ws = workspaceOf(ctx, session);
    if (!ws) return '';
    const text = String(readTextSafe(path.join(ws, RECALL_REL)) || '').trim();
    if (!text) return '';
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > RECALL_MAX_BYTES) { log('回忆.md 超过 32KB（' + bytes + ' 字节）→ 不合规，不注入'); return ''; }
    return text;
  } catch (e) { log('读回忆失败：' + ((e && e.message) || String(e))); return ''; }
}

// 从缓存命中时间线里取“最近几条真正的用户消息”：只取 kind=用户原话 且 role=user，
// 去掉运行时注入/工具噪音（[WAKE]、[SCHEDULE、<...>、自动摘要等），去重后取最后 n 条。
const USER_MSG_NOISE = /^\[WAKE\]|^\[SCHEDULE|^\[召回\]|^【|^<|^This is an automatically|^\s*$/;
function recentUserMessages(ws, n) {
  const root = path.join(ws, MEM_DIR, '缓存命中');
  const files = [];
  try {
    for (const y of fs.readdirSync(root)) {
      const yp = path.join(root, y);
      if (!fs.statSync(yp).isDirectory()) continue;
      for (const term of fs.readdirSync(yp)) {
        const tp = path.join(yp, term);
        if (!fs.statSync(tp).isDirectory()) continue;
        for (const f of fs.readdirSync(tp)) if (f.endsWith('.jsonl')) files.push(path.join(tp, f));
      }
    }
  } catch { return []; }
  // 按日期文件名排序（目录名是节气，按目录名字典序会排错，必须按 <日>.jsonl 的日期）
  files.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  const out = [];
  for (const fp of files.slice(-2)) {
    for (const line of readTextSafe(fp).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r || r.kind !== '用户原话' || r.role !== 'user') continue;
      let t = String(r.text || '').replace(/\s+/g, ' ').trim();
      if (!t || USER_MSG_NOISE.test(t)) continue;
      if (t.length < 8) continue;
      out.push(t.slice(0, 300));
    }
  }
  const uniq = [];
  for (const t of out) if (!uniq.includes(t)) uniq.push(t);
  return uniq.slice(-n);
}

// 抽 md 的一个二级节（标题到下一个二级标题），用于从蒸馏 md 取“总述”
function sectionOf(text, heading) {
  const i = text.indexOf('\n' + heading);
  if (i < 0) return '';
  const rest = text.slice(i + heading.length + 1);
  const j = rest.search(/\n## /);
  return (j >= 0 ? rest.slice(0, j) : rest).trim();
}


function loadGate(ctx, session) {
  try {
    const ws = workspaceOf(ctx, session);
    if (!ws) return '';
    const text = String(readTextSafe(path.join(ws, MEM_DIR, '上下文', '约束.md')) || '').trim();
    if (!text) return '';
    const lines = text.split(/\r?\n/).filter((l) => l.includes('[位置]'));
    if (!lines.length) return '';
    return clampBytes('以下是文件位置/存放相关约束（写文件前必须对照）：\n' + lines.join('\n'), GATE_MAX_BYTES);
  } catch (e) { log('读约束门失败：' + ((e && e.message) || String(e))); return ''; }
}

function buildRecall(ctx, session) {
  try {
    const ws = workspaceOf(ctx, session);
    if (!ws) { log('回忆.md 跳过：解析不到工作区'); return ''; }
    const mem = path.join(ws, MEM_DIR);
    const dir = path.join(mem, '上下文');
    fs.mkdirSync(dir, { recursive: true });

    // 事实来源 = 蒸馏过的 md（AGENTS.md 全局 + 各项目倾向），不用 jsonl 碎片
    let overview = readTextSafe(path.join(ws, 'AGENTS.md'));
    const gi = overview.indexOf('## 全局会话记忆');
    if (gi >= 0) overview = overview.slice(gi);
    const summary = sectionOf(overview, '## 总');
    const lastAt = overview.lastIndexOf('## 总');
    let status = '';
    if (lastAt >= 0) {
      const tail = overview.slice(lastAt + '## 总'.length);
      const cut = tail.search(/\n## /);
      status = (cut >= 0 ? tail.slice(0, cut) : tail).trim();
    }
    const projects = [];
    const projRoot = path.join(mem, '项目倾向');
    try {
      for (const p of fs.readdirSync(projRoot)) {
        const t = readTextSafe(path.join(projRoot, p, p + '.md'));
        if (!t) continue;
        const s = sectionOf(t, '## 总');
        if (s) projects.push('- ' + p + '：' + s.replace(/\s+/g, ' ').slice(0, 240));
      }
    } catch { /* 没有项目 md 就跳过 */ }
    const recent = recentUserMessages(ws, 8);

    const framework = MEMORY_FRAMEWORK.replace(/\{MEM\}/g, mem).replace(/\{WS\}/g, ws);
    const blocks = [framework];
    if (summary) blocks.push('## 1. 全局总述（AGENTS.md 全局会话记忆）\n' + summary.slice(0, 3000));
    if (projects.length) blocks.push('\n## 2. 各项目口径（记忆库\\项目倾向 md）\n' + projects.join('\n'));
    if (status) blocks.push('\n## 3. 现状与下一步\n' + status.slice(0, 2500));
    if (recent.length) blocks.push('\n## 4. 最近几条用户消息（缓存命中时间线，已去噪）\n' + recent.map((x) => '· ' + x).join('\n'));

    const text = clampBytes(blocks.join('\n').trim(), RECALL_MAX_BYTES);
    const fp = path.join(dir, '回忆.md');
    fs.writeFileSync(fp, text + '\n', 'utf8');
    log('回忆.md 已更新 ' + fp + '（' + Buffer.byteLength(text, 'utf8') + ' 字节）');
    return fp;
  } catch (e) {
    log('回忆.md 生成失败：' + ((e && e.message) || String(e)));
    return '';
  }
}

function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text == null ? '' : text) }],
    source: { kind: 'runtime-context', form: 'recall' },
  };
}

function findAgent(payload) {
  if (!payload) return null;
  if (payload.agent && typeof payload.agent.inject === 'function') return payload.agent;
  if (payload.ctx && payload.ctx.agent && typeof payload.ctx.agent.inject === 'function') return payload.ctx.agent;
  return null;
}

// ─────────────────────────── C. 定时蒸馏 ───────────────────────────
function msUntilNext(hhmm) {
  const parts = String(hhmm || '00:00').split(':').map(Number);
  const h = Number.isFinite(parts[0]) ? parts[0] : 0;
  const m = Number.isFinite(parts[1]) ? parts[1] : 0;
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function isLoopback(req) {
  const a = req.socket && req.socket.remoteAddress;
  if (!a) return false;
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { resolve(''); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

// ─────────────────────────── 插件主体 ───────────────────────────
export function apply(ctx, config) {
  const cfg = config || {};
  if (cfg.enabled === false) return;
  ensureLog('');
  const distillAt = String(cfg.distill_at || cfg.zero_hour || '00:00');
  const ratioTrigger = Number(cfg.ratio) > 0 ? Number(cfg.ratio) : RATIO;
  const rootCache = new Map();     // sid -> 缓存命中根
  let warned = false;
  let lastSid = '';
  let zeroTimer = null;

  function rootFor(session) {
    const sid = String((session && session.id) || '');
    if (sid && rootCache.has(sid)) return rootCache.get(sid);
    const ws = workspaceOf(ctx, session);
    const root = ws ? path.join(ws, ...MEM_SUBDIR) : '';
    if (sid && root) rootCache.set(sid, root);
    if (ws) ensureMemoryLibrary(ws);
    return root;
  }

  // ── A. 自动笔记 ──
  function recordEvent(session, event) {
    if (!event || typeof event.type !== 'string') return;
    const root = rootFor(session);
    if (!root) {
      if (!warned) { warned = true; log('解析不到会话工作区，本轮不写记忆库'); }
      return;
    }
    const ms = typeof event.time === 'number' ? event.time : Date.now();
    const { year, day, ts } = stamp(ms);
    const base = {
      ts, ms, day, year, term: termOf(day),
      ref: {
        session: session && session.id ? session.id : null,
        seq: typeof event.seq === 'number' ? event.seq : null,
        type: event.type,
      },
    };
    const data = event.data || {};
    // 缓存命中 = 单条时间线：一条记录一个 kind，全部按日历日落在同一个文件里
    const put = (kind, text, role) => {
      if (!text) return;
      const rec = { ...base, kind, text };
      if (role) rec.role = role;
      appendLine(path.join(root, year, base.term, day + '.jsonl'), rec);
    };
    switch (event.type) {
      case 'user/message': {
        const inj = isInjection(data);
        const txt = partsText(partsOf(data), null, 8388608) || textOf(data, 8388608);
        put(inj ? '系统注入' : '用户原话', txt, inj ? undefined : 'user');
        break;
      }
      case 'assistant/message': {
        const parts = partsOf(data);
        const th = partsText(parts, 'reasoning', 8388608);
        if (th) put('思考', th);
        put('我的回复', partsText(parts, 'text', 8388608), 'assistant');
        break;
      }
      case 'tool/call':
        put('工具调用', textOf(data, 8388608));
        break;
      case 'tool/result':
        put('工具输出', textOf(data, 8388608));
        break;
      case 'system/message':
        put('系统注入', textOf(data, 8388608));
        break;
      default:
        break;
    }
  }

  // ── B. 2/3 自动压缩 ──
  const state = new Map();          // sid -> { armed, lastRatio, lastTry }
  const pendingInject = new Map();  // sid -> true
  const gatePending = new Map();    // sid -> 本轮开工注入约束门
  const windows = new Map();        // provider/model -> contextWindow

  function st(sid) {
    let s = state.get(sid);
    if (!s) { s = { armed: true, lastRatio: 0, lastTry: 0 }; state.set(sid, s); }
    return s;
  }

  async function windowOf(provider, model) {
    const key = provider + '/' + model;
    if (windows.has(key)) return windows.get(key);
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model, AbortSignal.timeout(8000));
      const win = info && info.context && info.context.contextWindow;
      if (typeof win === 'number' && win > 0) { windows.set(key, win); return win; }
    } catch (e) { log('resolveModelInfo 失败 ' + key + '：' + (e && e.message)); }
    return 0;
  }

  const PROJCACHE = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions') + path.sep;

  function cachedPressure(sid) {
    try {
      const doc = JSON.parse(fs.readFileSync(PROJCACHE + sid + '.json', 'utf8'));
      const rows = (doc.record || doc).rows || {};
      const v = rows.contextPressure && rows.contextPressure.val;
      if (v && v.pressureTokens && v.contextWindow) {
        return { used: v.pressureTokens, win: v.contextWindow, ratio: v.pressureTokens / v.contextWindow, src: 'projcache' };
      }
    } catch { /* ignore */ }
    return null;
  }

  async function measure(session) {
    let header;
    let c = {};
    try { header = session.requestHeader && session.requestHeader(); c = (header && header.config) || {}; } catch { /* ignore */ }
    if (!c.provider || !c.model) return null;
    const win = await windowOf(c.provider, c.model);
    if (!win) return null;
    let m;
    try { m = ctx.tokenMeter.measure(session, header); } catch {
      try { m = ctx.tokenMeter.measure(session); } catch { m = null; }
    }
    const cp = cachedPressure(String(session.id || ''));
    if (cp) return { ...cp, provider: c.provider, model: c.model, meter: m && m.totalTokens };
    const used = (m && m.totalTokens) || 0;
    if (!used) return null;
    return { ratio: used / win, used, win, provider: c.provider, model: c.model, raw: m, src: 'tokenMeter' };
  }

  async function compactNow(session, sid, tag) {
    const agent = ctx.agents && ctx.agents.get ? ctx.agents.get(sid) : undefined;
    if (!agent) { log('跳过：拿不到 agent（' + tag + '）sid=' + sid); return { ok: false, err: 'no agent' }; }
    buildRecall(ctx, session);
    const started = Date.now();
    try {
      const exec = await ctx.commands.execute(agent, '/compact', [], AbortSignal.timeout(180000));
      const result = exec && exec.result;
      const kind = result && result.kind;
      const text = (result && result.text) || '';
      log('compact(' + tag + ') sid=' + sid + ' → ' + kind + ' ' + text.slice(0, 160) + '（' + (Date.now() - started) + 'ms）');
      return { ok: kind === 'success', kind, text };
    } catch (e) {
      log('compact(' + tag + ') 异常 sid=' + sid + '：' + (e && e.message));
      return { ok: false, err: (e && e.message) || String(e) };
    }
  }

  async function evaluate(session) {
    const sid = String((session && session.id) || '');
    const m = await measure(session);
    if (!m) return null;
    const s = st(sid);
    s.lastRatio = m.ratio;
    const pct = (m.ratio * 100).toFixed(1);
    if (m.ratio < RESET_BELOW) {
      if (!s.armed) log('pressure 回落 ' + pct + '% → 重新上膛 sid=' + sid);
      s.armed = true;
    }
    if (m.ratio < ratioTrigger) return m;
    if (!s.armed) return m;
    if (Date.now() - s.lastTry < RETRY_MS) return m;
    s.lastTry = Date.now();
    s.armed = false;   // 排队即卸：压缩中/刚结束不再重复排队，等压力真回落 <50% 才重新上膛
    log('pressure ' + pct + '%（' + m.used + '/' + m.win + ' src=' + (m.src || '?') + '）到触发线 ' + Math.round(ratioTrigger * 100) + '% → 排队 /compact sid=' + sid);
    const attempt = async (n) => {
      const r = await compactNow(session, sid, 'auto' + n + ' ' + pct + '%');
      if (r.ok) { log('压缩成功（第 ' + n + ' 次尝试）sid=' + sid); return; }
      if (n < 3 && /busy|idle|active/i.test((r.text || r.err || ''))) {
        setTimeout(() => { attempt(n + 1).catch(() => { /* ignore */ }); }, RETRY_MS);
        return;
      }
      s.armed = true;
      log('压缩未成功（第 ' + n + ' 次尝试）→ 重新上膛，等下一轮再试 sid=' + sid);
    };
    setTimeout(() => { attempt(1).catch(() => { /* ignore */ }); }, 1500);
    return m;
  }

  // ── C. 定时蒸馏 ──
  function pickZeroSid() {
    if (lastSid) return lastSid;
    try {
      const list = ctx.agents && ctx.agents.list ? ctx.agents.list() : [];
      for (const a of (Array.isArray(list) ? list : [])) {
        const sid = String((a && a.session && a.session.id) || (a && a.id) || '');
        if (sid) return sid;
      }
    } catch { /* ignore */ }
    return '';
  }

  function workspaceOfSid(sid) {
    try {
      const agent = ctx.agents && ctx.agents.get ? ctx.agents.get(sid) : undefined;
      const session = agent && agent.session ? agent.session : null;
      if (session) return workspaceOf(ctx, session);
    } catch { /* ignore */ }
    return '';
  }

  async function fireDistill(tag) {
    const sid = pickZeroSid();
    if (!sid) { log('定时蒸馏(' + tag + ')跳过：没有可投递的会话'); return { ok: false, err: 'no session' }; }
    const ws = workspaceOfSid(sid);
    if (!ws) { log('定时蒸馏(' + tag + ')跳过：解析不到工作区 sid=' + sid); return { ok: false, err: 'no workspace' }; }
    ensureMemoryLibrary(ws);
    const mem = path.join(ws, MEM_DIR);
    const text = ZERO_PROMPT.replace(/\{WS\}/g, ws).replace(/\{MEM\}/g, mem);
    try {
      await ctx.sessionController.prompt({
        requestId: 'distill-' + randomUUID(),
        sessionId: sid,
        mode: 'queue',
        content: [{ type: 'text', text: '【定时蒸馏 ' + stamp(Date.now()).day + '】\n' + text }],
      }, AbortSignal.timeout(15000));
      log('定时蒸馏(' + tag + ')已投递到会话 sid=' + sid + '（' + distillAt + '，工作区=' + ws + '）');
      return { ok: true, sid, workspace: ws };
    } catch (e) {
      log('定时蒸馏(' + tag + ')投递失败：' + (e && e.message));
      return { ok: false, err: (e && e.message) || String(e) };
    }
  }

  function armDistill() {
    const wait = msUntilNext(distillAt);
    log('定时蒸馏上膛：' + distillAt + '（等 ' + Math.round(wait / 1000) + ' 秒）');
    zeroTimer = setTimeout(() => {
      fireDistill('定时').catch((e) => log('定时蒸馏异常：' + (e && e.message)));
      armDistill();
    }, wait);
  }

  // ── 事件接线 ──
  ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      try {
        lastSid = String((session && session.id) || lastSid);
        const ws = workspaceOf(ctx, session);
        if (ws && LOG !== path.join(ws, 'logs', 'shiyi.log')) ensureLog(ws);
        if (event && event.type === 'working-directory/change') {
          if (session && session.id) rootCache.delete(String(session.id));
          return;
        }
        recordEvent(session, event);
        const type = event && event.type;
        if (type === 'compaction/end') {
          const sid0 = String((session && session.id) || '');
          if (sid0) pendingInject.set(sid0, true);
          log('压缩结束 → 待注入 约束+回忆 sid=' + sid0);
        }
        if (type === 'turn/start') {
          const sidg = String((session && session.id) || '');
          if (sidg) gatePending.set(sidg, true);
        }
        if (type === 'turn/end') {
          evaluate(session).catch((e) => log('evaluate 异常：' + (e && e.message)));
        }
      } catch (e) {
        log('session/event 处理异常：' + ((e && e.message) || String(e)));
      }
    });
    return () => { try { if (typeof off === 'function') off(); } catch { /* ignore */ } };
  }, 'shiyi: 自动笔记 + 压缩监测');

  ctx.on('agent/pre-step', (payload, next) => {
    try {
      const agent = findAgent(payload);
      const session = agent && agent.session ? agent.session : (payload && payload.session);
      const sid = String((session && session.id) || '');
      if (!agent || !sid) return next();
      if (gatePending.get(sid)) {
        gatePending.delete(sid);
        const gate = loadGate(ctx, session);
        if (gate) { agent.inject(makeUserMessage('[约束门·每轮开工校验·系统提示，不是用户输入]\n' + gate)); log('已注入约束门 (' + Buffer.byteLength(gate, 'utf8') + 'B) sid=' + sid); }
      }
      if (!pendingInject.get(sid)) return next();
      pendingInject.delete(sid);
      const cons = loadConstraints(ctx, session);
      const rec = loadRecall(ctx, session);
      if (!cons && !rec) { log('约束/回忆都空，跳过注入 sid=' + sid); return next(); }
      const parts = [];
      if (cons) parts.push('[约束·自动压缩后注入·系统提示，不是用户输入]\n' + cons);
      if (rec) parts.push('[回忆·自动压缩前蒸馏·系统提示，不是用户输入]\n' + rec);
      const body = parts.join('\n\n---\n\n');
      const bytes = Buffer.byteLength(body, 'utf8');
      if (bytes >= INJECT_MAX_BYTES) { log('注入内容 ' + bytes + ' 字节 ≥64KB，跳过注入 sid=' + sid); return next(); }
      agent.inject(makeUserMessage(body));
      log('已注入 约束(' + (cons ? Buffer.byteLength(cons, 'utf8') : 0) + 'B) + 回忆('
        + (rec ? Buffer.byteLength(rec, 'utf8') : 0) + 'B) = ' + bytes + ' 字节 sid=' + sid);
    } catch (e) {
      log('约束/回忆注入失败：' + ((e && e.message) || String(e)));
    }
    return next();
  });

  ctx.effect(() => {
    armDistill();
    return () => { if (zeroTimer) { clearTimeout(zeroTimer); zeroTimer = null; } };
  }, 'shiyi: 定时蒸馏');

  // ── 回环口 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/shiyi',
    handler: async (req, res) => {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      if (!isLoopback(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"loopback only"}'); return; }
      const pathname = String(req.url || '').split('?')[0].replace(/\/$/, '');
      if (pathname === '/shiyi/ping') {
        res.end(JSON.stringify({ ok: true, plugin: name, ratio: ratioTrigger, distillAt }));
        return;
      }
      if (pathname === '/shiyi/status') {
        const sessionsOut = [];
        for (const [sid, s] of state) sessionsOut.push({ sid, armed: s.armed, lastRatio: s.lastRatio });
        res.end(JSON.stringify({ ok: true, sessions: sessionsOut, lastSid, distillAt, log: LOG }));
        return;
      }
      if (pathname === '/shiyi/gate') {
        const sid = lastSid || pickZeroSid();
        const agent = sid && ctx.agents && ctx.agents.get ? ctx.agents.get(sid) : undefined;
        const session = agent && agent.session ? agent.session : null;
        const g = session ? loadGate(ctx, session) : '';
        res.end(JSON.stringify({ ok: true, sid, bytes: Buffer.byteLength(g, 'utf8'), preview: g.slice(0, 300) }));
        return;
      }
      if (pathname === '/shiyi/recall') {
        // 只重新生成 回忆.md（不压缩），便于核对注入内容
        let sid = '';
        try { sid = new URLSearchParams(String(req.url || '').split('?')[1] || '').get('sid') || ''; } catch { /* ignore */ }
        if (!sid) sid = lastSid || pickZeroSid();
        const agent = sid && ctx.agents && ctx.agents.get ? ctx.agents.get(sid) : undefined;
        const session = agent && agent.session ? agent.session : null;
        if (!session) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'session not found', sid })); return; }
        const fp = buildRecall(ctx, session);
        if (!fp) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: 'recall failed' })); return; }
        const text = readTextSafe(fp);
        res.end(JSON.stringify({ ok: true, file: fp, bytes: Buffer.byteLength(text, 'utf8'), sid }));
        return;
      }
      if (pathname === '/shiyi/distill' && req.method === 'POST') {
        const r = await fireDistill('manual');
        res.end(JSON.stringify(r));
        return;
      }
      if (pathname === '/shiyi/run' && req.method === 'POST') {
        let sid = '';
        try {
          const body = await readBody(req);
          sid = String((JSON.parse(body || '{}') || {}).sid || '');
        } catch { /* 空 sid */ }
        try {
          const list = ctx.agents && ctx.agents.list ? ctx.agents.list() : [];
          const agents = Array.isArray(list) ? list : [];
          let agent = agents.find((a) => String((a && a.session && a.session.id) || (a && a.id) || '') === sid);
          if (!agent && agents.length === 1) agent = agents[0];
          if (!agent) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'agent not found' })); return; }
          const session = agent.session || agent;
          const m = await measure(session);
          const r = await compactNow(session, String(session.id || sid), 'manual');
          res.end(JSON.stringify({ ok: r.ok, ratio: m && m.ratio, used: m && m.used, win: m && m.win, result: r }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: (e && e.message) || String(e) }));
        }
        return;
      }
      res.statusCode = 404;
      res.end('{"ok":false,"error":"not found"}');
    },
  }), 'shiyi: routes');
}
