import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

let app = null;
const seqs = { connect: 0, state: 0, worker: 0, thread: 0, artifact: 0, rules: 0 };
const timers = { poll: null, toast: null, confirm: null, playback: null };
const htmlCache = new WeakMap();
const POLL_MS = 2800;

const AGENT_RULE_PRESETS = {
  agy: `## Antigravity CLI (agy)
- 分工：复杂推理、跨模块编码、多模型切换任务，或作为主力带队拆分子任务。
- 权限：调研与复核用 read-only；常规改动用 workspace-write + 明确 ownedPaths；需要拆活时开 canSpawn: true；agy 无独立 CLI 禁网参数，需严格断网的任务改派其他 Agent。`,
  codex: `## Codex (codex)
- 分工：复杂编码、跨模块重构、疑难排错、关键改动后的 diff 复核，或作为主力带队拆活。
- 权限：调研与复核用 read-only（pure: false 下可按需开 network: true）；写代码用 workspace-write + 互不重叠的 ownedPaths；需要拆活时开 canSpawn: true。`,
  claude: `## Claude Code (claude)
- 分工：架构设计、跨模块重构、疑难排错、方案文档与代码审核，或作为主力带队拆活。
- 权限：审核与调研用 read-only；常规编码用 workspace-write + 明确 ownedPaths；需要拆活时开 canSpawn: true；不需要上网时关 network: false（会禁用 WebFetch/WebSearch）。`,
  dsh: `## DSH (dsh)
- 分工：目标明确、重复度高的简单脏活（批量扫描、样板修改、配置同步、补单测、写脚本、日志整理）以及实时盯日志（持续监控构建/训练/长任务日志，发现报错、卡死或完成条件后及时汇报）。
- 权限：默认 workspace-write + 精确 ownedPaths，独立批量任务设 collab: false 提速；不支持 canSpawn；仅 danger-full-access 支持联网，离线时设 network: false 会禁用内置联网插件。`,
  gemini: `## Gemini CLI (gemini)
- 分工：大上下文代码阅读、文档梳理及边界清晰的专项实现或检查任务。
- 权限：阅读与调研用 read-only（plan）；常规修改用 workspace-write（auto_edit）+ 明确 ownedPaths；默认不开 canSpawn。`,
  opencode: `## OpenCode (opencode)
- 分工：边界清晰、验收明确的专项实现、脚本编写与局部修改任务。
- 权限：只读检查用 read-only（禁用编辑与命令）；常规修改用 workspace-write + 明确 ownedPaths；默认不开 canSpawn。`,
};

const COMMON_RULE_TEMPLATES = {
  "worker-rules": `## Worker Rules
- 仅修改分配给自己的 ownedPaths；需要改外部文件前先在 #main 说明原因并等待确认。
- 汇报结论附真实命令输出或 artifact://<id>，避免粘贴大段日志刷屏；完成后开头标 [done]，受阻标 [blocked]。`,
  "no-push": `## 禁止自动 git push
- 未经用户明确许可，不得执行 git push、force push、创建 PR 或发布包操作。
- 可以执行本地 git status、git diff 和经授权的本地提交。`,
};

function buildRuleTemplate(key) {
  if (key.startsWith("agent:")) {
    const id = key.slice("agent:".length);
    if (Object.hasOwn(AGENT_RULE_PRESETS, id)) return AGENT_RULE_PRESETS[id];
    const em = state.data?.engines?.[id] || {};
    const label = em.label || id;
    const canSpawn = Boolean(em.capabilities?.canSpawn);
    return `## ${label} (${id})
- 分工：边界清晰、验收明确的专项任务（可按该工具特长补充）。
- 权限：调研用 read-only，改代码用 workspace-write + 明确 ownedPaths；权限通过 SWARM2_SANDBOX / SWARM2_NETWORK 环境变量传入${canSpawn ? "，支持 canSpawn: true" : "，默认不开 canSpawn"}。`;
  }
  return COMMON_RULE_TEMPLATES[key] || "";
}

function renderRulePresetChips() {
  const row = $("rules-tpl-row");
  if (!row) return;
  const engines = getVisibleEngines();
  const chips = [
    ...engines.map((e) => `<button type="button" class="tpl-chip" data-rule-tpl="agent:${esc(e.id)}">${esc(e.label)}</button>`),
    `<button type="button" class="tpl-chip" data-rule-tpl="worker-rules">Worker Rules</button>`,
    `<button type="button" class="tpl-chip" data-rule-tpl="no-push">禁止自动 git push</button>`,
  ];
  setHtml(row, chips.join(""));
}

const BEE_KEY_MAP = {
  A: "wingShade",
  M: "wingShade",
  C: "wingLight",
  B: "white",
  K: "outline",
  N: "shade",
  Q: "body",
  O: "light",
  S: "spec",
  P: "stripeLight",
  R: "stripeMid",
  T: "stripeDark",
  U: "blush1",
  V: "blush2",
  E: "crownTop",
  I: "crownMid",
  H: "crownDark",
  J: "crownGem",
};

// Exact 18x16 pixel-art queen bee sampled from reference media_1798181434360_3e5c38db.png
const BEE_QUEEN_ROWS = [
  "..........AA......",
  ".........ABCAAA...",
  "........ACCCAACA..",
  "....E...ACCAACCA..",
  "..E.E.E.ACA.ACA...",
  "..HIJIHKAAMKKAA...",
  "..NNOOOPPQQRKK....",
  ".NOOSSSPPOQRRNK...",
  "NQOOSOOPPQQRRQNK..",
  "NQOBTOOORQQRRNNK..",
  "KQQTTQQQRQQRTNNKKK",
  "KUVQQQQQRQQTTNNK..",
  "KNQQQQQRRNNTTNNK..",
  ".KNNNNNTTNNTTNK...",
  "..KKNNNTTNNTKK....",
  "....KKKKKKKK......",
];

// Crownless matching 18x16 worker bee silhouette
const BEE_WORKER_ROWS = BEE_QUEEN_ROWS.map((row, r) =>
  r === 3 ? "........ACCAACCA.."
  : r === 4 ? "........ACA.ACA..."
  : r === 5 ? "...KKKKKAAMKKAA..."
  : row
);

function compileSpriteRows(rows) {
  const body = [];
  const wings = [];
  const isWingCell = (x, y, key) =>
    key === "wingShade" || key === "wingLight" || (y <= 5 && x >= 8 && key === "white");
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    let x = 0;
    while (x < row.length) {
      const ch = row[x];
      const key = BEE_KEY_MAP[ch];
      if (!key) { x++; continue; }
      const wing = isWingCell(x, y, key);
      let w = 1;
      while (x + w < row.length) {
        const nk = BEE_KEY_MAP[row[x + w]];
        if (nk !== key || isWingCell(x + w, y, nk) !== wing) break;
        w++;
      }
      (wing ? wings : body).push([x, y, w, 1, key]);
      x += w;
    }
  }
  return { body, wings };
}

const BEE_QUEEN_SPRITE = compileSpriteRows(BEE_QUEEN_ROWS);
const BEE_WORKER_SPRITE = compileSpriteRows(BEE_WORKER_ROWS);

const BEE_PALETTES = {
  coordinator: {
    bg: "#1c1b22",
    outline: "#451c1e",
    shade: "#b1502f",
    body: "#e9c34a",
    light: "#f8e081",
    spec: "#fef5ce",
    stripeLight: "#5c4a3d",
    stripeMid: "#392423",
    stripeDark: "#221016",
    blush1: "#f1ad64",
    blush2: "#f69e74",
    white: "#ffffff",
    wingShade: "#8294b1",
    wingLight: "#c8cdd6",
    crownTop: "#ffe9a6",
    crownMid: "#f7ce5c",
    crownDark: "#ca8b2b",
    crownGem: "#e4566a",
  },
  silver: {
    bg: "transparent",
    outline: "#4b5563",
    shade: "#9ca3af",
    body: "#d1d5db",
    light: "#e5e7eb",
    spec: "#f9fafb",
    stripeLight: "#6b7280",
    stripeMid: "#4b5563",
    stripeDark: "#374151",
    blush1: "#cbd5e1",
    blush2: "#d1d5db",
    white: "#ffffff",
    wingShade: "#94a3b8",
    wingLight: "#e2e8f0",
    crownTop: "#f3f4f6",
    crownMid: "#d1d5db",
    crownDark: "#9ca3af",
    crownGem: "#9ca3af",
  },
  workers: [
    // Lavender
    {
      bg: "#eef2ff",
      outline: "#2b1e4a",
      shade: "#6d5bd0",
      body: "#9b8cf7",
      light: "#c4baff",
      spec: "#ede9fe",
      stripeLight: "#4c3d75",
      stripeMid: "#332557",
      stripeDark: "#1f1538",
      blush1: "#f0abfc",
      blush2: "#f472b6",
      white: "#ffffff",
      wingShade: "#8ea4c8",
      wingLight: "#dbe6f5",
    },
    // Sky
    {
      bg: "#e0f2fe",
      outline: "#173042",
      shade: "#2b82b5",
      body: "#56bce6",
      light: "#9be0fa",
      spec: "#e0f7ff",
      stripeLight: "#335469",
      stripeMid: "#213a4a",
      stripeDark: "#132430",
      blush1: "#f9a8d4",
      blush2: "#fb7185",
      white: "#ffffff",
      wingShade: "#8aa6c4",
      wingLight: "#dbeafe",
    },
    // Mint
    {
      bg: "#ecfdf5",
      outline: "#14382c",
      shade: "#248f6e",
      body: "#4fd1a1",
      light: "#96ebd0",
      spec: "#dcfff2",
      stripeLight: "#2e594a",
      stripeMid: "#1e3f34",
      stripeDark: "#122620",
      blush1: "#fda4af",
      blush2: "#fb7185",
      white: "#ffffff",
      wingShade: "#8aa4b8",
      wingLight: "#dce8f2",
    },
    // Honey-gold
    {
      bg: "#fef9c3",
      outline: "#451c1e",
      shade: "#b1502f",
      body: "#e9c34a",
      light: "#f8e081",
      spec: "#fef5ce",
      stripeLight: "#5c4a3d",
      stripeMid: "#392423",
      stripeDark: "#221016",
      blush1: "#f1ad64",
      blush2: "#f69e74",
      white: "#ffffff",
      wingShade: "#8294b1",
      wingLight: "#c8cdd6",
    },
    // Rose-peach
    {
      bg: "#fce7f3",
      outline: "#471a2b",
      shade: "#c24b73",
      body: "#f27fa6",
      light: "#fdb3cc",
      spec: "#ffe4ee",
      stripeLight: "#693648",
      stripeMid: "#472230",
      stripeDark: "#2b121c",
      blush1: "#fb923c",
      blush2: "#f43f5e",
      white: "#ffffff",
      wingShade: "#8fa2bd",
      wingLight: "#e0e7f3",
    },
  ],
};

const state = {
  connected: false,
  connecting: false,
  canCallServer: true,
  hostTheme: null,
  transport: "mcp-app", // "mcp-app" | "http"
  webBoot: null,

  data: null,
  swarm: null,
  contextId: null,
  explicitSwarmId: null,

  view: "overview", // "overview" | "board" | "members" | "graph"
  autoRefresh: true,
  refreshing: false,

  // Overview
  progressOpen: false,
  expandedWorkstreams: new Set(),
  timelineIdx: null, // null = latest
  timelineCompare: false,

  // Board
  selectedChannel: "all", // "all" | channel name
  composerChannel: "main",
  boardFilterOpen: false,
  boardQuery: "",
  createChOpen: false,
  channelDrafts: new Map(),
  channelSilent: new Map(),
  expandedMsgs: new Set(),
  boardAtBottom: true,
  openThreadRoot: null,
  threadData: null,
  threadLoading: false,
  threadError: null,
  threadDrafts: new Map(),
  threadSilent: new Map(),

  // Members
  membersQuery: "",
  showRetiredMembers: true,
  selectedWorker: null,
  inspectorOpen: false,
  workerTab: "stream", // "stream" | "output" | "git"
  workerRaw: false,
  workerDetail: null,
  workerLoading: false,
  workerError: null,
  workerDrafts: new Map(),
  expandedSteps: new Set(),

  // Graph & Replay
  graphMode: "hive", // "hive" | "mentions"
  mentionsHideInactive: null, // null = auto (hide inactive on large swarms > 20)
  mentionsExpandAll: false,
  mentionsLastStats: null, // { shown, total, hidden }
  graphBaseVb: null, // { x, y, w, h }
  pbCursor: null, // null = live head, integer = 0..posts.length-1
  pbPlaying: false,
  pbPacing: "even", // "even" | "real"
  pbSpeed: 1,

  // Utility Drawer
  drawerOpen: false,
  drawerTab: "subagents",
  capDraft: null,
  capEditing: false,
  capBusy: false,
  expandedSubagents: new Set(),
  subagentDetecting: false,
  fetchedModels: {},
  fetchingModels: new Set(),
  customHarnessOpen: false,
  workerPermOpen: false,
  workerDraft: null,
  spawnModalOpen: false,
  spawnDraft: null,
  newSwarmModalOpen: false,
  newSwarmDraft: null,

  // Rules
  rules: {
    loaded: false,
    loading: false,
    saving: false,
    dirty: false,
    content: "",
    savedContent: "",
    path: "rules/AGENTS.local.md",
    status: "",
    error: null,
  },

  // Artifact Modal
  artifactModal: {
    open: false,
    id: null,
    loading: false,
    error: null,
    data: null,
    mode: "md",
  },

  confirm: null,
  busyAction: false,
  error: null,
};

const $ = (id) => document.getElementById(id);
const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC_MAP[c]);

function setHtml(el, html) {
  if (!el) return;
  if (htmlCache.get(el) === html) return;
  htmlCache.set(el, html);
  el.innerHTML = html;
}

/* ============================
   Unified Crisp Custom Dropdown (#sw-menu) & Switch
   ============================ */
const SW_CHEV_SVG = `<svg class="sw-select-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>`;
const swMenus = new Map();
let activeSwMenu = null; // { key, triggerEl, anchorEl }

function closeSwMenu() {
  const menu = $("sw-menu");
  if (menu) menu.classList.add("hidden");
  if (activeSwMenu?.triggerEl) {
    activeSwMenu.triggerEl.classList.remove("open");
    activeSwMenu.triggerEl.setAttribute("aria-expanded", "false");
  }
  activeSwMenu = null;
}

function renderSwMenuOptions(menu, entry, { loading = false } = {}) {
  if (!menu) return;
  if (loading) {
    menu.innerHTML = `<div class="sw-menu-empty">获取模型中…</div>`;
    return;
  }
  const opts = Array.isArray(entry?.options) ? entry.options : [];
  menu.innerHTML = opts.length
    ? opts.map((opt, idx) => {
        const val = String(opt.value ?? "");
        const selected = String(entry.value ?? "") === val;
        const optHtml = `<button type="button" class="sw-menu-opt ${selected ? "selected" : ""}" role="option" aria-selected="${selected}" data-sw-opt="${idx}">
          <span class="sw-menu-opt-label">${esc(opt.label ?? val)}</span>
          ${selected ? `<span class="sw-menu-opt-check" aria-hidden="true">✓</span>` : ""}
        </button>`;
        if (opt.removable) {
          return `<div class="sw-menu-row ${selected ? "selected" : ""}">${optHtml}<button type="button" class="sw-menu-del" data-sw-del="${idx}" title="移除模型" aria-label="移除 ${esc(val)}">×</button></div>`;
        }
        return optHtml;
      }).join("")
    : `<div class="sw-menu-empty">${esc(entry?.emptyText || "无选项")}</div>`;
}

function liveSwAnchor(key, fallbackEl) {
  if (fallbackEl && fallbackEl.isConnected) return fallbackEl;
  return document.querySelector(`[data-sw-anchor="${key}"]`) || document.querySelector(`[data-sw-select="${key}"]`) || fallbackEl;
}

function positionSwMenu(menu, anchorEl, key = "") {
  if (!menu) return;
  const el = key ? liveSwAnchor(key, anchorEl) : anchorEl;
  if (!el) return;
  menu.style.visibility = "hidden";
  menu.style.maxHeight = "260px";

  const rect = el.getBoundingClientRect();
  const minW = Math.max(Math.round(rect.width), 124);
  const maxW = Math.max(minW, Math.min(380, window.innerWidth - 16));
  menu.style.minWidth = `${minW}px`;
  menu.style.maxWidth = `${maxW}px`;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const naturalH = menu.scrollHeight + 2;
  const spaceBelow = vh - rect.bottom - 8;
  const spaceAbove = rect.top - 8;
  const placeBelow = spaceBelow >= Math.min(naturalH, 160) || spaceBelow >= spaceAbove;
  const maxH = Math.max(84, Math.min(260, placeBelow ? spaceBelow : spaceAbove));
  menu.style.maxHeight = `${maxH}px`;

  const menuH = Math.min(naturalH, maxH);
  const menuW = Math.min(maxW, Math.max(minW, menu.offsetWidth));
  const top = placeBelow
    ? Math.max(8, Math.round(rect.bottom + 4))
    : Math.max(8, Math.round(rect.top - menuH - 4));
  const left = Math.max(8, Math.min(Math.round(rect.left), vw - menuW - 8));

  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  menu.style.visibility = "visible";
  return rect;
}

function engineForModelMenuKey(key) {
  if (key.startsWith("hf-model:")) return key.slice("hf-model:".length);
  if (key === "sp-model") return state.spawnDraft?.engine || null;
  if (key === "ns-model") return state.newSwarmDraft?.defaultEngine || null;
  return null;
}

function buildHarnessModelOptions(id) {
  return [
    { value: "", label: "自动" },
    ...getCatalogModelsForEngine(id).map((o) => ({ value: o.value, label: o.value, removable: true })),
  ];
}

function openSwMenu(key, triggerEl, anchorEl = triggerEl) {
  const entry = swMenus.get(key);
  const menu = $("sw-menu");
  if (!entry || !menu || !triggerEl || triggerEl.disabled) return;
  if (activeSwMenu && activeSwMenu.key === key && activeSwMenu.triggerEl === triggerEl) {
    closeSwMenu();
    return;
  }
  closeSwMenu();

  const fetchEngineId = engineForModelMenuKey(key);
  const needsFetch = Boolean(fetchEngineId && (!Array.isArray(state.fetchedModels[fetchEngineId]) || state.fetchedModels[fetchEngineId].length === 0));

  renderSwMenuOptions(menu, entry, { loading: needsFetch });
  menu.classList.remove("hidden");
  const targetAnchor = anchorEl || triggerEl;
  const rect = positionSwMenu(menu, targetAnchor);

  triggerEl.classList.add("open");
  triggerEl.setAttribute("aria-expanded", "true");
  activeSwMenu = { key, triggerEl, anchorEl: targetAnchor, openTop: rect.top, openLeft: rect.left };

  if (needsFetch) {
    state.fetchingModels.add(fetchEngineId);
    void callTool("app_save_harness", { action: "fetch_models", id: fetchEngineId })
      .then((res) => {
        if (state.data) {
          if (res.engines) { state.data.engines = res.engines; state.data.harnesses = res.engines; }
          if (res.models) state.data.models = res.models;
        }
        mergeFetchedModels(res.fetchedModels, fetchEngineId, res.catalog);
        if (state.drawerOpen && state.drawerTab === "subagents") {
          renderDrawerSubagentsPane(true);
        }
        if (activeSwMenu?.key === key) {
          const updatedOpts = key.startsWith("hf-model:")
            ? buildHarnessModelOptions(fetchEngineId)
            : getCatalogModelsForEngine(fetchEngineId);
          const curEntry = swMenus.get(key) || entry;
          curEntry.options = updatedOpts;
          swMenus.set(key, curEntry);
          renderSwMenuOptions(menu, curEntry, { loading: false });
          const nextAnchor = liveSwAnchor(key, targetAnchor);
          const nextRect = positionSwMenu(menu, nextAnchor, key);
          if (activeSwMenu?.key === key && nextAnchor && nextRect) {
            activeSwMenu.anchorEl = nextAnchor;
            activeSwMenu.openTop = nextRect.top;
            activeSwMenu.openLeft = nextRect.left;
          }
        }
      })
      .catch((err) => {
        if (activeSwMenu?.key === key) {
          const curEntry = swMenus.get(key) || entry;
          renderSwMenuOptions(menu, curEntry, { loading: false });
          const nextAnchor = liveSwAnchor(key, targetAnchor);
          const nextRect = positionSwMenu(menu, nextAnchor, key);
          if (activeSwMenu?.key === key && nextAnchor && nextRect) {
            activeSwMenu.anchorEl = nextAnchor;
            activeSwMenu.openTop = nextRect.top;
            activeSwMenu.openLeft = nextRect.left;
          }
        }
        showToast(err instanceof Error ? err.message : String(err), true);
      })
      .finally(() => {
        state.fetchingModels.delete(fetchEngineId);
        if (state.drawerOpen && state.drawerTab === "subagents") renderDrawerSubagentsPane(true);
        if (state.spawnModalOpen) renderSpawnModal(true);
        if (state.inspectorOpen) renderWorkerInspectorHeader();
        if (activeSwMenu?.key === key) {
          const nextAnchor = liveSwAnchor(key, targetAnchor);
          const nextRect = positionSwMenu(menu, nextAnchor, key);
          if (activeSwMenu?.key === key && nextAnchor && nextRect) {
            activeSwMenu.anchorEl = nextAnchor;
            activeSwMenu.openTop = nextRect.top;
            activeSwMenu.openLeft = nextRect.left;
          }
        }
      });
  }
}

function swSelectHtml({ key, value, options, placeholder = "请选择", sm = false, ghost = false, full = false, disabled = false, id = "", title = "" }) {
  const list = Array.isArray(options) ? options : [];
  swMenus.set(key, { value: value ?? "", options: list });
  const matched = list.find((o) => String(o.value ?? "") === String(value ?? ""));
  const label = matched ? (matched.label ?? matched.value) : (value || placeholder);
  const cls = ["sw-select", sm ? "sm" : "", ghost ? "ghost" : "", full ? "full" : ""].filter(Boolean).join(" ");
  const isOpen = activeSwMenu?.key === key;
  return `<button type="button"${id ? ` id="${esc(id)}"` : ""} class="${cls}${isOpen ? " open" : ""}" data-sw-select="${esc(key)}" aria-haspopup="listbox" aria-expanded="${isOpen}"${disabled ? " disabled" : ""}${title ? ` title="${esc(title)}"` : ""}>
    <span class="sw-select-label">${esc(label)}</span>${SW_CHEV_SVG}
  </button>`;
}

function swComboHtml({ key, inputId = "", inputAttr = "", value = "", options = [], placeholder = "", mono = true, emptyText = "" }) {
  const list = Array.isArray(options) ? options : [];
  swMenus.set(key, { value: value ?? "", options: list, emptyText });
  return `<div class="sw-combo" data-sw-anchor="${esc(key)}">
    <input type="text"${inputId ? ` id="${esc(inputId)}"` : ""} ${inputAttr}${mono ? ' class="mono"' : ""} value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" />
    <button type="button" class="sw-combo-btn" data-sw-select="${esc(key)}" data-sw-anchor-btn="${esc(key)}" aria-label="展开选项" aria-haspopup="listbox" aria-expanded="${activeSwMenu?.key === key}">${SW_CHEV_SVG}</button>
  </div>`;
}

function swSwitchHtml({ checked = false, label = "", disabled = false, id = "", dataAttr = "", title = "", ariaLabel = "" }) {
  return `<button type="button" role="switch"${id ? ` id="${esc(id)}"` : ""} ${dataAttr} class="sw-switch" aria-checked="${checked ? "true" : "false"}"${disabled ? " disabled" : ""}${title ? ` title="${esc(title)}"` : ""}${ariaLabel ? ` aria-label="${esc(ariaLabel)}"` : ""}>
    <span class="sw-switch-track" aria-hidden="true"><span class="sw-switch-thumb"></span></span>
    ${label ? `<span>${esc(label)}</span>` : ""}
  </button>`;
}

const SANDBOX_LABELS = { "read-only": "只读", "workspace-write": "可写", "danger-full-access": "完全权限" };
const sandboxLabel = (s) => SANDBOX_LABELS[s] || s;
const SANDBOX_OPTS = [
  { value: "read-only", label: "只读" },
  { value: "workspace-write", label: "可写" },
  { value: "danger-full-access", label: "完全权限" },
];
const EFFORT_OPTS = ["low", "medium", "high", "xhigh", "max"].map((v) => ({ value: v, label: v }));

function getVisibleEngines({ includeId = null } = {}) {
  return getEngineList().filter((e) => e.registered === true || (includeId && e.id === includeId));
}

function handleSwMenuSelect(key, value) {
  if (key === "web-swarm") {
    if (!value) return;
    state.explicitSwarmId = value;
    if (state.transport === "http") {
      try {
        const u = new URL(location.href);
        u.searchParams.set("swarmId", value);
        history.replaceState(null, "", u.toString());
      } catch {}
    }
    void refreshState({ silent: false });
    return;
  }
  if (key === "pb-pacing") {
    state.pbPacing = value;
    updatePlaybackControls();
    return;
  }
  if (key === "pb-speed") {
    state.pbSpeed = Number(value) || 1;
    updatePlaybackControls();
    return;
  }
  if (key === "tier") {
    void changeTier(value);
    return;
  }
  if (key.startsWith("hf-effort:")) {
    const id = key.slice("hf-effort:".length);
    state.harnessEffortDrafts = state.harnessEffortDrafts || {};
    state.harnessEffortDrafts[id] = value;
    renderDrawerSubagentsPane(true);
    return;
  }
  if (key.startsWith("hf-sandbox:")) {
    const id = key.slice("hf-sandbox:".length);
    state.harnessDrafts = state.harnessDrafts || {};
    const cur = state.harnessDrafts[id] || {};
    const next = { ...cur, defaultSandbox: value };
    if (value === "danger-full-access") next.defaultNetwork = true;
    else if (id === "dsh") next.defaultNetwork = false;
    state.harnessDrafts[id] = next;
    renderDrawerSubagentsPane(true);
    return;
  }
  if (key.startsWith("hf-model:")) {
    const id = key.slice("hf-model:".length);
    state.harnessDrafts = state.harnessDrafts || {};
    state.harnessDrafts[id] = { ...(state.harnessDrafts[id] || {}), defaultModel: String(value ?? "") };
    const nextEffs = getEffortsForModel(id, String(value ?? ""));
    if (nextEffs.length && state.harnessEffortDrafts && !nextEffs.includes(state.harnessEffortDrafts[id])) {
      state.harnessEffortDrafts[id] = pickDefaultEffort(id, String(value ?? ""), nextEffs);
    }
    renderDrawerSubagentsPane(true);
    return;
  }
  if (key === "ch-prompt-mode") {
    state.customDraft = { ...(state.customDraft || {}), promptMode: value };
    renderDrawerSubagentsPane(true);
    return;
  }
  if (key === "ch-output-mode") {
    state.customDraft = { ...(state.customDraft || {}), outputMode: value };
    renderDrawerSubagentsPane(true);
    return;
  }
  if (key === "worker-engine") {
    const m = findMember(state.selectedWorker);
    if (!m) return;
    if (!state.workerDraft) state.workerDraft = makeWorkerDraftFromMember(m);
    state.workerDraft.engine = value;
    const models = getModelsForEngine(value);
    state.workerDraft.model = models[0]?.id || "";
    state.workerDraft.effort = models[0]?.defaultEffort || "medium";
    if (!state.data?.engines?.[value]?.capabilities?.canSpawn) state.workerDraft.canSpawn = false;
    if (value === "dsh" && state.workerDraft.sandbox !== "danger-full-access") state.workerDraft.network = false;
    state.workerPermOpen = true;
    renderWorkerInspectorHeader();
    return;
  }
  if (key === "worker-model") {
    const m = findMember(state.selectedWorker);
    if (!m) return;
    const models = getModelsForEngine(state.workerDraft?.engine || m.engine);
    const picked = models.find((x) => x.id === value);
    const effort = picked?.efforts?.includes(m.effort) ? m.effort : (picked?.defaultEffort || "medium");
    if (state.workerPermOpen || (state.workerDraft && state.workerDraft.engine !== normalizeEngine(m.engine))) {
      if (!state.workerDraft) state.workerDraft = makeWorkerDraftFromMember(m);
      state.workerDraft.model = value;
      state.workerDraft.effort = effort;
      renderWorkerInspectorHeader();
    } else {
      void workerAction("model", m.name, { model: value, effort });
    }
    return;
  }
  if (key === "worker-effort") {
    const m = findMember(state.selectedWorker);
    if (!m) return;
    if (state.workerPermOpen || (state.workerDraft && state.workerDraft.engine !== normalizeEngine(m.engine))) {
      if (!state.workerDraft) state.workerDraft = makeWorkerDraftFromMember(m);
      state.workerDraft.effort = value;
      renderWorkerInspectorHeader();
    } else {
      void workerAction("model", m.name, { model: m.resolvedModel || m.model, effort: value });
    }
    return;
  }
  if (key === "worker-sandbox") {
    const m = findMember(state.selectedWorker);
    if (!m) return;
    if (!state.workerDraft) state.workerDraft = makeWorkerDraftFromMember(m);
    state.workerDraft.sandbox = value;
    if (value === "danger-full-access") state.workerDraft.network = true;
    else if (state.workerDraft.engine === "dsh") state.workerDraft.network = false;
    renderWorkerInspectorHeader();
    return;
  }
  if (key === "sp-engine" && state.spawnDraft) {
    const em = state.data?.engines?.[value] || {};
    const pol = state.swarm?.effectivePolicy || state.data?.globalPolicy || {};
    const models = getModelsForEngine(value);
    const nextModel = em.defaultModel || models[0]?.id || "";
    const nextSandbox = em.defaultSandbox || pol.defaultSandbox || "read-only";
    const nextEffs = getEffortsForModel(value, nextModel);
    const defNet = em.defaultNetwork !== null && em.defaultNetwork !== undefined ? Boolean(em.defaultNetwork) : (nextSandbox === "danger-full-access" ? true : Boolean(pol.defaultNetwork));
    const defCollab = em.defaultCollab !== null && em.defaultCollab !== undefined ? Boolean(em.defaultCollab) : (pol.defaultCollab !== false);
    state.spawnDraft.engine = value;
    state.spawnDraft.model = nextModel;
    state.spawnDraft.effort = nextEffs.includes(em.defaultEffort) ? em.defaultEffort : (pickDefaultEffort(value, nextModel, nextEffs) || "medium");
    state.spawnDraft.sandbox = nextSandbox;
    state.spawnDraft.network = (value === "dsh" && nextSandbox !== "danger-full-access") ? false : defNet;
    state.spawnDraft.collab = defCollab;
    state.spawnDraft.canSpawn = Boolean(pol.defaultCanSpawn && em.capabilities?.canSpawn && value !== "dsh");
    renderSpawnModal(true);
    return;
  }
  if (key === "sp-model" && state.spawnDraft) {
    state.spawnDraft.model = value;
    const effs = getEffortsForModel(state.spawnDraft.engine, value);
    if (effs.length && !effs.includes(state.spawnDraft.effort)) {
      state.spawnDraft.effort = pickDefaultEffort(state.spawnDraft.engine, value, effs);
    }
    renderSpawnModal(true);
    return;
  }
  if (key === "sp-effort" && state.spawnDraft) {
    state.spawnDraft.effort = value;
    renderSpawnModal(true);
    return;
  }
  if (key === "sp-model" && state.spawnDraft) {
    state.spawnDraft.model = value;
    const inp = $("sp-model");
    if (inp) inp.value = value;
    return;
  }
  if (key === "sp-sandbox" && state.spawnDraft) {
    state.spawnDraft.sandbox = value;
    if (value === "danger-full-access") state.spawnDraft.network = true;
    else if (state.spawnDraft.engine === "dsh") state.spawnDraft.network = false;
    renderSpawnModal(true);
    return;
  }
  if (key === "sp-workspace" && state.spawnDraft) {
    state.spawnDraft.workspace = value;
    renderSpawnModal(true);
    return;
  }
  if (key === "ns-engine" && state.newSwarmDraft) {
    state.newSwarmDraft.title = $("ns-title")?.value || "";
    state.newSwarmDraft.cwd = $("ns-cwd")?.value || "";
    state.newSwarmDraft.defaultEngine = value;
    state.newSwarmDraft.defaultModel = "";
    renderNewSwarmModal();
    return;
  }
  if (key === "ns-model" && state.newSwarmDraft) {
    state.newSwarmDraft.defaultModel = value;
    const inp = $("ns-model");
    if (inp) inp.value = value;
  }
}

function showToast(msg, isError = false, durationMs = null) {
  const el = $("toast");
  if (!el) return;
  el.textContent = String(msg || "");
  el.classList.toggle("error", Boolean(isError));
  el.classList.remove("hidden");
  clearTimeout(timers.toast);
  const ms = durationMs != null ? durationMs : (isError ? 3600 : 2200);
  timers.toast = setTimeout(() => el.classList.add("hidden"), ms);
}

function setConfirm(kind, id) {
  clearTimeout(timers.confirm);
  state.confirm = { kind, id, ts: Date.now() };
  timers.confirm = setTimeout(() => {
    if (state.confirm?.kind === kind && state.confirm?.id === id) {
      state.confirm = null;
      renderDynamic();
    }
  }, 4000);
}
const isConfirmed = (kind, id) => state.confirm?.kind === kind && String(state.confirm?.id ?? "") === String(id ?? "");
function clearConfirm() { clearTimeout(timers.confirm); state.confirm = null; }

/* ============================
   Formatters & Safe Helpers
   ============================ */
function hashStr(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function beePalette(name, { isCoordinator = false, silver = false } = {}) {
  if (silver) return BEE_PALETTES.silver;
  if (isCoordinator || name === "coordinator") return BEE_PALETTES.coordinator;
  return BEE_PALETTES.workers[hashStr(name) % BEE_PALETTES.workers.length];
}

function beeGlyphElements(pal, { x = 0, y = 0, scale = 1, opacity = 1, isCoordinator = false, working = false, seed = "" } = {}) {
  const sprite = isCoordinator ? BEE_QUEEN_SPRITE : BEE_WORKER_SPRITE;
  const renderRects = (list) => list.map(([px, py, w, h, key]) =>
    `<rect x="${px}" y="${py}" width="${w}" height="${h}" fill="${pal[key] || pal.body}"/>`
  ).join("");
  const inner = `<g class="bee-bob">${renderRects(sprite.body)}<g class="bee-wings">${renderRects(sprite.wings)}</g></g>`;
  const delayStyle = working ? ` style="--bee-delay:${-(hashStr(seed || (isCoordinator ? "coordinator" : "worker")) % 900)}ms"` : "";
  const cls = working ? ` class="bee-working"` : "";
  if (x === 0 && y === 0 && scale === 1 && opacity === 1) {
    return working ? `<g${cls}${delayStyle}>${inner}</g>` : inner;
  }
  return `<g${cls}${delayStyle} transform="translate(${x} ${y}) scale(${scale})" opacity="${opacity}" shape-rendering="crispEdges">${inner}</g>`;
}

function beeAvatarHtml(name, { size = "md", role = null, statusBadge = null, working = false, sleepy = false } = {}) {
  const isCoord = role === "coordinator" || name === "coordinator";
  const pal = beePalette(name, { isCoordinator: isCoord });
  const bgStyle = isCoord ? "" : `background:${pal.bg};`;
  const badgeHtml = statusBadge ? `<span class="bee-status-badge ${esc(statusBadge)}" aria-hidden="true"></span>` : "";
  const zHtml = sleepy ? `<span class="bee-z-mark" aria-hidden="true">Z</span>` : "";
  return `<span class="bee-tile ${size} ${isCoord ? "coord" : ""}" style="${bgStyle}" aria-hidden="true">${zHtml}<svg viewBox="0 -2 18 19" style="overflow:visible" shape-rendering="crispEdges">${beeGlyphElements(pal, { isCoordinator: isCoord, working: Boolean(working), seed: name })}</svg>${badgeHtml}</span>`;
}

function basename(p) {
  if (!p) return "";
  const s = String(p).replace(/[\\/]+$/, "");
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0 B";
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(v));
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = typeof ts === "number" ? new Date(ts) : new Date(String(ts));
  if (Number.isNaN(d.getTime())) return String(ts).slice(11, 16) || "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtWeekdayTime(ts) {
  if (!ts) return "";
  const d = typeof ts === "number" ? new Date(ts) : new Date(String(ts));
  if (Number.isNaN(d.getTime())) return fmtTime(ts);
  const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${days[d.getDay()]}${fmtTime(d.getTime())}`;
}

function fmtSpanDuration(ms) {
  const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function fmtDuration(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "";
  return v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(v < 10000 ? 1 : 0)}s`;
}

function fmtError(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  if (typeof err === "object") return err.message || err.code || err.kind || "执行异常";
  return String(err);
}

function shortPath(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  if (s.length <= 22) return s;
  const parts = s.split("/").filter(Boolean);
  if (parts.length >= 2) return parts.slice(-2).join("/");
  return `…${s.slice(-18)}`;
}

function truncateText(str, max) {
  const s = String(str || "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

function stripMarkdownPreview(str) {
  return String(str || "")
    .replace(/```[\s\S]*?```/g, "[代码]")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

const BUILTIN_ENGINE_LABELS = { agy: "Antigravity CLI", codex: "Codex", claude: "Claude Code", dsh: "DSH", gemini: "Gemini CLI", opencode: "OpenCode" };
const BUILTIN_ENGINE_CLASSES = new Set(["agy", "codex", "claude", "dsh", "gemini", "opencode"]);
const ENGINE_MONOGRAMS = { agy: "A", codex: "C", claude: "Cl", dsh: "D", gemini: "G", opencode: "O" };
const normalizeEngine = (e) => String(e || "codex").trim().toLowerCase() || "codex";
const engineClass = (e) => {
  const k = normalizeEngine(e);
  return BUILTIN_ENGINE_CLASSES.has(k) ? k : "custom";
};
const engineLabel = (e) => {
  const k = normalizeEngine(e);
  return state.data?.engines?.[k]?.label || BUILTIN_ENGINE_LABELS[k] || k;
};
const engineMonogram = (e) => {
  const k = normalizeEngine(e?.id || e);
  if (ENGINE_MONOGRAMS[k]) return ENGINE_MONOGRAMS[k];
  const src = String(e?.label || k).trim();
  return src ? src[0].toUpperCase() : "?";
};
const engineTag = (e, role) => (role === "coordinator" ? "" : `<span class="engine-tag ${esc(engineClass(e))}">${esc(engineLabel(e))}</span>`);
const getEngineList = () => Object.values(state.data?.engines || {}).filter((e) => e && e.id);

function postMentionsMemberForPlayback(p, m) {
  if (!p || !m) return false;
  const mentions = p.mentions && typeof p.mentions === "object" ? p.mentions : null;
  if (mentions) {
    if (mentions.all && m.collab !== false && !m.pure) return true;
    const list = Array.isArray(mentions.members) ? mentions.members : [];
    if (list.includes(m.name) || (m.group && list.includes(m.group))) return true;
    return false;
  }
  const text = String(p.text || "");
  if (m.collab !== false && !m.pure && /(?<![A-Za-z0-9_.-])@all(?![A-Za-z0-9_-])/i.test(text)) return true;
  const re = /(?<![A-Za-z0-9_.-])@([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const tok = match[1].toLowerCase();
    if (tok === m.name.toLowerCase() || (m.group && tok === m.group.toLowerCase())) return true;
  }
  return false;
}

function isMemberTaskDone(m, { posts = null, upToSeq = null } = {}) {
  if (!m || m.role === "coordinator") return false;
  const isHist = upToSeq != null;
  const srcPosts = Array.isArray(posts) ? posts : getBoard();

  if (!isHist) {
    if (m.killed || m.state === "killed") return true;
    if (m.lastError || m.retrying || m.state === "retrying" || m.state === "working" || m.state === "running" || m.queued || m.queueInfo) return false;
    const s = String(m.state || "").toLowerCase();
    if (s === "done" || s === "completed") return true;
    if (typeof m.taskDone === "boolean") return m.taskDone;

    let lastDoneSeq = 0;
    let lastBlockedSeq = 0;
    for (const p of srcPosts) {
      if (p.agent !== m.name || p.silent) continue;
      const text = String(p.text || "");
      if (/\[done\]/i.test(text)) lastDoneSeq = p.seq;
      if (/\[blocked\]/i.test(text)) lastBlockedSeq = p.seq;
    }
    const wokenAfter = (seq) => srcPosts.some((p) => {
      if (p.seq <= seq || p.agent === m.name || p.agent === "monitor" || p.silent || p.kind === "stall") return false;
      if (p.agent === "coordinator" && /^\[done\](?:\s|$)/i.test(String(p.text || "").trim())) return false;
      return postMentionsMemberForPlayback(p, m);
    });
    if (lastDoneSeq > 0 && lastDoneSeq > lastBlockedSeq && !wokenAfter(lastDoneSeq)) return true;
    if ((m.pure || m.collab === false) && (m.turns || 0) >= 1 && lastBlockedSeq <= lastDoneSeq) {
      return !wokenAfter(m.last_post_seq || m.read_seq || 0);
    }
    if (Boolean(state.swarm?.meta?.doneAt) && (m.turns || 0) >= 1 && lastBlockedSeq <= lastDoneSeq) return true;
    return false;
  }

  let lastDoneSeq = 0;
  let lastBlockedSeq = 0;
  let hasMemberPost = false;
  let hasBrief = false;
  let coordClosedAt = 0;
  for (const p of srcPosts) {
    if (p.seq > upToSeq) continue;
    if (p.agent === m.name && !p.silent) {
      hasMemberPost = true;
      const text = String(p.text || "");
      if (/\[done\]/i.test(text)) lastDoneSeq = p.seq;
      if (/\[blocked\]/i.test(text)) lastBlockedSeq = p.seq;
    } else if (p.agent === "coordinator") {
      const trimmed = String(p.text || "").trim();
      const hasAnyMention = Boolean(p.mentions?.all || (p.mentions?.members || []).length || (p.mentions?.channels || []).length);
      if (!p.silent && /^\[done\](?:\s|$)/i.test(trimmed) && !hasAnyMention) coordClosedAt = p.seq;
      if (p.kind === "brief" && postMentionsMemberForPlayback(p, m)) hasBrief = true;
    }
  }
  const wokenAfter = (seq) => srcPosts.some((p) => {
    if (p.seq <= seq || p.seq > upToSeq || p.agent === m.name || p.agent === "monitor" || p.silent || p.kind === "stall") return false;
    if (p.agent === "coordinator" && /^\[done\](?:\s|$)/i.test(String(p.text || "").trim())) return false;
    return postMentionsMemberForPlayback(p, m);
  });
  if (lastDoneSeq > 0 && lastDoneSeq > lastBlockedSeq && !wokenAfter(lastDoneSeq)) return true;
  if ((m.pure || m.collab === false) && hasMemberPost && lastBlockedSeq <= lastDoneSeq) {
    const lastSelfSeq = srcPosts.reduce((mx, p) => (p.seq <= upToSeq && p.agent === m.name && !p.silent ? Math.max(mx, p.seq) : mx), 0);
    if (!wokenAfter(lastSelfSeq)) return true;
  }
  if (coordClosedAt > 0 && (hasMemberPost || hasBrief) && !m.lastError && lastBlockedSeq <= lastDoneSeq) return true;
  return false;
}

function memberStateKey(m) {
  if (!m) return "idle";
  if (m.killed || m.state === "killed") return "killed";
  if (m.lastError && m.state !== "working" && !m.retrying) return "error";
  if (m.retrying || m.state === "retrying") return "retrying";
  if ((m.queueInfo || m.queued) && m.state !== "working") return "queued";
  const s = String(m.state || "").toLowerCase();
  if (s === "working" || s === "running") return "working";
  if (s === "done" || s === "completed" || isMemberTaskDone(m)) return "done";
  if (s === "waiting" || s === "parked") return "waiting";
  return "idle";
}

function memberStateLabel(m) {
  const k = memberStateKey(m);
  if (k === "working") return "运行中";
  if (k === "retrying") return m.retryCount ? `重试中 #${m.retryCount}` : "重试中";
  if (k === "queued") return m.queueInfo?.reason === "path_lock_conflict" ? "等锁" : "排队中";
  if (k === "error") return "异常";
  if (k === "killed") return "已退役";
  if (k === "done") return "已完成";
  return "待命";
}

function memberBadge(m) {
  const k = memberStateKey(m);
  if (k === "working" || k === "error" || k === "queued" || k === "retrying") return k;
  return null;
}

function getMembers() {
  const list = state.swarm?.members;
  if (Array.isArray(list)) return list;
  if (list && typeof list === "object") return Object.values(list);
  return [];
}

const findMember = (name) => getMembers().find((m) => m.name === name) || null;
const getBoard = () => (Array.isArray(state.swarm?.board) ? state.swarm.board : []);

function getChannels() {
  const raw = state.swarm?.channels;
  const board = getBoard();
  const counts = new Map();
  for (const p of board) {
    if (p.replyTo != null || p.rootSeq != null) continue;
    const ch = p.channel || "main";
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  const map = new Map();
  if (Array.isArray(raw)) {
    for (const c of raw) {
      if (typeof c === "string") map.set(c, { name: c, topic: "", archived: false, postCount: counts.get(c) || 0 });
      else if (c?.name) map.set(c.name, { name: c.name, topic: c.topic || "", archived: Boolean(c.archived), postCount: c.postCount ?? (counts.get(c.name) || 0) });
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, c] of Object.entries(raw)) {
      const name = c?.name || k;
      map.set(name, { name, topic: c?.topic || "", archived: Boolean(c?.archived), postCount: c?.postCount ?? (counts.get(name) || 0) });
    }
  }
  if (!map.has("main")) map.set("main", { name: "main", topic: "主频道", archived: false, postCount: counts.get("main") || 0 });
  for (const [ch, cnt] of counts.entries()) {
    if (!map.has(ch)) map.set(ch, { name: ch, topic: "", archived: false, postCount: cnt });
  }
  const list = [...map.values()];
  list.sort((a, b) => (a.name === "main" ? -1 : b.name === "main" ? 1 : a.archived !== b.archived ? (a.archived ? 1 : -1) : a.name.localeCompare(b.name)));
  return list;
}

function getPermissionChips(m, { compact = false } = {}) {
  if (!m || m.role === "coordinator") return "";
  const chips = [];
  const sandbox = m.sandbox || "read-only";
  const paths = Array.isArray(m.ownedPaths) ? m.ownedPaths.filter(Boolean) : [];
  if (sandbox === "danger-full-access") {
    const detached = Array.isArray(m.ownedPaths) && m.ownedPaths.length === 0;
    chips.push(`<span class="chip danger" title="${detached ? "完全权限（无本地写锁，用于远程/外部操作）" : "完全权限"}">${detached ? "Full · 无锁" : "Full"}</span>`);
  } else if (sandbox === "workspace-write") {
    if (paths.length === 0 || (paths.length === 1 && paths[0] === "*")) {
      chips.push(`<span class="chip ghost">W · *</span>`);
    } else {
      const label = compact ? shortPath(paths[0]) : paths.slice(0, 2).map(shortPath).join(", ");
      const extra = paths.length > (compact ? 1 : 2) ? ` +${paths.length - (compact ? 1 : 2)}` : "";
      chips.push(`<span class="chip ghost mono" title="${esc(paths.join(", "))}">W · ${esc(label + extra)}</span>`);
    }
  } else {
    chips.push(`<span class="chip">RO</span>`);
  }
  if (m.network === true) {
    chips.push(`<span class="chip info" title="允许网络访问">NET</span>`);
  }
  if (m.queueInfo?.reason === "path_lock_conflict") {
    const blk = m.queueInfo.blockingWorker ? `@${m.queueInfo.blockingWorker}` : "其他成员";
    chips.push(`<span class="chip warning" title="${esc((m.queueInfo.conflictingPaths || []).join(", "))}">等锁 ${esc(blk)}</span>`);
  } else if (m.queueInfo?.reason === "global_capacity") {
    chips.push(`<span class="chip warning">排队</span>`);
  }
  if (m.canSpawn) chips.push(`<span class="chip info">canSpawn</span>`);
  if (m.collab === false || m.pure) chips.push(`<span class="chip">纯执行</span>`);
  if (!compact && m.workspace?.mode === "worktree") chips.push(`<span class="chip ghost">worktree</span>`);
  if (Array.isArray(m.scopeViolations) && m.scopeViolations.length > 0) {
    chips.push(`<span class="chip danger">越界 ${m.scopeViolations.length}</span>`);
  }
  return chips.join("");
}

function getMemberUsageTokens(m) {
  const u = m?.usage;
  if (!u) return 0;
  return Number(u.totalTokens || ((u.inputTokens || 0) + (u.outputTokens || 0)) || 0);
}

function parseMentionsFromPost(post) {
  const out = [];
  const seen = new Set();
  const add = (tok) => {
    if (!tok || seen.has(tok) || tok === `@${post.agent}`) return;
    seen.add(tok);
    out.push(tok);
  };
  const m = post?.mentions;
  if (m && typeof m === "object") {
    for (const mem of m.members || []) add(`@${mem}`);
    for (const ch of m.channels || []) add(`@#${ch}`);
    if (m.all) add("@all");
  }
  if (out.length === 0 && typeof post?.text === "string") {
    const re = /(?<![A-Za-z0-9_.-])@(#?)([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
    let match;
    while ((match = re.exec(post.text)) !== null) {
      add(match[1] === "#" ? `@#${match[2].toLowerCase()}` : `@${match[2].toLowerCase()}`);
    }
  }
  return out;
}

function parseScreenshots(board) {
  const items = [];
  const re = /^\s*Screenshot:\s*([^|\n]+?)\s*\|\s*(.+?)\s*$/gm;
  for (const post of board || []) {
    const text = String(post.text || "");
    let match;
    while ((match = re.exec(text)) !== null) {
      const filePath = match[1].trim();
      const caption = match[2].trim();
      if (filePath) {
        items.push({ kind: "screenshot", path: filePath, caption, author: post.agent, channel: post.channel || "main", seq: post.seq, ts: post.ts });
      }
    }
  }
  return items;
}

function getTimelineItems() {
  // Only actual image screenshots belong in the Overview 进度 timeline card.
  // Text/hash artifacts stay in the drawer's 「共享产物」 tab and inline Board pills.
  const imgRe = /\.(png|jpe?g|webp|gif|svg)$/i;
  const shots = parseScreenshots(getBoard()).filter((s) => imgRe.test(String(s.path || "").trim()));
  shots.sort((a, b) => {
    const ta = a.ts ? new Date(a.ts).getTime() : 0;
    const tb = b.ts ? new Date(b.ts).getTime() : 0;
    return ta - tb;
  });
  return shots;
}

function getThreadSummary(seq) {
  const key = String(seq);
  const direct = state.swarm?.threadSummaries?.[key];
  if (direct && (direct.replyCount || 0) > 0) return direct;
  const replies = getBoard().filter((p) => (p.rootSeq === seq || p.replyTo === seq) && p.seq !== seq);
  if (replies.length === 0) return null;
  const parts = new Set();
  for (const r of replies) if (r.agent) parts.add(r.agent);
  const last = replies[replies.length - 1];
  return { rootSeq: seq, replyCount: replies.length, participants: [...parts], lastReplySeq: last.seq, lastReplyAt: last.ts };
}

function getWorkstreams() {
  const plan = state.swarm?.plan || null;
  const members = getMembers();
  const workers = members.filter((m) => m.role !== "coordinator");
  const isActive = (m) => ["working", "retrying"].includes(memberStateKey(m));
  const isWaiting = (m) => ["queued", "error"].includes(memberStateKey(m));
  const isDone = (m) => Boolean(m.killed || memberStateKey(m) === "done");
  const groups = [];
  const placed = new Set();

  if (Array.isArray(plan?.threads) && plan.threads.length > 0) {
    for (const th of plan.threads) {
      const explicitNames = Array.isArray(th.members) ? th.members : Array.isArray(th.workers) ? th.workers : [];
      const groupMembers = [];
      const pushUnique = (m) => { if (m && !groupMembers.includes(m)) groupMembers.push(m); };
      for (const n of explicitNames) pushUnique(findMember(typeof n === "string" ? n : n?.name));
      for (const m of workers) {
        if (th.id && m.group === th.id) pushUnique(m);
      }
      if (Array.isArray(th.tasks) && th.tasks.length > 0) {
        for (const tk of th.tasks) {
          const direct = findMember(tk);
          if (direct && direct.role !== "coordinator") pushUnique(direct);
          for (const m of workers) {
            if (m.group === tk) pushUnique(m);
          }
          const taskDesc = String(plan?.tasks?.[tk] || "").toLowerCase();
          if (taskDesc) {
            for (const m of workers) {
              if (taskDesc.includes(`@${m.name.toLowerCase()}`)) pushUnique(m);
            }
          }
        }
      }
      for (const gm of groupMembers) placed.add(gm.name);
      const taskCount = Array.isArray(th.tasks) && th.tasks.length > 0 ? th.tasks.length : groupMembers.length;
      const doneMembers = groupMembers.filter(isDone).length;
      const total = Math.max(groupMembers.length, 0);
      groups.push({
        id: th.id || th.title,
        title: th.title || th.id || "工作流",
        goal: th.goal || "",
        members: groupMembers,
        done: doneMembers,
        total: total || taskCount,
        hasActive: groupMembers.some(isActive),
        hasWaiting: groupMembers.some(isWaiting),
      });
    }
    const rest = workers.filter((m) => !placed.has(m.name));
    if (rest.length > 0) {
      groups.push({
        id: "_other",
        title: "其他",
        goal: "",
        members: rest,
        done: rest.filter(isDone).length,
        total: rest.length,
        hasActive: rest.some(isActive),
        hasWaiting: rest.some(isWaiting),
      });
    }
    return groups;
  }

  // Native Antigravity parity: when no plan.json exists, all workers live in a single "其他" group
  // (never grouped by communication channel #main/#<ch> or execution mode 纯执行).
  if (workers.length === 0) return [];
  return [{
    id: "_other",
    title: "其他",
    goal: "",
    members: workers,
    done: workers.filter(isDone).length,
    total: workers.length,
    hasActive: workers.some(isActive),
    hasWaiting: workers.some(isWaiting),
  }];
}

/* ============================
   Safe Markdown & Inline Tokens
   ============================ */
function renderInlineTokens(escapedHtml) {
  const codes = [];
  let s = escapedHtml.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codes.push(`<code>${code}</code>`) - 1;
    return `\u0000C${idx}\u0000`;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/artifact:\/\/([A-Za-z0-9._:-]*[A-Za-z0-9_-])/g, (_, id) =>
    `<button type="button" class="tok-artifact" data-open-artifact="${esc(id)}" title="预览产物 ${esc(id)}">📎 ${esc(id)}</button>`
  );
  s = s.replace(/\[done\]/gi, '<span class="tok-done">done</span>');
  s = s.replace(/\[blocked\]/gi, '<span class="tok-blocked">blocked</span>');
  s = s.replace(/(^|[\s(,:：，。])(@[a-zA-Z0-9][a-zA-Z0-9_-]*)/g, '$1<span class="tok-mention">$2</span>');
  s = s.replace(/(^|[\s(,:：，。])(#([a-zA-Z][a-zA-Z0-9_-]*))/g, '$1<span class="tok-channel">$2</span>');
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  return s;
}

function renderMarkdown(rawText, { richBoard = false } = {}) {
  const text = String(rawText ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return "";
  const blocks = [];
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```([^\s`]*)\s*$/.test(line)) {
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++;
      blocks.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    if (/^\s*---+\s*$/.test(line)) { blocks.push("<hr />"); i++; continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h && !richBoard) {
      blocks.push(`<h${h[1].length}>${renderInlineTokens(esc(h[2]))}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (line.trimStart().startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        qLines.push(renderInlineTokens(esc(lines[i].trimStart().replace(/^>\s?/, ""))));
        i++;
      }
      blocks.push(`<blockquote>${qLines.join("<br />")}</blockquote>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineTokens(esc(lines[i].replace(/^\s*[-*]\s+/, "")))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineTokens(esc(lines[i].replace(/^\s*\d+\.\s+/, "")))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    const pLines = [];
    while (
      i < lines.length && lines[i].trim() &&
      !/^\s*```/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) && !/^\s*---+\s*$/.test(lines[i]) &&
      !(richBoard ? false : /^#{1,4}\s+/.test(lines[i])) &&
      !lines[i].trimStart().startsWith(">")
    ) {
      pLines.push(renderInlineTokens(esc(lines[i])));
      i++;
    }
    blocks.push(`<p>${pLines.join("<br />")}</p>`);
  }
  return `<div class="md">${blocks.join("")}</div>`;
}

function renderDiff(raw) {
  return String(raw ?? "").split("\n").map((line) => {
    const e = esc(line);
    if (line.startsWith("+++") || line.startsWith("---")) return `<span>${e}</span>`;
    if (line.startsWith("@@")) return `<span class="diff-hunk">${e}</span>`;
    if (line.startsWith("+")) return `<span class="diff-add">${e}</span>`;
    if (line.startsWith("-")) return `<span class="diff-del">${e}</span>`;
    return e;
  }).join("\n");
}

/* ============================
   MCP App Communication
   ============================ */
function parseToolResult(res) {
  if (res?.isError) {
    const msg = res?.content?.find((c) => c.type === "text")?.text || "操作失败";
    throw new Error(msg);
  }
  if (res?.structuredContent != null) return res.structuredContent;
  const txt = res?.content?.find((c) => c.type === "text")?.text;
  if (txt) {
    try { return JSON.parse(txt); } catch { return { text: txt }; }
  }
  return null;
}

async function callTool(name, args = {}) {
  if (state.transport === "http") {
    const token = state.webBoot?.token || "";
    const resp = await fetch("/api/tool", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Swarm2-Token": token,
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    let payload = null;
    try { payload = await resp.json(); } catch {}
    if (!resp.ok || !payload?.ok) {
      throw new Error(payload?.error || `HTTP ${resp.status}`);
    }
    if (payload.structuredContent != null) return payload.structuredContent;
    if (payload.text) {
      try { return JSON.parse(payload.text); } catch { return { text: payload.text }; }
    }
    return null;
  }
  if (!app || !state.connected || !state.canCallServer) throw new Error("未连接到 MCP 服务");
  return parseToolResult(await app.callServerTool({ name, arguments: args }));
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (ctx.theme === "dark" || ctx.theme === "light") {
    state.hostTheme = ctx.theme;
    document.documentElement.dataset.theme = ctx.theme;
    try { applyDocumentTheme?.(ctx.theme); } catch {}
  }
  if (ctx.styles?.variables) {
    try { applyHostStyleVariables?.(ctx.styles.variables); } catch {}
  }
  if (ctx.styles?.css?.fonts) {
    try { applyHostFonts?.(ctx.styles.css.fonts); } catch {}
  }
}

function extractCapNumber(d) {
  if (!d || typeof d !== "object") return 4;
  if (typeof d.maxConcurrent === "number" && Number.isFinite(d.maxConcurrent)) return d.maxConcurrent;
  if (typeof d.maxConcurrentConfig?.maxConcurrent === "number" && Number.isFinite(d.maxConcurrentConfig.maxConcurrent)) {
    return d.maxConcurrentConfig.maxConcurrent;
  }
  return 4;
}

function currentSwarmId() {
  return state.swarm?.meta?.swarmId || state.swarm?.meta?.id || state.data?.selectedSwarmId || null;
}

function ingestState(data) {
  if (!data || typeof data !== "object") return;
  const prevSwarmId = currentSwarmId();
  state.data = data;
  if (data.fetchedModels && typeof data.fetchedModels === "object") {
    state.fetchedModels = { ...state.fetchedModels, ...data.fetchedModels };
  }
  if (data.contextId) state.contextId = data.contextId;
  else if (data.selectionSource === "unbound" && !state.explicitSwarmId) state.contextId = null;
  if (data.selectionSource === "explicit" && data.selectedSwarmId && !state.explicitSwarmId) {
    state.explicitSwarmId = data.selectedSwarmId;
  }
  state.swarm = data.currentSwarm || null;
  state.error = null;
  const nextSwarmId = currentSwarmId();

  if (prevSwarmId !== nextSwarmId) {
    state.timelineIdx = null;
    state.pbCursor = null;
    state.mentionsHideInactive = null;
    state.mentionsLastStats = null;
    const wrap = $("graph-canvas-wrap");
    if (wrap) wrap.scrollTop = 0;
    stopPlayback();
    state.expandedMsgs.clear();
    state.expandedWorkstreams.clear();
    state.openThreadRoot = null;
    state.threadData = null;
    state.threadError = null;
    state.selectedWorker = null;
    state.inspectorOpen = false;
    state.workerDetail = null;
    state.workerError = null;
  }

  const channels = getChannels();
  if (state.selectedChannel !== "all" && !channels.some((c) => c.name === state.selectedChannel)) {
    state.selectedChannel = "all";
  }
  if (!channels.some((c) => c.name === state.composerChannel)) {
    state.composerChannel = channels[0]?.name || "main";
  }

  const members = getMembers();
  if (state.selectedWorker && !members.some((m) => m.name === state.selectedWorker)) {
    state.selectedWorker = null;
    state.inspectorOpen = false;
    state.workerDetail = null;
  }

  if (!state.capEditing) state.capDraft = extractCapNumber(data);

  if (state.openThreadRoot != null) {
    const exists = getBoard().some((p) => p.seq === state.openThreadRoot);
    if (!exists && state.threadData?.swarmId && state.threadData.swarmId !== nextSwarmId) closeThread();
  }
}

async function refreshState({ silent = false } = {}) {
  if (!state.connected || !state.canCallServer) return;
  if (state.transport === "mcp-app" && !app) return;
  const reqSeq = ++seqs.state;
  if (!silent) state.refreshing = true;
  try {
    const args = {};
    if (state.contextId) args.contextId = state.contextId;
    if (state.explicitSwarmId) args.swarmId = state.explicitSwarmId;
    if (state.transport === "http" && !state.explicitSwarmId) args.fallbackLatest = true;
    const data = await callTool("app_get_state", args);
    if (reqSeq !== seqs.state) return;
    ingestState(data);
    render();
    if (state.view === "members" && state.inspectorOpen && state.selectedWorker) {
      void loadWorkerDetail({ silent: true, includeGit: state.workerTab === "git" });
    }
    if (state.view === "board" && state.openThreadRoot != null) {
      void loadThread(state.openThreadRoot, { silent: true });
    }
  } catch (err) {
    if (reqSeq !== seqs.state) return;
    state.error = err instanceof Error ? err.message : String(err);
    if (!silent) showToast(state.error, true);
    render();
  } finally {
    if (reqSeq === seqs.state) state.refreshing = false;
    schedulePoll();
  }
}

function schedulePoll() {
  clearTimeout(timers.poll);
  if (!state.autoRefresh || document.hidden || !state.connected || !state.canCallServer) return;
  if (state.data?.selectionSource === "unbound" && !state.explicitSwarmId && !state.contextId && !state.drawerOpen) return;
  const delay = state.swarm ? POLL_MS : 4500;
  timers.poll = setTimeout(() => void refreshState({ silent: true }), delay);
}

async function loadWorkerDetail({ silent = false, includeGit = false } = {}) {
  const swarmId = currentSwarmId();
  const name = state.selectedWorker;
  if (!swarmId || !name) return;
  const reqSeq = ++seqs.worker;
  if (!silent) {
    state.workerLoading = true;
    state.workerError = null;
    renderWorkerInspectorBody();
  }
  try {
    const detail = await callTool("app_read_worker", { swarmId, name, includeGit: Boolean(includeGit || state.workerTab === "git") });
    if (reqSeq !== seqs.worker) return;
    state.workerDetail = detail;
    state.workerError = null;
  } catch (err) {
    if (reqSeq !== seqs.worker) return;
    state.workerError = err instanceof Error ? err.message : String(err);
  } finally {
    if (reqSeq === seqs.worker) {
      state.workerLoading = false;
      if (state.view === "members" && state.inspectorOpen) {
        renderWorkerInspectorHeader();
        renderWorkerInspectorBody();
      }
    }
  }
}

async function loadThread(rootSeq, { silent = false } = {}) {
  const swarmId = currentSwarmId();
  if (!swarmId || rootSeq == null) return;
  const reqSeq = ++seqs.thread;
  if (!silent) {
    state.threadLoading = true;
    state.threadError = null;
    renderThreadDrawer();
  }
  try {
    const data = await callTool("app_read_thread", { swarmId, rootSeq: Number(rootSeq) });
    if (reqSeq !== seqs.thread || state.openThreadRoot !== Number(rootSeq)) return;
    state.threadData = data;
    state.threadError = null;
  } catch (err) {
    if (reqSeq !== seqs.thread) return;
    state.threadError = err instanceof Error ? err.message : String(err);
  } finally {
    if (reqSeq === seqs.thread) {
      state.threadLoading = false;
      if (state.openThreadRoot === Number(rootSeq)) renderThreadDrawer();
    }
  }
}

async function openArtifactPreview(id) {
  const swarmId = currentSwarmId();
  if (!swarmId || !id) return;
  const reqSeq = ++seqs.artifact;
  state.artifactModal = { open: true, id, loading: true, error: null, data: null, mode: "md" };
  renderArtifactModal();
  try {
    const data = await callTool("app_read_artifact", { swarmId, id });
    if (reqSeq !== seqs.artifact || !state.artifactModal.open) return;
    const isMd = /markdown|\.md$/i.test(data?.mimeType || "") || /markdown|\.md$/i.test(data?.title || "") || /^#{1,3}\s|\n[-*]\s|```/m.test(data?.content || "");
    state.artifactModal = { open: true, id, loading: false, error: null, data, mode: isMd ? "md" : "raw" };
  } catch (err) {
    if (reqSeq !== seqs.artifact) return;
    state.artifactModal = { open: true, id, loading: false, error: err instanceof Error ? err.message : String(err), data: null, mode: "raw" };
  }
  renderArtifactModal();
}

function closeArtifactModal() {
  state.artifactModal.open = false;
  $("artifact-modal")?.classList.add("hidden");
}

async function loadRules({ silent = false } = {}) {
  const reqSeq = ++seqs.rules;
  if (!silent) state.rules.loading = true;
  state.rules.error = null;
  updateRulesUi();
  try {
    const res = await callTool("app_get_rules", {});
    if (reqSeq !== seqs.rules) return;
    const content = String(res?.body ?? res?.content ?? res?.text ?? "");
    state.rules.loaded = true;
    state.rules.path = res?.path || res?.file || "rules/AGENTS.local.md";
    state.rules.savedContent = content;
    if (!state.rules.dirty) {
      state.rules.content = content;
      const ed = $("rules-editor");
      if (ed && document.activeElement !== ed) ed.value = content;
    }
    state.rules.status = res?.exists === false ? "尚未创建自定义规则" : "";
  } catch (err) {
    if (reqSeq !== seqs.rules) return;
    state.rules.error = err instanceof Error ? err.message : String(err);
    state.rules.status = `加载失败：${state.rules.error}`;
  } finally {
    if (reqSeq === seqs.rules) { state.rules.loading = false; updateRulesUi(); }
  }
}

async function saveRules() {
  if (state.rules.saving) return;
  const ed = $("rules-editor");
  const content = ed ? ed.value : state.rules.content;
  state.rules.saving = true;
  state.rules.status = "保存中...";
  updateRulesUi();
  try {
    await callTool("app_save_rules", { content });
    state.rules.content = content;
    state.rules.savedContent = content;
    state.rules.dirty = false;
    state.rules.status = `已保存 · ${fmtTime(Date.now())}`;
    showToast("规则已保存");
  } catch (err) {
    state.rules.status = `保存失败：${err instanceof Error ? err.message : String(err)}`;
    showToast(state.rules.status, true);
  } finally {
    state.rules.saving = false;
    updateRulesUi();
  }
}

async function resetRules() {
  if (!isConfirmed("resetRules", "rules")) {
    setConfirm("resetRules", "rules");
    updateRulesUi();
    return;
  }
  clearConfirm();
  state.rules.saving = true;
  updateRulesUi();
  try {
    await callTool("app_save_rules", { action: "reset" });
    state.rules.dirty = false;
    state.rules.content = "";
    state.rules.savedContent = "";
    const ed = $("rules-editor");
    if (ed) ed.value = "";
    state.rules.status = "已重置为空";
    showToast("已重置自定义规则");
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    state.rules.saving = false;
    updateRulesUi();
  }
}

/* ============================
   Actions
   ============================ */
function setView(view) {
  state.view = view;
  if (view !== "graph") stopPlayback();
  render();
  if (view === "members" && state.inspectorOpen && state.selectedWorker) {
    void loadWorkerDetail({ silent: Boolean(state.workerDetail), includeGit: state.workerTab === "git" });
  }
  if (view === "board" && state.openThreadRoot != null) {
    void loadThread(state.openThreadRoot, { silent: Boolean(state.threadData) });
  }
}

function openWorker(name, tab = null) {
  if (!name) return;
  const changed = state.selectedWorker !== name;
  state.selectedWorker = name;
  state.inspectorOpen = true;
  if (tab) state.workerTab = tab;
  if (changed) {
    state.workerDetail = null;
    state.workerError = null;
    state.workerPermOpen = false;
    state.workerDraft = null;
  }
  state.view = "members";
  stopPlayback();
  syncWorkerComposerInput();
  render();
  void loadWorkerDetail({ silent: false, includeGit: state.workerTab === "git" });
}

function closeInspector() {
  state.inspectorOpen = false;
  state.workerPermOpen = false;
  state.workerDraft = null;
  renderMembers();
  renderWorkerInspectorHeader();
}

function openThread(rootSeq, { focusReply = false } = {}) {
  const seq = Number(rootSeq);
  if (!Number.isFinite(seq)) return;
  const changed = state.openThreadRoot !== seq;
  state.openThreadRoot = seq;
  if (changed) { state.threadData = null; state.threadError = null; }
  syncThreadComposerInput();
  renderBoardFeed();
  renderThreadDrawer();
  void loadThread(seq, { silent: false });
  if (focusReply) setTimeout(() => $("thread-composer-input")?.focus(), 40);
}

function closeThread() {
  state.openThreadRoot = null;
  state.threadData = null;
  state.threadError = null;
  renderBoardFeed();
  renderThreadDrawer();
}

function selectChannel(chName) {
  if (!chName) return;
  state.selectedChannel = chName;
  if (chName !== "all") state.composerChannel = chName;
  syncBoardComposerInput();
  renderBoardControls();
  renderBoardFeed();
}

function openDrawer(tab = null) {
  state.drawerOpen = true;
  if (tab) state.drawerTab = tab;
  renderDrawer();
  if (state.data?.selectionSource === "unbound" || state.data?.selectionSource === "context_unbound") {
    void refreshState({ silent: true });
  }
  if (state.drawerTab === "rules" && !state.rules.loaded) void loadRules({ silent: false });
  if (state.drawerTab === "subagents") {
    void refreshHarnesses({ fresh: true, silent: true });
  }
}

function closeDrawer() {
  state.drawerOpen = false;
  closeSwMenu();
  clearConfirm();
  renderDrawer();
}

async function createChannel() {
  const swarmId = currentSwarmId();
  if (!swarmId) return;
  const nameEl = $("input-ch-name");
  const topicEl = $("input-ch-topic");
  const rawName = (nameEl?.value || "").trim().replace(/^#+/, "");
  const topic = (topicEl?.value || "").trim();
  if (!rawName) return showToast("请输入频道名", true);
  try {
    await callTool("app_create_channel", { swarmId, channel: rawName, topic });
    if (nameEl) nameEl.value = "";
    if (topicEl) topicEl.value = "";
    state.createChOpen = false;
    state.selectedChannel = rawName;
    state.composerChannel = rawName;
    syncBoardComposerInput();
    showToast(`已创建 #${rawName}`);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function sendBoardMessage() {
  const swarmId = currentSwarmId();
  if (!swarmId) return;
  const input = $("board-composer-input");
  const text = (input?.value || "").trim();
  if (!text) return;
  const channel = state.composerChannel || "main";
  const silent = Boolean(state.channelSilent.get(channel));
  const btn = $("board-send-btn");
  if (btn) btn.disabled = true;
  try {
    await callTool("app_post_message", { swarmId, channel, replyTo: null, silent, text });
    state.channelDrafts.set(channel, "");
    if (input) { input.value = ""; autoResizeTextarea(input); }
    await refreshState({ silent: true });
    const feed = $("board-feed");
    if (feed) { feed.scrollTop = feed.scrollHeight; state.boardAtBottom = true; updateJumpLatestBtn(); }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function sendThreadReply() {
  const swarmId = currentSwarmId();
  const rootSeq = state.openThreadRoot;
  if (!swarmId || rootSeq == null) return;
  const input = $("thread-composer-input");
  const text = (input?.value || "").trim();
  if (!text) return;
  const ch = state.threadData?.channel || state.composerChannel || "main";
  const silent = Boolean(state.threadSilent.get(rootSeq));
  const btn = $("thread-send-btn");
  if (btn) btn.disabled = true;
  try {
    await callTool("app_post_message", { swarmId, channel: ch, replyTo: rootSeq, silent, text });
    state.threadDrafts.set(rootSeq, "");
    if (input) { input.value = ""; autoResizeTextarea(input); }
    await loadThread(rootSeq, { silent: true });
    void refreshState({ silent: true });
    const tb = $("thread-body");
    if (tb) tb.scrollTop = tb.scrollHeight;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function sendWorkerFollowup() {
  const swarmId = currentSwarmId();
  const name = state.selectedWorker;
  const m = findMember(name);
  if (!swarmId || !name || !m || m.killed || m.pure || m.role === "coordinator") return;
  const input = $("worker-composer-input");
  const raw = (input?.value || "").trim();
  if (!raw) return;
  const text = raw.startsWith(`@${name}`) ? raw : `@${name} ${raw}`;
  const btn = $("worker-send-btn");
  if (btn) btn.disabled = true;
  try {
    await callTool("app_post_message", { swarmId, channel: "main", replyTo: null, silent: false, text });
    state.workerDrafts.set(name, "");
    if (input) { input.value = ""; autoResizeTextarea(input); }
    showToast(`已发送给 @${name}`);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function workerAction(action, name, extra = {}) {
  const swarmId = currentSwarmId();
  if (!swarmId || !name) return;
  if (action === "kill" && !isConfirmed("kill", name)) {
    setConfirm("kill", name);
    renderWorkerInspectorHeader();
    return;
  }
  clearConfirm();
  state.busyAction = true;
  try {
    await callTool("app_worker_action", { swarmId, action, name, ...extra });
    if (action === "interrupt") showToast(`已请求中断 @${name}`);
    else if (action === "kill") showToast(`已终止 @${name}`);
    else if (action === "model") showToast(`已切换 @${name} 模型配置`);
    await refreshState({ silent: true });
    if (state.selectedWorker === name && state.inspectorOpen) void loadWorkerDetail({ silent: true });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    state.busyAction = false;
    renderWorkerInspectorHeader();
  }
}

async function cleanupInactiveSwarms() {
  const activeId = currentSwarmId();
  const swarms = Array.isArray(state.data?.swarms) ? state.data.swarms : [];
  const targets = swarms.filter((sw) => {
    const sid = sw.id || sw.swarmId;
    return sid && sid !== activeId && (sw.workingCount || 0) === 0;
  });
  if (targets.length === 0) return;
  if (!isConfirmed("cleanupHistory", "all")) {
    setConfirm("cleanupHistory", "all");
    renderDrawerSwarmPane(true);
    return;
  }
  clearConfirm();
  try {
    let removed = 0;
    for (const sw of targets) {
      const sid = sw.id || sw.swarmId;
      await callTool("app_delete_swarm", { swarmId: sid });
      removed++;
    }
    showToast(`已清理 ${removed} 个历史缓存`);
    await refreshState({ silent: false });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function saveConcurrency(reset = false) {
  if (state.capBusy) return;
  const val = Math.max(1, Math.min(64, Math.round(Number(state.capDraft) || 1)));
  state.capBusy = true;
  try {
    await callTool("app_set_concurrency", reset ? { reset: true } : { maxConcurrent: val });
    state.capEditing = false;
    showToast(reset ? "已恢复默认并发上限" : `并发上限已设为 ${val}`);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    state.capBusy = false;
  }
}

async function changeTier(tier) {
  try {
    await callTool("app_set_tier", { tier });
    showToast(`配额档位已切换为 ${tier}`);
    await refreshState({ silent: true });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

/* ============================
   Playback Controls (关系图)
   ============================ */
let pbScrubbing = false;

function stopPlayback({ updateUi = true } = {}) {
  state.pbPlaying = false;
  clearTimeout(timers.playback);
  timers.playback = null;
  if (updateUi) updatePlaybackControls();
}

function stepPlaybackDelay(fromIdx, toIdx, posts) {
  const speed = Math.max(0.25, Number(state.pbSpeed) || 1);
  if (state.pbPacing === "real" && posts[fromIdx]?.ts && posts[toIdx]?.ts) {
    const dt = Math.max(0, new Date(posts[toIdx].ts).getTime() - new Date(posts[fromIdx].ts).getTime());
    const clamped = Math.max(320, Math.min(2600, dt / 12));
    return Math.round(clamped / speed);
  }
  return Math.round(1050 / speed);
}

function tickPlayback() {
  if (!state.pbPlaying || state.view !== "graph") return stopPlayback();
  const posts = getBoard();
  if (posts.length === 0) return stopPlayback();
  const cur = state.pbCursor == null ? 0 : state.pbCursor;
  const next = cur + 1;
  if (next >= posts.length) {
    state.pbCursor = null; // return to live head when done
    stopPlayback({ updateUi: false });
    renderGraph();
    return;
  }
  state.pbCursor = next;
  renderGraph();
  timers.playback = setTimeout(tickPlayback, stepPlaybackDelay(cur, next, posts));
}

function togglePlayback() {
  const posts = getBoard();
  if (posts.length === 0) return;
  if (state.pbPlaying) {
    stopPlayback();
    return;
  }
  if (state.pbCursor == null || state.pbCursor >= posts.length - 1) {
    state.pbCursor = 0;
  }
  state.pbPlaying = true;
  renderGraph();
  timers.playback = setTimeout(tickPlayback, stepPlaybackDelay(state.pbCursor, Math.min(posts.length - 1, state.pbCursor + 1), posts));
}

function updatePlaybackControls() {
  const posts = getBoard();
  const total = posts.length;
  const range = $("pb-range");
  const curIdx = total === 0 ? 0 : (state.pbCursor == null ? total - 1 : Math.max(0, Math.min(total - 1, state.pbCursor)));
  const pct = total <= 1 ? 100 : (curIdx / (total - 1)) * 100;
  if (range) {
    range.style.setProperty("--pb-pct", `${pct.toFixed(2)}%`);
    if (!pbScrubbing) {
      range.min = "0";
      range.max = String(Math.max(0, total - 1));
      range.value = String(curIdx);
      range.disabled = total === 0;
    }
  }
  const pbStart = $("pb-start");
  const pbPrev = $("pb-prev");
  const pbPlay = $("pb-play");
  const pbNext = $("pb-next");
  if (pbStart) pbStart.disabled = total === 0 || curIdx <= 0;
  if (pbPrev) pbPrev.disabled = total === 0 || curIdx <= 0;
  if (pbPlay) pbPlay.disabled = total === 0;
  if (pbNext) pbNext.disabled = total === 0 || state.pbCursor == null || curIdx >= total - 1;
  const icon = $("pb-play-icon");
  if (icon) {
    icon.innerHTML = state.pbPlaying
      ? '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>'
      : '<polygon points="7,5 19,12 7,19"/>';
  }
  const liveBtn = $("pb-live");
  const liveLbl = $("pb-live-label");
  const isLive = state.pbCursor == null;
  if (liveBtn) liveBtn.classList.toggle("replay", !isLive);
  if (liveLbl) liveLbl.textContent = isLive ? "实时" : `#${posts[curIdx]?.seq ?? curIdx + 1}`;
  document.querySelectorAll("[data-gmode]").forEach((b) => {
    b.classList.toggle("active", b.dataset.gmode === state.graphMode);
  });

  // Switch between 1-row Hive bar and 2-row Mentions bar (matching Screenshot 5)
  const isMentions = state.graphMode === "mentions";
  const hideEffective = state.mentionsHideInactive !== null
    ? Boolean(state.mentionsHideInactive)
    : Boolean(state.mentionsLastStats && state.mentionsLastStats.total > 20 && state.mentionsLastStats.shown < state.mentionsLastStats.total);
  $("toggle-hide-inactive")?.classList.toggle("hidden", !isMentions);
  $("toggle-hide-inactive")?.setAttribute("aria-checked", String(hideEffective));
  $("graph-mentions-subrow")?.classList.toggle("hidden", !isMentions);
  $("toggle-expand-all")?.setAttribute("aria-checked", String(Boolean(state.mentionsExpandAll)));
  $("legend-hive")?.classList.toggle("hidden", isMentions);
  $("legend-mentions")?.classList.toggle("hidden", !isMentions);

  const optsEl = $("graph-mentions-opts");
  const exportBtn = $("btn-export-svg");
  const targetHost = isMentions ? $("graph-mentions-subrow") : $("graph-hive-opts");
  if (optsEl && targetHost && optsEl.parentElement !== targetHost) {
    if (isMentions && exportBtn && exportBtn.parentElement === targetHost) targetHost.insertBefore(optsEl, exportBtn);
    else targetHost.appendChild(optsEl);
  }
  if (exportBtn && targetHost && exportBtn.parentElement !== targetHost) {
    targetHost.appendChild(exportBtn);
  }
  const paceWrap = $("pb-pacing-wrap");
  if (paceWrap) {
    setHtml(paceWrap, swSelectHtml({
      key: "pb-pacing",
      value: state.pbPacing,
      options: [{ value: "even", label: "匀速回放" }, { value: "real", label: "按时间间隔" }],
      ghost: true,
    }));
  }
  const spdWrap = $("pb-speed-wrap");
  if (spdWrap) {
    setHtml(spdWrap, swSelectHtml({
      key: "pb-speed",
      value: String(state.pbSpeed),
      options: ["0.5", "1", "2", "4"].map((v) => ({ value: v, label: `${v}×` })),
      ghost: true,
    }));
  }
}

/* ============================
   Models Normalization
   ============================ */
function getSelectedModelsForEngine(engine) {
  const e = normalizeEngine(engine);
  const em = state.data?.engines?.[e];
  const hidden = new Set(Array.isArray(em?.hiddenModels) ? em.hiddenModels : []);
  const rawList = [
    ...(Array.isArray(em?.extraModels) ? em.extraModels : []),
    ...(!em?.builtin && Array.isArray(em?.customSpec?.models) ? em.customSpec.models : []),
  ];
  const seen = new Set();
  const out = [];
  for (const s of rawList) {
    const id = String(s || "").trim();
    if (!id || seen.has(id) || hidden.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id });
  }
  return out;
}

function getCatalogModelsForEngine(engine) {
  const e = normalizeEngine(engine);
  const em = state.data?.engines?.[e];
  const hidden = new Set(Array.isArray(em?.hiddenModels) ? em.hiddenModels : []);
  const rawFetched = Array.isArray(state.fetchedModels?.[e]) ? state.fetchedModels[e] : [];
  const seen = new Set();
  const out = [];
  const push = (item) => {
    const id = typeof item === "string" ? item.trim() : String(item?.slug || item?.id || "").trim();
    if (!id || seen.has(id) || hidden.has(id)) return;
    seen.add(id);
    out.push({ value: id, label: id });
  };
  rawFetched.forEach(push);
  getSelectedModelsForEngine(e).forEach((m) => push(m.id));
  if (em?.defaultModel) push(em.defaultModel);
  return out;
}

const BAKED_EFFORT_RE = /-(none|low|medium|high|xhigh|max)$/i;

function getEffortsForModel(engine, modelId) {
  const e = normalizeEngine(engine);
  const id = String(modelId || "").trim();

  const lookup = (arr) => {
    if (!Array.isArray(arr)) return null;
    return arr.find((item) => {
      if (!item || typeof item === "string") return false;
      const slug = String(item.slug || item.id || item.model || item.name || "").trim();
      return slug === id;
    }) || null;
  };
  const extract = (item) => {
    if (!item) return null;
    const raw = item.supportedReasoningEfforts ?? item.reasoningLevels ?? item.supportedEfforts ?? item.efforts;
    if (!Array.isArray(raw)) return null;
    return raw.map((x) => (typeof x === "string" ? x : (x?.reasoningEffort || x?.effort || x?.id || x?.value || ""))).filter(Boolean);
  };

  if (id) {
    const hit = lookup(state.fetchedModels?.[e]) || lookup(state.data?.models?.[e]);
    const hitEffs = extract(hit);
    if (hitEffs !== null) return hitEffs;
    if (BAKED_EFFORT_RE.test(id)) return [];
    if (e === "claude") return /haiku/i.test(id) ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh", "max"];
    return [];
  }

  if (e === "claude") return ["low", "medium", "high", "xhigh", "max"];
  if (e === "codex") {
    const list = Array.isArray(state.fetchedModels?.codex) && state.fetchedModels.codex.length
      ? state.fetchedModels.codex
      : (Array.isArray(state.data?.models?.codex) ? state.data.models.codex : []);
    const def = list.find((m) => m?.isDefault) || list[0];
    const defEffs = extract(def);
    return defEffs && defEffs.length ? defEffs : ["low", "medium", "high", "xhigh"];
  }
  return [];
}

function pickDefaultEffort(engine, modelId, efforts) {
  if (!Array.isArray(efforts) || !efforts.length) return "";
  const e = normalizeEngine(engine);
  const id = String(modelId || "").trim();
  if (id) {
    const findIn = (arr) => Array.isArray(arr)
      ? arr.find((item) => item && typeof item !== "string" && String(item.slug || item.id || item.model || item.name || "").trim() === id) || null
      : null;
    const hit = findIn(state.fetchedModels?.[e]) || findIn(state.data?.models?.[e]);
    const hinted = hit?.defaultReasoningEffort || hit?.defaultEffort;
    if (hinted && efforts.includes(hinted)) return hinted;
  }
  if (efforts.includes("medium")) return "medium";
  if (efforts.includes("high")) return "high";
  return efforts.find((x) => x !== "off" && x !== "none") || efforts[0];
}

function getModelsForEngine(engine) {
  const e = normalizeEngine(engine);
  const selected = getSelectedModelsForEngine(e);
  const fetched = Array.isArray(state.fetchedModels?.[e]) ? state.fetchedModels[e] : [];
  const raw = selected.length > 0 ? selected.map((m) => m.id) : (fetched.length > 0 ? fetched : state.data?.models?.[e]);
  const engineMeta = state.data?.engines?.[e];
  const hidden = new Set(Array.isArray(engineMeta?.hiddenModels) ? engineMeta.hiddenModels : []);
  const seen = new Set();
  const list = [];
  const pushItem = (item) => {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id) || hidden.has(id)) return;
      seen.add(id);
      list.push({ id, label: id, efforts: getEffortsForModel(e, id), defaultEffort: engineMeta?.defaultEffort || "medium" });
      return;
    }
    const id = String(item?.slug || item?.id || item?.model || item?.name || "").trim();
    if (!id || seen.has(id) || hidden.has(id)) return;
    seen.add(id);
    const label = item.displayName || item.label || item.name || item.title || id;
    const rawEff = item.supportedReasoningEfforts ?? item.reasoningLevels ?? item.supportedEfforts ?? item.efforts;
    const efforts = BAKED_EFFORT_RE.test(id)
      ? []
      : (Array.isArray(rawEff)
          ? rawEff.map((x) => (typeof x === "string" ? x : (x?.reasoningEffort || x?.effort || x?.id || x?.value || ""))).filter(Boolean)
          : getEffortsForModel(e, id));
    const pickedDef = item.defaultReasoningEffort || item.defaultEffort;
    const defEff = (pickedDef && efforts.includes(pickedDef))
      ? pickedDef
      : (engineMeta?.defaultEffort && efforts.includes(engineMeta.defaultEffort)
          ? engineMeta.defaultEffort
          : (pickDefaultEffort(e, id, efforts) || "medium"));
    list.push({ id, label, efforts, defaultEffort: defEff });
  };
  if (Array.isArray(raw)) raw.forEach(pushItem);
  if (engineMeta?.defaultModel) pushItem(engineMeta.defaultModel);
  if (Array.isArray(engineMeta?.extraModels)) engineMeta.extraModels.forEach(pushItem);
  if (engineMeta?.defaultModel) {
    const idx = list.findIndex((m) => m.id === engineMeta.defaultModel);
    if (idx > 0) list.unshift(list.splice(idx, 1)[0]);
  }
  return list;
}

/* ============================
   Header
   ============================ */
function hasGlobalAlert() {
  if (!state.swarm) return state.data?.selectionError ? "danger" : null;
  if (state.data?.selectionError) return "danger";
  if (state.swarm?.stallState?.stalled) return "warning";
  if (Array.isArray(state.data?.recentAlerts) && state.data.recentAlerts.length > 0) return "warning";
  if (getMembers().some((m) => m.lastError && !m.killed)) return "danger";
  return null;
}

function renderHeader() {
  const hasSwarm = Boolean(state.swarm);
  if (!hasSwarm && state.view !== "overview") state.view = "overview";

  const title = state.swarm?.meta?.title || state.swarm?.plan?.goal?.title || "Swarm²";
  const hdrTitle = $("hdr-title");
  if (hdrTitle) {
    hdrTitle.textContent = title;
    hdrTitle.title = state.swarm?.meta?.cwd || title;
  }

  document.querySelector(".native-header")?.classList.toggle("unbound", !hasSwarm);
  document.querySelector(".tab-bar")?.classList.toggle("hidden", !hasSwarm);

  document.querySelectorAll(".nav-tab[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === state.view);
  });

  const totalPosts = state.swarm?.totalBoardPosts ?? getBoard().length;
  const cntBoard = $("cnt-board");
  if (cntBoard) {
    cntBoard.textContent = totalPosts > 0 ? String(totalPosts) : "";
    cntBoard.classList.toggle("hidden", totalPosts <= 0);
  }

  const activeMembers = getMembers().filter((m) => !m.killed).length;
  const cntMembers = $("cnt-members");
  if (cntMembers) {
    cntMembers.textContent = activeMembers > 0 ? String(activeMembers) : "";
    cntMembers.classList.toggle("hidden", activeMembers <= 0);
  }

  const liveBtn = $("btn-live");
  const liveLabel = $("live-label");
  if (liveBtn) {
    liveBtn.classList.toggle("hidden", !hasSwarm);
    liveBtn.classList.toggle("paused", !state.autoRefresh);
  }
  if (liveLabel) liveLabel.textContent = state.autoRefresh ? "实时" : "已暂停";

  const alertLvl = hasGlobalAlert();
  const alertDot = $("hdr-alert-dot");
  if (alertDot) {
    alertDot.classList.toggle("hidden", !alertLvl);
    alertDot.classList.toggle("danger", alertLvl === "danger");
  }
  $("btn-drawer")?.classList.toggle("active", state.drawerOpen);

  // Web-only header swarm switcher & theme toggle (never shown in Antigravity MCP App mode)
  const webCtrl = $("web-hdr-controls");
  if (webCtrl) {
    const isWeb = state.transport === "http";
    webCtrl.classList.toggle("hidden", !isWeb);
    if (isWeb) {
      const wrap = $("web-swarm-select-wrap");
      const swarms = Array.isArray(state.data?.swarms) ? state.data.swarms : [];
      const curId = currentSwarmId() || "";
      if (wrap) {
        setHtml(wrap, swSelectHtml({
          key: "web-swarm",
          id: "web-swarm-select",
          value: curId,
          placeholder: "暂无蜂群",
          sm: true,
          disabled: swarms.length === 0,
          options: swarms.map((sw) => ({ value: sw.swarmId, label: `${sw.title} (${sw.liveCount})` })),
        }));
      }
      const themeBtn = $("btn-web-theme");
      if (themeBtn) themeBtn.textContent = document.documentElement.dataset.theme === "dark" ? "☀" : "☾";
    }
  }

  $("view-overview")?.classList.toggle("hidden", state.view !== "overview");
  $("view-board")?.classList.toggle("hidden", state.view !== "board");
  $("view-members")?.classList.toggle("hidden", state.view !== "members");
  $("view-graph")?.classList.toggle("hidden", state.view !== "graph");
}

/* ============================
   TAB 1: 概览 (1:1 Screenshot 1)
   ============================ */
function renderOverview() {
  const el = $("overview-content");
  if (!el) return;
  const scroller = $("view-overview");
  const prevTop = scroller?.scrollTop || 0;

  if (!state.swarm) {
    const msg = state.data?.selectionError
      ? esc(state.data.selectionError)
      : state.connected
        ? "当前对话尚未启动蜂群"
        : (state.error ? esc(state.error) : "正在连接 Swarm²...");
    const hint = state.connected && !state.data?.selectionError
      ? `<div class="empty-sub" style="margin-top:6px;opacity:.75;">在当前对话启动 Swarm² 后会自动显示在这里。</div>`
      : "";
    setHtml(el, `
      <div class="empty-state">
        <div class="empty-title">${state.connected ? "Swarm²" : "连接中"}</div>
        <div class="empty-sub">${msg}</div>
        ${hint}
      </div>`);
    return;
  }

  const meta = state.swarm.meta || {};
  const plan = state.swarm.plan || null;
  const members = getMembers();
  const workers = members.filter((m) => m.role !== "coordinator");
  const doneWorkers = workers.filter((m) => m.killed || memberStateKey(m) === "done").length;
  const totalWorkers = workers.length;
  const runningWorkers = workers.filter((m) => {
    const k = memberStateKey(m);
    return !m.killed && (k === "working" || k === "retrying");
  });
  const liveWorkers = workers.filter((m) => !m.killed);
  const workstreams = getWorkstreams();
  const activeWsCount = workstreams.filter((ws) => ws.hasActive).length;

  const goalTitle = plan?.goal?.title || meta.title || "Swarm²";
  const goalLine = plan?.goal?.line || meta.cwd || "";

  // Card 1: 目标
  const goalCard = `
    <section class="ov-card goal-card">
      <div class="goal-label">目标</div>
      <h1 class="goal-heading">${esc(goalTitle)}</h1>
      ${goalLine ? `<p class="goal-sub" title="${esc(meta.cwd || "")}">${esc(goalLine)}</p>` : ""}
    </section>`;

  // Card 2: 运行中 N (shown whenever any worker is actively working/retrying)
  const spinnerSvg = `<svg class="ov-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3a9 9 0 1 1-9 9"/></svg>`;
  const runningCard = runningWorkers.length > 0 ? `
    <section class="running-card">
      <div class="running-head">
        <span class="running-halo-dot" aria-hidden="true"></span>
        <span>运行中</span>
        <span class="running-count">${runningWorkers.length}</span>
      </div>
      ${runningWorkers.map((m) => {
        const planTask = typeof plan?.tasks?.[m.name] === "string" ? plan.tasks[m.name].trim() : "";
        const cleanAct = stripMarkdownPreview(m.lastActivity || "");
        const primaryTitle = planTask || cleanAct || (m.group ? `${m.group} 任务执行中` : `@${m.name} 执行中`);
        const subText = (planTask && cleanAct && cleanAct !== planTask)
          ? cleanAct
          : (() => {
              const subParts = [engineLabel(m.engine)];
              if (Array.isArray(m.ownedPaths) && m.ownedPaths.length > 0) subParts.push(m.ownedPaths.slice(0, 2).map(shortPath).join(", "));
              else if (m.resolvedModel || m.model) subParts.push(m.resolvedModel || m.model);
              if (m.last_post_seq) subParts.push(`最近发言 #${m.last_post_seq}`);
              return subParts.join(" · ");
            })();
        return `
          <button type="button" class="running-row" data-open-worker="${esc(m.name)}">
            ${spinnerSvg}
            <span class="running-row-main">
              <span class="running-row-title">${esc(primaryTitle)}</span>
              <span class="running-row-sub">${esc(subText)}</span>
            </span>
            <span class="running-bee-pill">
              ${beeAvatarHtml(m.name, { size: "xs", role: m.role, working: true })}
              <span class="pill-name">${esc(m.name)}</span>
            </span>
          </button>`;
      }).join("")}
    </section>` : "";

  // Card 3: Collapsible X / Y 项任务已完成 Accordion with SVG progress ring
  const allDone = totalWorkers > 0 && doneWorkers === totalWorkers;
  const pct = totalWorkers > 0 ? Math.max(0, Math.min(100, (doneWorkers / totalWorkers) * 100)) : 0;
  const progressIcon = allDone
    ? `<span class="check-circle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>`
    : `<svg class="progress-ring-svg" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" fill="none" stroke="var(--bd-0)" stroke-width="2.2"/>
        ${pct > 0 ? `<circle cx="10" cy="10" r="7.5" pathLength="100" fill="none" stroke="var(--sage)" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${pct.toFixed(2)} 105" transform="rotate(-90 10 10)"/>` : ""}
      </svg>`;
  const progressTitle = totalWorkers > 0 ? `<strong>${doneWorkers} / ${totalWorkers}</strong> 项任务已完成` : "等待派发任务";
  const rightStatus = allDone ? "全部完成" : activeWsCount > 0 ? `${activeWsCount} 个工作流进行中` : (totalWorkers > 0 ? "待命" : "");
  const checklistHtml = state.progressOpen && workers.length > 0 ? `
    <div class="progress-acc-body">
      ${workers.map((m) => {
        const k = memberStateKey(m);
        const isWork = k === "working" || k === "retrying";
        return `
          <button type="button" class="ov-task-row" data-open-worker="${esc(m.name)}">
            ${beeAvatarHtml(m.name, { size: "sm", role: m.role, statusBadge: memberBadge(m), working: isWork })}
            <span class="ov-task-name ${m.killed ? "killed" : ""}">@${esc(m.name)}</span>
            <span class="ov-task-meta">${engineTag(m.engine, m.role)}${getPermissionChips(m, { compact: true })}</span>
            <span class="ov-task-state">${esc(k === "error" ? "异常" : memberStateLabel(m))}</span>
          </button>`;
      }).join("")}
    </div>` : "";
  const progressCard = `
    <section class="ov-card">
      <button type="button" class="progress-acc-head" data-toggle-progress>
        <span class="progress-acc-left">
          ${progressIcon}
          <span class="progress-acc-title">${progressTitle}</span>
        </span>
        <span class="progress-acc-right">
          ${rightStatus ? `<span class="progress-acc-status">${esc(rightStatus)}</span>` : ""}
          <span class="chev-icon ${state.progressOpen ? "open" : ""}" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
          </span>
        </span>
      </button>
      ${checklistHtml}
    </section>`;

  // Conditional Attention Strip (ONLY if errors, stalls, scopeViolations, or path-lock waits exist)
  const attentions = [];
  let hasDanger = false;
  if (state.swarm.stallState?.stalled) {
    attentions.push({ tag: "停滞", danger: false, text: state.swarm.stallState.summary || state.swarm.stallState.reason || "蜂群暂时无新进展", worker: null });
  }
  for (const m of workers.filter((x) => !x.killed)) {
    if (m.lastError) {
      hasDanger = true;
      attentions.push({ tag: "异常", danger: true, text: `@${m.name}：${fmtError(m.lastError)}`, worker: m.name });
    } else if (Array.isArray(m.scopeViolations) && m.scopeViolations.length > 0) {
      hasDanger = true;
      const ps = m.scopeViolations.map((v) => (typeof v === "string" ? v : v.path)).filter(Boolean).join(", ");
      attentions.push({ tag: "越界", danger: true, text: `@${m.name} 超出 ownedPaths：${ps || `${m.scopeViolations.length} 处`}`, worker: m.name });
    } else if (m.queueInfo?.reason === "path_lock_conflict") {
      attentions.push({ tag: "等锁", danger: false, text: `@${m.name} 等待 @${m.queueInfo.blockingWorker || "其他成员"} 释放锁`, worker: m.name });
    } else if (m.retrying) {
      attentions.push({ tag: "重试", danger: false, text: `@${m.name} 重试中 #${m.retryCount || 1}`, worker: m.name });
    }
  }
  const attHtml = attentions.length > 0 ? `
    <div class="attention-strip ${hasDanger ? "danger" : ""}">
      ${attentions.slice(0, 5).map((a) => a.worker ? `
        <button type="button" class="att-row" data-open-worker="${esc(a.worker)}">
          <span class="att-tag ${a.danger ? "danger" : ""}">${esc(a.tag)}</span>
          <span class="att-text">${esc(a.text)}</span>
        </button>` : `
        <div class="att-row">
          <span class="att-tag ${a.danger ? "danger" : ""}">${esc(a.tag)}</span>
          <span class="att-text">${esc(a.text)}</span>
        </div>`).join("")}
    </div>` : "";

  // Card 4: 进度 Timeline Preview Card (ONLY shown when actual image Screenshot: posts exist)
  const tlItems = getTimelineItems();
  let tlHtml = "";
  if (tlItems.length > 0) {
    const idx = state.timelineIdx == null ? tlItems.length - 1 : Math.max(0, Math.min(tlItems.length - 1, state.timelineIdx));
    const curItem = tlItems[idx];
    const isLatest = idx === tlItems.length - 1;
    const badgeText = isLatest ? "当前" : `${idx + 1}/${tlItems.length}`;
    const previewBody = state.timelineCompare
      ? `作者：@${esc(curItem.author)} · #${esc(curItem.channel)}\n${esc(curItem.path)}`
      : `${esc(curItem.caption)}\n\n${esc(curItem.path)}\n作者：@${esc(curItem.author)} · #${esc(curItem.channel)} #${esc(curItem.seq)}`;
    tlHtml = `
      <section class="ov-card timeline-card">
        <div class="tl-head">
          <div class="tl-head-left">
            <span class="tl-title">进度</span>
            <span class="tl-time">${esc(fmtWeekdayTime(curItem.ts || meta.updatedAt || meta.createdAt))}</span>
          </div>
          <button type="button" class="btn sm pill" data-tl-toggle-compare>${state.timelineCompare ? "返回预览" : "与当前对比"}</button>
        </div>
        <div class="tl-preview ${state.timelineCompare ? "compare-mode" : ""}" data-jump-post="${esc(curItem.seq)}" data-jump-ch="${esc(curItem.channel)}" role="button" tabindex="0">
          <span class="tl-badge">${esc(badgeText)}</span>
          <span class="tl-expand" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
          </span>
          <div class="tl-preview-body" style="white-space:pre-line;">${previewBody}</div>
        </div>
        <div class="tl-caption-row">
          <div class="tl-caption">${esc(curItem.caption)}</div>
          <div class="tl-sub">已完成 ${doneWorkers} / ${totalWorkers} 项任务</div>
        </div>
        ${tlItems.length > 1 ? `
          <div class="tl-scrubber">
            <div class="tl-track"></div>
            <div class="tl-dots">
              ${tlItems.map((it, i) => `<button type="button" class="tl-dot ${i === idx ? "active" : ""}" data-tl-idx="${i}" title="${esc(it.caption)}" aria-label="${esc(it.caption)}"></button>`).join("")}
            </div>
          </div>` : ""}
      </section>`;
  }

  // Section 5: 工作流 (compact native cards with segmented bar & expandable members)
  const pathLocks = Array.isArray(state.swarm.pathLocks) ? state.swarm.pathLocks : [];
  const wsHtml = workstreams.length > 0 ? `
    <div class="ov-section-head">
      <h2 class="ov-section-title">工作流</h2>
      ${pathLocks.length > 0 ? `<span class="ov-section-meta">${pathLocks.length} 个活动路径锁</span>` : ""}
    </div>
    ${workstreams.map((ws) => {
      const wsComplete = ws.total > 0 && ws.done >= ws.total;
      const wsWorkCount = ws.members.filter((m) => {
        const k = memberStateKey(m);
        return !m.killed && (k === "working" || k === "retrying");
      }).length;
      const donePct = ws.total > 0 ? Math.min(100, (ws.done / ws.total) * 100) : 0;
      const workPct = ws.total > 0 ? Math.min(100 - donePct, (wsWorkCount / ws.total) * 100) : 0;
      const stateTag = ws.hasActive ? "推进中" : (wsComplete ? "完成" : "待命");
      const dotCls = ws.hasActive ? "active" : (wsComplete ? "done" : "");
      const expanded = state.expandedWorkstreams.has(ws.id);
      const activeMember = ws.members.find((m) => {
        const k = memberStateKey(m);
        return !m.killed && (k === "working" || k === "retrying") && m.lastActivity;
      }) || ws.members.find((m) => {
        const k = memberStateKey(m);
        return !m.killed && (k === "working" || k === "retrying");
      });
      const currentLineText = activeMember ? stripMarkdownPreview(activeMember.lastActivity || `@${activeMember.name} 运行中`) : "";

      return `
        <section class="ov-card ws-card">
          <button type="button" class="ws-head-btn" data-toggle-ws="${esc(ws.id)}">
            <span class="ws-top-line">
              <span class="ws-title-wrap">
                <span class="ws-dot ${dotCls}" aria-hidden="true"></span>
                <span class="ws-title">${esc(ws.title)}</span>
                <span class="ws-state-tag">${esc(stateTag)}</span>
              </span>
              <span class="ws-right">
                <span class="ws-seg-bar" aria-hidden="true">
                  ${donePct > 0 ? `<span class="ws-seg-done" style="width:${donePct.toFixed(1)}%"></span>` : ""}
                  ${workPct > 0 ? `<span class="ws-seg-work" style="width:${workPct.toFixed(1)}%"></span>` : ""}
                </span>
                <span class="ws-fraction">${ws.done}/${ws.total}</span>
                <span class="ws-chev ${expanded ? "open" : ""}" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                </span>
              </span>
            </span>
            ${ws.goal && (!wsComplete || expanded) ? `<span class="ws-goal">${esc(ws.goal)}</span>` : ""}
            ${ws.hasActive && currentLineText ? `<span class="ws-current-line"><strong>当前</strong>${esc(currentLineText)}</span>` : ""}
          </button>
          ${expanded ? `
            <div class="ws-members">
              ${ws.members.length > 0 ? ws.members.map((m) => {
                const k = memberStateKey(m);
                const isWork = k === "working" || k === "retrying";
                const act = k === "error"
                  ? fmtError(m.lastError)
                  : (m.lastActivity || (m.queueInfo?.reason === "path_lock_conflict" ? `等待 @${m.queueInfo.blockingWorker || "其他成员"} 释放路径锁` : memberStateLabel(m)));
                return `
                  <button type="button" class="ws-member-row" data-open-worker="${esc(m.name)}">
                    ${beeAvatarHtml(m.name, { size: "md", role: m.role, statusBadge: memberBadge(m), working: isWork })}
                    <span class="ws-member-main">
                      <span class="ws-member-top">
                        <span class="ws-member-name ${m.killed ? "killed" : ""}">@${esc(m.name)}</span>
                        ${engineTag(m.engine, m.role)}
                        ${getPermissionChips(m, { compact: true })}
                      </span>
                      <span class="ws-member-act ${k === "error" ? "error" : ""}">${esc(stripMarkdownPreview(act))}</span>
                    </span>
                  </button>`;
              }).join("") : `<div style="padding:10px 15px;font-size:12px;color:var(--fg-2);">暂无成员</div>`}
            </div>` : ""}
        </section>`;
    }).join("")}` : "";

  // Section 6: 团队成员 (Coordinator honeycomb card + live workers list)
  const board = getBoard();
  const lastCoordPost = [...board].reverse().find((p) => p.agent === "coordinator" && !p.silent);
  const coordSub = lastCoordPost?.text
    ? stripMarkdownPreview(lastCoordPost.text)
    : runningWorkers.length > 0
      ? `运行中 · ${runningWorkers.length} 个成员工作中`
      : "等待指令";
  const coordSleepy = runningWorkers.length === 0;
  const coordHiveBgSvg = `<svg class="coord-hive-bg" viewBox="0 0 56 56" fill="none" stroke="#6b7280" stroke-width="1" aria-hidden="true">
    <polygon points="14,2 25,8 25,20 14,26 3,20 3,8"/>
    <polygon points="36,2 47,8 47,20 36,26 25,20 25,8"/>
    <polygon points="25,20 36,26 36,38 25,44 14,38 14,26"/>
    <polygon points="47,20 58,26 58,38 47,44 36,38 36,26"/>
    <polygon points="14,38 25,44 25,56 14,62 3,56 3,44"/>
    <polygon points="36,38 47,44 47,56 36,62 25,56 25,44"/>
  </svg>`;
  const coordPal = beePalette("coordinator", { isCoordinator: true });
  const teamHtml = `
    <div class="ov-section-head">
      <h2 class="ov-section-title">团队成员</h2>
    </div>
    <button type="button" class="team-coord-card" data-open-worker="coordinator">
      <span class="coord-hive-tile" aria-hidden="true">
        ${coordHiveBgSvg}
        ${coordSleepy ? `<span class="bee-z-mark">Z</span>` : ""}
        <svg viewBox="0 -2 18 19" width="38" height="36" style="position:relative;z-index:1;overflow:visible;" shape-rendering="crispEdges">${beeGlyphElements(coordPal, { isCoordinator: true, working: !coordSleepy, seed: "coordinator" })}</svg>
      </span>
      <span class="team-coord-main">
        <span class="team-coord-title">协调器</span>
        <span class="team-coord-sub">${esc(coordSub)}</span>
      </span>
    </button>
    ${liveWorkers.length > 0 ? `
      <div class="team-list-card">
        ${liveWorkers.map((m) => {
          const k = memberStateKey(m);
          const isWork = k === "working" || k === "retrying";
          const act = k === "error"
            ? fmtError(m.lastError)
            : (m.lastActivity || memberStateLabel(m));
          return `
            <button type="button" class="team-worker-row" data-open-worker="${esc(m.name)}">
              ${beeAvatarHtml(m.name, { size: "md", role: m.role, statusBadge: memberBadge(m), working: isWork })}
              <span class="ws-member-main">
                <span class="ws-member-top">
                  <span class="ws-member-name">@${esc(m.name)}</span>
                  ${engineTag(m.engine, m.role)}
                  <span class="chip ${k === "error" ? "danger" : k === "working" ? "info" : k === "done" ? "success" : k === "retrying" || k === "queued" ? "warning" : ""}">${esc(memberStateLabel(m))}</span>
                </span>
                <span class="ws-member-act ${k === "error" ? "error" : ""}">${esc(stripMarkdownPreview(act))}</span>
              </span>
            </button>`;
        }).join("")}
      </div>` : ""}`;

  setHtml(el, `${goalCard}${runningCard}${progressCard}${attHtml}${tlHtml}${wsHtml}${teamHtml}`);
  if (scroller) scroller.scrollTop = prevTop;
}

/* ============================
   TAB 2: 看板 (1:1 Screenshot 2)
   ============================ */
function renderBoardControls() {
  const channels = getChannels();
  const bar = $("board-filter-bar");
  const filterBtn = $("btn-board-filter");
  const showBar = state.boardFilterOpen || channels.length > 1;
  if (bar) {
    bar.classList.toggle("hidden", !showBar);
    if (showBar) {
      const pills = [
        `<button type="button" class="ch-pill ${state.selectedChannel === "all" ? "active" : ""}" data-select-ch="all">#全部</button>`,
        ...channels.filter((c) => !c.archived || c.name === state.selectedChannel).map((c) =>
          `<button type="button" class="ch-pill ${state.selectedChannel === c.name ? "active" : ""}" data-select-ch="${esc(c.name)}">#${esc(c.name)}${c.postCount > 0 ? ` <span style="opacity:.65;">${c.postCount}</span>` : ""}</button>`
        ),
        `<button type="button" class="ch-pill" data-toggle-ch-create title="新建频道">+ 新建频道</button>`,
      ];
      setHtml(bar, pills.join(""));
    }
  }
  filterBtn?.classList.toggle("active", state.boardFilterOpen);
  $("board-create-ch-box")?.classList.toggle("hidden", !state.createChOpen);
}

function renderMessageRow(post, { inThread = false } = {}) {
  const m = findMember(post.agent);
  const recipients = parseMentionsFromPost(post);
  const routeText = recipients.length > 0 ? `→ ${recipients.slice(0, 4).join(" ")}${recipients.length > 4 ? ` +${recipients.length - 4}` : ""}` : "";
  const isSelected = !inThread && state.openThreadRoot === post.seq;
  const summary = !inThread ? getThreadSummary(post.seq) : null;
  const isLong = !inThread && (String(post.text || "").length > 260 || String(post.text || "").split("\n").length > 5);
  const expanded = state.expandedMsgs.has(post.seq);
  const clamped = isLong && !expanded;

  const chNote = !inThread && state.selectedChannel === "all" && post.channel && post.channel !== "main"
    ? `#${post.channel} · ` : "";
  const metaRight = `${chNote}#${post.seq} · ${fmtTime(post.ts)}`;

  const participantsText = summary?.participants?.length
    ? summary.participants.slice(0, 3).map((p) => `@${p}`).join(" ") + (summary.participants.length > 3 ? ` 等 ${summary.participants.length} 人` : "")
    : "";

  const inlineArtIds = new Set();
  if (typeof post.text === "string") {
    const artRe = /artifact:\/\/([A-Za-z0-9._:-]*[A-Za-z0-9_-])/g;
    let am;
    while ((am = artRe.exec(post.text)) !== null) inlineArtIds.add(am[1]);
  }
  const artPills = Array.isArray(post.artifacts) && post.artifacts.length > 0
    ? post.artifacts.map((aid) => {
        const id = typeof aid === "string" ? aid : aid?.id;
        if (!id || (!clamped && inlineArtIds.has(id))) return "";
        return `<button type="button" class="tok-artifact" data-open-artifact="${esc(id)}">📎 ${esc(id)}</button>`;
      }).filter(Boolean).join("")
    : "";

  return `
    <article class="msg-row ${isSelected ? "active-thread" : ""}" data-msg-seq="${esc(post.seq)}">
      ${beeAvatarHtml(post.agent || "system", { size: "md", role: m?.role, working: Boolean(m && !m.killed && ["working", "retrying"].includes(memberStateKey(m))) })}
      <div class="msg-col">
        <div class="msg-meta">
          <div class="msg-meta-left">
            ${m
              ? `<button type="button" class="msg-author" data-open-worker="${esc(post.agent)}">@${esc(post.agent)}</button>`
              : `<span class="msg-author">@${esc(post.agent || "system")}</span>`}
            ${routeText ? `<span class="msg-route">${esc(routeText)}</span>` : ""}
            ${m ? engineTag(m.engine, m.role) : ""}
            ${post.silent ? `<span class="chip warning">静默</span>` : ""}
          </div>
          <span class="msg-meta-right">${esc(metaRight)}</span>
        </div>
        <div class="msg-body-wrap ${clamped ? "clamped" : ""}" ${isLong ? `data-toggle-msg="${esc(post.seq)}" title="${expanded ? "点击收起" : "点击展开全文"}"` : ""}>
          <div class="msg-body">${renderMarkdown(post.text, { richBoard: true })}</div>
        </div>
        ${(artPills || summary || !inThread) ? `
          <div class="msg-foot">
            ${artPills}
            ${summary ? `
              <button type="button" class="thread-pill" data-open-thread="${esc(post.seq)}">
                <span>💬 ${summary.replyCount} 条回复</span>
                ${participantsText ? `<span style="color:var(--fg-2);">· ${esc(participantsText)}</span>` : ""}
                <span aria-hidden="true">›</span>
              </button>` : ""}
            ${!inThread ? `<button type="button" class="msg-reply-link" data-open-thread="${esc(post.seq)}" data-focus-reply="1">回复话题</button>` : ""}
          </div>` : ""}
      </div>
    </article>`;
}

function updateJumpLatestBtn() {
  const btn = $("btn-jump-latest");
  const feed = $("board-feed");
  if (!btn || !feed) return;
  const hasOverflow = feed.scrollHeight > feed.clientHeight + 40;
  btn.classList.toggle("hidden", !hasOverflow || state.boardAtBottom);
}

function renderBoardFeed() {
  const feed = $("board-feed");
  if (!feed) return;
  const prevTop = feed.scrollTop;

  if (!state.swarm) {
    setHtml(feed, `<div class="empty-state"><div class="empty-sub">未绑定蜂群</div></div>`);
    return;
  }

  const allBoard = getBoard();
  const q = state.boardQuery.trim().toLowerCase();
  const topLevel = allBoard.filter((p) => {
    if (p.replyTo != null || p.rootSeq != null) return false;
    if (state.selectedChannel !== "all" && (p.channel || "main") !== state.selectedChannel) return false;
    if (!q) return true;
    return `${p.agent || ""} ${p.text || ""} #${p.channel || "main"} #${p.seq}`.toLowerCase().includes(q);
  });

  const truncNote = state.swarm.boardTruncated
    ? `<div class="feed-notice">仅显示最近 ${allBoard.length} 条 / 共 ${state.swarm.totalBoardPosts || allBoard.length} 条</div>`
    : "";

  const body = topLevel.length > 0
    ? topLevel.map((p) => renderMessageRow(p)).join("")
    : `<div class="empty-state"><div class="empty-sub">${q ? "没有匹配的消息" : "暂无消息"}</div></div>`;

  setHtml(feed, truncNote + body);
  feed.scrollTop = prevTop;
  updateJumpLatestBtn();
}

function renderThreadDrawer() {
  const drawer = $("thread-drawer");
  const body = $("thread-body");
  const titleEl = $("thread-title");
  if (!drawer || !body) return;
  if (state.openThreadRoot == null) { drawer.classList.add("hidden"); return; }
  drawer.classList.remove("hidden");

  const prevTop = body.scrollTop;
  const rootSeq = state.openThreadRoot;
  const td = state.threadData;
  const allBoard = getBoard();
  const root = td?.root || allBoard.find((p) => p.seq === rootSeq) || null;
  const replies = Array.isArray(td?.replies)
    ? td.replies
    : allBoard.filter((p) => (p.rootSeq === rootSeq || p.replyTo === rootSeq) && p.seq !== rootSeq);
  const ch = td?.channel || root?.channel || "main";
  const participants = Array.isArray(td?.participants) && td.participants.length > 0
    ? td.participants
    : [...new Set([root?.agent, ...replies.map((r) => r.agent)].filter(Boolean))];

  if (titleEl) titleEl.textContent = `子话题 · #${ch} #${rootSeq}`;
  if (state.threadLoading && !root) return setHtml(body, `<div class="empty-state"><div class="empty-sub">加载中...</div></div>`);
  if (state.threadError && !root) return setHtml(body, `<div class="empty-state"><div class="empty-sub">${esc(state.threadError)}</div></div>`);
  if (!root) return setHtml(body, `<div class="empty-state"><div class="empty-sub">未找到该话题</div></div>`);

  const partsHtml = participants.length > 0
    ? `<div class="thread-parts"><span>参与者</span>${participants.map((p) => `<span class="chip">@${esc(p)}</span>`).join("")}</div>`
    : "";
  const repliesHtml = replies.length > 0
    ? replies.map((r) => renderMessageRow(r, { inThread: true })).join("")
    : `<div style="padding:20px 0;text-align:center;font-size:12px;color:var(--fg-2);">${state.threadLoading ? "同步中..." : "暂无回复"}</div>`;

  setHtml(body, `${renderMessageRow(root, { inThread: true })}${partsHtml}<div class="thread-divider">${replies.length} 条回复</div>${repliesHtml}`);
  body.scrollTop = prevTop;
}

function syncBoardComposerInput() {
  const ch = state.composerChannel || "main";
  const input = $("board-composer-input");
  if (input && document.activeElement !== input) {
    input.value = state.channelDrafts.get(ch) || "";
    input.placeholder = `在 #${ch} 发送消息...`;
    autoResizeTextarea(input);
  }
  const chChip = $("board-ch-chip");
  if (chChip) chChip.textContent = `#${ch}`;
  $("board-silent-btn")?.classList.toggle("active", Boolean(state.channelSilent.get(ch)));
}

function syncThreadComposerInput() {
  const seq = state.openThreadRoot;
  const input = $("thread-composer-input");
  if (input && document.activeElement !== input) {
    input.value = seq != null ? (state.threadDrafts.get(seq) || "") : "";
    autoResizeTextarea(input);
  }
  $("thread-silent-btn")?.classList.toggle("active", seq != null && Boolean(state.threadSilent.get(seq)));
}

/* ============================
   TAB 3: 成员 (1:1 Screenshot 3)
   ============================ */
function lastPostTextForMember(m) {
  if (m.lastError) return fmtError(m.lastError);
  if (m.last_post_seq) {
    const p = getBoard().find((x) => x.seq === m.last_post_seq);
    if (p?.text) return stripMarkdownPreview(p.text);
  }
  if (m.lastActivity) return stripMarkdownPreview(m.lastActivity);
  return memberStateLabel(m);
}

function renderMemberListItem(m, retired = false) {
  const isCoord = m.role === "coordinator";
  const selected = state.inspectorOpen && state.selectedWorker === m.name;
  const rightBits = [];
  const modelLabel = isCoord
    ? (m.resolvedModel || m.model || "协调器")
    : (m.resolvedModel || m.model || engineLabel(m.engine));
  if (modelLabel && !(isCoord && modelLabel === "协调器")) rightBits.push(modelLabel);
  if (m.last_post_seq) rightBits.push(`#${m.last_post_seq}`);
  const roleDesc = isCoord
    ? "协调器"
    : (m.lastActivity
      ? stripMarkdownPreview(m.lastActivity)
      : (Array.isArray(m.ownedPaths) && m.ownedPaths.length > 0 ? m.ownedPaths.map(shortPath).join(", ") : memberStateLabel(m)));
  const preview = lastPostTextForMember(m);
  const k = memberStateKey(m);

  return `
    <button type="button" class="member-item ${retired ? "retired" : ""} ${selected ? "selected" : ""}" data-open-worker="${esc(m.name)}">
      ${beeAvatarHtml(m.name, { size: "lg", role: m.role, statusBadge: retired ? null : memberBadge(m), working: !retired && (k === "working" || k === "retrying") })}
      <span class="member-item-col">
        <span class="member-item-row1">
          <span class="member-item-id">
            <span class="member-item-name">@${esc(m.name)}</span>
            <span class="member-item-role">${esc(roleDesc)}</span>
          </span>
          <span class="member-item-right">${esc(rightBits.join(" · "))}</span>
        </span>
        <span class="member-item-preview ${k === "error" ? "error" : ""}">${esc(preview)}</span>
      </span>
    </button>`;
}

function renderMembers() {
  const listEl = $("members-list");
  if (!listEl) return;
  const prevTop = listEl.scrollTop;

  if (!state.swarm) {
    setHtml(listEl, `<div class="empty-state"><div class="empty-sub">未绑定蜂群</div></div>`);
    return;
  }

  const q = state.membersQuery.trim().toLowerCase();
  const matches = (m) => !q || `${m.name} ${m.engine || ""} ${m.model || ""} ${m.lastActivity || ""} ${(m.ownedPaths || []).join(" ")}`.toLowerCase().includes(q);
  const members = getMembers().filter(matches);
  const active = members.filter((m) => !m.killed);
  active.sort((a, b) => (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : (b.last_post_seq || 0) - (a.last_post_seq || 0)));
  const retired = members.filter((m) => m.killed);
  retired.sort((a, b) => (b.last_post_seq || 0) - (a.last_post_seq || 0));

  const activeHtml = active.length > 0
    ? active.map((m) => renderMemberListItem(m, false)).join("")
    : `<div style="padding:20px 0;text-align:center;font-size:12px;color:var(--fg-2);">${q ? "没有匹配的成员" : "暂无活跃成员"}</div>`;

  const retiredHtml = retired.length > 0 ? `
    <button type="button" class="retired-divider" data-toggle-retired>
      <span>已退役 ${retired.length}</span>
      <span class="chev-icon ${state.showRetiredMembers ? "open" : ""}" aria-hidden="true">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
      </span>
    </button>
    ${state.showRetiredMembers ? retired.map((m) => renderMemberListItem(m, true)).join("") : ""}` : "";

  setHtml(listEl, activeHtml + retiredHtml);
  listEl.scrollTop = prevTop;
}

function renderWorkerInspectorHeader() {
  const pane = $("worker-inspector");
  const head = $("inspector-head");
  const barTitle = $("inspector-bar-title");
  const compWrap = $("inspector-composer");
  if (!pane || !head) return;

  const m = state.inspectorOpen ? findMember(state.selectedWorker) : null;
  if (!m) { pane.classList.add("hidden"); return; }
  pane.classList.remove("hidden");
  if (barTitle) barTitle.textContent = `@${m.name}`;

  if (document.activeElement && head.contains(document.activeElement) && document.activeElement.tagName === "SELECT") {
    return;
  }

  const k = memberStateKey(m);
  const isCoord = m.role === "coordinator";
  const isBusy = !isCoord && !m.killed && (k === "working" || k === "retrying");
  const canInterrupt = isBusy;
  const killConfirmed = isConfirmed("kill", m.name);
  const draft = state.workerDraft?.name === m.name ? state.workerDraft : null;
  const viewEngine = draft ? draft.engine : normalizeEngine(m.engine);
  const models = getModelsForEngine(viewEngine);
  const currentModel = draft ? draft.model : (m.resolvedModel || m.model || (models[0]?.id || ""));
  const efforts = getEffortsForModel(viewEngine, currentModel);
  const currentEffort = draft ? draft.effort : (m.effort || (efforts.includes("medium") ? "medium" : (efforts[0] || "medium")));
  const engineList = getVisibleEngines({ includeId: viewEngine });
  const tok = getMemberUsageTokens(m);
  const targetEngineMeta = state.data?.engines?.[viewEngine] || {};
  const canSpawnCap = Boolean(targetEngineMeta.capabilities?.canSpawn);
  const viewSandbox = draft ? draft.sandbox : (m.sandbox || "read-only");
  const viewNetwork = draft ? draft.network : Boolean(m.network);
  const viewCollab = draft ? draft.collab : (m.collab !== false);
  const viewCanSpawn = draft ? draft.canSpawn : Boolean(m.canSpawn);
  const viewOwned = draft ? draft.ownedPathsText : (Array.isArray(m.ownedPaths) ? m.ownedPaths.join(", ") : "");
  const viewChannels = draft ? draft.channels : (Array.isArray(m.channels) ? m.channels : ["main"]);
  const allChannels = getChannels().filter((c) => !c.archived);

  const modelOpts = models.map((mod) => ({ value: mod.id, label: mod.id }));
  if (currentModel && !modelOpts.some((x) => x.value === currentModel)) {
    modelOpts.unshift({ value: currentModel, label: currentModel });
  }
  const pure = Boolean(m.pure);
  const controlsHtml = !isCoord && !m.killed ? `
    <div class="ins-controls">
      <div class="ctrl-label">Subagent ${swSelectHtml({
        key: "worker-engine",
        value: viewEngine,
        options: engineList.map((e) => ({ value: e.id, label: e.label })),
        sm: true,
        disabled: state.busyAction || isBusy || pure,
        title: pure ? "纯执行 worker 不支持切换 Subagent" : "",
      })}</div>
      <div class="ctrl-label">模型 ${swSelectHtml({
        key: "worker-model",
        value: currentModel,
        placeholder: "默认",
        options: modelOpts,
        sm: true,
        disabled: state.busyAction || isBusy,
      })}</div>
      ${efforts.length > 0 ? `<div class="ctrl-label">推理强度 ${swSelectHtml({
        key: "worker-effort",
        value: efforts.includes(currentEffort) ? currentEffort : efforts[0],
        options: efforts.map((ef) => ({ value: ef, label: ef })),
        sm: true,
        disabled: state.busyAction || isBusy,
      })}</div>` : ""}
      <button type="button" class="btn sm ${state.workerPermOpen ? "primary" : "quiet"}" data-toggle-worker-perm="${esc(m.name)}" ${isBusy ? "disabled" : ""}>权限 ${state.workerPermOpen ? "▴" : "▾"}</button>
    </div>
    ${isBusy ? `<div style="font-size:11px;color:var(--fg-2);margin-top:2px;">运行中，请先中断再修改配置</div>` : ""}
    ${state.workerPermOpen && !isBusy ? `
      <div class="ins-perm-panel">
        <div class="cfg-grid">
          <div class="cfg-field">
            <label>自定义模型</label>
            <input type="text" class="mono" data-wdraft="model" value="${esc(draft ? draft.model : (m.model || ""))}" placeholder="留空用上方选择" />
          </div>
          <div class="cfg-field">
            <label>权限模式</label>
            ${swSelectHtml({ key: "worker-sandbox", value: viewSandbox, options: SANDBOX_OPTS, full: true })}
          </div>
          ${viewSandbox !== "read-only" ? `
            <div class="cfg-field full">
              <label>可写路径</label>
              <input type="text" data-wdraft="ownedPathsText" class="mono" value="${esc(viewOwned)}" placeholder="src/api, tests/api（留空 = 全部）" />
            </div>` : ""}
        </div>
        <div class="cfg-checks">
          ${swSwitchHtml({ checked: viewNetwork, label: "联网", disabled: viewEngine === "dsh" && viewSandbox !== "danger-full-access", dataAttr: 'data-wdraft-toggle="network"' })}
          ${swSwitchHtml({ checked: viewCollab, label: "看板协作", disabled: Boolean(m.pure), dataAttr: 'data-wdraft-toggle="collab"' })}
          ${swSwitchHtml({ checked: viewCanSpawn, label: "派发子任务", disabled: !canSpawnCap, dataAttr: 'data-wdraft-toggle="canSpawn"' })}
        </div>
        ${allChannels.length > 1 ? `
          <div class="chip-row">
            <span style="font-size:11px;color:var(--fg-2);">频道</span>
            ${allChannels.map((c) => {
              const active = viewChannels.includes(c.name);
              return `<button type="button" class="chip-toggle ${active ? "active" : ""}" data-wdraft-ch="${esc(c.name)}" ${c.name === "main" ? "disabled" : ""}>#${esc(c.name)}</button>`;
            }).join("")}
          </div>` : ""}
        ${viewNetwork && viewSandbox !== "read-only" && viewCollab ? `<div class="ins-banner warning">已同时开启联网、写入和看板协作。</div>` : ""}
        ${viewEngine === "dsh" && viewNetwork && viewSandbox !== "danger-full-access" ? `<div class="ins-banner warning">DSH 仅在完全权限下支持联网。</div>` : ""}
        <div class="row-inline" style="justify-content:flex-end;">
          <button type="button" class="btn sm quiet" data-cancel-worker-cfg>取消</button>
          <button type="button" class="btn sm primary" data-save-worker-cfg="${esc(m.name)}" ${state.busyAction ? "disabled" : ""}>保存</button>
        </div>
      </div>` : ""}` : "";

  const errHtml = m.lastError ? `<div class="ins-banner danger">${esc(fmtError(m.lastError))}</div>` : "";
  const vioHtml = Array.isArray(m.scopeViolations) && m.scopeViolations.length > 0
    ? `<div class="ins-banner warning">越界修改警告：${esc(m.scopeViolations.map((v) => (typeof v === "string" ? v : v.path)).filter(Boolean).join(", "))}</div>`
    : "";

  setHtml(head, `
    <div class="ins-row-top">
      <div class="ins-identity">
        ${beeAvatarHtml(m.name, { size: "sm", role: m.role, statusBadge: memberBadge(m), working: k === "working" || k === "retrying" })}
        <span class="ins-name">@${esc(m.name)}</span>
        ${isCoord ? `<span class="chip">协调器</span>` : engineTag(m.engine, m.role)}
        <span class="chip ${k === "error" ? "danger" : k === "working" ? "info" : k === "retrying" || k === "queued" ? "warning" : ""}">${esc(memberStateLabel(m))}</span>
      </div>
      <div class="ins-actions">
        ${canInterrupt ? `<button type="button" class="btn sm" data-interrupt-worker="${esc(m.name)}" ${state.busyAction ? "disabled" : ""}>中断</button>` : ""}
        ${!isCoord && !m.killed ? `<button type="button" class="btn sm danger" data-kill-worker="${esc(m.name)}" ${state.busyAction ? "disabled" : ""}>${killConfirmed ? "确认终止" : "终止"}</button>` : ""}
      </div>
    </div>
    <div class="ins-meta">
      ${getPermissionChips(m)}
      <span>${m.turns || 0} 轮</span>
      ${tok > 0 ? `<span>${fmtTokens(tok)} tokens</span>` : ""}
      ${m.addedBy ? `<span>由 @${esc(m.addedBy)} 派发</span>` : ""}
    </div>
    ${controlsHtml}
    ${errHtml}
    ${vioHtml}
    <div class="subtabs">
      <button type="button" class="subtab-btn ${state.workerTab === "stream" ? "active" : ""}" data-wtab="stream">执行流</button>
      <button type="button" class="subtab-btn ${state.workerTab === "output" ? "active" : ""}" data-wtab="output">最终产出</button>
      <button type="button" class="subtab-btn ${state.workerTab === "git" ? "active" : ""}" data-wtab="git">Git</button>
    </div>
  `);

  compWrap?.classList.remove("hidden");
  const noticeEl = $("worker-composer-notice");
  const boxEl = $("worker-composer-box");
  if (isCoord) {
    noticeEl.textContent = "协调器通过看板消息调度成员";
    noticeEl.classList.remove("hidden");
    boxEl.classList.add("hidden");
  } else if (m.pure) {
    noticeEl.textContent = "纯执行 worker 仅支持单轮运行，不支持继续对话";
    noticeEl.classList.remove("hidden");
    boxEl.classList.add("hidden");
  } else if (m.killed) {
    noticeEl.textContent = "该成员已退役";
    noticeEl.classList.remove("hidden");
    boxEl.classList.add("hidden");
  } else {
    noticeEl.classList.add("hidden");
    boxEl.classList.remove("hidden");
    const hint = $("worker-composer-hint");
    if (hint) hint.textContent = `发送至 #main 并 @${m.name}`;
  }
}

function syncWorkerComposerInput() {
  const name = state.selectedWorker;
  const input = $("worker-composer-input");
  if (input && document.activeElement !== input) {
    input.value = name ? (state.workerDrafts.get(name) || "") : "";
    input.placeholder = name ? `向 @${name} 发送后续指令...` : "向该成员发送指令...";
    autoResizeTextarea(input);
  }
}

function normalizeTranscriptItems(detail) {
  const raw = detail?.transcript;
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.items)) return raw.items;
  if (Array.isArray(raw?.events)) return raw.events;
  return [];
}

function extractFinalOutput(detail) {
  if (!detail) return "";
  if (typeof detail.finalAnswer === "string" && detail.finalAnswer.trim()) return detail.finalAnswer;
  const items = normalizeTranscriptItems(detail);
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    const kind = String(it?.kind || it?.type || it?.role || "").toLowerCase();
    if (["assistant", "agent_message", "agentmessage", "final", "message"].includes(kind)) {
      const txt = it.text || it.content || it.message;
      if (typeof txt === "string" && txt.trim()) return txt;
    }
  }
  return "";
}

function renderStreamStep(item, idx, workerName) {
  const kind = String(item?.kind || item?.type || item?.role || "event").toLowerCase();
  const text = typeof item?.text === "string" ? item.text : (typeof item?.message === "string" ? item.message : (typeof item?.content === "string" ? item.content : ""));

  if (kind === "user" || kind === "user_message" || kind === "prompt") {
    return `<div class="user-turn"><div class="turn-role">输入</div><div>${esc(text)}</div></div>`;
  }
  if (kind === "assistant" || kind === "agent_message" || kind === "agentmessage" || kind === "final" || kind === "message") {
    return `<div class="agent-turn">${renderMarkdown(text)}</div>`;
  }

  const key = `${workerName}:${item?.id || item?.seq || idx}:${kind}`;
  const open = state.expandedSteps.has(key);
  let badgeLabel = "STEP";
  let summary = "";
  let bodyHtml = "";
  let metaText = "";

  if (kind.includes("command") || kind === "shell" || kind === "exec") {
    badgeLabel = "CMD";
    summary = item.command || item.cmd || item.summary || text.split("\n")[0] || "command";
    const out = [item.output, item.stdout, item.stderr, item.aggregatedOutput].filter(Boolean).join("\n");
    bodyHtml = out ? `<pre class="code-box">${esc(out)}</pre>` : `<div style="font-size:11.5px;color:var(--fg-2);">无输出</div>`;
    const parts = [];
    if (item.exitCode != null) parts.push(`exit ${item.exitCode}`);
    if (item.durationMs != null) parts.push(fmtDuration(item.durationMs));
    metaText = parts.join(" · ");
  } else if (kind.includes("file") || kind === "patch" || kind === "diff") {
    badgeLabel = "DIFF";
    const changes = Array.isArray(item.changes) ? item.changes : null;
    summary = item.path || item.file || (changes ? changes.map((c) => basename(c.path || c)).join(", ") : "") || item.summary || "file change";
    const diff = item.diff || item.patch || (changes ? changes.map((c) => `${c.path || ""}\n${c.diff || ""}`).join("\n\n") : "") || text;
    bodyHtml = diff ? `<pre class="code-box">${renderDiff(diff)}</pre>` : `<div style="font-size:11.5px;color:var(--fg-2);">已变更文件</div>`;
  } else if (kind.includes("tool") || kind.includes("mcp")) {
    badgeLabel = "TOOL";
    summary = item.toolName || item.tool || item.name || item.summary || "tool call";
    const payload = [];
    if (item.arguments != null || item.args != null || item.input != null) {
      const a = item.arguments ?? item.args ?? item.input;
      payload.push(`参数:\n${typeof a === "string" ? a : JSON.stringify(a, null, 2)}`);
    }
    if (item.result != null || item.output != null) {
      const r = item.result ?? item.output;
      payload.push(`结果:\n${typeof r === "string" ? r : JSON.stringify(r, null, 2)}`);
    }
    if (payload.length === 0 && text) payload.push(text);
    bodyHtml = payload.length ? `<pre class="code-box">${esc(payload.join("\n\n"))}</pre>` : `<div style="font-size:11.5px;color:var(--fg-2);">无详细信息</div>`;
    if (item.status) metaText = String(item.status);
  } else {
    badgeLabel = kind.slice(0, 6).toUpperCase();
    summary = item.summary || item.title || text.split("\n")[0] || JSON.stringify(item).slice(0, 80);
    bodyHtml = `<pre class="code-box">${esc(text || JSON.stringify(item, null, 2))}</pre>`;
  }

  return `
    <div class="step-card ${open ? "open" : ""}">
      <button type="button" class="step-head" data-toggle-step="${esc(key)}">
        <span class="step-chev">▸</span>
        <span class="step-kind">${esc(badgeLabel)}</span>
        <span class="step-summary">${esc(summary)}</span>
        ${metaText ? `<span class="step-meta">${esc(metaText)}</span>` : ""}
      </button>
      ${open ? `<div class="step-body">${bodyHtml}</div>` : ""}
    </div>`;
}

function renderWorkerInspectorBody() {
  const body = $("inspector-body");
  if (!body || !state.inspectorOpen) return;
  const prevTop = body.scrollTop;
  const wasNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 64;
  const m = findMember(state.selectedWorker);
  if (!m) return;
  if (state.workerLoading && !state.workerDetail) return setHtml(body, `<div class="empty-state"><div class="empty-sub">加载执行记录中...</div></div>`);
  if (state.workerError && !state.workerDetail) return setHtml(body, `<div class="empty-state"><div class="empty-sub">${esc(state.workerError)}</div></div>`);

  const detail = state.workerDetail;
  if (state.workerTab === "stream") {
    const items = normalizeTranscriptItems(detail);
    const liveText = typeof detail?.liveText === "string" ? detail.liveText : "";
    const stepsHtml = items.map((it, i) => renderStreamStep(it, i, m.name)).join("");
    const liveHtml = liveText.trim()
      ? `<div class="live-stream-box"><div class="live-stream-head"><span class="dot sm working"></span><span>实时输出</span></div><div>${renderMarkdown(liveText)}</div></div>`
      : "";
    setHtml(body, (stepsHtml || liveHtml)
      ? `<div class="stream-list">${stepsHtml}${liveHtml}</div>`
      : `<div class="empty-state"><div class="empty-sub">暂无执行记录</div></div>`);
    body.scrollTop = liveText && wasNearBottom ? body.scrollHeight : prevTop;
    return;
  }

  if (state.workerTab === "output") {
    const out = extractFinalOutput(detail);
    if (!out) return setHtml(body, `<div class="empty-state"><div class="empty-sub">尚未产出最终结果</div></div>`);
    setHtml(body, `
      <div class="output-toolbar">
        <div class="mini-seg">
          <button type="button" data-worker-raw="0" class="${state.workerRaw ? "" : "active"}">Markdown</button>
          <button type="button" data-worker-raw="1" class="${state.workerRaw ? "active" : ""}">Raw</button>
        </div>
        <button type="button" class="btn sm quiet" data-copy-output>复制</button>
      </div>
      ${state.workerRaw ? `<pre class="code-box" style="max-height:none;">${esc(out)}</pre>` : renderMarkdown(out)}
    `);
    body.scrollTop = prevTop;
    return;
  }

  const git = detail?.git;
  if (!git) return setHtml(body, `<div class="empty-state"><div class="empty-sub">${state.workerLoading ? "读取 Git 状态中..." : "暂无 Git 信息"}</div></div>`);
  if (git.error) return setHtml(body, `<div class="ins-banner warning">${esc(git.error)}</div>`);
  const files = Array.isArray(git.files) ? git.files : Array.isArray(git.changedFiles) ? git.changedFiles : [];
  const added = git.additions ?? git.added ?? git.insertions ?? files.reduce((a, f) => a + Number(f.additions || f.added || 0), 0);
  const removed = git.deletions ?? git.removed ?? files.reduce((a, f) => a + Number(f.deletions || f.removed || 0), 0);
  const branch = git.branch || m.workspace?.branch || "—";
  const mode = git.workspaceMode || m.workspace?.mode || "shared";

  setHtml(body, `
    <div class="git-summary">
      <span>分支 <strong class="mono">${esc(branch)}</strong></span>
      <span class="chip ghost">${esc(mode)}</span>
      <span class="git-stat"><span class="diff-add">+${added}</span><span class="diff-del">-${removed}</span></span>
      <span style="color:var(--fg-2);">${files.length} 个变更文件</span>
    </div>
    ${files.length > 0 ? files.map((f) => {
      const p = typeof f === "string" ? f : (f.path || f.file || "");
      const st = typeof f === "object" ? (f.status || "") : "";
      const fa = typeof f === "object" ? (f.additions ?? f.added ?? null) : null;
      const fd = typeof f === "object" ? (f.deletions ?? f.removed ?? null) : null;
      return `<div class="git-file-row">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">${st ? `<span class="chip mono">${esc(st)}</span>` : ""}<span class="mono truncate" title="${esc(p)}">${esc(p)}</span></div>
        ${fa != null || fd != null ? `<span class="git-stat"><span class="diff-add">+${fa ?? 0}</span><span class="diff-del">-${fd ?? 0}</span></span>` : ""}
      </div>`;
    }).join("") : `<div style="padding:18px 0;text-align:center;font-size:12px;color:var(--fg-2);">工作区干净，无未提交变更</div>`}
    ${git.diff ? `<div style="margin-top:12px;"><pre class="code-box" style="padding:10px;border-radius:8px;border:1px solid var(--bd-1);background:var(--bg-1);">${renderDiff(git.diff)}</pre></div>` : ""}
  `);
  body.scrollTop = prevTop;
}

/* ============================
   TAB 4: 关系图 (Flat-Top Honeycomb Hive)
   ============================ */
function flatHexPath(cx, cy, r) {
  const h = (Math.sqrt(3) / 2) * r;
  const x0 = (cx - 0.5 * r).toFixed(1), y0 = (cy - h).toFixed(1);
  const x1 = (cx + 0.5 * r).toFixed(1), y1 = (cy - h).toFixed(1);
  const x2 = (cx + r).toFixed(1), y2 = cy.toFixed(1);
  const x3 = (cx + 0.5 * r).toFixed(1), y3 = (cy + h).toFixed(1);
  const x4 = (cx - 0.5 * r).toFixed(1), y4 = (cy + h).toFixed(1);
  const x5 = (cx - r).toFixed(1), y5 = cy.toFixed(1);
  return `M ${x0} ${y0} L ${x1} ${y1} L ${x2} ${y2} L ${x3} ${y3} L ${x4} ${y4} L ${x5} ${y5} Z`;
}

function renderProgressHex(cx, cy, r) {
  const d = flatHexPath(cx, cy, r);
  return `<path d="${d}" fill="none" stroke="var(--hex-stroke)" stroke-width="1.5" stroke-linejoin="round"/>`;
}

function wrapHexTitle(title, maxChars = 15, maxLines = 2) {
  const clean = String(title || "").trim();
  if (clean.length <= maxChars) return [clean];
  const words = clean.split(/\s+/);
  const lines = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= maxChars) {
      cur = next;
    } else {
      if (cur) lines.push(cur);
      cur = w;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (cur) lines.push(cur);
  // Handle single long CJK/no-space token
  if (lines.length === 1 && lines[0].length > maxChars) {
    const t = lines[0];
    return [t.slice(0, maxChars), truncateText(t.slice(maxChars), maxChars)];
  }
  if (lines.length > maxLines) {
    const out = lines.slice(0, maxLines);
    out[maxLines - 1] = truncateText(out[maxLines - 1], maxChars);
    return out;
  }
  // Ensure last line is truncated if original had more words
  if (lines.join(" ").length < clean.length) {
    const last = truncateText(lines[lines.length - 1], maxChars);
    lines[lines.length - 1] = last.endsWith("…") ? last : `${truncateText(last, maxChars - 1)}…`;
  }
  return lines;
}

function hexPositions(count, R, gap = 10) {
  if (count <= 0) return [];
  const D = Math.sqrt(3) * R + gap;
  const dx = (Math.sqrt(3) / 2) * D;
  const dy = 0.5 * D;
  if (count === 1) return [{ x: 0, y: -D }];
  if (count === 2) return [{ x: -dx, y: -dy }, { x: dx, y: -dy }];
  if (count === 3) return [{ x: 0, y: -D }, { x: -dx, y: dy }, { x: dx, y: dy }];
  if (count === 4) return [{ x: -dx, y: -dy }, { x: dx, y: -dy }, { x: -dx, y: dy }, { x: dx, y: dy }];
  if (count === 5) return [{ x: 0, y: -D }, { x: dx, y: -dy }, { x: dx, y: dy }, { x: -dx, y: dy }, { x: -dx, y: -dy }];
  if (count === 6) return [{ x: 0, y: -D }, { x: dx, y: -dy }, { x: dx, y: dy }, { x: 0, y: D }, { x: -dx, y: dy }, { x: -dx, y: -dy }];
  // Flat-top axial rings for 7+ groups
  const axial = [[0, -1], [1, -1], [1, 0], [0, 1], [-1, 1], [-1, 0]];
  for (let q = -2; q <= 2; q++) {
    for (let r = -2; r <= 2; r++) {
      if (Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r)) === 2) axial.push([q, r]);
    }
  }
  return axial.slice(0, count).map(([q, r]) => ({
    x: dx * q,
    y: D * (r + q / 2),
  }));
}

function buildActiveEdges(posts, curIdx, members) {
  const sendEdges = []; // active coral message edges
  const waitEdges = []; // dashed amber waiting edges
  const activePost = curIdx >= 0 && curIdx < posts.length ? posts[curIdx] : null;
  if (activePost) {
    const sender = activePost.agent;
    const targets = new Set();
    const m = activePost.mentions;
    if (m?.all) {
      for (const mem of members) if (mem.name !== sender && !mem.killed) targets.add(mem.name);
    }
    for (const mn of m?.members || []) {
      if (mn !== sender && members.some((x) => x.name === mn)) targets.add(mn);
    }
    if (activePost.replyTo != null) {
      const parent = posts.find((p) => p.seq === activePost.replyTo);
      if (parent?.agent && parent.agent !== sender) targets.add(parent.agent);
    }
    if (targets.size === 0 && sender && sender !== "coordinator") targets.add("coordinator");
    for (const to of targets) sendEdges.push({ from: sender, to, seq: activePost.seq });
  }
  // Path-lock waits -> Waiting on (amber dashed arrow)
  for (const mem of members) {
    if (mem.killed) continue;
    if (mem.queueInfo?.reason === "path_lock_conflict" && mem.queueInfo.blockingWorker) {
      waitEdges.push({ from: mem.name, to: mem.queueInfo.blockingWorker, label: "等锁" });
    }
  }
  return { sendEdges, waitEdges, activePost };
}

function renderHiveSvg(posts, curIdx) {
  const members = getMembers();
  const workers = members.filter((m) => m.role !== "coordinator");
  const groups = getWorkstreams();
  const R = 114;
  const H = (Math.sqrt(3) / 2) * R;
  const centerPos = { x: 0, y: 0 };
  const positions = hexPositions(groups.length, R, 10);

  const memberCoords = new Map();
  memberCoords.set("coordinator", { x: 0, y: -14, isCoord: true, r: 26, lblOffset: 40 });

  // Bounding box using flat-top hex extents (±R horizontally, ±H vertically)
  let minX = -R, maxX = R, minY = -H, maxY = H;
  for (const p of positions) {
    minX = Math.min(minX, p.x - R);
    maxX = Math.max(maxX, p.x + R);
    minY = Math.min(minY, p.y - H);
    maxY = Math.max(maxY, p.y + H);
  }
  const padX = 20;
  const padY = 20;
  const vb = `${(minX - padX).toFixed(0)} ${(minY - padY).toFixed(0)} ${(maxX - minX + padX * 2).toFixed(0)} ${(maxY - minY + padY * 2).toFixed(0)}`;

  // Center coordinator hex (sync counts with historical playback cursor when scrubbing)
  const isPlayback = state.pbCursor != null && posts.length > 0 && curIdx < posts.length - 1;
  const upToSeq = isPlayback ? posts[curIdx]?.seq : null;
  const isDoneNow = (m) => (isPlayback ? isMemberTaskDone(m, { posts, upToSeq }) : (m.killed || memberStateKey(m) === "done"));
  const isWorkingNow = (m) => !isPlayback && !m.killed && ["working", "retrying"].includes(memberStateKey(m));
  const doneWorkers = workers.filter(isDoneNow).length;

  const defs = `
    <defs>
      <marker id="arrow-amber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--amber)"/>
      </marker>
      <marker id="arrow-coral" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--coral)"/>
      </marker>
    </defs>`;

  const groupHexes = groups.map((g, gi) => {
    const pos = positions[gi];
    const gDone = g.members.filter(isDoneNow).length;
    const lines = wrapHexTitle(g.title, 15, 2);
    const titleY = pos.y - (lines.length === 2 ? 68 : 62);
    const titleSvg = lines.map((ln, li) =>
      `<text x="${pos.x.toFixed(1)}" y="${(titleY + li * 14.5).toFixed(1)}" text-anchor="middle" font-size="12" font-weight="650" fill="var(--fg-0)">${esc(ln)}</text>`
    ).join("");
    const countY = titleY + lines.length * 14.5 + 1;

    // Sort active/not-done bees before done/retired bees; cap at 5 + "+N" when count > 6
    const ordered = [...g.members].sort((a, b) => Number(isDoneNow(a)) - Number(isDoneNow(b)));
    const overflow = ordered.length > 6 ? ordered.length - 5 : 0;
    const visible = overflow > 0 ? ordered.slice(0, 5) : ordered;
    const hidden = overflow > 0 ? ordered.slice(5) : [];

    const slotsFor = (n, hasOverflow) => {
      if (n === 1) return { pts: [[0, 16]], scale: 1.95, maxLbl: 14, lblSize: 9.6, lblOffset: 26 };
      if (n === 2) return { pts: [[-46, 16], [46, 16]], scale: 1.85, maxLbl: 15, lblSize: 9.2, lblOffset: 25 };
      if (n === 3) return { pts: [[-56, 16], [0, 16], [56, 16]], scale: 1.6, maxLbl: 10, lblSize: 9.0, lblOffset: 23 };
      if (n === 4) return { pts: [[-44, -2], [44, -2], [-44, 44], [44, 44]], scale: 1.55, maxLbl: 11, lblSize: 9.0, lblOffset: 22 };
      if (n === 5 && hasOverflow) {
        return { pts: [[-56, -4], [0, -4], [56, -4], [-38, 44], [20, 44]], scale: 1.48, maxLbl: 10, lblSize: 8.8, lblOffset: 22 };
      }
      if (n === 5) {
        return { pts: [[-56, -4], [0, -4], [56, -4], [-34, 44], [34, 44]], scale: 1.48, maxLbl: 10, lblSize: 8.8, lblOffset: 22 };
      }
      return { pts: [[-56, -4], [0, -4], [56, -4], [-50, 44], [0, 44], [50, 44]], scale: 1.42, maxLbl: 10, lblSize: 8.6, lblOffset: 21 };
    };

    const layout = slotsFor(visible.length, overflow > 0);
    const beeNodes = visible.map((m, mi) => {
      const [ox, oy] = layout.pts[mi] || [0, 16];
      const bx = pos.x + ox;
      const by = pos.y + oy;
      const scale = layout.scale;
      const beeH = 16 * scale;
      memberCoords.set(m.name, { x: bx, y: by, isCoord: false, r: Math.ceil(beeH * 0.55) + 4, lblOffset: layout.lblOffset });
      const doneOrRetired = isDoneNow(m);
      const isWork = isWorkingNow(m);
      const pal = beePalette(m.name, { silver: doneOrRetired });
      const shortLbl = truncateText(m.name, layout.maxLbl);
      const haloColor = memberStateKey(m) === "working" ? "var(--blue)" : memberStateKey(m) === "error" ? "var(--color-text-danger)" : "var(--sage)";
      const haloR = Math.max(15, Math.ceil(beeH * 0.65));
      return `
        <g class="hive-bee-node" data-open-worker="${esc(m.name)}">
          <title>@${esc(m.name)} (${esc(memberStateLabel(m))})</title>
          <circle class="hive-node-ring" cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="${haloR}" fill="${haloColor}" opacity="0"/>
          ${beeGlyphElements(pal, { x: Number((bx - 9 * scale).toFixed(1)), y: Number((by - 8 * scale).toFixed(1)), scale, opacity: doneOrRetired ? 0.72 : 1, isCoordinator: false, working: isWork, seed: m.name })}
          <text x="${bx.toFixed(1)}" y="${(by + layout.lblOffset).toFixed(1)}" text-anchor="middle" font-size="${layout.lblSize}" fill="${doneOrRetired ? "var(--fg-2)" : "var(--fg-0)"}">${esc(shortLbl)}</text>
        </g>`;
    }).join("");

    let overflowHtml = "";
    if (overflow > 0) {
      const ovX = pos.x + 68;
      const ovY = pos.y + 44;
      for (const hm of hidden) {
        memberCoords.set(hm.name, { x: ovX, y: ovY, isCoord: false, r: 14, lblOffset: 12 });
      }
      const hiddenTitle = hidden.map((m) => `@${m.name}`).join(", ");
      overflowHtml = `
        <g class="hive-bee-node" data-view="members">
          <title>另外 ${overflow} 名成员：${esc(hiddenTitle)}</title>
          <circle cx="${ovX.toFixed(1)}" cy="${ovY.toFixed(1)}" r="13" fill="var(--bg-1)" stroke="var(--bd-0)" stroke-width="1"/>
          <text x="${ovX.toFixed(1)}" y="${(ovY + 3.5).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--fg-1)">+${overflow}</text>
        </g>`;
    }

    return `
      <g>
        ${renderProgressHex(pos.x, pos.y, R, gDone, g.total)}
        ${titleSvg}
        <text x="${pos.x.toFixed(1)}" y="${countY.toFixed(1)}" text-anchor="middle" font-size="11.2" fill="var(--fg-1)">${gDone}/${g.total}</text>
        ${beeNodes}
        ${overflowHtml}
      </g>`;
  }).join("");

  // Coordinator hex at center
  const coordPal = beePalette("coordinator", { isCoordinator: true });
  const coordScale = 2.45;
  const coordWorking = !isPlayback && workers.some((m) => !m.killed && ["working", "retrying"].includes(memberStateKey(m)));
  const coordHex = `
    <g class="hive-bee-node" data-open-worker="coordinator">
      <title>@coordinator (协调器)</title>
      ${renderProgressHex(centerPos.x, centerPos.y, R, doneWorkers, workers.length)}
      <circle class="hive-node-ring" cx="0" cy="-14" r="26" fill="var(--sage)" opacity="0"/>
      ${beeGlyphElements(coordPal, { x: Number((-9 * coordScale).toFixed(1)), y: Number((-14 - 8 * coordScale).toFixed(1)), scale: coordScale, isCoordinator: true, working: coordWorking, seed: "coordinator" })}
      <text x="0" y="26" text-anchor="middle" font-size="12" font-weight="650" fill="var(--fg-0)">协调器</text>
      <text x="0" y="43" text-anchor="middle" font-size="11" fill="var(--fg-1)">${doneWorkers} of ${workers.length} done</text>
    </g>`;

  // Edges cleanly avoiding worker names & coordinator crown/label
  const { sendEdges, waitEdges, activePost } = buildActiveEdges(posts, curIdx, members);
  const showCoral = state.pbCursor != null || state.pbPlaying || (
    activePost?.ts && (Date.now() - new Date(activePost.ts).getTime()) < 20000
  );
  const drawHiveEdge = (a, b, { stroke, dash = "", marker, arch = "auto", width = 1.9, opacity = 0.92 }) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const rA = a.isCoord ? 26 : (a.r || 16);
    const rB = b.isCoord ? 26 : ((b.r || 16) + 2);
    const sameRow = Math.abs(dy) < 16;
    if (sameRow && arch === "over") {
      const sx = a.x, sy = a.y - (a.isCoord ? 24 : (a.r || 15));
      const ex = b.x, ey = b.y - (b.isCoord ? 24 : (b.r || 15));
      const my = Math.min(sy, ey) - 16;
      return `<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${((sx + ex) / 2).toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ""} marker-end="${marker}" opacity="${opacity}"/>`;
    }
    let sx = a.x + (dx / len) * rA;
    let sy = a.y + (dy / len) * rA;
    if (!a.isCoord && dy > 18) {
      sx = a.x + Math.max(-14, Math.min(14, dx * 0.15));
      sy = a.y + (a.lblOffset || 22) + 5;
    } else if (a.isCoord && b.y < -30) {
      sx = a.x + Math.max(-22, Math.min(22, (b.x - a.x) * 0.2));
      sy = -44;
    } else if (a.isCoord && b.y > 50) {
      sx = a.x + Math.max(-22, Math.min(22, (b.x - a.x) * 0.2));
      sy = 54;
    }
    let ex = b.x - (dx / len) * rB;
    let ey = b.y - (dy / len) * rB;
    if (b.isCoord && a.y < -30) {
      ex = b.x + Math.max(-22, Math.min(22, (a.x - b.x) * 0.2));
      ey = -44;
    } else if (b.isCoord && a.y > 50) {
      ex = b.x + Math.max(-22, Math.min(22, (a.x - b.x) * 0.2));
      ey = 54;
    }
    if (sameRow && arch === "mid") {
      return `<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ""} marker-end="${marker}" opacity="${opacity}"/>`;
    }
    const cdx = ex - sx, cdy = ey - sy;
    const clen = Math.hypot(cdx, cdy) || 1;
    const nx = -cdy / clen, ny = cdx / clen;
    const touchesCoordFromSide = (a.isCoord && Math.abs(b.y) > 40) || (b.isCoord && Math.abs(a.y) > 40);
    let bend = arch === "over" ? 24 : arch === "under" ? -24 : 18;
    if (touchesCoordFromSide) {
      const otherX = a.isCoord ? b.x : a.x;
      const desiredSign = otherX < 0 ? 1 : -1;
      const sign = nx * desiredSign >= 0 ? 1 : -1;
      bend = sign * 24;
    }
    const mx = (sx + ex) / 2 + nx * bend;
    const my = (sy + ey) / 2 + ny * bend;
    return `<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ""} marker-end="${marker}" opacity="${opacity}"/>`;
  };

  const edgeSvg = [
    ...waitEdges.map((e) => {
      const a = memberCoords.get(e.from);
      const b = memberCoords.get(e.to);
      if (!a || !b || (a.x === b.x && a.y === b.y)) return "";
      return drawHiveEdge(a, b, { stroke: "var(--amber)", dash: "5 4", marker: "url(#arrow-amber)", arch: "over", width: 1.8, opacity: 0.92 });
    }),
    ...(showCoral ? sendEdges : []).map((e) => {
      const a = memberCoords.get(e.from);
      const b = memberCoords.get(e.to);
      if (!a || !b || (a.x === b.x && a.y === b.y)) return "";
      const sameRow = Math.abs(b.y - a.y) < 16;
      return drawHiveEdge(a, b, { stroke: "var(--coral)", marker: "url(#arrow-coral)", arch: sameRow ? "mid" : "under", width: 2, opacity: 0.92 });
    }),
  ].join("");

  return { vb, inner: `${defs}${groupHexes}${coordHex}${edgeSvg}`, activePost };
}

function parseVbString(vbStr) {
  const parts = String(vbStr || "").trim().split(/\s+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
    return { x: 0, y: 0, w: 560, h: 480 };
  }
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function clearMentionsHover() {
  const svg = $("graph-svg");
  if (!svg) return;
  svg.classList.remove("mentions-has-hover");
  svg.querySelectorAll(".hl").forEach((el) => el.classList.remove("hl"));
}

function applyMentionsHover(nodeName) {
  const svg = $("graph-svg");
  if (!svg || !nodeName || state.graphMode !== "mentions") return;
  clearMentionsHover();
  svg.classList.add("mentions-has-hover");
  const neighbors = new Set([nodeName]);
  svg.querySelectorAll(".mentions-edge").forEach((edge) => {
    const from = edge.getAttribute("data-from");
    const to = edge.getAttribute("data-to");
    if (from === nodeName || to === nodeName) {
      edge.classList.add("hl");
      if (from) neighbors.add(from);
      if (to) neighbors.add(to);
    }
  });
  svg.querySelectorAll(".mentions-node").forEach((node) => {
    if (neighbors.has(node.getAttribute("data-node"))) {
      node.classList.add("hl");
    }
  });
}

function effectiveHideInactive(allMembers, activeMembers) {
  if (state.mentionsHideInactive !== null) return Boolean(state.mentionsHideInactive);
  return allMembers.length > 20 && activeMembers.size >= 2 && activeMembers.size < allMembers.length;
}

function renderMentionsSvg(posts, curIdx) {
  const members = getMembers();
  const coord = members.find((m) => m.role === "coordinator") || { name: "coordinator", role: "coordinator" };
  const workers = members.filter((m) => m.role !== "coordinator");
  const allMembers = [coord, ...workers];
  const memberSet = new Set(allMembers.map((m) => m.name));
  const sliceEnd = curIdx >= 0 ? curIdx + 1 : posts.length;

  // Aggregate direct @mentions/replyTo, @all broadcasts, unaddressed posts, and active members up to curIdx
  const edgeWeights = new Map();
  const allCounts = new Map();
  const unaddressedSet = new Set();
  const activeMembers = new Set();
  const degreeMap = new Map();
  const peerDegreeMap = new Map();
  const activePost = curIdx >= 0 && curIdx < posts.length ? posts[curIdx] : null;
  const activeEdgeKeys = new Set();
  const activeAllSender = activePost?.mentions?.all ? activePost.agent : null;

  for (let i = 0; i < sliceEnd; i++) {
    const p = posts[i];
    const from = p.agent;
    if (!from || !memberSet.has(from)) continue;
    activeMembers.add(from);

    const hasAll = Boolean(p.mentions?.all);
    const directTargets = new Set();
    const rawMembers = Array.isArray(p.mentions?.members) ? p.mentions.members : [];
    const rawChannels = Array.isArray(p.mentions?.channels) ? p.mentions.channels : [];

    for (const mn of rawMembers) {
      if (mn !== from && memberSet.has(mn)) directTargets.add(mn);
    }
    if (directTargets.size === 0 && !hasAll && rawChannels.length === 0 && typeof p.text === "string") {
      const re = /(?<![A-Za-z0-9_.-])@([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
      let match;
      while ((match = re.exec(p.text)) !== null) {
        const tok = match[1].toLowerCase();
        if (tok !== "all" && tok !== from && memberSet.has(tok)) directTargets.add(tok);
      }
    }
    if (p.replyTo != null) {
      const parent = posts.find((x) => x.seq === p.replyTo);
      if (parent?.agent && parent.agent !== from && memberSet.has(parent.agent)) directTargets.add(parent.agent);
    }

    if (hasAll) allCounts.set(from, (allCounts.get(from) || 0) + 1);
    if (!hasAll && directTargets.size === 0 && rawChannels.length === 0 && p.replyTo == null) {
      unaddressedSet.add(from);
    }

    for (const to of directTargets) {
      activeMembers.add(to);
      const key = `${from}->${to}`;
      edgeWeights.set(key, (edgeWeights.get(key) || 0) + 1);
      degreeMap.set(from, (degreeMap.get(from) || 0) + 1);
      degreeMap.set(to, (degreeMap.get(to) || 0) + 1);
      if (from !== coord.name && to !== coord.name) {
        peerDegreeMap.set(from, (peerDegreeMap.get(from) || 0) + 1);
        peerDegreeMap.set(to, (peerDegreeMap.get(to) || 0) + 1);
      }
      if (i === curIdx) activeEdgeKeys.add(key);
    }
  }

  const hideInactive = effectiveHideInactive(allMembers, activeMembers);
  let visible = hideInactive ? allMembers.filter((m) => activeMembers.has(m.name)) : allMembers;
  if (visible.length === 0) visible = allMembers;
  state.mentionsLastStats = {
    shown: visible.length,
    total: allMembers.length,
    hidden: Math.max(0, allMembers.length - visible.length),
  };

  const showCoral = state.pbCursor != null || state.pbPlaying || (
    activePost?.ts && (Date.now() - new Date(activePost.ts).getTime()) < 20000
  );

  const isDark = document.documentElement.dataset.theme === "dark" ||
    (!document.documentElement.dataset.theme && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  const edgeMuted = isDark ? "#6b7280" : "#9ca3af";
  const peerStroke = isDark ? "#93c5fd" : "#64748b";
  const pillBorder = isDark ? "#343944" : "#d9dde4";
  const badgeBg = isDark ? "#23262e" : "#eef0f3";

  const defs = `
    <defs>
      <marker id="m-arrow-gray" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
        <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="${edgeMuted}"/>
      </marker>
      <marker id="m-arrow-peer" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
        <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="${peerStroke}"/>
      </marker>
      <marker id="m-arrow-coral" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
        <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="var(--coral)"/>
      </marker>
    </defs>`;

  // ============================
  // Unified 1:1 Full-Size Vertical Multi-Column Pill Grid (all n, wheel-scrollable)
  // ============================
  const coordName = coord.name;
  const visibleMap = new Map(visible.map((m) => [m.name, m]));
  const hasCoord = visibleMap.has(coordName);
  const otherWorkers = visible.filter((m) => m.name !== coordName);

  const isLeadLike = (m) => (
    (peerDegreeMap.get(m.name) || 0) >= 1 ||
    (degreeMap.get(m.name) || 0) >= 6 ||
    /^(?:lead-|monitor\b)/i.test(m.name)
  );
  const hubs = otherWorkers
    .filter(isLeadLike)
    .sort((a, b) => (degreeMap.get(b.name) || 0) - (degreeMap.get(a.name) || 0) || a.name.localeCompare(b.name));
  const hubSet = new Set(hubs.map((m) => m.name));
  const rest = otherWorkers
    .filter((m) => !hubSet.has(m.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const ordered = [...hubs, ...rest];

  const wrapEl = $("graph-canvas-wrap");
  const availW = Math.max(280, (wrapEl?.clientWidth || 560) - 28);
  const pillW = 126, pillH = 34, pillRx = 17;
  const coordW = pillW, coordH = pillH, coordRx = pillRx;
  const colGap = 16, sidePad = 18, rowPitch = 82, topPad = 24;
  const useStagger = ordered.length > 2;
  const staggerY = useStagger ? 14 : 0;
  const maxCols = availW >= 740 ? 5 : 4;
  const maxFitCols = Math.max(2, Math.min(maxCols, Math.floor((availW - sidePad * 2 + colGap) / (pillW + colGap))));
  const cols = Math.max(1, Math.min(maxFitCols, Math.max(1, ordered.length)));
  const svgW = Math.max(coordW + sidePad * 2, cols * pillW + Math.max(0, cols - 1) * colGap + sidePad * 2);
  const coordX = svgW / 2;
  const coordY = topPad + coordH / 2;
  const gridTopY = topPad + coordH + 74;

  const coords = new Map();
  coords.set(coordName, { x: coordX, y: coordY, w: coordW, h: coordH, isCoord: true, row: -1, col: -1, m: coord });
  let maxWorkerBottom = topPad + coordH;
  ordered.forEach((m, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const rowCount = Math.min(cols, ordered.length - row * cols);
    const rowW = rowCount * pillW + Math.max(0, rowCount - 1) * colGap;
    const rowStartX = (svgW - rowW) / 2;
    const cx = rowStartX + col * (pillW + colGap) + pillW / 2;
    const colStagger = (rowCount >= 2 && col % 2 === 1) ? staggerY : 0;
    const cy = gridTopY + row * rowPitch + colStagger + pillH / 2;
    if (cy + pillH / 2 > maxWorkerBottom) maxWorkerBottom = cy + pillH / 2;
    coords.set(m.name, { x: cx, y: cy, w: pillW, h: pillH, isCoord: false, row, col, m });
  });
  const svgH = ordered.length === 0 ? topPad + coordH + 36 : Math.max(196, maxWorkerBottom + 30);

  const wc = ordered.length;
  const coordEdgeOpacity = wc > 40 ? 0.24 : wc > 16 ? 0.42 : 0.62;
  const coordPortX = coordX;
  const coordPortY = coordY + coordH / 2;
  let coordHasEdges = false;

  const pillAnchor = (pos, targetX, targetY, extra = 0) => {
    const dx = targetX - pos.x, dy = targetY - pos.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const hw = pos.w / 2 + extra;
    const hh = pos.h / 2 + extra;
    const tx = Math.abs(ux) > 1e-4 ? hw / Math.abs(ux) : Infinity;
    const ty = Math.abs(uy) > 1e-4 ? hh / Math.abs(uy) : Infinity;
    const t = Math.min(tx, ty);
    return { x: pos.x + ux * t, y: pos.y + uy * t };
  };

  const makeGridEdge = (from, to, { stroke, width, opacity, dash = "", marker, label = "", isCoordEdge = false, isBidi = false, labelT = 0.5 }) => {
    const a = coords.get(from), b = coords.get(to);
    if (!a || !b || from === to) return "";
    let sx, sy, ex, ey, qx, qy;
    if (isCoordEdge) {
      const fromCoord = from === coordName;
      const worker = fromCoord ? b : a;
      const wx = worker.x;
      const wy = worker.y - worker.h / 2 - (unaddressedSet.has(worker.m.name) ? 4 : 1);
      const wxOff = isBidi ? (fromCoord ? -14 : 14) : 0;
      const clampedWx = Math.max(worker.x - worker.w / 2 + 18, Math.min(worker.x + worker.w / 2 - 18, wx + wxOff));
      if (fromCoord) {
        sx = coordPortX;
        sy = coordPortY + 2;
        ex = clampedWx;
        ey = wy - 2;
      } else {
        sx = clampedWx;
        sy = wy;
        ex = coordPortX;
        ey = coordPortY + 5;
      }
      const dxSign = Math.sign(worker.x - coordX);
      const curvePull = worker.row === 0 ? (worker.x - coordX) * 0.2 : (worker.x - coordX) * 0.1;
      qx = (sx + ex) / 2 + curvePull + (isBidi ? (fromCoord ? -16 : 16) : 0);
      qy = (sy + ey) / 2 - (worker.row === 0 ? 18 : 0) + (dxSign === 0 && isBidi ? 0 : 0);
    } else {
      const pa = pillAnchor(a, b.x, b.y, unaddressedSet.has(from) ? 4 : 1);
      const pb = pillAnchor(b, a.x, a.y, unaddressedSet.has(to) ? 5 : 2);
      sx = pa.x; sy = pa.y; ex = pb.x; ey = pb.y;
      const dx = ex - sx, dy = ey - sy;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len, ny = dx / len;
      const bend = isBidi ? 18 : Math.min(18, len * 0.08);
      qx = (sx + ex) / 2 + nx * bend;
      qy = (sy + ey) / 2 + ny * bend;
    }

    const pathEl = `<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${width.toFixed(2)}" ${dash ? `stroke-dasharray="${dash}"` : ""} opacity="${opacity}" marker-end="${marker}"/>`;
    let lblEl = "";
    if (label) {
      const t = labelT;
      const u = 1 - t;
      const lx = u * u * sx + 2 * u * t * qx + t * t * ex;
      const ly = u * u * sy + 2 * u * t * qy + t * t * ey;
      lblEl = `<text x="${lx.toFixed(1)}" y="${(ly + 3.2).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="${stroke === "var(--coral)" ? "var(--coral)" : "var(--fg-1)"}" stroke="var(--bg-0)" stroke-width="3.4" paint-order="stroke">${esc(label)}</text>`;
    }
    return `<g class="mentions-edge" data-from="${esc(from)}" data-to="${esc(to)}">${pathEl}${lblEl}</g>`;
  };

  const broadcastLinks = [];
  const coordLinks = [];
  const peerLinks = [];
  const hotLinks = [];

  if (state.mentionsExpandAll) {
    for (const [sender, cnt] of allCounts.entries()) {
      if (cnt <= 0 || !coords.has(sender)) continue;
      const isHotAll = showCoral && activeAllSender === sender;
      for (const target of visible) {
        if (target.name === sender) continue;
        const isCoordEdge = sender === coordName || target.name === coordName;
        if (isCoordEdge) coordHasEdges = true;
        const el = makeGridEdge(sender, target.name, {
          stroke: isHotAll ? "var(--coral)" : edgeMuted,
          width: isHotAll ? 1.5 : 0.9,
          opacity: isHotAll ? 0.85 : 0.16,
          dash: "4 3",
          marker: isHotAll ? "url(#m-arrow-coral)" : "url(#m-arrow-gray)",
          isCoordEdge,
        });
        if (isHotAll) hotLinks.push(el);
        else broadcastLinks.push(el);
      }
    }
  }

  const totalEdges = edgeWeights.size;
  for (const [key, cnt] of edgeWeights.entries()) {
    const [from, to] = key.split("->");
    if (!coords.has(from) || !coords.has(to)) continue;
    const isBidi = edgeWeights.has(`${to}->${from}`);
    const isCoordEdge = from === coordName || to === coordName;
    if (isCoordEdge) coordHasEdges = true;
    const isHot = showCoral && activeEdgeKeys.has(key);
    const otherPos = from === coordName ? coords.get(to) : coords.get(from);
    const isTopFan = isCoordEdge && otherPos?.row === 0;
    const showLabel = isTopFan
      ? (cnt >= 2 || totalEdges <= 30)
      : (cnt >= 2 && totalEdges <= 90);
    const labelT = isTopFan ? (from === coordName ? 0.34 : 0.62) : 0.48;

    if (isHot) {
      hotLinks.push(makeGridEdge(from, to, {
        stroke: "var(--coral)",
        width: Math.max(2.1, Math.min(3.2, 1.5 + (cnt - 1) * 0.45)),
        opacity: 0.96,
        marker: "url(#m-arrow-coral)",
        isCoordEdge,
        isBidi,
        label: cnt >= 2 ? String(cnt) : "",
        labelT,
      }));
    } else if (!isCoordEdge) {
      peerLinks.push(makeGridEdge(from, to, {
        stroke: peerStroke,
        width: Math.min(2.4, 1.15 + (cnt - 1) * 0.35),
        opacity: 0.58,
        marker: "url(#m-arrow-peer)",
        isCoordEdge: false,
        isBidi,
        label: showLabel ? String(cnt) : "",
        labelT: 0.46,
      }));
    } else {
      coordLinks.push(makeGridEdge(from, to, {
        stroke: edgeMuted,
        width: Math.min(2.4, 1.0 + (cnt - 1) * 0.25),
        opacity: isTopFan ? Math.max(coordEdgeOpacity, 0.58) : coordEdgeOpacity,
        marker: "url(#m-arrow-gray)",
        isCoordEdge: true,
        isBidi,
        label: showLabel ? String(cnt) : "",
        labelT,
      }));
    }
  }

  // Full-size worker pills (never shrunk)
  const workerNodesSvg = ordered.map((m) => {
    const pos = coords.get(m.name);
    const retired = Boolean(m.killed);
    const pal = beePalette(m.name, { isCoordinator: false, silver: retired });
    const hasHalo = unaddressedSet.has(m.name);
    const allN = allCounts.get(m.name) || 0;
    const x0 = pos.x - pos.w / 2;
    const y0 = pos.y - pos.h / 2;
    const beeX = x0 + 8;
    const beeY = pos.y - 9.2;
    const textX = beeX + 25;
    const lbl = truncateText(m.name, 10);
    const badgeW = allN >= 10 ? 34 : 30;
    const badgeX = pos.x + pos.w / 2 - badgeW + 6;
    const badgeY = y0 - 9;
    return `
      <g class="hive-bee-node mentions-node" data-node="${esc(m.name)}" data-open-worker="${esc(m.name)}">
        <title>@${esc(m.name)} (${esc(memberStateLabel(m))})</title>
        ${hasHalo ? `<rect x="${(x0 - 4).toFixed(1)}" y="${(y0 - 4).toFixed(1)}" width="${(pos.w + 8).toFixed(1)}" height="${(pos.h + 8).toFixed(1)}" rx="${pillRx + 4}" fill="none" stroke="${edgeMuted}" stroke-width="1.2" stroke-dasharray="3 2.5" opacity="0.65"/>` : ""}
        <rect x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${pos.w}" height="${pos.h}" rx="${pillRx}" fill="var(--bg-0)" stroke="${pillBorder}" stroke-width="1.25" ${retired ? 'stroke-dasharray="3 2.5" opacity="0.82"' : ""}/>
        ${beeGlyphElements(pal, { x: beeX.toFixed(1), y: beeY.toFixed(1), scale: 1.15, opacity: retired ? 0.52 : 1, isCoordinator: false })}
        <text x="${textX.toFixed(1)}" y="${(pos.y + 4.3).toFixed(1)}" font-size="12" font-weight="600" fill="${retired ? "var(--fg-2)" : "var(--fg-0)"}" ${retired ? 'text-decoration="line-through"' : ""}>${esc(lbl)}</text>
        ${allN > 0 ? `
          <g>
            <rect x="${badgeX.toFixed(1)}" y="${badgeY.toFixed(1)}" width="${badgeW}" height="15" rx="7.5" fill="${badgeBg}" stroke="${pillBorder}" stroke-width="0.9"/>
            <text x="${(badgeX + badgeW / 2).toFixed(1)}" y="${(badgeY + 10.6).toFixed(1)}" text-anchor="middle" font-size="8.7" font-weight="650" fill="var(--fg-0)">@all ${allN}</text>
          </g>` : ""}
      </g>`;
  }).join("");

  const coordPal = beePalette(coordName, { isCoordinator: true });
  const coordAllN = allCounts.get(coordName) || 0;
  const coordSvg = hasCoord ? (() => {
    const x0 = coordX - coordW / 2;
    const y0 = coordY - coordH / 2;
    const badgeW = coordAllN >= 10 ? 34 : 30;
    const badgeX = coordX + coordW / 2 - badgeW + 6;
    const badgeY = y0 - 9;
    return `
      <g class="hive-bee-node mentions-node" data-node="${esc(coordName)}" data-open-worker="${esc(coordName)}">
        <title>@${esc(coordName)} (协调器)</title>
        <rect x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${coordW}" height="${coordH}" rx="${coordRx}" fill="var(--bg-1)" stroke="var(--fg-0)" stroke-width="1.5"/>
        ${beeGlyphElements(coordPal, { x: (x0 + 8).toFixed(1), y: (coordY - 9.2).toFixed(1), scale: 1.15, isCoordinator: true })}
        <text x="${(x0 + 33).toFixed(1)}" y="${(coordY + 4.3).toFixed(1)}" font-size="12" font-weight="600" fill="var(--fg-0)">${esc(truncateText(coordName, 11))}</text>
        ${coordHasEdges ? `<circle cx="${coordPortX.toFixed(1)}" cy="${coordPortY.toFixed(1)}" r="4.2" fill="var(--fg-0)" stroke="var(--bg-0)" stroke-width="1.8"/>` : ""}
        ${coordAllN > 0 ? `
          <g>
            <rect x="${badgeX.toFixed(1)}" y="${badgeY.toFixed(1)}" width="${badgeW}" height="15" rx="7.5" fill="${badgeBg}" stroke="${pillBorder}" stroke-width="0.9"/>
            <text x="${(badgeX + badgeW / 2).toFixed(1)}" y="${(badgeY + 10.6).toFixed(1)}" text-anchor="middle" font-size="8.7" font-weight="650" fill="var(--fg-0)">@all ${coordAllN}</text>
          </g>` : ""}
      </g>`;
  })() : "";

  return {
    vb: `0 0 ${svgW} ${svgH}`,
    width: svgW,
    height: svgH,
    inner: `${defs}${broadcastLinks.join("")}${coordLinks.join("")}${peerLinks.join("")}${hotLinks.join("")}${workerNodesSvg}${coordSvg}`,
    activePost,
    scrollMode: true,
  };
}

async function exportGraphSvg() {
  const svg = $("graph-svg");
  if (!svg) return;
  const clone = svg.cloneNode(true);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.classList.remove("mentions-has-hover", "scroll-mode");
  clone.removeAttribute("style");
  clone.querySelectorAll(".hl").forEach((el) => el.classList.remove("hl"));

  const base = state.graphBaseVb || parseVbString(svg.getAttribute("viewBox"));
  const vbStr = `${base.x} ${base.y} ${base.w} ${base.h}`;
  clone.setAttribute("viewBox", vbStr);
  const scale = base.w < 900 ? Math.min(2, 900 / base.w) : 1;
  clone.setAttribute("width", String(Math.round(base.w * scale)));
  clone.setAttribute("height", String(Math.round(base.h * scale)));

  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue("--bg-0").trim() || "#ffffff";
  const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bgRect.setAttribute("x", String(base.x));
  bgRect.setAttribute("y", String(base.y));
  bgRect.setAttribute("width", String(base.w));
  bgRect.setAttribute("height", String(base.h));
  bgRect.setAttribute("fill", bg);
  clone.insertBefore(bgRect, clone.firstChild);

  let markup = new XMLSerializer().serializeToString(clone);
  markup = markup.replace(/var\((--[a-z0-9-]+)\)/gi, (_, name) => cs.getPropertyValue(name).trim() || "#6b7280");
  const fullSvg = `<?xml version="1.0" encoding="UTF-8"?>\n${markup}`;

  if (state.canCallServer && app) {
    try {
      const res = await callTool("app_export_svg", {
        swarmId: currentSwarmId(),
        graphMode: state.graphMode,
        svg: fullSvg,
      });
      showToast(`已导出到 ${res?.displayPath || res?.path || "~/Downloads"}`, false, 5000);
      return;
    } catch (err) {
      showToast(`导出 SVG 失败：${err?.message || String(err)}`, true, 4500);
      return;
    }
  }

  const blob = new Blob([fullSvg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `swarm-${state.graphMode}-${Date.now()}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("已导出 SVG");
}

function renderGraph() {
  const svg = $("graph-svg");
  const wrap = $("graph-canvas-wrap");
  const statsEl = $("graph-stats");
  const capEl = $("graph-caption");
  if (!svg) return;

  const posts = getBoard();
  const total = posts.length;
  const curIdx = total === 0 ? -1 : (state.pbCursor == null ? total - 1 : Math.max(0, Math.min(total - 1, state.pbCursor)));

  if (!state.swarm) {
    state.graphBaseVb = { x: 0, y: 0, w: 560, h: 400 };
    wrap?.classList.remove("scroll-mode");
    svg.classList.remove("scroll-mode");
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.style.width = "";
    svg.style.height = "";
    svg.setAttribute("viewBox", "0 0 560 400");
    setHtml(svg, `<text x="280" y="200" text-anchor="middle" font-size="13" fill="var(--fg-2)">未绑定蜂群</text>`);
    capEl?.classList.add("hidden");
    updatePlaybackControls();
    return;
  }

  const res = state.graphMode === "mentions" ? renderMentionsSvg(posts, curIdx) : renderHiveSvg(posts, curIdx);
  const scrollMode = Boolean(res.scrollMode);
  state.graphBaseVb = parseVbString(res.vb);
  clearMentionsHover();
  wrap?.classList.toggle("scroll-mode", scrollMode);
  svg.classList.toggle("scroll-mode", scrollMode);
  svg.setAttribute("viewBox", res.vb);
  if (scrollMode && res.width && res.height) {
    svg.setAttribute("width", String(res.width));
    svg.setAttribute("height", String(res.height));
    svg.style.width = `${res.width}px`;
    svg.style.height = `${res.height}px`;
    svg.style.maxWidth = "";
    svg.style.maxHeight = "";
  } else {
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.style.width = "";
    svg.style.height = "";
    svg.style.maxWidth = "760px";
    svg.style.maxHeight = "";
  }
  setHtml(svg, res.inner);

  if (statsEl) {
    let span = "";
    if (total >= 2 && posts[0]?.ts && posts[total - 1]?.ts) {
      const dt = new Date(posts[total - 1].ts).getTime() - new Date(posts[0].ts).getTime();
      if (dt > 0) span = ` over ${fmtSpanDuration(dt)}`;
    }
    const ms = state.graphMode === "mentions" ? state.mentionsLastStats : null;
    const memberSuffix = ms && ms.shown < ms.total ? ` · 显示 ${ms.shown}/${ms.total} 成员` : "";
    statsEl.innerHTML = `<strong>${total}</strong> 条发言${esc(span)}${esc(memberSuffix)}`;
  }

  updatePlaybackControls();

  if (capEl) {
    if ((state.pbCursor != null || state.pbPlaying) && res.activePost) {
      const p = res.activePost;
      capEl.innerHTML = `<strong>#${esc(p.seq)} @${esc(p.agent)}</strong> · ${esc(truncateText(stripMarkdownPreview(p.text), 68))}`;
      capEl.classList.remove("hidden");
    } else {
      capEl.classList.add("hidden");
    }
  }
}

/* ============================
   UTILITY DRAWER & ARTIFACT MODAL
   ============================ */
function renderDrawer() {
  const drawer = $("utility-drawer");
  const scrim = $("drawer-scrim");
  if (!drawer) return;
  drawer.classList.toggle("open", state.drawerOpen);
  scrim?.classList.toggle("open", state.drawerOpen);

  if (state.drawerTab === "harnesses" || state.drawerTab === "permissions") state.drawerTab = "subagents";
  document.querySelectorAll(".subtab-btn[data-dtab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.dtab === state.drawerTab);
  });
  $("drawer-pane-subagents")?.classList.toggle("hidden", state.drawerTab !== "subagents");
  $("drawer-pane-swarm")?.classList.toggle("hidden", state.drawerTab !== "swarm");
  $("drawer-pane-artifacts")?.classList.toggle("hidden", state.drawerTab !== "artifacts");
  $("drawer-pane-rules")?.classList.toggle("hidden", state.drawerTab !== "rules");

  if (!state.drawerOpen) return;
  if (state.drawerTab === "subagents") renderDrawerSubagentsPane();
  if (state.drawerTab === "swarm") renderDrawerSwarmPane();
  if (state.drawerTab === "artifacts") renderDrawerArtifactsPane();
  if (state.drawerTab === "rules") updateRulesUi();
}

function makeWorkerDraftFromMember(m) {
  return {
    name: m.name,
    engine: normalizeEngine(m.engine),
    model: m.model || "",
    effort: m.effort || "medium",
    sandbox: m.sandbox || "read-only",
    network: Boolean(m.network),
    ownedPathsText: Array.isArray(m.ownedPaths) ? m.ownedPaths.join(", ") : "",
    collab: m.collab !== false,
    canSpawn: Boolean(m.canSpawn),
    channels: Array.isArray(m.channels) ? [...m.channels] : ["main"],
  };
}

function parseCsvList(text) {
  return String(text || "").split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
}

function mergeFetchedModels(fetchedMap, fallbackId = null, fallbackCatalog = null) {
  const next = { ...state.fetchedModels };
  if (fetchedMap && typeof fetchedMap === "object") {
    for (const [k, list] of Object.entries(fetchedMap)) {
      if (!Array.isArray(list)) continue;
      if (list.length > 0 || !Array.isArray(next[k]) || next[k].length === 0) {
        next[k] = list;
      }
    }
  } else if (fallbackId && Array.isArray(fallbackCatalog)) {
    if (fallbackCatalog.length > 0 || !Array.isArray(next[fallbackId]) || next[fallbackId].length === 0) {
      next[fallbackId] = fallbackCatalog;
    }
  }
  state.fetchedModels = next;
}

function ensureFetchedModels(id) {
  if (!id || state.fetchingModels.has(id)) return;
  if (Array.isArray(state.fetchedModels?.[id]) && state.fetchedModels[id].length > 0) return;
  state.fetchingModels.add(id);
  if (state.drawerOpen && state.drawerTab === "subagents") renderDrawerSubagentsPane(true);
  void callTool("app_save_harness", { action: "fetch_models", id })
    .then((res) => {
      if (state.data) {
        if (res.engines) { state.data.engines = res.engines; state.data.harnesses = res.engines; }
        if (res.models) state.data.models = res.models;
      }
      mergeFetchedModels(res.fetchedModels, id, res.catalog);
    })
    .catch(() => {})
    .finally(() => {
      state.fetchingModels.delete(id);
      if (state.drawerOpen && state.drawerTab === "subagents") renderDrawerSubagentsPane(true);
      if (state.spawnModalOpen) renderSpawnModal(true);
      if (state.inspectorOpen) renderWorkerInspectorHeader();
    });
}

async function refreshHarnesses({ fresh = true, silent = false } = {}) {
  try {
    const res = await callTool("app_get_harnesses", { fresh });
    if (res && state.data) {
      state.data.engines = res.engines || state.data.engines;
      state.data.harnesses = res.harnesses || state.data.engines;
      state.data.models = res.models || state.data.models;
      if (res.fetchedModels && typeof res.fetchedModels === "object") {
        mergeFetchedModels(res.fetchedModels);
      }
      if (!silent) showToast("已刷新");
      render();
      const agy = state.data?.engines?.agy;
      if (agy?.registered && agy?.enabled !== false && !(state.fetchedModels?.agy?.length > 0)) {
        ensureFetchedModels("agy");
      }
    }
  } catch (err) {
    if (!silent) showToast(err instanceof Error ? err.message : String(err), true);
  }
}

const ICON_PENCIL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
const ICON_TRASH = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>`;

function renderDrawerSubagentsPane(force = false) {
  const pane = $("drawer-pane-subagents");
  if (!pane) return;
  if (!force && document.activeElement && pane.contains(document.activeElement) && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;

  const visibleEngines = getVisibleEngines();
  const hasSwarm = Boolean(state.swarm);
  const swDefId = hasSwarm && state.swarm?.meta?.defaultEngine ? normalizeEngine(state.swarm.meta.defaultEngine) : null;
  const detecting = Boolean(state.subagentDetecting);

  const headHtml = `
    <div class="cc-head">
      <span class="cc-head-title">Subagent</span>
      <div class="cc-head-actions">
        <button type="button" class="btn sm${visibleEngines.length === 0 ? " primary" : ""}" data-auto-detect-subagents${detecting ? " disabled" : ""}>${detecting ? "扫描中…" : "自动获取"}</button>
        <button type="button" class="btn sm ${state.customHarnessOpen ? "primary" : "quiet"}" data-toggle-custom-harness>+ 添加</button>
      </div>
    </div>`;

  const cd = state.customDraft || { id: "", label: "", bin: "", promptMode: "stdin", outputMode: "text", args: "", modelFlag: "", models: "" };
  const addFormHtml = state.customHarnessOpen ? `
    <div class="cc-card" data-custom-harness-box>
      <div class="cc-edit-body" style="border-top:0;">
        <div class="cfg-grid">
          <div class="cfg-field"><label>ID</label><input id="ch-id" type="text" class="mono" data-cd="id" value="${esc(cd.id)}" placeholder="my-agent" /></div>
          <div class="cfg-field"><label>名称</label><input id="ch-label" type="text" data-cd="label" value="${esc(cd.label)}" placeholder="My Agent" /></div>
          <div class="cfg-field full"><label>命令路径</label><input id="ch-bin" type="text" class="mono" data-cd="bin" value="${esc(cd.bin)}" placeholder="/usr/local/bin/my-agent" /></div>
          <div class="cfg-field">
            <label>输入方式</label>
            ${swSelectHtml({ key: "ch-prompt-mode", value: cd.promptMode, options: [{ value: "stdin", label: "stdin" }, { value: "arg", label: "arg" }], full: true })}
          </div>
          <div class="cfg-field">
            <label>输出格式</label>
            ${swSelectHtml({ key: "ch-output-mode", value: cd.outputMode, options: [{ value: "text", label: "text" }, { value: "jsonl", label: "jsonl" }], full: true })}
          </div>
          <div class="cfg-field full"><label>参数模板</label><input id="ch-args" type="text" class="mono" data-cd="args" value="${esc(cd.args)}" placeholder="--model {{model}} --cwd {{cwd}}" /></div>
          <div class="cfg-field"><label>模型参数</label><input id="ch-model-flag" type="text" class="mono" data-cd="modelFlag" value="${esc(cd.modelFlag)}" placeholder="--model" /></div>
          <div class="cfg-field"><label>模型</label><input id="ch-models" type="text" class="mono" data-cd="models" value="${esc(cd.models)}" placeholder="model-a, model-b" /></div>
        </div>
        <div class="row-inline" style="justify-content:flex-end;">
          <button type="button" class="btn sm quiet" data-toggle-custom-harness>取消</button>
          <button type="button" class="btn sm primary" data-submit-custom-harness>添加</button>
        </div>
      </div>
    </div>` : "";

  const polBase = (hasSwarm ? state.swarm.effectivePolicy : null) || state.data?.globalPolicy || {};
  const cardsHtml = visibleEngines.length === 0 ? (state.customHarnessOpen ? "" : `
    <div class="cc-empty" data-subagent-empty>
      <div class="cc-empty-sub">暂无 Subagent</div>
    </div>`) : `
    <div class="cc-list">
      ${visibleEngines.map((e) => {
        const expanded = state.expandedSubagents.has(e.id);
        const modelOptions = buildHarnessModelOptions(e.id);
        const draft = state.harnessDrafts?.[e.id] || {};
        const enabled = e.enabled !== false;
        const isDefault = Boolean(hasSwarm && swDefId === e.id);
        const canRoNet = e.id !== "dsh" && e.capabilities?.readOnlyNetwork !== false;
        const allowCanSpawn = e.id !== "dsh";
        const curCanSpawn = allowCanSpawn && (draft.canSpawn !== undefined ? Boolean(draft.canSpawn) : Boolean(e.capabilities?.canSpawn));
        const curModel = draft.defaultModel !== undefined ? draft.defaultModel : (e.defaultModel || "");
        const efforts = getEffortsForModel(e.id, curModel);
        const isFetching = Boolean(state.fetchingModels?.has(e.id));
        const showEffortLoading = efforts.length === 0 && isFetching && e.id === "agy";
        const fallbackEff = pickDefaultEffort(e.id, curModel, efforts);
        const rawCurEffort = state.harnessEffortDrafts?.[e.id] || e.defaultEffort || fallbackEff;
        const curEffort = efforts.includes(rawCurEffort) ? rawCurEffort : fallbackEff;
        const baseSandbox = e.defaultSandbox || polBase.defaultSandbox || "read-only";
        const curSandbox = draft.defaultSandbox !== undefined ? draft.defaultSandbox : baseSandbox;
        const baseNet = e.defaultNetwork !== null && e.defaultNetwork !== undefined ? Boolean(e.defaultNetwork) : (baseSandbox === "danger-full-access" ? true : Boolean(polBase.defaultNetwork));
        const curNetwork = (curSandbox !== "danger-full-access" && !canRoNet) ? false : (draft.defaultNetwork !== undefined ? Boolean(draft.defaultNetwork) : baseNet);
        const baseCollab = e.defaultCollab !== null && e.defaultCollab !== undefined ? Boolean(e.defaultCollab) : (polBase.defaultCollab !== false);
        const curCollab = draft.defaultCollab !== undefined ? Boolean(draft.defaultCollab) : baseCollab;
        const curBin = draft.bin !== undefined ? draft.bin : (e.binOverride || "");
        const summaryModel = e.defaultModel || "自动";
        const savedEfforts = getEffortsForModel(e.id, e.defaultModel || "");
        const summaryEffort = savedEfforts.length && savedEfforts.includes(e.defaultEffort) ? e.defaultEffort : "";
        const effNet = (baseSandbox !== "danger-full-access" && !canRoNet) ? false : baseNet;
        const subParts = [summaryModel, ...(summaryEffort ? [summaryEffort] : []), sandboxLabel(baseSandbox), ...(effNet ? ["联网"] : [])];
        const cls = engineClass(e.id);

        return `
          <div class="cc-card${isDefault ? " is-default" : ""}${enabled ? "" : " is-disabled"}" data-harness-card="${esc(e.id)}">
            <div class="cc-card-head">
              <span class="cc-monogram ${esc(cls)}" aria-hidden="true">${esc(engineMonogram(e))}</span>
              <div class="cc-info">
                <div class="cc-title-row">
                  <span class="cc-name">${esc(e.label)}</span>
                  ${isDefault ? `<span class="cc-badge active">当前默认</span>` : ""}
                </div>
                <span class="cc-sub">${esc(subParts.join(" · "))}</span>
              </div>
              <div class="cc-actions">
                ${hasSwarm && enabled && !isDefault ? `<button type="button" class="cc-default-btn" data-set-default-harness="${esc(e.id)}">设为默认</button>` : ""}
                ${swSwitchHtml({ checked: enabled, dataAttr: `data-toggle-harness-enabled="${esc(e.id)}"`, title: enabled ? "禁用" : "启用", ariaLabel: `${enabled ? "禁用" : "启用"} ${e.label}` })}
                <button type="button" class="cc-icon-btn${expanded ? " active" : ""}" data-toggle-harness="${esc(e.id)}" title="配置" aria-label="配置 ${esc(e.label)}" aria-expanded="${expanded}">${ICON_PENCIL}</button>
                <button type="button" class="cc-icon-btn danger" data-remove-harness="${esc(e.id)}" title="移除" aria-label="移除 ${esc(e.label)}">${ICON_TRASH}</button>
              </div>
            </div>
            ${expanded ? `
              <div class="cc-edit-body">
                <div class="cfg-grid">
                  <div class="cfg-field full">
                    <label>模型</label>
                    ${swComboHtml({
                      key: `hf-model:${e.id}`,
                      inputAttr: `data-hf="defaultModel" data-hf-id="${esc(e.id)}"`,
                      value: curModel,
                      placeholder: "自动",
                      options: modelOptions,
                      emptyText: "暂无可用模型，可直接输入",
                    })}
                  </div>
                  <div class="cfg-field${(efforts.length || showEffortLoading) ? "" : " full"}">
                    <label>默认权限</label>
                    ${swSelectHtml({ key: `hf-sandbox:${e.id}`, value: curSandbox, options: SANDBOX_OPTS, full: true })}
                  </div>
                  ${efforts.length ? `
                    <div class="cfg-field">
                      <label>推理强度</label>
                      ${swSelectHtml({ key: `hf-effort:${e.id}`, value: curEffort, options: efforts.map((ef) => ({ value: ef, label: ef })), full: true })}
                    </div>` : (showEffortLoading ? `
                    <div class="cfg-field">
                      <label>推理强度</label>
                      ${swSelectHtml({ key: `hf-effort:${e.id}`, value: "", options: [], placeholder: "加载中...", full: true, disabled: true })}
                    </div>` : "")}
                  ${!e.builtin ? `
                    <div class="cfg-field full">
                      <label>命令路径</label>
                      <input type="text" class="mono" data-hf="bin" data-hf-id="${esc(e.id)}" value="${esc(curBin)}" placeholder="${esc(e.bin || e.id)}" />
                    </div>` : ""}
                </div>
                <div class="cfg-checks">
                  ${swSwitchHtml({
                    checked: curNetwork,
                    label: "联网",
                    disabled: curSandbox !== "danger-full-access" && !canRoNet,
                    dataAttr: `data-hf-toggle="defaultNetwork" data-hf-id="${esc(e.id)}"`,
                    title: curSandbox !== "danger-full-access" && !canRoNet ? "DSH 仅在完全权限下支持联网" : "",
                  })}
                  ${swSwitchHtml({ checked: curCollab, label: "看板协作", dataAttr: `data-hf-toggle="defaultCollab" data-hf-id="${esc(e.id)}"` })}
                  ${allowCanSpawn ? swSwitchHtml({ checked: curCanSpawn, label: "派发子任务", dataAttr: `data-hf-toggle="canSpawn" data-hf-id="${esc(e.id)}"` }) : ""}
                </div>
                ${!canRoNet && curSandbox !== "danger-full-access" ? `<div style="font-size:11px;color:var(--fg-2);">DSH 仅在完全权限下支持联网</div>` : ""}
                <div class="row-inline" style="justify-content:flex-end;">
                  <button type="button" class="btn sm primary" data-save-harness="${esc(e.id)}">保存</button>
                </div>
              </div>` : ""}
          </div>`;
      }).join("")}
    </div>`;

  const pathLocks = Array.isArray(state.swarm?.pathLocks) ? state.swarm.pathLocks : [];
  const locksHtml = pathLocks.length ? `
    <div class="set-section">
      <div class="d-label"><span>活动路径锁</span></div>
      <div class="set-group">
        ${pathLocks.map((l) => `
          <div class="set-row-inline">
            <span class="mono" style="font-size:12px;">@${esc(l.name)}</span>
            <span class="mono" style="font-size:11px;color:var(--fg-2);">${esc((l.ownedPaths || ["*"]).join(", "))}</span>
          </div>`).join("")}
      </div>
    </div>` : "";

  setHtml(pane, `
    <div class="set-section">
      ${headHtml}
      ${addFormHtml}
      ${cardsHtml}
    </div>
    ${locksHtml}
  `);
}

function openSpawnModal() {
  if (!state.swarm) return showToast("请先创建或打开一个蜂群", true);
  const engines = getVisibleEngines().filter((e) => e.enabled !== false);
  const pol = state.swarm.effectivePolicy || state.data?.globalPolicy || {};
  const preferred = normalizeEngine(state.swarm.meta?.defaultEngine || engines[0]?.id || "codex");
  const defEngine = engines.some((e) => e.id === preferred) ? preferred : (engines[0]?.id || preferred);
  const em = state.data?.engines?.[defEngine] || {};
  const engModels = getModelsForEngine(defEngine);
  const defModel = state.swarm.meta?.defaultModel || em.defaultModel || engModels[0]?.id || "";
  const defEffs = getEffortsForModel(defEngine, defModel);
  const defSandbox = em.defaultSandbox || pol.defaultSandbox || "read-only";
  const defNet = em.defaultNetwork !== null && em.defaultNetwork !== undefined ? Boolean(em.defaultNetwork) : (defSandbox === "danger-full-access" ? true : Boolean(pol.defaultNetwork));
  const defCollab = em.defaultCollab !== null && em.defaultCollab !== undefined ? Boolean(em.defaultCollab) : (pol.defaultCollab !== false);
  state.spawnDraft = {
    name: "",
    thread: "",
    taskSummary: "",
    brief: "",
    engine: defEngine,
    model: defModel,
    effort: defEffs.includes(state.swarm.meta?.defaultEffort) ? state.swarm.meta.defaultEffort : (defEffs.includes(em.defaultEffort) ? em.defaultEffort : (pickDefaultEffort(defEngine, defModel, defEffs) || "medium")),
    sandbox: defSandbox,
    network: (defEngine === "dsh" && defSandbox !== "danger-full-access") ? false : defNet,
    ownedPathsText: "",
    collab: defCollab,
    canSpawn: Boolean(pol.defaultCanSpawn && em.capabilities?.canSpawn && defEngine !== "dsh"),
    pure: Boolean(state.swarm.meta?.defaultPure),
    workspace: pol.defaultWorkspace || "shared",
  };
  state.spawnModalOpen = true;
  renderSpawnModal(true);
}

function closeSpawnModal() {
  state.spawnModalOpen = false;
  closeSwMenu();
  $("spawn-modal")?.classList.add("hidden");
}

function renderSpawnModal(force = false) {
  const wrap = $("spawn-modal");
  const body = $("spawn-modal-body");
  if (!wrap || !body) return;
  if (!state.spawnModalOpen) { wrap.classList.add("hidden"); return; }
  wrap.classList.remove("hidden");
  if (!force && document.activeElement && body.contains(document.activeElement) && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;

  const d = state.spawnDraft;
  if (!d) return;
  const engines = getVisibleEngines({ includeId: d.engine }).filter((e) => e.enabled !== false);
  const engMeta = state.data?.engines?.[d.engine] || {};
  const models = getModelsForEngine(d.engine);
  const canSpawnCap = Boolean(engMeta.capabilities?.canSpawn);

  const spEfforts = getEffortsForModel(d.engine, d.model);
  setHtml(body, `
    <div class="cfg-grid">
      <div class="cfg-field">
        <label>名称</label>
        <input id="sp-name" type="text" class="mono" data-sp="name" value="${esc(d.name)}" placeholder="api-worker" />
      </div>
      <div class="cfg-field">
        <label>工作流</label>
        <input id="sp-thread" type="text" data-sp="thread" value="${esc(d.thread)}" placeholder="留空归入其他" />
      </div>
      <div class="cfg-field full">
        <label>简述</label>
        <input id="sp-summary" type="text" data-sp="taskSummary" value="${esc(d.taskSummary)}" placeholder="显示在概览中的短标题" />
      </div>
      <div class="cfg-field${spEfforts.length ? "" : " full"}">
        <label>Subagent</label>
        ${swSelectHtml({ key: "sp-engine", value: d.engine, options: engines.map((e) => ({ value: e.id, label: e.label })), full: true })}
      </div>
      ${spEfforts.length ? `
        <div class="cfg-field">
          <label>推理强度</label>
          ${swSelectHtml({ key: "sp-effort", value: spEfforts.includes(d.effort) ? d.effort : spEfforts[0], options: spEfforts.map((ef) => ({ value: ef, label: ef })), full: true })}
        </div>` : ""}
      <div class="cfg-field full">
        <label>模型</label>
        ${swComboHtml({ key: "sp-model", inputId: "sp-model", inputAttr: "data-sp=\"model\"", value: d.model, placeholder: "默认模型", options: models.map((m) => ({ value: m.id, label: m.id })) })}
      </div>
      <div class="cfg-field">
        <label>权限模式</label>
        ${swSelectHtml({ key: "sp-sandbox", value: d.sandbox, options: SANDBOX_OPTS, full: true })}
      </div>
      <div class="cfg-field">
        <label>工作区</label>
        ${swSelectHtml({ key: "sp-workspace", value: d.workspace, options: [{ value: "shared", label: "共享目录" }, { value: "worktree", label: "独立 Worktree" }], full: true })}
      </div>
      ${d.sandbox !== "read-only" ? `
        <div class="cfg-field full">
          <label>可写路径</label>
          <input type="text" class="mono" data-sp="ownedPathsText" value="${esc(d.ownedPathsText)}" placeholder="src/api, tests/api（留空 = 全部）" />
        </div>` : ""}
    </div>
    <div class="cfg-checks">
      ${swSwitchHtml({ checked: d.network, label: "联网", disabled: d.engine === "dsh" && d.sandbox !== "danger-full-access", dataAttr: "data-sp-toggle=\"network\"" })}
      ${swSwitchHtml({ checked: d.collab && !d.pure, label: "看板协作", disabled: d.pure, dataAttr: "data-sp-toggle=\"collab\"" })}
      ${swSwitchHtml({ checked: d.canSpawn && canSpawnCap, label: "派发子任务", disabled: !canSpawnCap, dataAttr: "data-sp-toggle=\"canSpawn\"" })}
      ${swSwitchHtml({ checked: d.pure, label: "纯执行", dataAttr: "data-sp-toggle=\"pure\"" })}
    </div>
    <div class="cfg-field">
      <label>任务说明</label>
      <textarea data-sp="brief" rows="4" placeholder="目标、负责范围和验收标准">${esc(d.brief)}</textarea>
    </div>
    ${d.network && d.sandbox !== "read-only" && d.collab && !d.pure ? `<div class="ins-banner warning">已同时开启联网、写入和看板协作。</div>` : ""}
    ${d.engine === "dsh" && d.network && d.sandbox !== "danger-full-access" ? `<div class="ins-banner warning">DSH 仅在完全权限下支持联网。</div>` : ""}
  `);
}

async function submitSpawnModal() {
  const swarmId = currentSwarmId();
  const d = state.spawnDraft;
  if (!swarmId || !d) return;
  if (!d.name.trim()) return showToast("请输入名称", true);
  if (!d.brief.trim()) return showToast("请输入任务说明", true);
  const btn = $("btn-spawn-submit");
  if (btn) btn.disabled = true;
  try {
    const ownedPaths = parseCsvList(d.ownedPathsText);
    const args = {
      swarmId,
      name: d.name.trim().toLowerCase(),
      brief: d.brief.trim(),
      engine: d.engine,
      ...(d.model.trim() ? { model: d.model.trim() } : {}),
      effort: d.effort,
      sandbox: d.sandbox,
      network: Boolean(d.network),
      ...(d.sandbox === "workspace-write" && ownedPaths.length ? { ownedPaths } : (d.sandbox === "danger-full-access" ? { ownedPaths } : {})),
      collab: d.pure ? false : Boolean(d.collab),
      canSpawn: Boolean(d.canSpawn),
      pure: Boolean(d.pure),
      workspace: d.workspace,
      ...(d.thread.trim() ? { thread: d.thread.trim() } : {}),
      ...(d.taskSummary.trim() ? { taskSummary: d.taskSummary.trim() } : {}),
    };
    const res = await callTool("app_spawn_worker", args);
    closeSpawnModal();
    showToast(`已派发 @${args.name}`);
    await refreshState({ silent: true });
    if (res?.members?.[0]?.name) openWorker(res.members[0].name);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openNewSwarmModal() {
  const engines = getVisibleEngines().filter((e) => e.enabled !== false);
  const defEngine = engines[0]?.id || "codex";
  state.newSwarmDraft = { title: "", cwd: state.swarm?.meta?.cwd || "", defaultEngine: defEngine, defaultModel: "" };
  state.newSwarmModalOpen = true;
  renderNewSwarmModal();
}

function closeNewSwarmModal() {
  state.newSwarmModalOpen = false;
  closeSwMenu();
  $("new-swarm-modal")?.classList.add("hidden");
}

function renderNewSwarmModal() {
  const wrap = $("new-swarm-modal");
  const body = $("new-swarm-modal-body");
  if (!wrap || !body) return;
  if (!state.newSwarmModalOpen) { wrap.classList.add("hidden"); return; }
  wrap.classList.remove("hidden");
  const d = state.newSwarmDraft || { title: "", cwd: "", defaultEngine: "codex", defaultModel: "" };
  const engines = getVisibleEngines({ includeId: d.defaultEngine });
  const models = getModelsForEngine(d.defaultEngine);
  setHtml(body, `
    <div class="cfg-field"><label>标题</label><input id="ns-title" type="text" value="${esc(d.title)}" placeholder="Refactor auth flow" /></div>
    <div class="cfg-field"><label>工作目录</label><input id="ns-cwd" type="text" class="mono" value="${esc(d.cwd)}" placeholder="/abs/path/to/repo" /></div>
    <div class="cfg-grid">
      <div class="cfg-field">
        <label>默认 Subagent</label>
        ${swSelectHtml({ key: "ns-engine", value: d.defaultEngine, options: engines.map((e) => ({ value: e.id, label: e.label })), full: true })}
      </div>
      <div class="cfg-field">
        <label>默认模型</label>
        ${swComboHtml({ key: "ns-model", inputId: "ns-model", value: d.defaultModel, placeholder: "默认", options: models.map((m) => ({ value: m.id, label: m.id })) })}
      </div>
    </div>
  `);
}

async function submitNewSwarm() {
  const title = $("ns-title")?.value?.trim() || "";
  const cwd = $("ns-cwd")?.value?.trim() || undefined;
  const defaultEngine = state.newSwarmDraft?.defaultEngine || "codex";
  const defaultModel = $("ns-model")?.value?.trim() || undefined;
  if (!title) return showToast("请输入标题", true);
  try {
    const meta = await callTool("app_init_swarm", { title, cwd, defaultEngine, defaultModel });
    closeNewSwarmModal();
    state.explicitSwarmId = meta.swarmId;
    if (state.transport === "http") {
      try {
        const u = new URL(location.href);
        u.searchParams.set("swarmId", meta.swarmId);
        history.replaceState(null, "", u.toString());
      } catch {}
    }
    showToast(`已创建 ${meta.title}`);
    await refreshState({ silent: false });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

function renderDrawerSwarmPane(force = false) {
  const pane = $("drawer-pane-swarm");
  if (!pane) return;
  if (!force && document.activeElement && pane.contains(document.activeElement) && ["INPUT", "SELECT"].includes(document.activeElement.tagName)) return;

  const d = state.data || {};
  const swarms = Array.isArray(d.swarms) ? d.swarms : [];
  const fleet = Array.isArray(d.fleet) ? d.fleet : [];
  const activeId = currentSwarmId();
  const inactiveHistory = swarms.filter((sw) => {
    const sid = sw.id || sw.swarmId;
    return sid && sid !== activeId && (sw.workingCount || 0) === 0;
  });
  const cleanupConf = isConfirmed("cleanupHistory", "all");

  const capVal = (typeof state.capDraft === "number" && Number.isFinite(state.capDraft))
    ? state.capDraft
    : (typeof state.capDraft === "string" && state.capDraft.trim() !== "" && Number.isFinite(Number(state.capDraft)))
      ? Number(state.capDraft)
      : extractCapNumber(d);
  const tiers = Array.isArray(d.quotaTiers) && d.quotaTiers.length > 0 ? d.quotaTiers : ["plus", "pro100", "pro200", "pro500", "unlimited"];
  const curTierId = typeof d.quotaTier === "string" ? d.quotaTier : (d.quotaTier?.id || "");

  const fleetHtml = fleet.length > 0 ? fleet.map((f) => `
    <div class="fleet-row">
      <div style="display:flex;align-items:center;gap:6px;min-width:0;">
        <span class="dot sm ${f.state === "working" ? "working" : "live"}"></span>
        <span class="truncate">@${esc(f.name || f.worker || "worker")}</span>
        ${engineTag(f.engine, "worker")}
      </div>
      <span style="font-size:11px;color:var(--fg-2);flex-shrink:0;">${esc(f.swarmTitle || f.swarmId || "")}</span>
    </div>`).join("") : `<div style="font-size:12px;color:var(--fg-2);">当前无活跃全局槽位</div>`;

  const cleanupHtml = inactiveHistory.length > 0 ? `
    <div class="d-section" style="padding-top:4px;border-top:1px solid var(--bd-1);">
      <button type="button" class="btn sm ${cleanupConf ? "danger" : "quiet"}" data-cleanup-history style="align-self:flex-start;">
        ${cleanupConf ? `确认清理 ${inactiveHistory.length} 个已结束缓存?` : `清理已结束历史缓存 (${inactiveHistory.length})`}
      </button>
    </div>` : "";

  setHtml(pane, `
    <div class="d-section">
      <div class="d-label"><span>并发与配额</span><span style="font-weight:400;">已占 ${d.slots?.used ?? d.slots?.active ?? 0}/${d.maxConcurrent ?? capVal}</span></div>
      <div class="row-inline" style="justify-content:space-between;">
        <span style="font-size:12px;color:var(--fg-1);">并发上限 (1–64)</span>
        <div class="row-inline">
          <div class="stepper">
            <button type="button" data-cap-step="-1" aria-label="减少">−</button>
            <input id="input-cap" type="number" min="1" max="64" value="${esc(capVal)}" />
            <button type="button" data-cap-step="1" aria-label="增加">+</button>
          </div>
          <button type="button" class="btn sm primary" data-cap-save>保存</button>
          <button type="button" class="btn sm quiet" data-cap-reset>默认</button>
        </div>
      </div>
      <div class="row-inline" style="justify-content:space-between;">
        <span style="font-size:12px;color:var(--fg-1);">配额档位</span>
        ${swSelectHtml({
          key: "tier",
          id: "select-tier",
          value: curTierId,
          sm: true,
          options: tiers.map((t) => {
            const id = typeof t === "string" ? t : (t.id || t.name);
            const label = typeof t === "string" ? t : (t.label || t.name || id);
            return { value: id, label };
          }),
        })}
      </div>
    </div>
    <div class="d-section"><div class="d-label"><span>全局活跃槽位 (${fleet.length})</span></div>${fleetHtml}</div>
    ${cleanupHtml}
  `);
}

function renderDrawerArtifactsPane() {
  const pane = $("drawer-pane-artifacts");
  if (!pane) return;
  const artifacts = Array.isArray(state.swarm?.artifacts) ? state.swarm.artifacts : [];
  if (artifacts.length === 0) {
    setHtml(pane, `<div class="empty-state" style="padding:32px 12px;"><div class="empty-sub">当前蜂群暂无共享产物</div></div>`);
    return;
  }
  setHtml(pane, `
    <div class="d-section">
      <div class="d-label"><span>共享产物 (${artifacts.length})</span></div>
      ${artifacts.map((a) => `
        <button type="button" class="art-row" data-open-artifact="${esc(a.id)}">
          <span style="color:var(--fg-2);flex-shrink:0;">📄</span>
          <span class="art-row-main">
            <span class="art-row-title">${esc(a.title || a.id)}</span>
            <span class="art-row-meta mono">${esc(a.uri || a.id)}</span>
          </span>
          <span class="art-row-meta">${esc(fmtBytes(a.bytes))}</span>
        </button>`).join("")}
    </div>
  `);
}

function updateRulesUi() {
  renderRulePresetChips();
  const ed = $("rules-editor");
  const bytesEl = $("rules-bytes");
  const statusEl = $("rules-status");
  const resetBtn = $("btn-rules-reset");
  const saveBtn = $("btn-rules-save");
  const val = ed ? ed.value : state.rules.content;
  if (bytesEl) bytesEl.textContent = fmtBytes(new TextEncoder().encode(val).length);
  if (statusEl) statusEl.textContent = state.rules.loading ? "加载规则中..." : (state.rules.status || (state.rules.dirty ? "有未保存更改" : ""));
  if (resetBtn) {
    resetBtn.textContent = isConfirmed("resetRules", "rules") ? "确认重置" : "重置";
    resetBtn.disabled = state.rules.saving;
  }
  if (saveBtn) {
    saveBtn.disabled = state.rules.saving;
    saveBtn.textContent = state.rules.saving ? "保存中..." : "保存规则";
  }
}

function renderArtifactModal() {
  const wrap = $("artifact-modal");
  if (!wrap) return;
  if (!state.artifactModal.open) { wrap.classList.add("hidden"); return; }
  wrap.classList.remove("hidden");

  const { id, loading, error, data, mode } = state.artifactModal;
  const titleEl = $("art-modal-title");
  const metaEl = $("art-modal-meta");
  const bodyEl = $("art-modal-body");
  if (titleEl) titleEl.textContent = data?.title || id || "产物";
  if (metaEl) {
    const bits = [];
    if (data?.uri || id) bits.push(`<span class="mono">${esc(data?.uri || `artifact://${id}`)}</span>`);
    if (data?.author) bits.push(`<span>@${esc(data.author)}</span>`);
    if (data?.bytes != null) bits.push(`<span>${fmtBytes(data.bytes)}</span>`);
    if (data?.lines != null) bits.push(`<span>${data.lines} 行</span>`);
    metaEl.innerHTML = bits.join(" · ");
  }
  document.querySelectorAll("[data-art-mode]").forEach((b) => b.classList.toggle("active", b.dataset.artMode === mode));
  if (loading) return setHtml(bodyEl, `<div class="empty-state"><div class="empty-sub">读取产物中...</div></div>`);
  if (error) return setHtml(bodyEl, `<div class="ins-banner danger">${esc(error)}</div>`);
  const content = String(data?.content ?? "");
  setHtml(bodyEl, mode === "raw" ? `<pre class="code-box" style="max-height:none;">${esc(content)}</pre>` : renderMarkdown(content));
}

function renderDynamic() {
  renderHeader();
  if (state.view === "overview") renderOverview();
  if (state.view === "board") {
    renderBoardControls();
    renderBoardFeed();
    renderThreadDrawer();
    syncBoardComposerInput();
    syncThreadComposerInput();
  }
  if (state.view === "members") {
    renderMembers();
    renderWorkerInspectorHeader();
    renderWorkerInspectorBody();
    syncWorkerComposerInput();
  }
  if (state.view === "graph") renderGraph();
  if (state.drawerOpen) renderDrawer();
  if (state.spawnModalOpen) renderSpawnModal();
  if (state.newSwarmModalOpen) renderNewSwarmModal();
}

const render = () => renderDynamic();

function autoResizeTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(112, Math.max(22, el.scrollHeight))}px`;
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(String(text ?? "")); showToast("已复制到剪贴板"); }
  catch { showToast("复制失败", true); }
}

/* ============================
   Event Delegation
   ============================ */
document.addEventListener("click", (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;

  const viewBtn = target.closest("[data-view]");
  if (viewBtn) return setView(viewBtn.dataset.view);

  const openW = target.closest("[data-open-worker]");
  if (openW) return openWorker(openW.dataset.openWorker);

  const openArt = target.closest("[data-open-artifact]");
  if (openArt) return void openArtifactPreview(openArt.dataset.openArtifact);

  const jumpPost = target.closest("[data-jump-post]");
  if (jumpPost) {
    state.selectedChannel = jumpPost.dataset.jumpCh || "all";
    setView("board");
    const seq = Number(jumpPost.dataset.jumpPost);
    setTimeout(() => document.querySelector(`[data-msg-seq="${seq}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
    return;
  }

  if (target.closest("[data-toggle-progress]")) {
    state.progressOpen = !state.progressOpen;
    return renderOverview();
  }
  const toggleWs = target.closest("[data-toggle-ws]");
  if (toggleWs) {
    const wid = toggleWs.dataset.toggleWs;
    state.expandedWorkstreams.has(wid) ? state.expandedWorkstreams.delete(wid) : state.expandedWorkstreams.add(wid);
    return renderOverview();
  }
  const tlDot = target.closest("[data-tl-idx]");
  if (tlDot) {
    state.timelineIdx = Number(tlDot.dataset.tlIdx);
    return renderOverview();
  }
  if (target.closest("[data-tl-toggle-compare]")) {
    state.timelineCompare = !state.timelineCompare;
    return renderOverview();
  }

  const toggleMsg = target.closest("[data-toggle-msg]");
  if (toggleMsg && !target.closest("a, button")) {
    const seq = Number(toggleMsg.dataset.toggleMsg);
    state.expandedMsgs.has(seq) ? state.expandedMsgs.delete(seq) : state.expandedMsgs.add(seq);
    return renderBoardFeed();
  }

  if (target.closest("[data-toggle-retired]")) {
    state.showRetiredMembers = !state.showRetiredMembers;
    return renderMembers();
  }

  const openDr = target.closest("[data-open-drawer]");
  if (openDr) return openDrawer(openDr.dataset.openDrawer);

  const selCh = target.closest("[data-select-ch]");
  if (selCh) return selectChannel(selCh.dataset.selectCh);

  if (target.closest("[data-toggle-ch-create]")) {
    state.createChOpen = !state.createChOpen;
    renderBoardControls();
    if (state.createChOpen) setTimeout(() => $("input-ch-name")?.focus(), 20);
    return;
  }

  const openTh = target.closest("[data-open-thread]");
  if (openTh) return openThread(openTh.dataset.openThread, { focusReply: Boolean(openTh.dataset.focusReply) });

  const wtab = target.closest("[data-wtab]");
  if (wtab) {
    state.workerTab = wtab.dataset.wtab;
    renderWorkerInspectorHeader();
    renderWorkerInspectorBody();
    if (state.workerTab === "git" || !state.workerDetail) {
      void loadWorkerDetail({ silent: Boolean(state.workerDetail), includeGit: state.workerTab === "git" });
    }
    return;
  }

  const stepBtn = target.closest("[data-toggle-step]");
  if (stepBtn) {
    const k = stepBtn.dataset.toggleStep;
    state.expandedSteps.has(k) ? state.expandedSteps.delete(k) : state.expandedSteps.add(k);
    return renderWorkerInspectorBody();
  }

  const wRaw = target.closest("[data-worker-raw]");
  if (wRaw) { state.workerRaw = wRaw.dataset.workerRaw === "1"; return renderWorkerInspectorBody(); }
  if (target.closest("[data-copy-output]")) return void copyText(extractFinalOutput(state.workerDetail));

  const intBtn = target.closest("[data-interrupt-worker]");
  if (intBtn) return void workerAction("interrupt", intBtn.dataset.interruptWorker);
  const killBtn = target.closest("[data-kill-worker]");
  if (killBtn) return void workerAction("kill", killBtn.dataset.killWorker);

  const gmode = target.closest("[data-gmode]");
  if (gmode) {
    if (state.graphMode !== gmode.dataset.gmode) {
      state.graphMode = gmode.dataset.gmode;
      const wrap = $("graph-canvas-wrap");
      if (wrap) wrap.scrollTop = 0;
    }
    return renderGraph();
  }

  const swDelBtn = target.closest("[data-sw-del]");
  if (swDelBtn && activeSwMenu) {
    e.stopPropagation();
    const idx = Number(swDelBtn.dataset.swDel);
    const key = activeSwMenu.key;
    const entry = swMenus.get(key);
    const picked = entry?.options?.[idx];
    const slug = String(picked?.value || "").trim();
    const id = key.startsWith("hf-model:") ? key.slice("hf-model:".length) : null;
    if (!id || !slug) return;
    void callTool("app_save_harness", { action: "override", id, patch: { removeModel: slug } })
      .then((res) => {
        if (state.data) {
          state.data.engines = res.engines;
          state.data.harnesses = res.engines;
          state.data.models = res.models;
        }
        if (Array.isArray(state.fetchedModels?.[id])) {
          state.fetchedModels = {
            ...state.fetchedModels,
            [id]: state.fetchedModels[id].filter((m) => String(m?.slug || m?.id || m).trim() !== slug),
          };
        }
        if (state.harnessDrafts?.[id]?.defaultModel === slug) {
          delete state.harnessDrafts[id].defaultModel;
          const inp = document.querySelector(`[data-harness-card="${id}"] [data-hf="defaultModel"]`);
          if (inp) inp.value = "";
        }
        const menu = $("sw-menu");
        if (activeSwMenu?.key === key && menu) {
          const curEntry = swMenus.get(key) || entry;
          curEntry.options = buildHarnessModelOptions(id);
          if (String(curEntry.value ?? "") === slug) curEntry.value = "";
          swMenus.set(key, curEntry);
          renderSwMenuOptions(menu, curEntry, { loading: false });
          const nextAnchor = liveSwAnchor(key, activeSwMenu.anchorEl);
          const nextRect = positionSwMenu(menu, nextAnchor, key);
          if (activeSwMenu?.key === key && nextAnchor && nextRect) {
            activeSwMenu.anchorEl = nextAnchor;
            activeSwMenu.openTop = nextRect.top;
            activeSwMenu.openLeft = nextRect.left;
          }
        }
        showToast(`已移除 ${slug}`);
        if (state.inspectorOpen) renderWorkerInspectorHeader();
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    return;
  }

  const swOptBtn = target.closest("[data-sw-opt]");
  if (swOptBtn && activeSwMenu) {
    const idx = Number(swOptBtn.dataset.swOpt);
    const entry = swMenus.get(activeSwMenu.key);
    const picked = entry?.options?.[idx];
    const key = activeSwMenu.key;
    closeSwMenu();
    if (picked !== undefined) handleSwMenuSelect(key, picked.value);
    return;
  }

  const swSelBtn = target.closest("[data-sw-select]");
  if (swSelBtn) {
    e.stopPropagation();
    const key = swSelBtn.dataset.swSelect;
    const anchorKey = swSelBtn.dataset.swAnchorBtn;
    const anchorEl = anchorKey ? (document.querySelector(`[data-sw-anchor="${anchorKey}"]`) || swSelBtn) : swSelBtn;
    openSwMenu(key, swSelBtn, anchorEl);
    return;
  }

  if (activeSwMenu && !target.closest("#sw-menu")) {
    closeSwMenu();
  }

  const dtab = target.closest("[data-dtab]");
  if (dtab) {
    closeSwMenu();
    state.drawerTab = dtab.dataset.dtab;
    renderDrawer();
    if (state.drawerTab === "rules" && !state.rules.loaded) void loadRules({ silent: false });
    if (state.drawerTab === "subagents") {
      void refreshHarnesses({ fresh: true, silent: true });
    }
    return;
  }

  const hfToggle = target.closest("[data-hf-toggle]");
  if (hfToggle) {
    const id = hfToggle.dataset.hfId;
    const field = hfToggle.dataset.hfToggle;
    const em = state.data?.engines?.[id] || {};
    const pol = (state.swarm?.effectivePolicy) || state.data?.globalPolicy || {};
    state.harnessDrafts = state.harnessDrafts || {};
    const cur = state.harnessDrafts[id] || {};
    const curSandbox = cur.defaultSandbox !== undefined ? cur.defaultSandbox : (em.defaultSandbox || pol.defaultSandbox || "read-only");
    const fallbackVal = field === "canSpawn"
      ? Boolean(em.capabilities?.canSpawn)
      : field === "defaultNetwork"
        ? (em.defaultNetwork !== null && em.defaultNetwork !== undefined ? Boolean(em.defaultNetwork) : (curSandbox === "danger-full-access" ? true : Boolean(pol.defaultNetwork)))
        : (em.defaultCollab !== null && em.defaultCollab !== undefined ? Boolean(em.defaultCollab) : (pol.defaultCollab !== false));
    const curVal = cur[field] !== undefined ? Boolean(cur[field]) : fallbackVal;
    state.harnessDrafts[id] = { ...cur, [field]: !curVal };
    return renderDrawerSubagentsPane(true);
  }

  const wDraftToggle = target.closest("[data-wdraft-toggle]");
  if (wDraftToggle) {
    const m = findMember(state.selectedWorker);
    if (!m) return;
    if (!state.workerDraft) state.workerDraft = makeWorkerDraftFromMember(m);
    const field = wDraftToggle.dataset.wdraftToggle;
    state.workerDraft[field] = !state.workerDraft[field];
    return renderWorkerInspectorHeader();
  }

  const spToggle = target.closest("[data-sp-toggle]");
  if (spToggle && state.spawnDraft) {
    const field = spToggle.dataset.spToggle;
    state.spawnDraft[field] = !state.spawnDraft[field];
    return renderSpawnModal(true);
  }

  if (target.closest("[data-toggle-worker-perm]")) {
    const name = target.closest("[data-toggle-worker-perm]").dataset.toggleWorkerPerm;
    const m = findMember(name);
    if (!m) return;
    state.workerPermOpen = !state.workerPermOpen;
    if (state.workerPermOpen) state.workerDraft = makeWorkerDraftFromMember(m);
    else state.workerDraft = null;
    return renderWorkerInspectorHeader();
  }
  if (target.closest("[data-cancel-worker-cfg]")) {
    state.workerPermOpen = false;
    state.workerDraft = null;
    return renderWorkerInspectorHeader();
  }
  const wDraftCh = target.closest("[data-wdraft-ch]");
  if (wDraftCh) {
    const ch = wDraftCh.dataset.wdraftCh;
    const m = findMember(state.selectedWorker);
    if (!m || ch === "main") return;
    if (!state.workerDraft) state.workerDraft = makeWorkerDraftFromMember(m);
    const idx = state.workerDraft.channels.indexOf(ch);
    if (idx === -1) state.workerDraft.channels.push(ch);
    else state.workerDraft.channels.splice(idx, 1);
    return renderWorkerInspectorHeader();
  }
  const saveWCfg = target.closest("[data-save-worker-cfg]");
  if (saveWCfg) {
    const name = saveWCfg.dataset.saveWorkerCfg;
    const m = findMember(name);
    const swarmId = currentSwarmId();
    if (!m || !swarmId) return;
    const draft = state.workerDraft || makeWorkerDraftFromMember(m);
    const modelInput = document.querySelector("[data-wdraft=\"model\"]");
    const ownedInput = document.querySelector("[data-wdraft=\"ownedPathsText\"]");
    const ownedList = parseCsvList(ownedInput ? ownedInput.value : draft.ownedPathsText);
    const modelVal = (modelInput ? modelInput.value : draft.model).trim();
    const payload = {
      swarmId,
      name,
      engine: draft.engine,
      model: modelVal || null,
      effort: draft.effort,
      sandbox: draft.sandbox,
      network: Boolean(draft.network),
      ...(draft.sandbox === "workspace-write" || draft.sandbox === "danger-full-access" ? { ownedPaths: ownedList } : { ownedPaths: [] }),
      collab: m.pure ? false : Boolean(draft.collab),
      canSpawn: Boolean(draft.canSpawn),
      channels: draft.channels,
    };
    state.busyAction = true;
    void callTool("app_update_worker", payload).then(async (res) => {
      state.workerPermOpen = false;
      state.workerDraft = null;
      showToast(res?.resetThread ? `已更新 @${name}（已重置会话）` : `已更新 @${name}`);
      await refreshState({ silent: true });
      if (state.selectedWorker === name && state.inspectorOpen) void loadWorkerDetail({ silent: true });
    }).catch((err) => {
      showToast(err instanceof Error ? err.message : String(err), true);
    }).finally(() => {
      state.busyAction = false;
      renderWorkerInspectorHeader();
    });
    return;
  }

  if (target.closest("[data-auto-detect-subagents]")) {
    if (state.subagentDetecting) return;
    closeSwMenu();
    state.subagentDetecting = true;
    renderDrawerSubagentsPane(true);
    void callTool("app_save_harness", { action: "auto_detect" })
      .then((res) => {
        if (state.data) {
          state.data.engines = res.engines || state.data.engines;
          state.data.harnesses = res.engines || state.data.harnesses;
          state.data.models = res.models || state.data.models;
        }
        if (res.fetchedModels && typeof res.fetchedModels === "object") {
          state.fetchedModels = { ...state.fetchedModels, ...res.fetchedModels };
        }
        const detected = Array.isArray(res.detected) ? res.detected.length : 0;
        const added = Array.isArray(res.added) ? res.added.length : 0;
        showToast(detected === 0 ? "未发现可用 CLI" : (added > 0 ? `已发现 ${detected} 个 CLI，新增 ${added} 个` : `已发现 ${detected} 个 CLI，无新增`));
        if (state.inspectorOpen) renderWorkerInspectorHeader();
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true))
      .finally(() => {
        state.subagentDetecting = false;
        renderDrawerSubagentsPane(true);
      });
    return;
  }
  const setDefBtn = target.closest("[data-set-default-harness]");
  if (setDefBtn) {
    const id = setDefBtn.dataset.setDefaultHarness;
    const swarmId = currentSwarmId();
    if (!swarmId) return;
    const em = state.data?.engines?.[id] || {};
    void callTool("app_update_swarm_config", {
      swarmId,
      defaultEngine: id,
      defaultModel: em.defaultModel || null,
      defaultEffort: em.defaultEffort || "medium",
    })
      .then(async () => {
        showToast(`已设 ${em.label || id} 为默认`);
        await refreshState({ silent: true });
        renderDrawerSubagentsPane(true);
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    return;
  }
  const togEnabledBtn = target.closest("[data-toggle-harness-enabled]");
  if (togEnabledBtn) {
    const id = togEnabledBtn.dataset.toggleHarnessEnabled;
    const em = state.data?.engines?.[id] || {};
    const nextEnabled = em.enabled === false;
    void callTool("app_save_harness", { action: "override", id, patch: { enabled: nextEnabled } })
      .then((res) => {
        if (state.data) { state.data.engines = res.engines; state.data.harnesses = res.engines; state.data.models = res.models; }
        showToast(`${nextEnabled ? "已启用" : "已禁用"} ${em.label || id}`);
        renderDrawerSubagentsPane(true);
        if (state.inspectorOpen) renderWorkerInspectorHeader();
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    return;
  }
  const togH = target.closest("[data-toggle-harness]");
  if (togH) {
    closeSwMenu();
    const id = togH.dataset.toggleHarness;
    if (state.expandedSubagents.has(id)) {
      state.expandedSubagents.delete(id);
    } else {
      state.expandedSubagents.add(id);
      ensureFetchedModels(id);
    }
    return renderDrawerSubagentsPane(true);
  }
  if (target.closest("[data-toggle-custom-harness]")) {
    closeSwMenu();
    state.customHarnessOpen = !state.customHarnessOpen;
    return renderDrawerSubagentsPane(true);
  }
  const saveHarnessBtn = target.closest("[data-save-harness]");
  if (saveHarnessBtn) {
    const id = saveHarnessBtn.dataset.saveHarness;
    const card = document.querySelector(`[data-harness-card="${id}"]`);
    if (!card) return;
    const em = state.data?.engines?.[id] || {};
    const pol = (state.swarm?.effectivePolicy) || state.data?.globalPolicy || {};
    const draft = state.harnessDrafts?.[id] || {};
    const defaultModel = card.querySelector("[data-hf=\"defaultModel\"]")?.value?.trim() || null;
    const effs = getEffortsForModel(id, defaultModel || "");
    const fallbackEff = pickDefaultEffort(id, defaultModel || "", effs) || null;
    const rawEffort = state.harnessEffortDrafts?.[id] || em.defaultEffort || fallbackEff;
    const defaultEffort = effs.length
      ? (effs.includes(rawEffort) ? rawEffort : fallbackEff)
      : (state.fetchingModels?.has(id) ? (em.defaultEffort || null) : null);
    const defaultSandbox = draft.defaultSandbox !== undefined ? draft.defaultSandbox : (em.defaultSandbox || pol.defaultSandbox || "read-only");
    const canRoNet = id !== "dsh" && em.capabilities?.readOnlyNetwork !== false;
    const baseNet = em.defaultNetwork !== null && em.defaultNetwork !== undefined ? Boolean(em.defaultNetwork) : (defaultSandbox === "danger-full-access" ? true : Boolean(pol.defaultNetwork));
    const defaultNetwork = (defaultSandbox !== "danger-full-access" && !canRoNet) ? false : (draft.defaultNetwork !== undefined ? Boolean(draft.defaultNetwork) : baseNet);
    const baseCollab = em.defaultCollab !== null && em.defaultCollab !== undefined ? Boolean(em.defaultCollab) : (pol.defaultCollab !== false);
    const defaultCollab = draft.defaultCollab !== undefined ? Boolean(draft.defaultCollab) : baseCollab;
    const binEl = card.querySelector("[data-hf=\"bin\"]");
    const patch = {
      ...(id !== "dsh" ? { canSpawn: draft.canSpawn !== undefined ? Boolean(draft.canSpawn) : Boolean(em.capabilities?.canSpawn) } : {}),
      ...(binEl ? { bin: binEl.value?.trim() || null } : {}),
      defaultModel,
      ...(defaultModel ? { addModel: defaultModel } : {}),
      defaultEffort,
      defaultSandbox,
      defaultNetwork,
      defaultCollab,
    };
    void callTool("app_save_harness", { action: "override", id, patch })
      .then((res) => {
        if (state.harnessDrafts) delete state.harnessDrafts[id];
        if (state.harnessEffortDrafts) delete state.harnessEffortDrafts[id];
        if (state.data) { state.data.engines = res.engines; state.data.harnesses = res.engines; state.data.models = res.models; }
        if (res.fetchedModels && typeof res.fetchedModels === "object") {
          state.fetchedModels = { ...state.fetchedModels, ...res.fetchedModels };
        }
        showToast(`已保存 ${em.label || id}`);
        renderDrawerSubagentsPane(true);
        if (state.inspectorOpen) renderWorkerInspectorHeader();
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    return;
  }
  const rmHarnessBtn = target.closest("[data-remove-harness]");
  if (rmHarnessBtn) {
    const id = rmHarnessBtn.dataset.removeHarness;
    const label = state.data?.engines?.[id]?.label || id;
    void callTool("app_save_harness", { action: "remove", id })
      .then((res) => {
        state.expandedSubagents.delete(id);
        if (state.data) { state.data.engines = res.engines; state.data.harnesses = res.engines; state.data.models = res.models; }
        showToast(`已移除 ${label}`);
        renderDrawerSubagentsPane(true);
        if (state.inspectorOpen) renderWorkerInspectorHeader();
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    return;
  }
  if (target.closest("[data-submit-custom-harness]")) {
    const cd = state.customDraft || {};
    const spec = {
      id: ($("ch-id")?.value ?? cd.id ?? "").trim(),
      label: ($("ch-label")?.value ?? cd.label ?? "").trim(),
      bin: ($("ch-bin")?.value ?? cd.bin ?? "").trim(),
      promptMode: cd.promptMode || "stdin",
      outputMode: cd.outputMode || "text",
      argsTemplate: String($("ch-args")?.value ?? cd.args ?? "").trim().split(/\s+/).filter(Boolean),
      modelFlag: ($("ch-model-flag")?.value ?? cd.modelFlag ?? "").trim() || null,
      models: parseCsvList($("ch-models")?.value ?? cd.models ?? ""),
    };
    void callTool("app_save_harness", { action: "add_custom", spec })
      .then((res) => {
        state.customHarnessOpen = false;
        state.customDraft = null;
        state.expandedSubagents.add(res.harness.id);
        if (state.data) { state.data.engines = res.engines; state.data.harnesses = res.engines; state.data.models = res.models; }
        showToast(`已添加 ${res.harness.label || res.harness.id}`);
        renderDrawerSubagentsPane(true);
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    return;
  }

  if (target.closest("[data-cleanup-history]")) return void cleanupInactiveSwarms();

  const capStep = target.closest("[data-cap-step]");
  if (capStep) {
    const delta = Number(capStep.dataset.capStep);
    const cur = Number.isFinite(Number(state.capDraft)) && String(state.capDraft ?? "").trim() !== ""
      ? Number(state.capDraft) : extractCapNumber(state.data);
    state.capDraft = Math.max(1, Math.min(64, cur + delta));
    state.capEditing = true;
    const inp = $("input-cap");
    if (inp) inp.value = String(state.capDraft);
    return;
  }
  if (target.closest("[data-cap-save]")) return void saveConcurrency(false);
  if (target.closest("[data-cap-reset]")) return void saveConcurrency(true);

  const tpl = target.closest("[data-rule-tpl]");
  if (tpl) {
    const snippet = buildRuleTemplate(tpl.dataset.ruleTpl);
    const ed = $("rules-editor");
    if (snippet && ed) {
      const cur = ed.value.trim();
      ed.value = cur ? `${cur}\n\n${snippet}` : snippet;
      state.rules.content = ed.value;
      state.rules.dirty = true;
      updateRulesUi();
      ed.focus();
    }
    return;
  }

  const artMode = target.closest("[data-art-mode]");
  if (artMode) { state.artifactModal.mode = artMode.dataset.artMode; return renderArtifactModal(); }
  if (target === $("artifact-modal")) closeArtifactModal();
});

// Close custom dropdown on scroll/resize
document.addEventListener("scroll", (e) => {
  if (!activeSwMenu) return;
  if (e.target && e.target.closest?.("#sw-menu")) return;
  const anchor = activeSwMenu.anchorEl;
  if (!anchor || !anchor.isConnected) return closeSwMenu();
  const r = anchor.getBoundingClientRect();
  if (Math.abs(r.top - activeSwMenu.openTop) > 2 || Math.abs(r.left - activeSwMenu.openLeft) > 2) {
    closeSwMenu();
  }
}, true);
window.addEventListener("resize", () => { if (activeSwMenu) closeSwMenu(); });

// Overview timeline scrubber: click or drag anywhere along the track
let tlScrubbing = false;
function scrubTimelineAt(clientX) {
  const scrubber = document.querySelector(".tl-scrubber");
  if (!scrubber) return;
  const tlItems = getTimelineItems();
  if (tlItems.length < 2) return;
  const rect = scrubber.getBoundingClientRect();
  if (!rect.width) return;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const nextIdx = Math.round(ratio * (tlItems.length - 1));
  const curIdx = state.timelineIdx == null ? tlItems.length - 1 : Math.max(0, Math.min(tlItems.length - 1, state.timelineIdx));
  if (nextIdx !== curIdx) {
    state.timelineIdx = nextIdx;
    renderOverview();
  }
}
document.addEventListener("pointerdown", (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  const scrubber = target.closest(".tl-scrubber");
  if (!scrubber) return;
  if (e.button !== 0 && e.pointerType === "mouse") return;
  tlScrubbing = true;
  e.preventDefault();
  scrubTimelineAt(e.clientX);
});
window.addEventListener("pointermove", (e) => {
  if (!tlScrubbing) return;
  scrubTimelineAt(e.clientX);
});
for (const evName of ["pointerup", "pointercancel"]) {
  window.addEventListener(evName, () => {
    tlScrubbing = false;
    if (pbScrubbing) {
      pbScrubbing = false;
      updatePlaybackControls();
    }
  });
}

document.addEventListener("input", (e) => {
  const target = e.target;
  if (target.id === "input-cap") { state.capEditing = true; state.capDraft = target.value; }
  else if (target.id === "ns-title" && state.newSwarmDraft) { state.newSwarmDraft.title = target.value; }
  else if (target.id === "ns-cwd" && state.newSwarmDraft) { state.newSwarmDraft.cwd = target.value; }
  else if (target.id === "ns-model" && state.newSwarmDraft) { state.newSwarmDraft.defaultModel = target.value; }
  else if (target.dataset?.cd) {
    state.customDraft = { ...(state.customDraft || { promptMode: "stdin", outputMode: "text" }), [target.dataset.cd]: target.value };
  } else if (target.dataset?.hf && target.dataset?.hfId) {
    state.harnessDrafts = state.harnessDrafts || {};
    state.harnessDrafts[target.dataset.hfId] = { ...(state.harnessDrafts[target.dataset.hfId] || {}), [target.dataset.hf]: target.value };
  } else if (target.dataset?.sp && state.spawnDraft) {
    state.spawnDraft[target.dataset.sp] = target.value;
  } else if (target.dataset?.wdraft && state.workerDraft) {
    state.workerDraft[target.dataset.wdraft] = target.value;
  }
});

// Web-only header buttons & modals
$("btn-web-new-swarm")?.addEventListener("click", openNewSwarmModal);
$("btn-web-theme")?.addEventListener("click", () => {
  const cur = document.documentElement.dataset.theme;
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  renderHeader();
});
$("btn-open-spawn")?.addEventListener("click", openSpawnModal);
$("btn-spawn-close")?.addEventListener("click", closeSpawnModal);
$("btn-spawn-cancel")?.addEventListener("click", closeSpawnModal);
$("btn-spawn-submit")?.addEventListener("click", () => void submitSpawnModal());
$("spawn-modal")?.addEventListener("click", (e) => { if (e.target === $("spawn-modal")) closeSpawnModal(); });
$("btn-ns-close")?.addEventListener("click", closeNewSwarmModal);
$("btn-ns-cancel")?.addEventListener("click", closeNewSwarmModal);
$("btn-ns-submit")?.addEventListener("click", () => void submitNewSwarm());
$("new-swarm-modal")?.addEventListener("click", (e) => { if (e.target === $("new-swarm-modal")) closeNewSwarmModal(); });

// Header buttons
$("btn-live")?.addEventListener("click", () => {
  state.autoRefresh = !state.autoRefresh;
  renderHeader();
  if (state.autoRefresh) void refreshState({ silent: true });
  else clearTimeout(timers.poll);
});
$("btn-drawer")?.addEventListener("click", () => (state.drawerOpen ? closeDrawer() : openDrawer()));
$("btn-drawer-close")?.addEventListener("click", closeDrawer);
$("drawer-scrim")?.addEventListener("click", closeDrawer);

// Board controls
$("board-search")?.addEventListener("input", (e) => { state.boardQuery = e.target.value; renderBoardFeed(); });
$("btn-board-filter")?.addEventListener("click", () => {
  state.boardFilterOpen = !state.boardFilterOpen;
  renderBoardControls();
});
$("board-ch-chip")?.addEventListener("click", () => {
  const chs = getChannels().filter((c) => !c.archived);
  if (chs.length <= 1) { state.boardFilterOpen = !state.boardFilterOpen; renderBoardControls(); return; }
  const idx = chs.findIndex((c) => c.name === state.composerChannel);
  state.composerChannel = chs[(idx + 1) % chs.length].name;
  syncBoardComposerInput();
});
$("btn-cancel-ch")?.addEventListener("click", () => { state.createChOpen = false; renderBoardControls(); });
$("btn-submit-ch")?.addEventListener("click", () => void createChannel());
for (const id of ["input-ch-name", "input-ch-topic"]) {
  $(id)?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); void createChannel(); }
    else if (e.key === "Escape") { state.createChOpen = false; renderBoardControls(); }
  });
}
$("board-feed")?.addEventListener("scroll", () => {
  const feed = $("board-feed");
  if (!feed) return;
  state.boardAtBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 96;
  updateJumpLatestBtn();
});
$("btn-jump-latest")?.addEventListener("click", () => {
  const feed = $("board-feed");
  if (feed) {
    feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
    state.boardAtBottom = true;
    updateJumpLatestBtn();
  }
});

// Composers
$("board-composer-input")?.addEventListener("input", (e) => {
  state.channelDrafts.set(state.composerChannel || "main", e.target.value);
  autoResizeTextarea(e.target);
});
$("board-composer-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendBoardMessage(); }
});
$("board-silent-btn")?.addEventListener("click", () => {
  const ch = state.composerChannel || "main";
  state.channelSilent.set(ch, !state.channelSilent.get(ch));
  syncBoardComposerInput();
});
$("board-send-btn")?.addEventListener("click", () => void sendBoardMessage());

// Thread drawer
$("btn-thread-close")?.addEventListener("click", closeThread);
$("btn-thread-back")?.addEventListener("click", closeThread);
$("thread-composer-input")?.addEventListener("input", (e) => {
  if (state.openThreadRoot != null) state.threadDrafts.set(state.openThreadRoot, e.target.value);
  autoResizeTextarea(e.target);
});
$("thread-composer-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendThreadReply(); }
});
$("thread-silent-btn")?.addEventListener("click", () => {
  if (state.openThreadRoot == null) return;
  state.threadSilent.set(state.openThreadRoot, !state.threadSilent.get(state.openThreadRoot));
  syncThreadComposerInput();
});
$("thread-send-btn")?.addEventListener("click", () => void sendThreadReply());

// Members & inspector
$("members-search")?.addEventListener("input", (e) => { state.membersQuery = e.target.value; renderMembers(); });
$("btn-inspector-close")?.addEventListener("click", closeInspector);
$("btn-inspector-back")?.addEventListener("click", closeInspector);
$("worker-composer-input")?.addEventListener("input", (e) => {
  if (state.selectedWorker) state.workerDrafts.set(state.selectedWorker, e.target.value);
  autoResizeTextarea(e.target);
});
$("worker-composer-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendWorkerFollowup(); }
});
$("worker-send-btn")?.addEventListener("click", () => void sendWorkerFollowup());

// Graph playback controls
$("pb-start")?.addEventListener("click", () => {
  stopPlayback({ updateUi: false });
  if (getBoard().length > 0) { state.pbCursor = 0; renderGraph(); }
});
$("pb-prev")?.addEventListener("click", () => {
  stopPlayback({ updateUi: false });
  const len = getBoard().length;
  if (len === 0) return;
  const cur = state.pbCursor == null ? len - 1 : state.pbCursor;
  state.pbCursor = Math.max(0, cur - 1);
  renderGraph();
});
$("pb-play")?.addEventListener("click", togglePlayback);
$("pb-next")?.addEventListener("click", () => {
  stopPlayback({ updateUi: false });
  const len = getBoard().length;
  if (len === 0) return;
  const cur = state.pbCursor == null ? len - 1 : state.pbCursor;
  state.pbCursor = cur + 1 >= len ? null : cur + 1;
  renderGraph();
});
function scrubPbRangeAt(clientX, rangeEl = $("pb-range")) {
  if (!rangeEl) return;
  const len = getBoard().length;
  if (len === 0) {
    state.pbCursor = null;
    rangeEl.style.setProperty("--pb-pct", "100%");
    return;
  }
  const rect = rangeEl.getBoundingClientRect();
  if (!rect.width) return;
  const pad = 6;
  const usable = Math.max(1, rect.width - pad * 2);
  const ratio = Math.max(0, Math.min(1, (clientX - (rect.left + pad)) / usable));
  const clamped = len <= 1 ? 0 : Math.round(ratio * (len - 1));
  state.pbCursor = clamped >= len - 1 ? null : clamped;
  const pct = len <= 1 ? 100 : (clamped / (len - 1)) * 100;
  rangeEl.value = String(clamped);
  rangeEl.style.setProperty("--pb-pct", `${pct.toFixed(2)}%`);
  renderGraph();
}
$("pb-range")?.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 && e.pointerType === "mouse") return;
  if (getBoard().length === 0) return;
  e.preventDefault();
  pbScrubbing = true;
  stopPlayback({ updateUi: false });
  try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch {}
  scrubPbRangeAt(e.clientX, e.currentTarget);
});
$("pb-range")?.addEventListener("pointermove", (e) => {
  if (!pbScrubbing) return;
  scrubPbRangeAt(e.clientX, e.currentTarget);
});
function onPbRangeUpdate(e) {
  const val = Number(e.target.value);
  stopPlayback({ updateUi: false });
  const len = getBoard().length;
  if (len === 0) {
    state.pbCursor = null;
    e.target.style.setProperty("--pb-pct", "100%");
    return;
  }
  const clamped = Math.max(0, Math.min(len - 1, Math.round(val)));
  state.pbCursor = clamped >= len - 1 ? null : clamped;
  const pct = len <= 1 ? 100 : (clamped / (len - 1)) * 100;
  e.target.style.setProperty("--pb-pct", `${pct.toFixed(2)}%`);
  renderGraph();
}
$("pb-range")?.addEventListener("input", onPbRangeUpdate);
$("pb-range")?.addEventListener("change", onPbRangeUpdate);
$("pb-live")?.addEventListener("click", () => {
  stopPlayback({ updateUi: false });
  state.pbCursor = null;
  renderGraph();
});
$("toggle-hide-inactive")?.addEventListener("click", () => {
  const cur = $("toggle-hide-inactive")?.getAttribute("aria-checked") === "true";
  state.mentionsHideInactive = !cur;
  renderGraph();
});
$("toggle-expand-all")?.addEventListener("click", () => {
  state.mentionsExpandAll = !state.mentionsExpandAll;
  renderGraph();
});
$("btn-export-svg")?.addEventListener("click", () => void exportGraphSvg());

// Mentions hover isolation
$("graph-svg")?.addEventListener("mouseover", (e) => {
  if (state.graphMode !== "mentions") return;
  const node = e.target.closest?.(".mentions-node");
  if (!node) return;
  const name = node.getAttribute("data-node");
  if (name) applyMentionsHover(name);
});
$("graph-svg")?.addEventListener("mouseout", (e) => {
  if (state.graphMode !== "mentions") return;
  const node = e.target.closest?.(".mentions-node");
  if (!node) return;
  if (e.relatedTarget && node.contains(e.relatedTarget)) return;
  clearMentionsHover();
});

// ResizeObserver: reflow vertical multi-column grid cleanly when side pane resizes
let lastGraphWrapWidth = 0;
let graphResizeTimer = null;
if (typeof ResizeObserver !== "undefined" && $("graph-canvas-wrap")) {
  new ResizeObserver((entries) => {
    const w = Math.round(entries[0]?.contentRect?.width || 0);
    if (!w || Math.abs(w - lastGraphWrapWidth) < 20) return;
    lastGraphWrapWidth = w;
    if (state.view !== "graph" || state.graphMode !== "mentions" || !state.swarm) return;
    clearTimeout(graphResizeTimer);
    graphResizeTimer = setTimeout(() => renderGraph(), 120);
  }).observe($("graph-canvas-wrap"));
}

// Rules editor
$("rules-editor")?.addEventListener("input", (e) => {
  state.rules.content = e.target.value;
  state.rules.dirty = e.target.value !== state.rules.savedContent;
  updateRulesUi();
});
$("rules-editor")?.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void saveRules(); }
});
$("btn-rules-save")?.addEventListener("click", () => void saveRules());
$("btn-rules-reload")?.addEventListener("click", () => { state.rules.dirty = false; void loadRules({ silent: false }); });
$("btn-rules-reset")?.addEventListener("click", () => void resetRules());

// Artifact modal
$("btn-art-close")?.addEventListener("click", closeArtifactModal);
$("btn-art-copy")?.addEventListener("click", () => void copyText(state.artifactModal.data?.content || ""));

document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing && e.target instanceof Element && e.target.matches('[data-harness-card] [data-hf="defaultModel"]')) {
    e.preventDefault();
    const id = e.target.getAttribute("data-hf-id");
    document.querySelector(`[data-save-harness="${id}"]`)?.click();
    return;
  }
  if (e.key === "Escape") {
    if (activeSwMenu) return closeSwMenu();
    if (state.artifactModal.open) return closeArtifactModal();
    if (state.spawnModalOpen) return closeSpawnModal();
    if (state.newSwarmModalOpen) return closeNewSwarmModal();
    if (state.drawerOpen) return closeDrawer();
    if (state.openThreadRoot != null) return closeThread();
    if (state.inspectorOpen) return closeInspector();
  }
});

document.addEventListener("visibilitychange", () => {
  clearTimeout(timers.poll);
  if (!document.hidden && state.autoRefresh && state.connected && state.canCallServer) void refreshState({ silent: true });
});

/* ============================
   Boot MCP App
   ============================ */
async function closeInst(inst) {
  if (!inst) return;
  try { await inst.close?.(); } catch {}
}

async function boot() {
  if (state.connecting) return;
  state.connecting = true;

  // Detect standalone Web Dashboard mode (served by bin/swarm2.mjs ui or non-Antigravity MCP host)
  if (window.__SWARM2_WEB__ && typeof window.__SWARM2_WEB__ === "object") {
    state.transport = "http";
    state.webBoot = window.__SWARM2_WEB__;
    state.connected = true;
    state.canCallServer = true;
    try {
      const u = new URL(location.href);
      const qSwarm = u.searchParams.get("swarmId");
      if (qSwarm && qSwarm.trim()) state.explicitSwarmId = qSwarm.trim();
    } catch {}
    if (!document.documentElement.dataset.theme && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
      document.documentElement.dataset.theme = "dark";
    }
    render();
    try {
      await refreshState({ silent: false });
    } finally {
      state.connecting = false;
      schedulePoll();
    }
    return;
  }

  render();
  const gen = ++seqs.connect;
  await closeInst(app);
  app = null;

  const inst = new App({ name: "Swarm²", version: "1.0.0" }, {});
  inst.ontoolinput = ({ arguments: args }) => {
    if (gen !== seqs.connect) return;
    const nextCtx = typeof args?.contextId === "string" && args.contextId.trim() ? args.contextId.trim() : null;
    const nextSwarm = typeof args?.swarmId === "string" && args.swarmId.trim() ? args.swarmId.trim() : null;
    state.contextId = nextCtx;
    state.explicitSwarmId = nextSwarm;
    if (!nextCtx && !nextSwarm) {
      state.swarm = null;
      state.selectedWorker = null;
      state.inspectorOpen = false;
      state.openThreadRoot = null;
      state.threadData = null;
    }
    seqs.state++;
  };
  inst.ontoolresult = (result) => {
    if (gen !== seqs.connect) return;
    if (result?.isError) {
      state.error = result?.content?.[0]?.text || "Tool call failed";
      render();
      return schedulePoll();
    }
    const sc = result?.structuredContent;
    if (sc) {
      seqs.state++;
      ingestState(sc);
      render();
      schedulePoll();
    } else if (state.canCallServer) {
      void refreshState({ silent: true });
    }
  };
  inst.onhostcontextchanged = (ctx) => {
    if (gen === seqs.connect) applyHostContext(ctx);
  };

  let timeoutId = null;
  try {
    await Promise.race([
      inst.connect(),
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("MCP App 初始化超时")), 8000); }),
    ]);
    if (gen !== seqs.connect) return closeInst(inst);
    app = inst;
    state.connected = true;
    state.canCallServer = Boolean(app.getHostCapabilities?.()?.serverTools ?? true);
    applyHostContext(app.getHostContext?.());
    if (!state.data && state.canCallServer) await refreshState({ silent: true });
    else render();
    schedulePoll();
  } catch (err) {
    await closeInst(inst);
    if (gen === seqs.connect) {
      state.connected = false;
      state.error = err instanceof Error ? err.message : String(err);
      app = null;
      render();
    }
  } finally {
    clearTimeout(timeoutId);
    if (gen === seqs.connect) state.connecting = false;
  }
}

void boot();
