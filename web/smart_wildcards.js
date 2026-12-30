import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { renderTable, setFilesEnabled, syncEnabled } from "./table.js";
import { closeEntryPicker, getEntries } from "./entry_picker.js";
import { flattenFileNodes, recomputeMissing, reconcileState } from "./state_sync.js";

const NODE_CLASS = "SmartWildcards";

// The run count lives in node.properties, not wildcards_state: it saves with
// the workflow but isn't an execution input, so changing it can't affect the
// prompt or ComfyUI's caching.
const RUNS_PROPERTY = "smartWildcardsRuns";
const MAX_RUNS = 999;

function clampRuns(value) {
  const runs = Math.floor(Number(value));
  return Number.isFinite(runs) ? Math.min(MAX_RUNS, Math.max(1, runs)) : 1;
}

const cssUrl = new URL("./style.css", import.meta.url).href;
if (!document.querySelector(`link[href="${cssUrl}"]`)) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = cssUrl;
  document.head.appendChild(link);
}

function createDefaultState() {
  return {
    randomEnabled: false,
    files: {},
    order: {},
    collapsed: {},
    missing: [],
  };
}

function countFiles(nodes) {
  let total = 0;
  for (const entry of nodes || []) {
    if (entry.type === "file") total += 1;
    else total += countFiles(entry.children);
  }
  return total;
}

function findStateWidget(node) {
  return (node.widgets || []).find((w) => w.name === "wildcards_state");
}

// Keeps the widget serialized (so its value round-trips with the workflow)
// while hiding it from view -- our DOM widget is the real UI.
function hideStateWidget(widget) {
  widget.computeSize = () => [0, -4];
  widget.type = "hidden";
  if (widget.inputEl) widget.inputEl.style.display = "none";
  if (widget.element) widget.element.style.display = "none";
}

function loadStateFromWidgetValue(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

app.registerExtension({
  name: "SmartWildcards",

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_CLASS) return;

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
      initSmartWildcardsNode(this);
      return result;
    };

    // configure() is how litegraph restores a saved workflow's widget
    // values onto an already-constructed node -- it runs AFTER
    // onNodeCreated, so this is the first point where the hidden state
    // widget's value actually reflects what was saved (not the INPUT_TYPES
    // default). The tree hasn't loaded yet at this point (loadFiles() is
    // async), so we just capture the raw blob here; the first successful
    // tree load in loadFiles() does the actual reconciliation against it.
    const onConfigure = nodeType.prototype.configure;
    nodeType.prototype.configure = function () {
      const result = onConfigure ? onConfigure.apply(this, arguments) : undefined;
      const ctx = this._smartWildcards;
      if (ctx) {
        const widget = findStateWidget(this);
        ctx.pendingRestoreRaw = widget ? loadStateFromWidgetValue(widget.value) : null;
        ctx.tryReconcile();
        ctx.showRuns();
      }
      return result;
    };

    const onRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      if (this._smartWildcards) closeEntryPicker();
      return onRemoved ? onRemoved.apply(this, arguments) : undefined;
    };
  },
});

function initSmartWildcardsNode(node) {
  const state = createDefaultState();
  const ctx = { node, state, tree: null, reconciled: false, pendingRestoreRaw: null };
  node._smartWildcards = ctx;

  const stateWidget = findStateWidget(node);
  if (stateWidget) hideStateWidget(stateWidget);

  function persist() {
    if (!stateWidget) return;
    stateWidget.value = JSON.stringify({
      version: 1,
      randomEnabled: state.randomEnabled,
      files: state.files,
      order: state.order,
      collapsed: Object.keys(state.collapsed).filter((k) => state.collapsed[k]),
      missing: state.missing || [],
    });
  }

  const root = document.createElement("div");
  root.className = "sw-root";

  const header = document.createElement("div");
  header.className = "sw-header";

  const addBtn = document.createElement("button");
  addBtn.className = "sw-btn";
  addBtn.textContent = "+ Add File";
  header.appendChild(addBtn);

  const addInput = document.createElement("input");
  addInput.className = "sw-add-input";
  addInput.type = "text";
  addInput.placeholder = "filename.txt — Enter to create";
  addInput.style.display = "none";
  header.appendChild(addInput);

  const randomBtn = document.createElement("button");
  randomBtn.className = "sw-btn";
  randomBtn.textContent = "Random";
  randomBtn.title = "When on, Automatic files are randomly selected at execution time";
  randomBtn.classList.toggle("sw-active", state.randomEnabled);
  header.appendChild(randomBtn);

  const clearBtn = document.createElement("button");
  clearBtn.className = "sw-btn";
  clearBtn.textContent = "Clear all";
  clearBtn.title = "Disable every file (selected entries and order are kept)";
  header.appendChild(clearBtn);

  const refreshBtn = document.createElement("button");
  refreshBtn.className = "sw-btn";
  refreshBtn.textContent = "⟳";
  refreshBtn.title = "Refresh file list";
  header.appendChild(refreshBtn);

  const runBtn = document.createElement("button");
  runBtn.className = "sw-btn";
  runBtn.textContent = "▶ Run ×";
  runBtn.title = "Queue the whole workflow this many times, building a new prompt for each run";
  header.appendChild(runBtn);

  const runsInput = document.createElement("input");
  runsInput.className = "sw-runs-input";
  runsInput.type = "number";
  runsInput.min = "1";
  runsInput.max = String(MAX_RUNS);
  runsInput.step = "1";
  runsInput.title = "Number of times to run the whole workflow";
  header.appendChild(runsInput);

  ctx.showRuns = () => {
    runsInput.value = String(clampRuns(node.properties?.[RUNS_PROPERTY]));
  };
  ctx.showRuns();

  function commitRuns() {
    const runs = clampRuns(runsInput.value);
    node.properties = node.properties || {};
    node.properties[RUNS_PROPERTY] = runs;
    runsInput.value = String(runs);
    return runs;
  }

  const spacer = document.createElement("span");
  spacer.className = "sw-header-spacer";
  header.appendChild(spacer);

  const status = document.createElement("span");
  status.className = "sw-status";
  header.appendChild(status);

  root.appendChild(header);

  const notice = document.createElement("div");
  notice.className = "sw-notice";
  notice.style.display = "none";
  root.appendChild(notice);

  const body = document.createElement("div");
  body.className = "sw-body";
  root.appendChild(body);

  let noticeTimer = null;
  function showNotice(text) {
    notice.textContent = text;
    notice.style.display = "block";
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice.style.display = "none";
    }, 6000);
  }

  function setStatus(text, isError) {
    status.textContent = text;
    status.classList.toggle("sw-error", !!isError);
  }

  // One-time merge of a saved workflow's state against the tree, once both
  // are available (see the configure() override above and DESIGN.md 10).
  // Safe to call multiple times/orders -- only acts once.
  ctx.tryReconcile = function () {
    if (ctx.reconciled || !ctx.tree) return;
    ctx.reconciled = true;
    if (ctx.pendingRestoreRaw) {
      const merged = reconcileState(ctx.pendingRestoreRaw, ctx.tree.tree);
      state.randomEnabled = merged.randomEnabled;
      state.files = merged.files;
      state.order = merged.order;
      state.collapsed = merged.collapsed;
      randomBtn.classList.toggle("sw-active", state.randomEnabled);
    }
  };

  function renderBody() {
    if (!ctx.tree) return;
    renderTable(body, ctx.tree, state, {
      onStateChanged: ({ rerender }) => {
        persist();
        if (rerender) renderBody();
      },
      onNotice: showNotice,
    });
    persist();
  }

  // Re-checks every manually-selected file's entry against a fresh read,
  // on every load/refresh (not just workflow load) -- PROJECT.md section 7
  // ("refresh its entries if the file contents have changed"). Runs after
  // the table's first paint so it never blocks showing the file list.
  async function checkStaleManualEntries() {
    if (!ctx.tree) return;
    const fileNodes = flattenFileNodes(ctx.tree.tree);
    const candidates = Object.entries(state.files).filter(([relpath, fstate]) => {
      if (fstate.mode !== "entry" || fstate.entry === null) return false;
      const info = fileNodes.get(relpath);
      return info && (info.status === "ok" || info.status === "empty");
    });

    let changed = false;
    for (const [relpath, fstate] of candidates) {
      const info = fileNodes.get(relpath);
      try {
        const freshEntries = await getEntries(relpath, info.mtime);
        if (!freshEntries.includes(fstate.entry)) {
          fstate.mode = "auto";
          fstate.entry = null;
          changed = true;
          showNotice(`${relpath}: selected entry no longer found, reset to Automatic`);
        }
      } catch {
        // A hiccup fetching entries during this background check is not
        // fatal -- the entry picker will surface it next time it's opened.
      }
    }

    if (changed) {
      persist();
      renderBody();
    }
  }

  async function loadFiles({ refresh = false } = {}) {
    setStatus(refresh ? "Refreshing…" : "Loading…", false);
    try {
      const resp = await api.fetchApi(
        refresh ? "/smart_wildcards/refresh" : "/smart_wildcards/files",
        { method: refresh ? "POST" : "GET" }
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data?.error?.message || `request failed (${resp.status})`);
      }
      ctx.tree = data;
      ctx.tryReconcile();
      state.missing = recomputeMissing(state.files, ctx.tree.tree);

      const count = countFiles(ctx.tree.tree);
      setStatus(`${count} file${count === 1 ? "" : "s"}`, false);
      renderBody();
      checkStaleManualEntries();
    } catch (err) {
      setStatus(String(err.message || err), true);
    }
  }

  addBtn.onclick = () => {
    const show = addInput.style.display === "none";
    addInput.style.display = show ? "inline-block" : "none";
    if (show) {
      addInput.value = "";
      addInput.focus();
    }
  };

  addInput.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") {
      addInput.style.display = "none";
      return;
    }
    if (e.key !== "Enter") return;

    const name = addInput.value.trim();
    if (!name) return;

    try {
      const resp = await api.fetchApi("/smart_wildcards/files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const result = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(result?.error?.message || "failed to create file");
      }
      addInput.style.display = "none";
      await loadFiles();
    } catch (err) {
      showNotice(String(err.message || err));
    }
  });

  randomBtn.onclick = () => {
    state.randomEnabled = !state.randomEnabled;
    randomBtn.classList.toggle("sw-active", state.randomEnabled);
    persist();
  };

  clearBtn.onclick = () => {
    // Before the first load there is no restored state to clear, and
    // persisting now would overwrite the saved one.
    if (!ctx.reconciled) return;
    setFilesEnabled(state, Object.keys(state.files), false);
    syncEnabled(body, state);
    persist();
  };

  runsInput.onchange = commitRuns;

  runBtn.onclick = async () => {
    const runs = commitRuns();
    persist();

    // ComfyUI applies "control after generate" between queued runs; that is
    // what gives each run a new seed, and so a new prompt.
    const seedControl = (node.widgets || []).find((w) => w.name === "control_after_generate");
    const seedFixed = runs > 1 && seedControl?.value === "fixed";

    runBtn.disabled = true;
    try {
      const queued = await app.queuePrompt(0, runs);
      if (queued === false) {
        showNotice("ComfyUI could not queue the workflow; see its error message");
      } else if (seedFixed) {
        showNotice('Every run will use the same prompt: set "control after generate" to randomize for a new one each time');
      } else {
        showNotice(`Queued ${runs} run${runs === 1 ? "" : "s"} of the workflow`);
      }
    } catch (err) {
      showNotice(String(err.message || err));
    } finally {
      runBtn.disabled = false;
    }
  };

  refreshBtn.onclick = () => loadFiles({ refresh: true });

  const tableWidget = node.addDOMWidget("smart_wildcards_table", "SmartWildcardsTable", root, {
    serialize: false,
    getMinHeight: () => 220,
  });

  // The DOM-widget layout system only honors height bounds (above), not
  // width -- a freshly created node is only as wide as its narrowest
  // widget (e.g. "control_after_generate"), which leaves the table cramped
  // until the user manually drags the node wider. Give it a sane default
  // size; the table's CSS (width/height: 100%) already fills whatever size
  // the node ends up at, including on later manual resizes.
  const MIN_NODE_WIDTH = 420;
  const MIN_NODE_HEIGHT = 320;
  node.setSize([Math.max(node.size[0], MIN_NODE_WIDTH), Math.max(node.size[1], MIN_NODE_HEIGHT)]);

  // The host positions this widget's DOM wrapper using
  // `(tableWidget.width ?? node.width) - margin*2` every frame, so any
  // concrete number stored in tableWidget.width goes stale as soon as the
  // node changes size. Syncing it from node.onResize is not enough: loading
  // a workflow assigns node.size directly, without calling onResize. Make
  // width a live view of the node's width instead, ignoring host writes.
  Object.defineProperty(tableWidget, "width", {
    configurable: true,
    enumerable: true,
    get: () => node.size[0],
    set: () => {},
  });

  loadFiles();
}
