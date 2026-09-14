/**
 * z.ai / GLM — quota dashboard.
 * Bun + @starfederation/datastar-sdk. Состояние хранится в state.json.
 *   bun server.ts              — поднять сервер (PORT=3001 по умолчанию)
 *   bun server.ts --self-check — встроенные проверки
 */
import { ServerSentEventGenerator } from "@starfederation/datastar-sdk/web";
import { readFile, writeFile } from "node:fs/promises";

const PORT = Number(process.env.PORT ?? 3001);
const STATE_FILE = new URL("./state.json", import.meta.url);
// Quota-endpoint один и тот же на обоих регионах, но ключ региона не работает
// на чужом хосте («当前用户不存在» — user does not exist) → пробуем оба хоста.
// ponytail:_regions api.z.ai (глобал) → open.bigmodel.cn (CN); coding-ключи используют тот же monitor.
const QUOTA_HOSTS = ["https://api.z.ai", "https://open.bigmodel.cn"];
const QUOTA_PATH = "/api/monitor/usage/quota/limit";

// --- типы ---------------------------------------------------------------------

type QuotaResult = { ok: boolean; status: number; body: unknown; checkedAt: number };
type State = { keys: string[]; selected: string; results: Record<string, QuotaResult> };

const emptyState = (): State => ({ keys: [], selected: "", results: {} });

// --- чистая логика (тестируется в --self-check) -------------------------------

export const parseKeys = (text: unknown): string[] =>
  typeof text === "string"
    ? text.split(/\r?\n/).map((k) => k.trim()).filter(Boolean)
    : [];

// Массовый импорт: строка TSV «ключ<TAB>провайдер<TAB>план<TAB>статус<TAB>путь» (или просто ключ).
// Берём первый токен до таба/пробела и оставляем только ключеобразные (id.secret из алнум-символов).
export const parseBulkKeys = (text: unknown): string[] => {
  if (typeof text !== "string") return [];
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const first = line.trim().split(/[\t ]+/)[0] ?? "";
    if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(first)) out.push(first);
  }
  return [...new Set(out)];
};

export const mask = (key: string): string =>
  key.length > 12 ? `${key.slice(0, 6)}…${key.slice(-4)}` : key;

const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

export const b64url = (s: string): string => Buffer.from(s, "utf8").toString("base64url");
export const unb64url = (s: string): string => Buffer.from(s, "base64url").toString("utf8");

// z.ai отдаёт HTTP 200 даже при ошибке автории, кладя её в тело.
// ponytail: z.ai использует HTTP-style коды в теле → успех это code:200
// (а НЕ 0, как в openai-style API). Явный success-флаг перекрывает code.
export function bodyFailed(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  if (b.success === false) return true;
  if (b.success === true) return false;
  if (typeof b.code === "number") return b.code !== 200;
  return false;
}

const userNotFound = (b: unknown): boolean =>
  typeof (b as Record<string, unknown> | null)?.msg === "string" &&
  ((b as Record<string, unknown>).msg as string).includes("用户不存在");

export async function fetchQuota(key: string): Promise<QuotaResult> {
  const first = await fetchQuotaOnce(key, QUOTA_HOSTS[0]);
  if (first.ok) return first;
  const second = await fetchQuotaOnce(key, QUOTA_HOSTS[1]);
  if (second.ok) return second;
  // оба региона не приняли: показываем осмысленную ошибку, а не «юзера нет на чужом хосте»
  return userNotFound(second.body) ? first : second;
}

async function fetchQuotaOnce(key: string, host: string): Promise<QuotaResult> {
  const res = await fetch(host + QUOTA_PATH, {
    headers: { Authorization: key, "Accept-Language": "en-US,en", "Content-Type": "application/json" },
    // зависший upstream больше не вешает /check навсегда — потолок 10с на хост
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* сырой текст */
  }
  return { ok: res.ok && !bodyFailed(body), status: res.status, body, checkedAt: Date.now() };
}

// --- разбор квот z.ai в человекочитаемые карточки ----------------------------
// ponytail: z.ai называет лимит полем "usage" (а не total), а для TOKENS_LIMIT
// отдаёт только percentage. Принимаем percentage = «использовано %» — для TIME_LIMIT
// это видно напрямую (currentValue 11 из usage 4000 → pct≈1). При смене формата
// z.ai править семантику здесь.
export type ModelUse = { code: string; usage: number };
export type LimitCard = {
  kind: "requests" | "tokens";
  window: string;
  hasTotal: boolean;
  total: number;
  used: number;
  remaining: number;
  pctUsed: number; // 0..100
  resetAt: number | null;
  resetLabel: string;
  models: ModelUse[];
};

const numAt = (o: unknown, k: string): number => {
  const v = (o as Record<string, unknown> | null | undefined)?.[k];
  return typeof v === "number" && Number.isFinite(v) ? v : NaN;
};
const clampPct = (n: number): number => Math.max(0, Math.min(100, n));
const H_MS = 3.6e6;

export function humanDelta(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const h = ms / H_MS;
  if (h < 1) return `через ${Math.max(1, Math.round(ms / 6e4))}м`;
  if (h < 48) {
    const hh = Math.floor(h);
    const m = Math.round((ms - hh * H_MS) / 6e4);
    return m ? `через ${hh}ч ${m}м` : `через ${hh}ч`;
  }
  return `через ${Math.round(h / 24)}д`;
}

// имя окна выводим из времени до сброса (ground truth); если его нет — по unit/number.
function windowName(unit: unknown, number: unknown, resetDeltaMs: number | null): string {
  if (resetDeltaMs != null && resetDeltaMs > 0) {
    const h = resetDeltaMs / H_MS;
    if (h <= 36) return "день";
    if (h <= 24 * 10) return "неделя";
    return "месяц";
  }
  if (unit === 3) return number ? `${number} ч` : "час";
  if (unit === 5) return "месяц";
  if (unit === 6) return "день";
  return "лимит";
}

export function decodeLimits(body: unknown): { level: string; cards: LimitCard[] } {
  const data = (body as Record<string, unknown> | null | undefined)?.data ?? body;
  const limits = (data as Record<string, unknown> | null | undefined)?.limits;
  const levelVal = (data as Record<string, unknown> | null | undefined)?.level;
  const level = typeof levelVal === "string" ? levelVal : "";
  const list: Record<string, unknown>[] = Array.isArray(limits) ? limits : [];
  const cards: LimitCard[] = list.map((lim) => {
    const isReq = lim?.type === "TIME_LIMIT";
    const total = numAt(lim, "usage");
    const used = numAt(lim, "currentValue");
    const remaining = numAt(lim, "remaining");
    const pctRaw = numAt(lim, "percentage");
    const resetAt = typeof lim?.nextResetTime === "number" ? lim.nextResetTime : null;
    const resetLabel = resetAt ? humanDelta(resetAt - Date.now()) : "";
    let pctUsed = 0;
    let hasTotal = false;
    let t = 0;
    let u = 0;
    let rem = 0;
    if (isReq && Number.isFinite(total) && total > 0 && Number.isFinite(used)) {
      t = total;
      u = used;
      rem = Number.isFinite(remaining) ? remaining : Math.max(0, total - used);
      pctUsed = clampPct((u / t) * 100);
      hasTotal = true;
    } else {
      pctUsed = Number.isFinite(pctRaw) ? clampPct(pctRaw) : 0;
    }
    const details = lim?.usageDetails;
    const models: ModelUse[] = Array.isArray(details)
      ? details
          .filter((m) => typeof (m as Record<string, unknown>)?.usage === "number")
          .map((m) => ({
            code: String((m as Record<string, unknown>).modelCode),
            usage: Number((m as Record<string, unknown>).usage),
          }))
          .filter((m) => m.usage > 0)
      : [];
    return {
      kind: isReq ? "requests" : "tokens",
      window: windowName(lim?.unit, lim?.number, resetAt ? resetAt - Date.now() : null),
      hasTotal,
      total: t,
      used: u,
      remaining: rem,
      pctUsed,
      resetAt,
      resetLabel,
      models,
    };
  });
  return { level, cards };
}

// цвет дуги по заполнению: зелёный → жёлтый → красный
export function colorByPct(pct: number): string {
  if (pct >= 90) return "#f87171";
  if (pct >= 70) return "#fbbf24";
  return "#34d399";
}


// monitor квот — фича только coding plan; для pay-as-you-go ключей квот-API нет вообще.
// Переводим известные ошибки z.ai в человеческий вид.
export const friendlyMsg = (m: string): string =>
  m.includes("coding plan")
    ? "Нет coding plan — обычный (pay-as-you-go) ключ, квоты-эндпоинт к нему неприменим"
    : m.includes("Authentication Failed")
      ? "Ключ не аутентифицируется (невалиден/отозван)"
      : m;

export function statusLabel(r: QuotaResult | undefined): string {
  if (!r) return "—";
  if (!r.ok) {
    const b = (r.body && typeof r.body === "object" ? r.body : {}) as Record<string, unknown>;
    if (typeof b.msg === "string" && b.msg.includes("coding plan")) return "no plan";
    if (typeof b.msg === "string" && b.msg.includes("Authentication Failed")) return "auth";
    return typeof b.code === "number" ? String(b.code) : `HTTP ${r.status}`;
  }
  return "OK";
}

// «мёртвый» ключ = не проходит аутентификацию. «no plan» — живой pay-as-you-go, НЕ удаляем.
export const isDead = (r: QuotaResult): boolean => {
  if (r.ok) return false;
  const b = (r.body && typeof r.body === "object" ? r.body : {}) as Record<string, unknown>;
  const msg = typeof b.msg === "string" ? b.msg : "";
  const code = typeof b.code === "number" ? b.code : r.status;
  return msg.includes("Authentication Failed") || code === 401 || code === 403;
};

const ago = (ts: number): string => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}с назад`;
  if (s < 3600) return `${Math.round(s / 60)}м назад`;
  return new Date(ts).toLocaleTimeString("ru-RU");
};

// --- рендер фрагментов --------------------------------------------------------

const DOT: Record<string, string> = { ok: "●", err: "●", none: "○" };


const MODEL_COLORS = ["#ff7a17", "#34d399", "#60a5fa", "#f472b6", "#a78bfa", "#facc15"];

function limitRowHtml(c: LimitCard): string {
  const color = colorByPct(c.pctUsed);
  const pct = c.pctUsed > 0 && c.pctUsed < 1 ? "<1" : String(Math.round(c.pctUsed));
  // тонкий «сливер» для ненулевых, но <2% — чтобы был виден хоть намёк на заполнение
  const w = c.pctUsed > 0 ? Math.max(2, Math.round(clampPct(c.pctUsed))) : 0;
  const detail = c.hasTotal
    ? `${c.used.toLocaleString("ru-RU")} / ${c.total.toLocaleString("ru-RU")} · ост ${c.remaining.toLocaleString("ru-RU")}`
    : c.pctUsed >= 100
      ? "исчерпан, ждём сброс"
      : `свободно ${Math.round(100 - c.pctUsed)}%`;
  const reset = c.resetLabel ? `↻ ${esc(c.resetLabel)}` : "—";
  const title = c.kind === "requests" ? "Запросы" : "Токены";
  return `<div class="lrow">
    <span class="lname">${title} <span class="lwin">${esc(c.window)}</span></span>
    <span class="lbar"><i style="width:${w}%;background:${color}"></i></span>
    <span class="lpct">${esc(pct)}%</span>
    <span class="ldetail">${esc(detail)}</span>
    <span class="lreset">${reset}</span>
  </div>`;
}

function modelsBlock(models: ModelUse[]): string {
  const max = Math.max(1, ...models.map((m) => m.usage));
  const rows = models
    .map((m, i) => {
      const w = Math.round((m.usage / max) * 100);
      const col = MODEL_COLORS[i % MODEL_COLORS.length];
      return `<div class="mrow">
        <span class="mname">${esc(m.code)}</span>
        <span class="mbar"><i style="width:${w}%;background:${col}"></i></span>
        <span class="mval">${m.usage}</span>
      </div>`;
    })
    .join("");
  return `<div class="models"><h4>Запросы по моделям</h4>${rows}</div>`;
}

function errBody(r: QuotaResult): string {
  const b = (r.body && typeof r.body === "object" ? r.body : {}) as Record<string, unknown>;
  const msg = typeof b.msg === "string" && b.msg ? friendlyMsg(b.msg) : typeof b.code === "number" ? `Код ${b.code}` : `HTTP ${r.status}`;
  return `<div class="errcard"><div class="errmsg">${esc(msg)}</div></div>`;
}

function limitsBody(dec: { cards: LimitCard[] }): string {
  const rows = `<div class="limits">${dec.cards.map(limitRowHtml).join("")}</div>`;
  const reqCard = dec.cards.find((c) => c.kind === "requests" && c.models.length);
  const models = reqCard ? modelsBlock(reqCard.models) : "";
  return `${rows}${models}`;
}

// порядок карточек: живые с подпиской (OK) → непроверенные/без плана → мёртвые
const rank = (r: QuotaResult | undefined): number => (r ? (r.ok ? 0 : isDead(r) ? 2 : 1) : 1);

// категория для фильтра: уровень плана у живых, noplan у pay-as-you-go, dead у мёртвых
export function keyCategory(s: State, k: string): string {
  const r = s.results[k];
  if (!r) return "unknown";
  if (r.ok) return (decodeLimits(r.body).level || "plan").toLowerCase();
  const b = (r.body && typeof r.body === "object" ? r.body : {}) as Record<string, unknown>;
  if (typeof b.msg === "string" && b.msg.includes("coding plan")) return "noplan";
  if (isDead(r)) return "dead";
  return "other";
}

// нижняя панель-фильтр: Все / Max / Pro / Lite / Нет подписки — с количеством ключей
export function filterBarHtml(s: State): string {
  const cats = s.keys.map((k) => keyCategory(s, k));
  const n = (c: string) => cats.filter((x) => x === c).length;
  const btn = (f: string, label: string, count: number) =>
    `<button class="fbtn" data-on:click="$filter='${f}'" data-class:active="$filter==='${f}'">${label}<span>${count}</span></button>`;
  return `<div class="fbar" id="filterbar">${btn("", "Все", s.keys.length)}${btn("max", "Max", n("max"))}${btn("pro", "Pro", n("pro"))}${btn("lite", "Lite", n("lite"))}${btn("noplan", "Нет подписки", n("noplan"))}</div>`;
}

export function overviewHtml(s: State, busy?: string | string[]): string {
  const isBusyKey = (k: string) =>
    busy === "*" || (Array.isArray(busy) ? busy.includes(k) : busy === k);
  if (!s.keys.length) {
    return `<div id="overview"><div class="empty">Ключей пока нет.<br>Добавь первый ↑</div></div>`;
  }
  const sections = [...s.keys]
    .sort((a, b) => rank(s.results[a]) - rank(s.results[b]))
    .map((k) => {
      const cat = keyCategory(s, k);
      const show = ["dead", "unknown", "other", "plan"].includes(cat)
        ? "$filter===''"
        : `$filter===''||$filter==='${cat}'`;
      const r = s.results[k];
      const cls = !r ? "none" : r.ok ? "ok" : "err";
      const isBusy = isBusyKey(k);
      const head = isBusy ? "…" : r ? statusLabel(r) : "—";
      const when = r && !isBusy ? `<span class="when">${ago(r.checkedAt)}</span>` : "";
      const t = b64url(k);
      const dec = r?.ok ? decodeLimits(r.body) : null;
      const lvl = dec?.level ? `<span class="lvl">${esc(dec.level)}</span>` : "";
      const body = !r
        ? `<div class="empty small">Ещё не проверяли.</div>`
        : !r.ok
          ? errBody(r)
          : !dec || !dec.cards.length
            ? `<div class="empty small">Нет лимитов.</div>`
            : limitsBody(dec);
      return `<section class="ksec" data-show="${show}">
        <div class="ksec-head">
          <span class="dot ${cls}">${DOT[cls]}</span>
          <span class="ksec-mask">${esc(mask(k))}</span>
          ${lvl}
          <span class="kbadge ${cls}">${head}</span>
          ${when}
          <span class="ksec-actions">
            <button class="kicon cp" title="Копировать ключ" onclick="zcp('${t}')">⧉</button>
            <button class="kicon" title="Обновить" data-on:click="@get('/check?key=${t}')">↻</button>
            <button class="kicon x" title="Удалить" data-on:click="@get('/remove?key=${t}')">×</button>
          </span>
        </div>
        <div class="ksec-body">${body}</div>
      </section>`;
    })
    .join("");
  return `<div id="overview">${sections}</div>`;
}

export function subHtml(s: State): string {
  return `<div class="sub" id="sub">${s.keys.length} ключ. · ${process.env.HOST ?? "localhost"}:${PORT}</div>`;
}

function pageHtml(s: State): string {
  return `<!doctype html><html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>z.ai quota</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">
<script type="module" src="https://cdn.jsdelivr.net/gh/starfederation/datastar@v1.0.2/bundles/datastar.js"></script>
<style>
:root{--canvas:#0a0a0a;--card:#141416;--card2:#191919;--hl:#212327;--hl2:#2a2d33;--ink:#fff;--body:#dadbdf;--mute:#7d8187;--accent:#ff7a17;--err:#ff7a17;--none:#3a3d42;--red:#f87171;--green:#34d399}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--canvas);color:var(--body);font:14px/1.5 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
button{font-family:inherit;color:inherit;cursor:pointer}
.mono{font-family:'Geist Mono',ui-monospace,Menlo,monospace}
header{display:flex;align-items:center;gap:12px;padding:11px 18px;border-bottom:1px solid var(--hl);flex-wrap:wrap}
.brand{font-family:'Geist Mono',monospace;font-size:14px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink);margin-right:auto}
.brand .a{color:var(--accent)}
.sub{color:var(--mute);font-size:11px;font-family:'Geist Mono',monospace}
.add{display:flex;gap:8px}
.add input{width:260px;background:var(--card2);border:1px solid var(--hl2);color:var(--ink);border-radius:6px;padding:8px 11px;font-family:'Geist Mono',monospace;font-size:12px;outline:none}
.add input:focus{border-color:var(--mute)}
.add input::placeholder{color:var(--mute)}
.btn{background:var(--ink);color:#0a0a0a;border:0;border-radius:6px;padding:8px 14px;font-weight:600;font-size:12px;white-space:nowrap}
.btn:hover{background:#e7e7e7}
.btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--hl2)}
.btn.ghost:hover{background:var(--card2);border-color:var(--mute)}
.dwrap{position:relative}
.dback{position:fixed;inset:0;z-index:8}
.dmenu{position:absolute;top:calc(100% + 6px);left:0;z-index:9;background:var(--card);border:1px solid var(--hl2);border-radius:8px;padding:4px;display:flex;flex-direction:column;min-width:200px}
.ditem{background:transparent;border:0;border-radius:6px;padding:8px 10px;text-align:left;font-size:12px;color:var(--body);white-space:nowrap}
.ditem:hover{background:var(--card2);color:var(--ink)}
.main{padding:16px 18px;overflow:auto;min-height:calc(100vh - 49px)}
.dot{font-size:9px;line-height:1}
.dot.ok{color:var(--green)}.dot.err{color:var(--err)}.dot.none{color:var(--none)}
.kbadge{font-family:'Geist Mono',monospace;font-size:10px;letter-spacing:.04em;color:var(--mute)}
.kbadge.ok{color:var(--green)}.kbadge.err{color:var(--err)}.kbadge.none{color:var(--mute)}
.when{font-family:'Geist Mono',monospace;font-size:10px;color:var(--mute)}
.lvl{font-family:'Geist Mono',monospace;font-size:9px;letter-spacing:.08em;text-transform:uppercase;color:var(--accent);border:1px solid var(--accent);border-radius:999px;padding:1px 7px}
.empty{color:var(--mute);font-size:13px;padding:24px;text-align:center}
.empty.small{padding:14px;font-size:11px}
#overview{display:flex;flex-direction:column;gap:12px}
.ksec{background:var(--card);border:1px solid var(--hl);border-radius:10px;overflow:hidden}
.ksec-head{display:flex;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--hl)}
.ksec-mask{font-family:'Geist Mono',monospace;font-size:13px;color:var(--ink);margin-right:auto}
.ksec-actions{display:flex;gap:5px}
.kicon{width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:1px solid var(--hl2);border-radius:6px;color:var(--mute);font-size:13px;line-height:1}
.kicon:hover{color:var(--ink);border-color:var(--mute);background:var(--card2)}
.kicon.x:hover{color:var(--red);border-color:var(--red)}
.kicon.cp:hover{color:var(--accent);border-color:var(--accent)}
.limits{padding:4px 14px 8px}
.lrow{display:flex;align-items:center;gap:10px;padding:5px 0;border-bottom:1px solid var(--hl)}
.lrow:last-child{border-bottom:0}
.lname{width:100px;flex:none;font-size:11px;color:var(--ink);font-weight:500;white-space:nowrap}
.lwin{font-family:'Geist Mono',monospace;font-size:8px;letter-spacing:.04em;text-transform:uppercase;color:var(--mute);font-weight:400}
.lbar{flex:1 1 60px;min-width:30px;height:8px;background:var(--hl);border-radius:4px;overflow:hidden}
.lbar > i{display:block;height:100%;border-radius:4px}
.lpct{width:32px;flex:none;text-align:right;font-family:'Geist Mono',monospace;font-size:10px;color:var(--ink)}
.ldetail{flex:1 1 120px;min-width:0;font-family:'Geist Mono',monospace;font-size:10px;color:var(--body);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lreset{width:54px;flex:none;text-align:right;font-family:'Geist Mono',monospace;font-size:9px;color:var(--mute)}
.models{padding:10px 14px;border-top:1px solid var(--hl)}
.models h4{margin:0 0 8px;font-family:'Geist Mono',monospace;font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:var(--mute);font-weight:500}
.mrow{display:grid;grid-template-columns:108px 1fr 32px;align-items:center;gap:10px;margin-bottom:6px}
.mname{font-family:'Geist Mono',monospace;font-size:10px;color:var(--body);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mbar{height:6px;background:var(--hl);border-radius:3px;overflow:hidden}
.mbar > i{display:block;height:100%;border-radius:3px}
.mval{font-family:'Geist Mono',monospace;font-size:10px;color:var(--ink);text-align:right}
.errcard{padding:14px;text-align:center}
.errmsg{color:var(--mute);font-family:'Geist Mono',monospace;font-size:11px}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.65);display:flex;align-items:center;justify-content:center;z-index:10;padding:16px}
.modal .mcard{background:var(--card);border:1px solid var(--hl2);border-radius:12px;padding:16px;width:min(560px,100%)}
.mcard h3{margin:0 0 10px;font-size:13px;color:var(--ink);font-weight:600}
.mcard p{margin:0 0 10px;font-size:11px;color:var(--mute)}
.mcard textarea{width:100%;height:170px;background:var(--card2);border:1px solid var(--hl2);color:var(--ink);border-radius:8px;padding:10px;font-family:'Geist Mono',monospace;font-size:11px;outline:none;resize:vertical}
.mcard textarea:focus{border-color:var(--mute)}
.macts{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
.top{position:sticky;top:0;z-index:6;background:var(--canvas)}
.fbar{display:flex;gap:8px;align-items:center;padding:10px 18px;border-top:1px solid var(--hl);border-bottom:1px solid var(--hl);background:var(--canvas);flex-wrap:wrap}
.fbtn{background:var(--card2);border:1px solid var(--hl2);border-radius:999px;padding:5px 12px;color:var(--body);font-size:11px;font-family:'Geist Mono',monospace}
.fbtn:hover{border-color:var(--mute);color:var(--ink)}
.fbtn.active{background:var(--ink);color:#0a0a0a;border-color:var(--ink)}
.fbtn span{opacity:.65;margin-left:6px}
@media(max-width:640px){.add input{width:100%}.brand{margin-right:0}.sub{width:100%}}
</style></head>
<body data-signals='{"input":"","bulk":"","modal":false,"filter":"","menu":false}'>
<script>// копирование ключа: base64url → ключ (UTF-8-safe).
// Fallback на execCommand: navigator.clipboard недоступен на http://LAN (insecure context).
function zcp(t){var b=t.replace(/-/g,'+').replace(/_/g,'/'),p=b.length%4?'='.repeat(4-b.length%4):'';
var k=decodeURIComponent(atob(b+p).split('').map(function(c){return '%'+('00'+c.charCodeAt(0).toString(16)).slice(-2)}).join(''));
if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(k);return}
var ta=document.createElement('textarea');ta.value=k;ta.style.position='fixed';ta.style.top='-9999px';
document.body.appendChild(ta);ta.focus();ta.select();try{document.execCommand('copy')}catch(e){}document.body.removeChild(ta);}</script>
<div class="top"><header>
  <div class="brand">z.ai <span class="a">quota</span></div>
  <form class="add" data-on:submit="@post('/add')">
    <input class="mono" data-bind="input" placeholder="ключ и Enter" autocomplete="off">
    <button class="btn" type="submit">Добавить</button>
  </form>
  <div class="dwrap">
    <button class="btn ghost" data-on:click="$menu=!$menu">↻ Обновить ▾</button>
    <div class="dback" data-show="$menu" data-on:click="$menu=false"></div>
    <div class="dmenu" data-show="$menu">
      <button class="ditem" data-on:click="$menu=false; @get('/check?scope=plan')">Обновить подписки</button>
      <button class="ditem" data-on:click="$menu=false; @get('/check?scope=noplan')">Обновить без подписок</button>
      <button class="ditem" data-on:click="$menu=false; @get('/check')">Обновить все</button>
    </div>
  </div>
  <button class="btn ghost" data-on:click="@get('/purge')" title="Перепроверить все и удалить ключи, не проходящие аутентификацию">✕ Невалидные</button>
  <button class="btn ghost" data-on:click="$modal=true" title="Вставить базу ключей (TSV/строки) — извлечутся только ключи">⇪ Залить базу</button>
  ${subHtml(s)}
</header>
${filterBarHtml(s)}</div>
<main class="main">${overviewHtml(s)}</main>
<div class="modal" data-show="$modal">
  <div class="mcard">
    <h3>Залить базу ключей</h3>
    <p>Вставь строки целиком — извлекутся только ключи (первая колонка до таба), дубликаты и мусор отбрасываются.</p>
    <textarea class="mono" data-bind="bulk" placeholder="ключ⇥z.ai⇥GLM52⇥no_balance⇥путь/файла.py…" spellcheck="false"></textarea>
    <div class="macts">
      <button class="btn ghost" data-on:click="$modal=false">Отмена</button>
      <button class="btn" data-on:click="@post('/bulk')">Залить</button>
    </div>
  </div>
</div>
</body></html>`;
}

// --- состояние ----------------------------------------------------------------

async function loadState(): Promise<State> {
  try {
    const raw = JSON.parse(await readFile(STATE_FILE, "utf8"));
    if (raw && Array.isArray(raw.keys)) {
      return { keys: raw.keys, selected: typeof raw.selected === "string" ? raw.selected : "", results: raw.results ?? {} };
    }
  } catch {
    /* нет файла — стартуем пустыми */
  }
  return emptyState();
}
const saveState = (s: State): Promise<void> => writeFile(STATE_FILE, JSON.stringify(s, null, 2), "utf8");

// --- действия -----------------------------------------------------------------

// пачками по CONC, а не 461×2 запросов разом (z.ai от такого тупит/режет).
// onBatch пишется в SSE после каждой пачки — соединение не умирает по idleTimeout.
// ponytail: CONC=50 — компромисс; уменьшить, если z.ai начнёт отдавать 429.
const CONC = 50;

async function refreshKeys(s: State, targets: string[] = s.keys, onBatch?: () => void): Promise<void> {
  for (let i = 0; i < targets.length; i += CONC) {
    const batch = targets.slice(i, i + CONC);
    const settled = await Promise.allSettled(batch.map((k) => fetchQuota(k)));
    batch.forEach((k, j) => {
      const r = settled[j];
      s.results[k] = r.status === "fulfilled" ? r.value : { ok: false, status: 0, body: { error: String(r.reason) }, checkedAt: Date.now() };
    });
    onBatch?.();
  }
}

// --- самопроверка -------------------------------------------------------------

const SELF_CHECK = process.argv.includes("--self-check");
if (SELF_CHECK) {
  if (parseKeys(" a \n\nb ").join(",") !== "a,b") throw new Error("parseKeys");
  // тест-данные не из hex — чтобы не матчить pre-commit паттерн живых ключей
  const pb = parseBulkKeys(
    "zzzz1111zzzz1111zzzz1111zzzz1111.Qwertyuiop1234\tz.ai\tGLM52\tno_balance\twatchpoints/x.py\n" +
    "zzzz1111zzzz1111zzzz1111zzzz1111.Qwertyuiop1234\tz.ai\tdup\n" +
    "notakey\n" +
    "m4an5you6/VDR-Bench/eval/gemini.py\n" +
    "yyyy2222yyyy2222yyyy2222yyyy2222.Asdfghjkl5678 z.ai GLM52 no_balance x.py\n" +
    ""
  );
  if (pb.length !== 2 || pb[0] !== "zzzz1111zzzz1111zzzz1111zzzz1111.Qwertyuiop1234" || pb[1] !== "yyyy2222yyyy2222yyyy2222yyyy2222.Asdfghjkl5678") throw new Error("parseBulkKeys");
  if (parseBulkKeys(42).length !== 0) throw new Error("parseBulkKeys non-string");
  if (mask("abcdefghij1234567890") !== "abcdef…7890") throw new Error("mask");
  if (unb64url(b64url("x.y.z JWT/тест")) !== "x.y.z JWT/тест") throw new Error("b64url roundtrip");
  if (userNotFound({ msg: "当前用户不存在" }) !== true || userNotFound({ msg: "bad key" }) !== false) throw new Error("userNotFound");
  if (bodyFailed({ success: false }) !== true) throw new Error("bodyFailed success");
  if (bodyFailed({ code: 401 }) !== true) throw new Error("bodyFailed code");
  if (bodyFailed({ code: 0, success: true }) !== false) throw new Error("bodyFailed false-pos");
  if (bodyFailed({ code: 200, success: true }) !== false) throw new Error("bodyFailed z.ai ok");
  if (bodyFailed({ code: 200 }) !== false) throw new Error("bodyFailed z.ai code-only");
  if (bodyFailed({ code: 429 }) !== true) throw new Error("bodyFailed rate-limit");
  const dec = decodeLimits({
    data: {
      level: "max",
      limits: [
        { type: "TIME_LIMIT", unit: 5, number: 1, usage: 4000, currentValue: 11, remaining: 3989, percentage: 1, nextResetTime: Date.now() + 590 * H_MS, usageDetails: [{ modelCode: "search-prime", usage: 5 }, { modelCode: "web-reader", usage: 6 }, { modelCode: "zread", usage: 0 }] },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 100, nextResetTime: Date.now() + 14 * H_MS },
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 },
      ],
    },
  });
  if (dec.level !== "max") throw new Error("decode level");
  if (dec.cards.length !== 3) throw new Error("decode cards len");
  const c0 = dec.cards[0];
  if (c0.kind !== "requests" || c0.total !== 4000 || c0.used !== 11 || c0.remaining !== 3989) throw new Error("decode req fields");
  if (c0.window !== "месяц") throw new Error("decode window month");
  if (!c0.resetLabel.includes("д")) throw new Error("decode resetLabel");
  if (c0.models.length !== 2 || c0.models[0].code !== "search-prime" || c0.models[0].usage !== 5) throw new Error("decode models");
  if (Math.abs(c0.pctUsed - (11 / 4000) * 100) > 0.01) throw new Error("decode pctUsed req");
  if (dec.cards[1].pctUsed !== 100 || dec.cards[1].window !== "день") throw new Error("decode tokens day");
  if (dec.cards[2].pctUsed !== 0 || dec.cards[2].window !== "5 ч" || dec.cards[2].resetLabel !== "") throw new Error("decode tokens 5h");
  if (colorByPct(10) !== "#34d399" || colorByPct(70) !== "#fbbf24" || colorByPct(95) !== "#f87171") throw new Error("colorByPct");
  if (humanDelta(-1) !== "" || !humanDelta(90 * 6e4).includes("м") || !humanDelta(2 * H_MS).includes("ч") || !humanDelta(3 * 864e5).includes("д")) throw new Error("humanDelta");
  const lr0 = limitRowHtml(c0);
  if (!lr0.includes('class="lbar"') || !lr0.includes('width:2%') || !lr0.includes('&lt;1%')) throw new Error("limitRowHtml sliver/pct");
  if (!limitRowHtml(dec.cards[1]).includes('width:100%') || !limitRowHtml(dec.cards[1]).includes('>100%<')) throw new Error("limitRowHtml full");
  if (!limitRowHtml(dec.cards[2]).includes('width:0%') || !limitRowHtml(dec.cards[2]).includes('>0%<')) throw new Error("limitRowHtml empty");
  if (statusLabel(undefined) !== "—") throw new Error("statusLabel none");
  if (statusLabel({ ok: false, status: 200, body: { code: 401 } } as QuotaResult) !== "401") throw new Error("statusLabel err");
  if (statusLabel({ ok: false, status: 200, body: { msg: "当前用户不存在coding plan" } } as QuotaResult) !== "no plan") throw new Error("statusLabel payg");
  if (!friendlyMsg("当前用户不存在coding plan").includes("pay-as-you-go")) throw new Error("friendlyMsg payg");
  if (!isDead({ ok: false, status: 200, body: { msg: "Authentication Failed" } } as QuotaResult)) throw new Error("isDead auth");
  if (isDead({ ok: false, status: 200, body: { msg: "当前用户不存在coding plan" } } as QuotaResult)) throw new Error("isDead payg-alive");
  if (isDead({ ok: true, status: 200, body: {} } as QuotaResult)) throw new Error("isDead ok");
  if (!isDead({ ok: false, status: 401, body: "raw" } as QuotaResult)) throw new Error("isDead 401");
  // рендер не падает и эскейпит
  if (!limitRowHtml(c0).includes('class="lrow"')) throw new Error("limitRow render");
  const s = emptyState();
  s.keys = ['k"x<'];
  const ov = overviewHtml(s);
  if (!ov.includes('id="overview"')) throw new Error("overview id");
  if (!ov.includes("k&quot;x&lt;")) throw new Error("overview escape");
  if (!ov.includes("@get('/remove?key=")) throw new Error("overview remove tok");
  // сортировка: OK-ключ выше мёртвого при добавлении мёртвого первым
  const s2 = emptyState();
  s2.keys = ["dead1.aaaaaaaaaaaaaaaa", "live2.bbbbbbbbbbbbbbbb", "fresh3.cccccccccccccccc"];
  s2.results["dead1.aaaaaaaaaaaaaaaa"] = { ok: false, status: 200, body: { msg: "Authentication Failed" }, checkedAt: Date.now() };
  s2.results["live2.bbbbbbbbbbbbbbbb"] = { ok: true, status: 200, body: {}, checkedAt: Date.now() };
  const ov2 = overviewHtml(s2);
  if (!(ov2.indexOf("live2") < ov2.indexOf("dead1") && ov2.indexOf("dead1") > ov2.indexOf("fresh3"))) throw new Error("overview sort");
  // busy-подсветка: одиночный ключ и список ключей
  const ovB = overviewHtml(s2, "live2.bbbbbbbbbbbbbbbb");
  if (!ovB.includes('kbadge ok">…') || ovB.includes('kbadge err">…')) throw new Error("overview busy single");
  const ovB2 = overviewHtml(s2, ["dead1.aaaaaaaaaaaaaaaa", "fresh3.cccccccccccccccc"]);
  if (!ovB2.includes('kbadge err">…') || !ovB2.includes('kbadge none">…') || ovB2.includes('kbadge ok">…')) throw new Error("overview busy list");
  if (!subHtml(s2).includes("3 ключ.")) throw new Error("subHtml");
  // категории и панель фильтров
  const st = emptyState();
  st.keys = ["kkkk1111kkkk1111kkkk1111kkkk1111.Qwertyuiop1234", "hhhh2222hhhh2222hhhh2222hhhh2222.Zxcvbnm34567", "jjjj3333jjjj3333jjjj3333jjjj3333.Poiuytrewq99"];
  st.results[st.keys[0]] = { ok: true, status: 200, body: { data: { level: "max", limits: [] } }, checkedAt: Date.now() };
  st.results[st.keys[1]] = { ok: false, status: 200, body: { msg: "当前用户不存在coding plan" }, checkedAt: Date.now() };
  st.results[st.keys[2]] = { ok: false, status: 200, body: { msg: "Authentication Failed" }, checkedAt: Date.now() };
  if (keyCategory(st, st.keys[0]) !== "max" || keyCategory(st, st.keys[1]) !== "noplan" || keyCategory(st, st.keys[2]) !== "dead") throw new Error("keyCategory");
  const fb = filterBarHtml(st);
  if (!fb.includes("Все<span>3</span>") || !fb.includes("Max<span>1</span>") || !fb.includes("Нет подписки<span>1</span>")) throw new Error("filterBarHtml");
  const ov3 = overviewHtml(st);
  if (!ov3.includes(`data-show="$filter===''||$filter==='max'"`) || !ov3.includes(`data-show="$filter===''||$filter==='noplan'"`)) throw new Error("overview data-show");
  console.log("self-check OK");
  process.exit(0);
}

// одним вызов: счётчик + панель фильтров + список карточек
function patchAll(stream: ServerSentEventGenerator, s: State): void {
  stream.patchElements(subHtml(s));
  stream.patchElements(filterBarHtml(s));
  stream.patchElements(overviewHtml(s));
}

// --- сервер -------------------------------------------------------------------

let state = await loadState();

Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1", // ponytail: дефолт localhost (для публичного репо). HOST=0.0.0.0 → доступ по LAN
  port: PORT,
  // дефолтные 10с рвут SSE посреди долгого /check (UI вечно на «…») — держим максимум
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/" && req.method === "GET") {
      return new Response(pageHtml(state), { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    // добавить ключ (сигнал input) → проверяем
    if (url.pathname === "/add" && req.method === "POST") {
      const reader = await ServerSentEventGenerator.readSignals(req);
      const key = reader.success ? String(reader.signals.input ?? "").trim() : "";
      return ServerSentEventGenerator.stream(async (stream) => {
        if (key) {
          if (!state.keys.includes(key)) state.keys.push(key);
          stream.patchElements(overviewHtml(state, key));
          await refreshKeys(state, [key]);
          await saveState(state);
          patchAll(stream, state);
        }
        stream.patchSignals(JSON.stringify({ input: "" }));
      });
    }

    // массовый импорт: из вставки извлечь только ключи и проверить новые
    if (url.pathname === "/bulk" && req.method === "POST") {
      const reader = await ServerSentEventGenerator.readSignals(req);
      const text = reader.success ? String(reader.signals.bulk ?? "") : "";
      return ServerSentEventGenerator.stream(async (stream) => {
        const fresh = parseBulkKeys(text).filter((k) => !state.keys.includes(k));
        if (fresh.length) {
          state.keys.push(...fresh);
          stream.patchElements(overviewHtml(state, fresh));
          await refreshKeys(state, fresh, () => stream.patchSignals("{}"));
          await saveState(state);
        }
        stream.patchSignals(JSON.stringify({ bulk: "", modal: false }));
        patchAll(stream, state);
      });
    }

    // удалить ключ
    if (url.pathname === "/remove" && req.method === "GET") {
      const key = unb64url(url.searchParams.get("key") ?? "");
      return ServerSentEventGenerator.stream(async (stream) => {
        state.keys = state.keys.filter((k) => k !== key);
        delete state.results[key];
        await saveState(state);
        patchAll(stream, state);
      });
    }

    // перепроверить всё и удалить мёртвые ключи разом
    if (url.pathname === "/purge" && req.method === "GET") {
      return ServerSentEventGenerator.stream(async (stream) => {
        stream.patchElements(overviewHtml(state, "*"));
        await refreshKeys(state, state.keys, () => stream.patchSignals("{}"));
        state.keys = state.keys.filter((k) => {
          if (isDead(state.results[k])) {
            delete state.results[k];
            return false;
          }
          return true;
        });
        await saveState(state);
        patchAll(stream, state);
      });
    }

    // обновить: ?key= один ключ; ?scope=plan — только живые подписки; scope=noplan — только без плана; без всего — все
    if (url.pathname === "/check" && req.method === "GET") {
      const only = url.searchParams.get("key");
      const onlyKey = only ? unb64url(only) : undefined;
      const scope = url.searchParams.get("scope");
      const targets = onlyKey
        ? [onlyKey]
        : scope === "plan"
          ? state.keys.filter((k) => state.results[k]?.ok)
          : scope === "noplan"
            ? state.keys.filter((k) => keyCategory(state, k) === "noplan")
            : state.keys;
      return ServerSentEventGenerator.stream(async (stream) => {
        stream.patchElements(overviewHtml(state, targets));
        await refreshKeys(state, targets, () => stream.patchSignals("{}"));
        await saveState(state);
        patchAll(stream, state);
      });
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`z.ai quota dashboard → http://localhost:${PORT}`);

// --- дымовой тест: поднимаемся на переднем плане, бьём свои роуты, выходим --------
const SMOKE = process.argv.includes("--smoke");
if (SMOKE) {
  const base = `http://localhost:${PORT}`;
  await new Promise((r) => setTimeout(r, 150));
  const out: string[] = [];
  const probe = async (name: string, path: string, init?: RequestInit) => {
    const r = await fetch(base + path, init);
    const text = await r.text();
    const hits = [
      ["overview", text.includes('id="overview"')],
      ["ksec", text.includes('class="ksec"')],
      ["badge401", text.includes(">401<")],
      ["empty", text.includes("Ключей пока нет")],
    ].filter(([, v]) => v).map(([k]) => k);
    out.push(`${name}: HTTP ${r.status} | ${hits.join(",") || "-"} | ${text.length}b`);
  };
  await probe("GET /", "/");
  await probe("POST /add", "/add", {
    method: "POST",
    headers: { "Datastar-Request": "true", "content-type": "application/json" },
    body: JSON.stringify({ input: "sk-test-bogus-1234567890abcdef" }),
  });
  const tok = b64url("sk-test-bogus-1234567890abcdef");
  await probe("GET /check", "/check");
  await probe("GET /remove", `/remove?key=${tok}`);
  out.push(`state.json keys после remove: ${state.keys.length}`);
  console.log(out.join("\n"));
  process.exit(0);
}
