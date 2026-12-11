const FEISHU_API = "https://open.feishu.cn/open-apis";
// 🔥 11/12: 表格每天新增一行，6/19 起算到 11/10 恰好第 125 行；11/11 起新行
// 被原 A1:G125 截断 → findTodayRow 抛错、/api/inspirations 报错、daily_board 停更。
// 🔥 12/2 根治：H 列是隐藏机器列，存与 C 列逐行对齐的稳定任务 ID。
// 读取范围必须扩到 H，否则 H 列 ID 永远读不到；所有写入仍是单格写，不会互相覆盖。
const SHEET_RANGE = "A1:H500";
const STATE_KEY = "dudu-user-state";
const MAX_STATE_BYTES = 100 * 1024;

// 用用户自己设置的同步口令作为 KV 命名空间（不再是固定 env.SYNC_KEY），
// 这样两端填同一个口令即可共享同一份数据，无需知道任何服务器密钥。
function stateKeyFor(request) {
  const supplied = (request.headers.get("X-Dudu-Sync-Key") || "").trim();
  return supplied || STATE_KEY;
}

const TYPE_CONFIG = {
  inspiration: { column: "D", index: 3, marker: "💡" },
  // 12/11 备忘提醒：与灵感同在 D 列，但不带 💡 前缀（renderLatestMemos 只认无 💡 的行）
  memo: { column: "D", index: 3, marker: "" },
  task: { column: "E", index: 4, marker: "" },
  harvest: { column: "F", index: 5, marker: "" },
  mood: { column: "G", index: 6, marker: "" },
};

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return json({ status: "ok" }, 200, cors);
    }

    if (!isAuthorized(request, env)) {
      return json({ status: "error", message: "同步口令无效" }, 401, cors);
    }

    try {
      if (url.pathname === "/api/state" && request.method === "GET") {
        const state = await env.DUDU_STATE.get(stateKeyFor(request), "json");
        return json(state || {}, 200, cors);
      }

      if (url.pathname === "/api/state" && request.method === "PUT") {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > MAX_STATE_BYTES) {
          return json({ status: "error", message: "同步数据过大" }, 413, cors);
        }
        const state = JSON.parse(raw || "{}");
        state._server_updated_at = new Date().toISOString();
        await env.DUDU_STATE.put(stateKeyFor(request), JSON.stringify(state));
        return json({ status: "ok", updated_at: state._server_updated_at }, 200, cors);
      }

      if (url.pathname === "/api/inspirations" && request.method === "GET") {
        const result = await readTodayInspirations(env);
        return json({ status: "ok", ...result }, 200, cors);
      }

      if (url.pathname === "/api/inspirations" && request.method === "POST") {
        const body = await request.json();
        const result = await mutateInspiration(env, body);
        return json({ status: "ok", ...result }, 200, cors);
      }

      if (url.pathname === "/api/trigger-daily" && request.method === "POST") {
        const board = await buildDailyBoard(env);
        const js = `window.DAILY_BOARD = ${JSON.stringify(board, null, 2)};\n`;
        await writeToGithub(env, "feishu_data/daily_board.js", js);
        return json({ status: "ok", date: board.date, written: "feishu_data/daily_board.js" }, 200, cors);
      }

      return json({ status: "error", message: "Not found" }, 404, cors);
    } catch (error) {
      console.error(error);
      return json(
        { status: "error", message: error.message || "服务器处理失败" },
        500,
        cors,
      );
    }
  },

  // 每日定时（由 wrangler.jsonc 的 triggers.crons 触发，UTC 01:00 = 北京时间 09:00）：
  // 从飞书「每日表格」拉取今天的行，生成 feishu_data/daily_board.js 并写回 GitHub Pages 仓库。
  // 这样「今日安排 / 灵感宝箱 / 备忘」不再依赖本地 Mac 与代理，云端定时即可更新。
  async scheduled(event, env) {
    try {
      const board = await buildDailyBoard(env);
      const js = `window.DAILY_BOARD = ${JSON.stringify(board, null, 2)};\n`;
      await writeToGithub(env, "feishu_data/daily_board.js", js);
      console.log("daily board written:", board.date);
    } catch (err) {
      console.error("scheduled daily-board failed:", err);
    }
  },
};

function corsHeaders(origin, env) {
  const allowed = new Set([
    env.SITE_ORIGIN,
    "http://localhost:3847",
    "http://127.0.0.1:3847",
  ]);
  return {
    "Access-Control-Allow-Origin": allowed.has(origin) ? origin : env.SITE_ORIGIN,
    "Access-Control-Allow-Headers": "Content-Type, X-Dudu-Sync-Key",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "Cache-Control": "no-store",
  };
}

function json(value, status, headers) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

function isAuthorized(request, env) {
  // 用户的同步口令即命名空间：任意 ≥16 位口令都被接受，作为各自独立的数据分区。
  const supplied = (request.headers.get("X-Dudu-Sync-Key") || "").trim();
  return supplied.length >= 16;
}

async function getTenantToken(env) {
  const response = await fetch(`${FEISHU_API}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      app_id: env.FEISHU_APP_ID,
      app_secret: env.FEISHU_APP_SECRET,
    }),
  });
  const data = await response.json();
  if (!response.ok || data.code !== 0) {
    throw new Error(`飞书授权失败：${data.msg || response.status}`);
  }
  return data.tenant_access_token;
}

async function readSheet(env, token) {
  const range = `${env.SHEET_ID}!${SHEET_RANGE}`;
  const response = await fetch(
    `${FEISHU_API}/sheets/v2/spreadsheets/${env.SPREADSHEET_TOKEN}/values/${range}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const data = await response.json();
  if (!response.ok || data.code !== 0) {
    throw new Error(`读取飞书 Sheet 失败：${data.msg || response.status}`);
  }
  return data.data?.valueRange?.values || [];
}

// 🔥 12/2：读单个单元格。move-plan 必须在写入「明天」前重新读这一格，
// 否则连续点几次「→明天」时，后一次会拿请求开始时的旧快照覆盖前一次刚追加的行。
async function readCell(env, token, column, rowNumber) {
  const range = `${env.SHEET_ID}!${column}${rowNumber}:${column}${rowNumber}`;
  const response = await fetch(
    `${FEISHU_API}/sheets/v2/spreadsheets/${env.SPREADSHEET_TOKEN}/values/${range}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const data = await response.json();
  if (!response.ok || data.code !== 0) {
    throw new Error(`读取飞书单元格失败：${data.msg || response.status}`);
  }
  const values = data.data?.valueRange?.values || [];
  return values.length && values[0].length ? values[0][0] : "";
}

async function updateCell(env, token, column, rowNumber, value) {
  const range = `${env.SHEET_ID}!${column}${rowNumber}:${column}${rowNumber}`;
  const response = await fetch(
    `${FEISHU_API}/sheets/v2/spreadsheets/${env.SPREADSHEET_TOKEN}/values`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        valueRange: { range, values: [[value]] },
      }),
    },
  );
  const data = await response.json();
  if (!response.ok || data.code !== 0) {
    throw new Error(`写入飞书 Sheet 失败：${data.msg || response.status}`);
  }
}

// 以富文本（带样式）方式写入单元格，用于保留 / 设置删除线（划线）等样式。
// 🔥 11/30：sheets/v2/values 只接受普通值，写裸段数组会丢样式、写 rich_text 对象报
// "invalid cell type"。支持逐段删除线的是 sheet_ai 的 set_cell_range 工具接口
// （lark-cli +cells-set 内部就走这里），input 是 JSON 字符串。
async function updateCellRich(env, token, column, rowNumber, segments) {
  const input = JSON.stringify({
    cells: [[{ rich_text: segments }]],
    excel_id: env.SPREADSHEET_TOKEN,
    range: `${column}${rowNumber}:${column}${rowNumber}`,
    sheet_id: env.SHEET_ID,
  });
  const response = await fetch(
    `${FEISHU_API}/sheet_ai/v2/spreadsheets/${env.SPREADSHEET_TOKEN}/tools/invoke_write`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ input, tool_name: "set_cell_range" }),
    },
  );
  const data = await response.json();
  if (!response.ok || data.code !== 0) {
    throw new Error(`写入飞书 Sheet 失败：${data.msg || response.status}`);
  }
}

// 把 [{ text, struck }] 行数组按编号写入单元格，struck 为 true 的行加删除线样式（划线）。
async function writeLinesRich(env, token, column, rowNumber, lines) {
  const segments = [];
  lines.forEach((lineObj, idx) => {
    segments.push({
      type: "text",
      text: `${idx + 1}.${lineObj.text}`,
      style: lineObj.struck === true ? { font_line: "line-through" } : {},
    });
    if (idx < lines.length - 1) {
      segments.push({ type: "text", text: "\n", style: {} });
    }
  });
  await updateCellRich(env, token, column, rowNumber, segments);
}

function shanghaiToday() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
  };
}

function cellText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((segment) => {
        if (typeof segment !== "object" || segment == null) return segment;
        if (Array.isArray(segment.rich_text)) return cellText(segment.rich_text);
        return segment.text || "";
      })
      .join("");
  }
  return String(value);
}

function dateCellMatches(value, today) {
  if (typeof value === "number") {
    const date = new Date(Date.UTC(1899, 11, 30 + Math.trunc(value)));
    return (
      date.getUTCFullYear() === today.year &&
      date.getUTCMonth() + 1 === today.month &&
      date.getUTCDate() === today.day
    );
  }
  const text = cellText(value);
  return [
    `${today.month}月${today.day}日`,
    `${today.month}/${today.day}`,
    `${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`,
    `${today.year}/${today.month}/${today.day}`,
  ].some((pattern) => text.includes(pattern));
}

function findTodayRow(rows) {
  const today = shanghaiToday();
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.length && dateCellMatches(rows[index][0], today)) {
      return { rowNumber: index + 1, row: rows[index], today };
    }
  }
  throw new Error("飞书 Sheet 中没有找到今天的日期行");
}

function shanghaiDateKey(date) {
  return `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

function dateCellKey(value, today) {
  if (typeof value === "number") {
    const date = new Date(Date.UTC(1899, 11, 30 + Math.trunc(value)));
    return date.toISOString().slice(0, 10);
  }

  const text = cellText(value);
  let match = text.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/);
  let year;
  let month;
  let day;
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = text.match(/(\d{1,2})月(\d{1,2})日|(\d{1,2})\/(\d{1,2})/);
    if (!match) return "";
    year = today.year;
    month = Number(match[1] || match[3]);
    day = Number(match[2] || match[4]);
    const tentative = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (tentative > shanghaiDateKey(today)) year -= 1;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function findPreviousRow(rows, today) {
  const todayKey = shanghaiDateKey(today);
  let previous = null;
  for (let index = 0; index < rows.length; index += 1) {
    const key = dateCellKey(rows[index]?.[0], today);
    if (!key || key >= todayKey) continue;
    if (!previous || key > previous.dateKey) {
      previous = { rowNumber: index + 1, row: rows[index], dateKey: key };
    }
  }
  return previous;
}

function parseLines(value) {
  return cellText(value)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) =>
      line
        .replace(/^\d+[.、）)\-\s]+/, "")
        .replace(/^[❶❷❸❹❺❻❼❽❾❿]+\s*/, "")
        .trim(),
    );
}

function serializeLines(lines) {
  return lines.map((line, index) => `${index + 1}.${line}`).join("\n");
}

function displayText(type, value) {
  if (type !== "inspiration") return value;
  return value.replace(/^💡\s*/, "").trim();
}

function storedText(type, value) {
  const clean = value.trim();
  return type === "inspiration" ? `💡 ${clean}` : clean;
}

// 去掉行首编号（1. / ❶ / 1、等），保留标记（💡）与正文
function stripLeadingNumber(raw) {
  return String(raw)
    .replace(/^\d+[.、）)\-\s]+/, "")
    .replace(/^[❶❷❸❹❺❻❼❽❾❿]+\s*/, "")
    .trim();
}

// 将单元格原始值归一化为 {text, strike} 段列表。
// 🔥 11/30：飞书富文本段的删除线字段是 style.font_line='line-through'；
// 旧代码只读 segmentStyle.strikeThrough，导致写入后自己读不回划线状态。
// 同时兼容 v2 老格式与客户段数组，避免历史数据读不出来。
function normalizeSegments(value) {
  if (value == null) return [];
  if (typeof value === "string") return [{ text: value, strike: false }];
  if (Array.isArray(value)) {
    return value.map((seg) => {
      if (typeof seg === "string") return { text: seg, strike: false };
      const rich = (seg && seg.rich_text) ? seg.rich_text : null;
      if (Array.isArray(rich)) {
        return rich.map((r) => ({
          text: (r && typeof r.text === "string") ? r.text : "",
          strike: Boolean(r && r.style && r.style.font_line === "line-through"),
        }));
      }
      const segmentStyle = (seg && seg.segmentStyle) ? seg.segmentStyle : {};
      const style = (seg && seg.style) ? seg.style : {};
      const strike = Boolean(segmentStyle.strikeThrough) || Boolean(segmentStyle.strike)
        || style.font_line === "line-through";
      return { text: seg && typeof seg.text === "string" ? seg.text : "", strike };
    }).flat();
  }
  return [{ text: String(value), strike: false }];
}

// 把一列单元格值按行拆分，返回 [{ raw, struck }]。
// raw 保留原始行文本（含编号与 💡 标记），struck 表示该行是否被飞书划线（删除线）。
function getColumnLinesWithStyle(value) {
  const segments = normalizeSegments(value);
  const lines = [];
  let cur = { text: "", struck: false };
  for (const seg of segments) {
    const parts = String(seg.text).split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        lines.push(cur);
        cur = { text: "", struck: false };
      }
      if (parts[i].length) {
        cur.text += parts[i];
        if (seg.strike) cur.struck = true;
      }
    }
  }
  lines.push(cur);
  return lines
    .filter((l) => l.text.trim().length)
    .map((l) => ({ raw: l.text.trim(), struck: l.struck }));
}

function listItems(rowNumber, row, date = shanghaiToday()) {
  const items = [];
  for (const [type, config] of Object.entries(TYPE_CONFIG)) {
    const lines = getColumnLinesWithStyle(row[config.index]);
    lines.forEach((lineObj, sourceIndex) => {
      const cleaned = stripLeadingNumber(lineObj.raw);
      if (type === "inspiration" && !cleaned.startsWith(config.marker)) return;
      const display = displayText(type, cleaned);
      if (!display) return;
      items.push({
        id: `live_${rowNumber}_${config.column}_${sourceIndex}`,
        date: `${date.month}月${date.day}日`,
        type,
        text: display,
        done: lineObj.struck,
        sourceIndex,
      });
    });
  }
  return items;
}

// 跨天延续（只读，绝不写回飞书）：
// 把「昨天没划掉」的任务/灵感继续带出来展示——网站侧本来就靠 dudu_jots 跨天保留，
// 无需再复制进今天这行的飞书单元格。否则会违反「写回一次就不再重复写」的规则，
// 导致周五的临时任务被复制进周六的飞书行（2026-09-19 修复）。
// 划掉延续项时，Worker 按 text 反查到它原本所在的行（昨天）并在该行划线，而非复制到今天再划。
async function readTodayInspirations(env) {
  const token = await getTenantToken(env);
  const rows = await readSheet(env, token);
  const current = findTodayRow(rows);
  const items = listItems(current.rowNumber, current.row, current.today);
  const previous = findPreviousRow(rows, current.today);
  if (previous) {
    // 用「今天」作为日期，使延续项在网站侧按当天逻辑展示；id 仍指向它原本所在的行，
    // 这样划掉时 Worker 能精准定位到原行划线，而不是今天这行。
    const prevItems = listItems(previous.rowNumber, previous.row, current.today)
      .filter((it) => !it.done);
    const seen = new Set(items.map((it) => `${it.type}:${it.text}`));
    for (const it of prevItems) {
      const key = `${it.type}:${it.text}`;
      if (!seen.has(key)) { items.push(it); seen.add(key); }
    }
  }
  return {
    date: `${current.today.month}月${current.today.day}日`,
    row: current.rowNumber,
    rolled: 0,
    items,
  };
}

// ===== 今日安排（C 列 = index 2）专用：格式「1.任务 / ✅1.任务 / ❌1.任务」 =====
// 归一化任务文本：去掉 ✅/❌ 与行首编号，用于跨数据源匹配（与前端 cleanTaskText 一致）。
function planLineText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[✅❌]/g, '')
    .replace(/^\s*\d+[.、：:）)\-\s]+/, '')
    .trim();
}
// 解析 C 列单元格为 [{raw, text}]，raw 保留原始行（含标记），text 为归一化文本。
function parsePlanCell(value) {
  const text = cellText(value);
  if (!text) return [];
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((raw) => ({
    raw,
    text: planLineText(raw),
  }));
}
// 重建 C 列：保留每行的 ✅/❌ 前缀，按当前顺序重新编号。
function reindexPlanLines(lines) {
  return lines.map((line, i) => {
    let raw = String(line.raw == null ? '' : line.raw).trim();
    let prefix = '';
    const marked = /^([✅❌]\s*)/.exec(raw);
    if (marked) { prefix = marked[1]; raw = raw.slice(marked[0].length); }
    raw = raw.replace(/^\s*\d+[.、：:）)\-\s]+/, '').trim();
    return prefix + (i + 1) + '.' + raw;
  }).join('\n');
}
// 按指定日期找行（dateCellMatches 只认今天；这里要找「明天」）。
function findRowByDate(rows, date) {
  for (let i = 0; i < rows.length; i += 1) {
    if (!rows[i] || !rows[i].length) continue;
    const v = rows[i][0];
    if (typeof v === 'number') {
      const d = new Date(Date.UTC(1899, 11, 30 + Math.trunc(v)));
      if (d.getUTCFullYear() === date.year && d.getUTCMonth() + 1 === date.month && d.getUTCDate() === date.day) {
        return { rowNumber: i + 1, row: rows[i] };
      }
    } else {
      const text = cellText(v);
      const patterns = [
        `${date.month}月${date.day}日`, `${date.month}/${date.day}`,
        `${date.year}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`,
        `${date.year}/${date.month}/${date.day}`,
      ];
      if (patterns.some((pt) => text.includes(pt))) return { rowNumber: i + 1, row: rows[i] };
    }
  }
  return null;
}
function shanghaiNextDay(date) {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// ===== 🔥 12/2 根治：C 列任务的隐藏 H 列稳定 ID =====
// H 单元格与 C 单元格逐行对齐：第 n 行 C 任务 ↔ 第 n 行 H 的 p_日期_随机ID。
// 任务身份不再靠「日期+序号+文本」猜；完成态 ✅ 也按 ID 定位到那一行修改。
function planIdDateKey() {
  const t = shanghaiToday();
  return `${t.year}${String(t.month).padStart(2, '0')}${String(t.day).padStart(2, '0')}`;
}
function newPlanId() {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 6);
  return `p_${planIdDateKey()}_${rand}`;
}
function isValidPlanId(id) {
  return /^p_\d{8}_[0-9a-f]{6}$/.test(String(id || ''));
}
// 解析 C 列 + H 列；id 与 raw 按行号对齐。旧数据没有 H 时 id 为空，由 ensurePlanIds 自愈补上。
function parsePlanCellWithIds(cValue, hValue) {
  const text = cellText(cValue);
  if (!text) return [];
  const ids = cellText(hValue || '').split('\n').map((s) => s.trim());
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((raw, i) => ({
    raw,
    text: planLineText(raw),
    id: isValidPlanId(ids[i]) ? ids[i] : '',
    done: raw.includes('✅'),
    cancelled: raw.includes('❌'),
  }));
}
function planCellIds(lines) {
  return lines.map((l) => (isValidPlanId(l.id) ? l.id : '')).join('\n');
}
function ensurePlanIds(lines) {
  let changed = false;
  lines.forEach((line) => {
    if (!isValidPlanId(line.id)) { line.id = newPlanId(); changed = true; }
  });
  return changed;
}
function findPlanIndex(lines, id, text) {
  if (isValidPlanId(id)) {
    const byId = lines.findIndex((l) => l.id === id);
    if (byId >= 0) return byId;
  }
  const norm = planLineText(text || '');
  return lines.findIndex((l) => l.text === norm);
}
function setPlanLineDone(raw, done) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^✅\s*/, '');
  if (done) {
    s = s.replace(/^❌\s*/, '').replace(/^\s*\d+[.、：:）)\-\s]+/, '').trim();
    return `✅${s}`;
  }
  // 取消勾选时保留 ❌ 取消态；reindexPlanLines 会重新补编号。
  return s;
}
async function readPlanCell(env, token, rowNumber) {
  const [c, h] = await Promise.all([
    readCell(env, token, 'C', rowNumber),
    readCell(env, token, 'H', rowNumber),
  ]);
  return parsePlanCellWithIds(c, h);
}

function assertType(type) {
  if (!TYPE_CONFIG[type]) throw new Error(`不支持的分类：${type}`);
}

function parseItemId(id) {
  const match = /^live_(\d+)_([DEFG])_(\d+)$/.exec(id || "");
  if (!match) throw new Error("记录标识无效，请刷新后重试");
  return {
    rowNumber: Number(match[1]),
    column: match[2],
    sourceIndex: Number(match[3]),
  };
}

async function mutateInspiration(env, body) {
  const action = body.action || "create";
  const token = await getTenantToken(env);
  const rows = await readSheet(env, token);
  const { rowNumber, row, today } = findTodayRow(rows);

  // 🔥 11/30 新需求：今日安排（C 列计划任务）的「新增 / 移到明天」。
  // 这两个动作直接操作 C 列，不经过 TYPE_CONFIG（D/E/F/G 是灵感宝箱，互不干扰）。
  // 🔥 12/2 根治：一次性给今天/明天的现有 C 列任务补 H 列稳定 ID。
  // 只写 H 列，不改用户可见的 C 列文字；补完前端才切换为按 ID 同步。
  if (action === "backfill-plan-ids") {
    const next = shanghaiNextDay(today);
    const nextRow = findRowByDate(rows, next);
    const targets = [{ rowNumber, label: "today" }];
    if (nextRow) targets.push({ rowNumber: nextRow.rowNumber, label: "tomorrow" });
    let backfilled = 0;
    const ids = {};
    for (const target of targets) {
      const lines = await readPlanCell(env, token, target.rowNumber);
      const changed = ensurePlanIds(lines);
      if (changed) {
        await updateCell(env, token, "H", target.rowNumber, planCellIds(lines));
        const verify = await readPlanCell(env, token, target.rowNumber);
        if (verify.length !== lines.length || verify.some((l, i) => l.id !== lines[i].id)) {
          throw new Error(`H 列回读校验失败（${target.label}），请重试`);
        }
        backfilled += lines.length;
      }
      ids[target.label] = lines.map((l) => ({ text: l.text, id: l.id }));
    }
    return { backfilled, ids };
  }

  // 🔥 12/2 根治：计划中心勾选/取消按稳定 ID 改 C 列行首 ✅，只动那一行。
  if (action === "plan-done" || action === "plan-undone") {
    const done = action === "plan-done";
    const id = String(body.id || "");
    let result = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const lines = await readPlanCell(env, token, rowNumber);
        const idx = findPlanIndex(lines, id, body.text);
        if (idx < 0) throw new Error("今天的任务里没有找到这条，请刷新后重试");
        lines[idx].raw = setPlanLineDone(lines[idx].raw, done);
        lines[idx].done = done;
        await updateCell(env, token, "C", rowNumber, reindexPlanLines(lines));
        const verify = await readPlanCell(env, token, rowNumber);
        const hit = verify.find((l) => (isValidPlanId(id) ? l.id === id : l.text === planLineText(body.text)));
        if (hit && hit.done === done) {
          result = { id: hit.id || id, done, text: hit.text };
          break;
        }
      } catch (e) {
        lastErr = e;
      }
    }
    if (!result) throw lastErr || new Error("写入完成态失败，请稍后重试");
    return result;
  }

  // 🔥 12/2 根治：按稳定 ID 删除今日安排，同时删 C 行和 H 行。
  if (action === "plan-delete") {
    // target='tomorrow' 供回归测试/误移撤回使用；默认是今天。
    const next = shanghaiNextDay(today);
    const nextRow = findRowByDate(rows, next);
    const targetRowNumber = (body.target === "tomorrow" && nextRow) ? nextRow.rowNumber : rowNumber;
    let deleted = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const lines = await readPlanCell(env, token, targetRowNumber);
        const idx = findPlanIndex(lines, body.id, body.text);
        if (idx < 0) throw new Error("任务里没有找到这条，请刷新后重试");
        const removed = lines[idx];
        lines.splice(idx, 1);
        await updateCell(env, token, "H", targetRowNumber, planCellIds(lines));
        await updateCell(env, token, "C", targetRowNumber, reindexPlanLines(lines));
        const verify = await readPlanCell(env, token, targetRowNumber);
        const stillThere = verify.some((l) => (
          isValidPlanId(removed.id) ? l.id === removed.id : l.text === removed.text
        ));
        if (!stillThere) { deleted = removed; break; }
      } catch (e) {
        lastErr = e;
      }
    }
    if (!deleted) throw lastErr || new Error("删除任务失败，请稍后重试");
    return {
      deleted: isValidPlanId(deleted.id) ? deleted.id : body.id,
      text: deleted.text,
      target: targetRowNumber === rowNumber ? "today" : "tomorrow",
    };
  }

  if (action === "create-plan") {
    const text = String(body.text || "").trim();
    if (!text) throw new Error("内容不能为空");
    const wantedId = isValidPlanId(body.id) ? String(body.id) : newPlanId();
    let created = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const lines = await readPlanCell(env, token, rowNumber);
        ensurePlanIds(lines);
        if (lines.some((l) => l.id === wantedId)) {
          created = { id: wantedId, text, date: `${today.month}月${today.day}日` };
          break;
        }
        lines.push({ raw: text, text: planLineText(text), id: wantedId, done: false, cancelled: false });
        await updateCell(env, token, "H", rowNumber, planCellIds(lines));
        await updateCell(env, token, "C", rowNumber, reindexPlanLines(lines));
        const verify = await readPlanCell(env, token, rowNumber);
        const pos = verify.findIndex((l) => l.id === wantedId && l.text === planLineText(text));
        if (pos >= 0) {
          created = { id: wantedId, text, date: `${today.month}月${today.day}日`, sourceIndex: pos };
          break;
        }
      } catch (e) {
        lastErr = e;
      }
    }
    if (!created) throw lastErr || new Error("写入今日安排失败，请稍后重试");
    return { item: created };
  }

  if (action === "move-plan") {
    const text = String(body.text || "").trim();
    if (!text) throw new Error("内容不能为空");
    const next = shanghaiNextDay(today);
    const nextRow = findRowByDate(rows, next);
    if (!nextRow) throw new Error(`飞书里没有找到明天（${next.month}月${next.day}日）的日期行`);
    const id = String(body.id || "");
    let moved = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const todayLines = await readPlanCell(env, token, rowNumber);
        const idx = findPlanIndex(todayLines, id, text);
        if (idx < 0) throw new Error("今天的任务里没有找到这条，请刷新后重试");
        const item = todayLines[idx];
        const movedId = isValidPlanId(item.id) ? item.id : newPlanId();

        // 先写「明天」：每次都重读 C+H，写后回读校验；确认成功才删今天。
        const nextLines = await readPlanCell(env, token, nextRow.rowNumber);
        ensurePlanIds(nextLines);
        if (!nextLines.some((l) => l.id === movedId && l.text === item.text)) {
          nextLines.push({ raw: item.text, text: item.text, id: movedId, done: false, cancelled: false });
          await updateCell(env, token, "H", nextRow.rowNumber, planCellIds(nextLines));
          await updateCell(env, token, "C", nextRow.rowNumber, reindexPlanLines(nextLines));
        }
        const verifyNext = await readPlanCell(env, token, nextRow.rowNumber);
        if (!verifyNext.some((l) => l.id === movedId && l.text === item.text)) {
          throw new Error("写入明天失败，请稍后重试");
        }

        // 明天确认写进去了，再重读并从今天删除 C+H，避免删错行。
        const freshToday = await readPlanCell(env, token, rowNumber);
        const freshIdx = findPlanIndex(freshToday, movedId, item.text);
        if (freshIdx >= 0) {
          freshToday.splice(freshIdx, 1);
          await updateCell(env, token, "H", rowNumber, planCellIds(freshToday));
          await updateCell(env, token, "C", rowNumber, reindexPlanLines(freshToday));
        }
        const verifyToday = await readPlanCell(env, token, rowNumber);
        if (!verifyToday.some((l) => l.text === item.text && l.id === movedId)) {
          moved = { moved: true, id: movedId, text: item.text, to: `${next.month}月${next.day}日` };
          break;
        }
      } catch (e) {
        lastErr = e;
      }
    }
    if (!moved) throw lastErr || new Error("移到明天失败，请稍后重试");
    return moved;
  }

  if (action === "create") {
    const type = body.type || "inspiration";
    const text = String(body.text || "").trim();
    assertType(type);
    if (!text) throw new Error("内容不能为空");
    const config = TYPE_CONFIG[type];
    // 🔥 11/30 修复「新增条目自动划线」：
    // 过去用 updateCell 写纯文本，会丢掉已有行的逐段删除线；更糟的是单元格里
    // 历史遗留的整格 line-through 样式不会被清除，新增行跟着一起显示划线。
    // 改为 writeLinesRich：保留旧行各自的 struck 状态，新行明确 struck:false。
    const lines = getColumnLinesWithStyle(row[config.index]).map((l) => ({
      text: stripLeadingNumber(l.raw),
      struck: l.struck === true,
    }));
    lines.push({ text: storedText(type, text), struck: false });
    await writeLinesRich(env, token, config.column, rowNumber, lines);
    return {
      item: {
        id: `live_${rowNumber}_${config.column}_${lines.length - 1}`,
        date: `${today.month}月${today.day}日`,
        type,
        text,
        sourceIndex: lines.length - 1,
      },
    };
  }

  // 🔥 12/11「临时任务 → 长期任务(备忘)」独立动作：
  // 把 E 列那条临时任务删掉，并在「移动当天」D 列追加一条无💡备忘（=备忘提醒，不是灵感）。
  // 源行按「原日期 + 文本」定位（历史行也找得到），目标行按 movedDate 定位；不再假设源/目标都是今天。
  // 完全独立于下方 done/undone/delete/reclassify 的共用定位逻辑，不碰 inspiration 类型。
  // 先写 D 再删 E：任一步失败都可安全重试，重复执行不会重复添加。
  if (action === "move-to-memo") {
    const text = String(body.text || "").trim();
    if (!text) throw new Error("内容不能为空");
    const srcColumn = "E", srcIndex3 = 4;
    const dstColumn = "D", dstIndex3 = 3;
    const norm = stripLeadingNumber(text).trim();
    const sameText = (value) => stripLeadingNumber(value).replace(/^[✅❌]\s*/, "").trim() === norm;

    // 目标行：用户点「移入长期任务」的那一天（movedDate）；缺省仍写今天。
    let targetRowNumber = rowNumber;
    const movedDate = String(body.movedDate || "").trim();
    if (movedDate) {
      const movedKey = dateCellKey(movedDate, today);
      if (movedKey) {
        const found = rows.findIndex((r) => dateCellKey(r?.[0], today) === movedKey);
        if (found >= 0) targetRowNumber = found + 1;
      }
    }

    // 源行：优先用 live_<行号>_E_<序号> 精确定位；否则按 body.date 找 A 列日期行，再按文本找行内条目。
    let sourceRowNumber = -1;
    let sourceIndex = -1;
    if (body.id) {
      try {
        const parsed = parseItemId(body.id);
        if (parsed.column === srcColumn && parsed.rowNumber >= 1 && parsed.rowNumber <= rows.length) {
          sourceRowNumber = parsed.rowNumber;
          const lines = getColumnLinesWithStyle(rows[sourceRowNumber - 1]?.[srcIndex3]);
          if (parsed.sourceIndex >= 0 && parsed.sourceIndex < lines.length && sameText(lines[parsed.sourceIndex].raw)) {
            sourceIndex = parsed.sourceIndex;
          }
        }
      } catch (e) { sourceRowNumber = -1; sourceIndex = -1; }
    }
    if (sourceIndex < 0) {
      const sourceKey = body.date ? dateCellKey(String(body.date), today) : "";
      const candidates = [];
      for (let i = 0; i < rows.length; i += 1) {
        if (sourceKey && dateCellKey(rows[i]?.[0], today) !== sourceKey) continue;
        const lines = getColumnLinesWithStyle(rows[i]?.[srcIndex3]);
        lines.forEach((l, idx) => {
          if (sameText(l.raw)) candidates.push({ row: i + 1, index: idx, struck: l.struck });
        });
      }
      // 同日同文本优先未划线那条；找不到日期就要求全表唯一，避免误删别的行。
      const unstruck = candidates.filter((c) => !c.struck);
      const pick = unstruck.length === 1 ? unstruck[0] : (candidates.length === 1 ? candidates[0] : null);
      if (pick) {
        sourceRowNumber = pick.row;
        sourceIndex = pick.index;
      } else if (candidates.length > 1) {
        throw new Error("找到多条同名临时任务，请刷新后再试");
      }
    }

    // 先写目标 D 列：已有无💡备忘则跳过（重试幂等），否则追加。
    const freshRows = await readSheet(env, token);
    const freshTargetRow = freshRows[targetRowNumber - 1] || [];
    let dLines = getColumnLinesWithStyle(freshTargetRow[dstIndex3]).map((l) => ({
      text: stripLeadingNumber(l.raw),
      struck: l.struck === true,
    }));
    const dHasBefore = dLines.some((l) => {
      const clean = stripLeadingNumber(l.text).replace(/^💡\s*/, "").trim();
      return !clean.startsWith("💡") && clean === norm;
    });
    // 源行找不到时，只有「D 列本来就已有这条备忘」才算安全重试；否则绝不能只写 D 不删 E。
    if (sourceRowNumber < 0) {
      if (dHasBefore) return { status: "ok", moved: text, row: targetRowNumber, already: true };
      throw new Error("找不到原来的临时任务，请刷新后重试");
    }
    if (!dHasBefore) {
      dLines.push({ text: text, struck: false });
      await writeLinesRich(env, token, dstColumn, targetRowNumber, dLines);
    }

    // 再删源 E 列：重新读一次，避免刚写入 D 后快照过期；源已不在则视为已移动（只补写 D 的场景）。
    const preDeleteRows = await readSheet(env, token);
    const preDeleteRow = preDeleteRows[sourceRowNumber - 1] || [];
    const eLines = getColumnLinesWithStyle(preDeleteRow[srcIndex3]);
    let deleteIndex = -1;
    if (sourceIndex >= 0 && sourceIndex < eLines.length && sameText(eLines[sourceIndex].raw)) {
      deleteIndex = sourceIndex;
    } else {
      deleteIndex = eLines.findIndex((l) => sameText(l.raw));
    }
    if (deleteIndex < 0) {
      // 源行已删但 D 列刚补写成功：幂等返回。
      const checkRows = await readSheet(env, token);
      const checkD = parseLines((checkRows[targetRowNumber - 1] || [])[dstIndex3]);
      const restored = checkD.some((t) => {
        const clean = stripLeadingNumber(t).replace(/^💡\s*/, "").trim();
        return !clean.startsWith("💡") && clean === norm;
      });
      if (restored) return { status: "ok", moved: text, sourceRow: sourceRowNumber, row: targetRowNumber, already: true };
      throw new Error("找不到原来的临时任务，请刷新后重试");
    }
    const eRebuilt = eLines
      .filter((_, i) => i !== deleteIndex)
      .map((l) => ({ text: stripLeadingNumber(l.raw), struck: l.struck === true }));
    await writeLinesRich(env, token, srcColumn, sourceRowNumber, eRebuilt);

    // 回读校验：目标 D 有无💡备忘；源 E 该条已删（按行数减少判断，同名不误伤）。
    const verifyRows = await readSheet(env, token);
    const eAfter = getColumnLinesWithStyle((verifyRows[sourceRowNumber - 1] || [])[srcIndex3]);
    const dAfter = parseLines((verifyRows[targetRowNumber - 1] || [])[dstIndex3]);
    const eGone = eAfter.length === eLines.length - 1;
    const dHas = dAfter.some((t) => {
      const clean = stripLeadingNumber(t).replace(/^💡\s*/, "").trim();
      return !clean.startsWith("💡") && clean === norm;
    });
    if (!eGone || !dHas) throw new Error("回读校验失败（E列未删或D列未写入），请重试");
    return { status: "ok", moved: text, sourceRow: sourceRowNumber, row: targetRowNumber };
  }

  // 跨天延续项可能位于「昨天」行：按 id 定位到对应行（今天或昨天），不再强制只能改今天。
  // 这样周五延续到周六的临时任务，在周六划掉时能精准落到周五那行划线，而非复制到周六再划。
  const previous = findPreviousRow(rows, today);
  let targetRowNumber = rowNumber;
  let targetRowObj = row;
  let srcColumn = null;
  let srcIndex = -1;
  if (body.id) {
    try {
      const parsed = parseItemId(body.id);
      srcColumn = parsed.column;
      srcIndex = parsed.sourceIndex;
      if (parsed.rowNumber === rowNumber) { targetRowNumber = rowNumber; targetRowObj = row; }
      else if (previous && parsed.rowNumber === previous.rowNumber) { targetRowNumber = previous.rowNumber; targetRowObj = previous.row; }
      else { srcColumn = null; srcIndex = -1; } // 既非今天也非昨天：交给 type/text 兜底
    } catch (e) { srcColumn = null; srcIndex = -1; }
  }
  // 分类：优先用 id 解析出的列，否则用前端传入的 type
  let oldType = srcColumn
    ? Object.keys(TYPE_CONFIG).find((t) => TYPE_CONFIG[t].column === srcColumn)
    : (body.type && TYPE_CONFIG[body.type] ? body.type : null);
  if (!oldType) throw new Error("记录分类无效");
  const oldConfig = TYPE_CONFIG[oldType];
  const oldLines = parseLines(targetRowObj[oldConfig.index]);

  if (action === "done" || action === "undone") {
    const struck = action === "done";
    let lines = getColumnLinesWithStyle(targetRowObj[oldConfig.index]);
    let idx = srcIndex;
    // 兜底：按 text 在「今天 + 昨天」行里找未划掉的匹配项（跨天延续项原本所在的行）
    if (idx < 0) {
      const norm = stripLeadingNumber(displayText(oldType, body.text || "")).trim();
      const candidates = [{ rn: rowNumber, lines: getColumnLinesWithStyle(row[oldConfig.index]) }];
      if (previous) candidates.push({ rn: previous.rowNumber, lines: getColumnLinesWithStyle(previous.row[oldConfig.index]) });
      for (const c of candidates) {
        const found = c.lines.findIndex((l) => !l.struck && stripLeadingNumber(l.raw).trim() === norm);
        if (found >= 0) { targetRowNumber = c.rn; lines = c.lines; idx = found; break; }
      }
    }
    if (idx < 0) throw new Error("记录已经变化，请刷新后重试");
    const rebuilt = lines.map((l, i) => ({
      text: stripLeadingNumber(l.raw),
      struck: i === idx ? struck : (l.struck === true),
    }));
    await writeLinesRich(env, token, oldConfig.column, targetRowNumber, rebuilt);
    return { updated: `live_${targetRowNumber}_${oldConfig.column}_${idx}`, done: struck };
  }

  if (action === "delete") {
    if (srcIndex < 0 || srcIndex >= oldLines.length) throw new Error("记录已经变化，请刷新后重试");
    oldLines.splice(srcIndex, 1);
    await updateCell(env, token, oldConfig.column, targetRowNumber, serializeLines(oldLines));
    return { deleted: body.id };
  }

  if (action === "update") {
    const text = String(body.text || "").trim();
    if (!text) throw new Error("内容不能为空");
    if (srcIndex < 0 || srcIndex >= oldLines.length) throw new Error("记录已经变化，请刷新后重试");
    oldLines[srcIndex] = storedText(oldType, text);
    await updateCell(env, token, oldConfig.column, targetRowNumber, serializeLines(oldLines));
    return { updated: body.id };
  }

  if (action === "reclassify") {
    const newType = body.type;
    assertType(newType);
    if (newType === oldType) return { updated: body.id };
    if (srcIndex < 0 || srcIndex >= oldLines.length) throw new Error("记录已经变化，请刷新后重试");
    const text = displayText(oldType, oldLines[srcIndex]);
    oldLines.splice(srcIndex, 1);
    await updateCell(env, token, oldConfig.column, targetRowNumber, serializeLines(oldLines));

    const newConfig = TYPE_CONFIG[newType];
    const freshRows = await readSheet(env, token);
    const freshRow = freshRows[targetRowNumber - 1] || [];
    const newLines = parseLines(freshRow[newConfig.index]);
    newLines.push(storedText(newType, text));
    await updateCell(env, token, newConfig.column, targetRowNumber, serializeLines(newLines));
    return { updated: body.id };
  }

  throw new Error(`不支持的操作：${action}`);
}

// ═══════════════════════════════════════════════════════
// 每日定时抓取：把飞书「每日表格」写成 daily_board.js 写回 GitHub Pages
// ═══════════════════════════════════════════════════════

// UTF-8 安全的 base64（Cloudflare Workers 的 btoa 仅支持 Latin1）
function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// 通过 GitHub Contents API 写回仓库文件（存在则带 sha 更新，不存在则新建）
async function writeToGithub(env, path, content) {
  const token = env.GITHUB_TOKEN;
  if (!token) throw new Error("缺少 GITHUB_TOKEN，无法写回 daily_board.js");
  const repo = env.GITHUB_REPO || "duting51-create/dudu-life-system";
  const branch = env.GITHUB_BRANCH || "main";
  const api = "https://api.github.com";
  const url = `${api}/repos/${repo}/contents/${path}?ref=${branch}`;
  let sha;
  try {
    const head = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "dudu-life-sync-worker",
      },
    });
    if (head.ok) sha = (await head.json()).sha;
  } catch (e) {
    // 新文件：无 sha
  }
  const body = {
    message: `chore: daily board auto-update ${new Date().toISOString()}`,
    content: toBase64(content),
    branch,
  };
  if (sha) body.sha = sha;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
      "User-Agent": "dudu-life-sync-worker",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`GitHub 写回失败 ${res.status}: ${t}`);
  }
  return res.json();
}

// 解析「今日安排」单元格（C 列）为任务项，与 feishu_sync.py 的 parse_tasks 行为一致
function parseTasksJs(value, idValue) {
  const lines = parsePlanCellWithIds(value, idValue);
  return lines.map((line) => {
    const cleaned = line.text;
    const priority = /必须完成|紧急|重要/.test(cleaned)
      ? "high"
      : /考虑|设计|整理/.test(cleaned)
        ? "mid"
        : "low";
    return {
      id: line.id || null,
      text: cleaned,
      done: line.done,
      cancelled: line.cancelled,
      priority,
    };
  });
}

// 把日期单元格归一化为「M月D日」（与 feishu_sync 的 clean_date 输出格式一致）
function cleanDateJs(value) {
  // 🔥 11/12: 飞书 Sheets v2 API 对「日期格式」单元格返回 Excel 序列号（如 46232），
  // 之前直接 cellText 得到 "46232"，导致 daily_board.js 里的 date 全是序列号、
  // 前端 isToday 匹配全部失败。这里按 1899-12-30 基准还原成真实日历日。
  if (typeof value === "number" || (typeof value === "string" && /^\d{5}$/.test(value.trim()))) {
    const serial = Number(value);
    if (Number.isFinite(serial) && serial > 20000 && serial < 80000) {
      const d = new Date(Date.UTC(1899, 11, 30 + Math.trunc(serial)));
      return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
    }
  }
  const text = cellText(value);
  let m = text.match(/(\d{1,2})月(\d{1,2})[日号]?/);
  if (m) return `${Number(m[1])}月${Number(m[2])}日`;
  m = text.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) return `${Number(m[2])}月${Number(m[3])}日`;
  return text.trim();
}

// 扫描所有行，构建灵感宝箱（D=💡灵感 / E=临时任务 / F=今日收获 / G=情绪波动）+ 删除线 done_map
function buildInspirationsJs(rows, today) {
  const items = [];
  const done_map = {};
  const todayStr = `${today.month}月${today.day}日`;
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || !row[0]) continue;
    const dateStr = cleanDateJs(row[0]);
    const memo = cellText(row[3] || "");
    const task = cellText(row[4] || "");
    const harvest = cellText(row[5] || "");
    const mood = cellText(row[6] || "");
    if (!memo && !task && !harvest && !mood) continue;

    const inspLines = memo
      .split("\n")
      .map((l) => l.replace(/^\s*\d+[.、）)\-\s]+/, "").trim())
      .filter((l) => l.startsWith("💡"))
      .map((l) => l.slice(1).trim());
    const inspiration = inspLines.map((t, idx) => `${idx + 1}.${t}`).join("\n");

    // 飞书删除线 = 已完成真相源
    const struckD = getColumnLinesWithStyle(row[3]).filter((l) => l.struck).map((l) => stripLeadingNumber(l.raw).trim());
    const struckE = getColumnLinesWithStyle(row[4]).filter((l) => l.struck).map((l) => stripLeadingNumber(l.raw).trim());
    const struckG = getColumnLinesWithStyle(row[6]).filter((l) => l.struck).map((l) => stripLeadingNumber(l.raw).trim());
    struckD.forEach((l) => { if (l) done_map[`inspiration:${l}`] = true; });
    struckE.forEach((l) => { if (l) done_map[`task:${l}`] = true; });
    struckG.forEach((l) => { if (l) done_map[`mood:${l}`] = true; });

    items.push({ date: dateStr, inspiration, harvest, task, mood });
  }
  // 🔥 11/12: 原 slice(0,30) 取最旧 30 条，新行累积后被挤掉；改为取最近 60 条，
  // 与主脚本 feishu_sync.py 的 [-60:] 保持一致。
  return {
    items: items.slice(-60),
    last_updated: items.length ? items[items.length - 1].date : "",
    today_updated: items.some((it) => it.date === todayStr),
    done_map,
  };
}

// 备忘提醒（D 列非 💡、未划掉，最近 10 条），与 feishu_sync 的 parse_active_memo_lines 一致
function buildMemosJs(rows) {
  const items = [];
  for (let i = rows.length - 1; i >= 1; i -= 1) {
    const row = rows[i];
    if (!row || row.length < 4) continue;
    const dateStr = cleanDateJs(row[0]);
    const lines = getColumnLinesWithStyle(row[3]);
    for (let li = lines.length - 1; li >= 0; li -= 1) {
      const l = lines[li];
      const clean = stripLeadingNumber(l.raw)
        .replace(/^[○◦▪●❖◆🔹🔸1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣9️⃣🔟❶❷❸❹❺❻❼❽❾❿]+\s*/, "")
        .trim();
      if (
        !clean ||
        l.struck ||
        clean.startsWith("💡") ||
        clean.startsWith("🌿全部待做事项") ||
        (clean.startsWith("~~") && clean.endsWith("~~"))
      ) {
        continue;
      }
      items.push({ date: dateStr, text: clean, id: `memo_${i}_${li}` });
    }
    if (items.length >= 10) break;
  }
  return { items: items.slice(0, 10), total: items.length };
}

async function buildDailyBoard(env) {
  const token = await getTenantToken(env);
  const rows = await readSheet(env, token);
  const today = shanghaiToday();
  const todayKey = shanghaiDateKey(today);

  // ⚠️ FAIL-SAFE(2026-09-02): 找不到「今天」的行 = 异常（用户每天都建行），
  // 绝不能用空 items 写 daily_board.js —— 前端 overlay 会拿它覆盖正常的今日安排
  // （9/2 本地 feishu_sync 已发生同款「空覆盖」事故，commit 88ba615→2b867f5）。
  // 抛错 → scheduled() catch → 不写文件 → 线上保留昨天的 daily_board → 前端 date 不匹配不覆盖。
  if (!rows || rows.length < 2) {
    throw new Error(`buildDailyBoard: sheet 无有效数据行 (rows=${rows ? rows.length : 0})，跳过写入`);
  }
  // 今日安排（C 列 = index 2）
  let todayRow = null;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i]?.[0] && dateCellMatches(rows[i][0], today)) {
      todayRow = rows[i];
      break;
    }
  }
  if (!todayRow) {
    throw new Error(`buildDailyBoard: 未找到今天 ${todayKey} 的行，跳过写入（不覆盖已有看板）`);
  }
  const tasks = {
    date: `${today.month}月${today.day}日`,
    items: todayRow ? parseTasksJs(todayRow[2], todayRow[7]) : [],
    raw_text: todayRow ? cellText(todayRow[2]) : "",
    tasks: [],
    raw_tasks_text: "",
  };
  tasks.tasks = tasks.items.slice();
  tasks.raw_tasks_text = tasks.raw_text;

  const inspirations = buildInspirationsJs(rows, today);
  const memos = buildMemosJs(rows);

  return {
    updated_at: new Date().toISOString(),
    date: todayKey,
    source: "cloudflare-worker",
    tasks,
    inspirations,
    memos,
  };
}
