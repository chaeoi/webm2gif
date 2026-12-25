import "./styles/app.css";
import JSZip from "jszip";
import {
  Archive,
  Check,
  CircleAlert,
  Download,
  FileVideo,
  FolderOpen,
  Images,
  LoaderCircle,
  LockKeyhole,
  Package,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  Upload,
  X,
  createIcons,
} from "lucide";

type ItemStatus = "loading" | "ready" | "converting" | "done" | "error";

type InputSource = {
  id: string;
  name: string;
  kind: "webm" | "zip";
  size: number;
  itemIds: string[];
  loading: boolean;
  loadProgress: number;
  error?: string;
};

type MediaItem = {
  id: string;
  sourceId: string;
  file: File;
  name: string;
  sourceUrl: string;
  width: number;
  height: number;
  duration: number;
  status: ItemStatus;
  progress: number;
  error?: string;
  result?: Blob;
  resultUrl?: string;
};

type Settings = {
  maxEdge: number;
  fps: number;
  colors: number;
  transparent: boolean;
  background: string;
};

type PendingWorkerRequest = {
  resolve: (value?: ArrayBuffer) => void;
  reject: (reason: Error) => void;
};

const app = document.querySelector<HTMLDivElement>("#app")!;
const MAX_ITEMS = 200;
const iconSet = {
  Archive,
  Check,
  CircleAlert,
  Download,
  FileVideo,
  FolderOpen,
  Images,
  LoaderCircle,
  LockKeyhole,
  Package,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  Upload,
  X,
};

const state: {
  sources: InputSource[];
  items: MediaItem[];
  settings: Settings;
  running: boolean;
  cancelling: boolean;
  preparingZip: boolean;
  dragActive: boolean;
  batchToken: number;
  notice: string;
} = {
  sources: [],
  items: [],
  settings: {
    maxEdge: 320,
    fps: 12,
    colors: 128,
    transparent: true,
    background: "#ffffff",
  },
  running: false,
  cancelling: false,
  preparingZip: false,
  dragActive: false,
  batchToken: 0,
  notice: "",
};

class GifWorkerClient {
  private worker = new Worker(new URL("./workers/gif.worker.ts", import.meta.url), { type: "module" });
  private nextRequestId = 1;
  private pending = new Map<number, PendingWorkerRequest>();

  constructor() {
    this.worker.onmessage = (event: MessageEvent) => {
      const { type, requestId, message, bytes } = event.data;
      const request = this.pending.get(requestId);
      if (!request) return;
      this.pending.delete(requestId);
      if (type === "error") request.reject(new Error(message));
      else request.resolve(bytes);
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || "GIF 编码线程异常");
      this.pending.forEach((request) => request.reject(error));
      this.pending.clear();
    };
  }

  start(width: number, height: number, settings: Settings) {
    this.worker.postMessage({
      type: "start",
      width,
      height,
      colors: settings.colors,
      transparent: settings.transparent,
    });
  }

  addFrame(pixels: Uint8ClampedArray, delay: number) {
    const requestId = this.nextRequestId++;
    const rgba = pixels.byteOffset === 0
      && pixels.byteLength === pixels.buffer.byteLength
      && pixels.buffer instanceof ArrayBuffer
      ? pixels.buffer
      : pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength) as ArrayBuffer;
    const promise = new Promise<void>((resolve, reject) => {
      this.pending.set(requestId, { resolve: () => resolve(), reject });
    });
    this.worker.postMessage({ type: "frame", requestId, rgba, delay }, [rgba]);
    return promise;
  }

  finish() {
    const requestId = this.nextRequestId++;
    const promise = new Promise<ArrayBuffer>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: (value) => resolve(value as ArrayBuffer),
        reject,
      });
    });
    this.worker.postMessage({ type: "finish", requestId });
    return promise;
  }

  destroy() {
    this.worker.terminate();
    this.pending.forEach((request) => request.reject(new Error("转换已取消")));
    this.pending.clear();
  }
}

function mountIcons() {
  createIcons({ icons: iconSet, attrs: { "stroke-width": 2 } });
}

function escapeHtml(value: string) {
  return value.replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  })[character]!);
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function formatDuration(seconds: number) {
  return `${seconds.toFixed(seconds < 10 ? 1 : 0)} 秒`;
}

function outputName(name: string) {
  return name.replace(/\.webm$/i, "") + ".gif";
}

function timestamp(date = new Date()) {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return [
    pad(date.getFullYear(), 4),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function naturalSort(a: string, b: string) {
  return a.localeCompare(b, "zh-CN", { numeric: true, sensitivity: "base" });
}

function totalDuration() {
  return state.items.reduce((sum, item) => sum + (item.duration || 0), 0);
}

function doneItems() {
  return state.items.filter((item) => item.status === "done" && item.result);
}

function itemsForSource(source: InputSource) {
  const ids = new Set(source.itemIds);
  return state.items.filter((item) => ids.has(item.id));
}

function isConvertible(item: MediaItem) {
  return item.width > 0
    && item.height > 0
    && Number.isFinite(item.duration)
    && item.duration > 0;
}

function conversionProgress(items = state.items) {
  const convertible = items.filter(isConvertible);
  return convertible.length
    ? Math.round(convertible.reduce((sum, item) => sum + item.progress, 0) / convertible.length)
    : 0;
}

function conversionConcurrency() {
  return Math.min(3, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
}

function render() {
  const done = doneItems();
  const ready = state.items.filter((item) => item.status === "ready").length;
  const totalSourceBytes = state.sources.reduce((sum, source) => sum + source.size, 0);
  const overallProgress = conversionProgress();
  const loadingSources = state.sources.some((source) => source.loading);
  const hasConvertibleItems = state.items.some(isConvertible);

  app.innerHTML = `
    <header class="topbar">
      <a class="brand" href="/" aria-label="WebM2GIF 首页">
        <span class="brand-mark"><i data-lucide="Images"></i></span>
        <span class="brand-name">WebM2GIF</span>
        <span class="brand-subtitle">本地批量转换</span>
      </a>
      <div class="privacy-badge"><i data-lucide="lock-keyhole"></i><span>仅在本机处理</span></div>
    </header>

    <main class="workspace">
      <aside class="settings-panel" aria-label="导出设置">
        <div class="panel-heading">
          <div>
            <h1>导出设置</h1>
          </div>
          <button class="icon-button" id="reset-settings" title="恢复默认设置" ${state.running ? "disabled" : ""}>
            <i data-lucide="rotate-ccw"></i>
          </button>
        </div>

        <div class="control-group">
          <div class="control-label"><label for="max-edge">最长边</label><output>${state.settings.maxEdge}px</output></div>
          <input id="max-edge" type="range" min="128" max="512" step="64" value="${state.settings.maxEdge}" ${state.running ? "disabled" : ""} />
          <div class="range-labels"><span>128</span><span>512</span></div>
        </div>

        <div class="control-group">
          <label class="field-label" for="fps">帧率</label>
          <div class="segmented" id="fps" role="group" aria-label="帧率">
            ${[10, 12, 15, 20].map((fps) => `<button data-fps="${fps}" class="${state.settings.fps === fps ? "active" : ""}" ${state.running ? "disabled" : ""}>${fps}</button>`).join("")}
          </div>
        </div>

        <div class="control-group">
          <label class="field-label" for="colors">色彩</label>
          <select id="colors" ${state.running ? "disabled" : ""}>
            <option value="64" ${state.settings.colors === 64 ? "selected" : ""}>64 色 · 更小</option>
            <option value="128" ${state.settings.colors === 128 ? "selected" : ""}>128 色 · 均衡</option>
            <option value="256" ${state.settings.colors === 256 ? "selected" : ""}>256 色 · 更细腻</option>
          </select>
        </div>

        <div class="control-group transparency-control">
          <div>
            <label class="field-label" for="transparent">透明背景</label>
            <span class="field-caption">GIF 使用 1 位透明度</span>
          </div>
          <label class="switch">
            <input id="transparent" type="checkbox" ${state.settings.transparent ? "checked" : ""} ${state.running ? "disabled" : ""} />
            <span></span>
          </label>
        </div>

        ${state.settings.transparent ? "" : `
          <div class="control-group background-control">
            <span class="field-label">填充颜色</span>
            <div class="swatches" role="group" aria-label="填充颜色">
              ${[
                ["#ffffff", "白色"],
                ["#111111", "黑色"],
                ["#f7e7df", "浅粉"],
                ["#dff1e7", "浅绿"],
              ].map(([color, label]) => `<button class="swatch ${state.settings.background === color ? "active" : ""}" data-color="${color}" style="--swatch:${color}" title="${label}" ${state.running ? "disabled" : ""}><span></span></button>`).join("")}
            </div>
          </div>
        `}

        <div class="settings-summary">
          <div><span>预计采样</span><strong>${Math.ceil(totalDuration() * state.settings.fps)} 帧</strong></div>
          <div><span>并行任务</span><strong>${conversionConcurrency()} 个</strong></div>
        </div>
      </aside>

      <section class="content-panel">
        <div class="content-header">
          <div>
            <h2>转换队列</h2>
          </div>
          <div class="queue-stats" aria-label="队列统计">
            <span><strong>${state.sources.length}</strong> 个任务</span>
            <span>${state.items.length} 个素材</span>
            <span>${formatBytes(totalSourceBytes)}</span>
            ${state.running ? `<span class="progress-stat">${overallProgress}%</span>` : ""}
          </div>
        </div>

        <div class="drop-zone ${state.dragActive ? "drag-active" : ""} ${state.sources.length ? "compact" : ""}" id="drop-zone" tabindex="0" role="button" aria-label="添加 ZIP 或 WebM 文件">
          <input id="file-input" type="file" accept=".zip,.webm,video/webm,application/zip" multiple hidden />
          <div class="drop-icon"><i data-lucide="Upload"></i></div>
          <div class="drop-copy">
            <strong>${state.sources.length ? "继续添加文件" : "拖入 ZIP 或 WebM"}</strong>
            <span>${state.sources.length ? "ZIP 将作为单个任务显示" : "支持批量选择与嵌套目录"}</span>
          </div>
          <button class="secondary-button" id="browse-button" ${state.running ? "disabled" : ""}>
            <i data-lucide="folder-open"></i><span>选择文件</span>
          </button>
        </div>

        ${state.notice ? `<div class="notice"><i data-lucide="circle-alert"></i><span>${escapeHtml(state.notice)}</span><button id="dismiss-notice" title="关闭"><i data-lucide="X"></i></button></div>` : ""}

        ${state.sources.length ? `
          <div class="queue-toolbar">
            <span>${done.length ? `已完成 ${done.length} / ${state.items.length}` : `${ready} 个文件已就绪`}</span>
            <button class="text-button" id="clear-all" ${state.running || loadingSources ? "disabled" : ""}><i data-lucide="Trash2"></i><span>清空</span></button>
          </div>
          <div class="media-grid">
            ${state.sources.map(renderSource).join("")}
          </div>
        ` : `
          <div class="empty-state">
            <div class="empty-stack"><i data-lucide="Images"></i></div>
            <strong>等待素材</strong>
            <span>文件不会上传到网络</span>
          </div>
        `}
      </section>
    </main>

    <footer class="action-bar">
      <div class="action-status">
        <span class="status-dot ${state.running ? "working" : done.length ? "complete" : ""}"></span>
        <div>
          <strong>${state.running ? (state.cancelling ? "正在取消…" : "正在转换") : done.length ? `${done.length} 个 GIF 已生成` : "准备就绪"}</strong>
          <span class="overall-progress">${state.running ? `总体进度 ${overallProgress}%` : state.items.length ? `${formatDuration(totalDuration())} 素材` : "添加文件后开始转换"}</span>
        </div>
      </div>
      <div class="action-buttons">
        ${state.running ? `
          <button class="secondary-button danger" id="cancel-button" ${state.cancelling ? "disabled" : ""}><i data-lucide="Pause"></i><span>取消</span></button>
        ` : ""}
        <button class="secondary-button" id="download-all" ${done.length ? "" : "disabled"}>
          ${state.preparingZip ? `<i class="spin" data-lucide="loader-circle"></i><span>打包中</span>` : `<i data-lucide="Package"></i><span>下载 ZIP</span>`}
        </button>
        <button class="primary-button" id="convert-all" ${!hasConvertibleItems || state.running || loadingSources || state.items.some((item) => item.status === "loading") ? "disabled" : ""}>
          <i data-lucide="Play"></i><span>${done.length > 0 && done.length === state.items.length ? "重新转换" : "全部转换"}</span>
        </button>
      </div>
    </footer>
  `;

  mountIcons();
  bindEvents();
}

function renderSource(source: InputSource) {
  const items = itemsForSource(source);
  if (source.kind === "webm") {
    return items[0] ? renderItem(items[0]) : "";
  }

  const completed = items.filter((item) => item.status === "done").length;
  const failed = items.filter((item) => item.status === "error").length;
  const progress = source.loading ? source.loadProgress : conversionProgress(items);
  const isConverting = items.some((item) => item.status === "converting")
    || (state.running && items.some((item) => item.status === "done") && completed < items.length);
  const isDone = items.length > 0 && completed === items.length;
  const isSettled = items.length > 0 && completed + failed === items.length;

  let label = `${items.length} 个 WebM`;
  let icon = "Archive";
  let statusClass = "ready";
  if (source.error) {
    label = "读取失败";
    icon = "circle-alert";
    statusClass = "error";
  } else if (source.loading) {
    label = `正在读取 ${progress}%`;
    icon = "loader-circle";
    statusClass = "converting";
  } else if (isDone) {
    label = "已完成";
    icon = "Check";
    statusClass = "done";
  } else if (isSettled && failed) {
    label = `${completed} / ${items.length} 已完成`;
    icon = "circle-alert";
    statusClass = "error";
  } else if (isConverting) {
    label = `正在转换 ${progress}%`;
    icon = "loader-circle";
    statusClass = "converting";
  } else if (state.running) {
    label = "等待转换";
  }

  return `
    <article class="archive-card" data-source-id="${source.id}">
      <div class="archive-icon"><i data-lucide="Archive"></i></div>
      <div class="archive-body">
        <div class="archive-heading">
          <div>
            <strong title="${escapeHtml(source.name)}">${escapeHtml(source.name)}</strong>
            <span>${items.length ? `${items.length} 个 WebM · ` : ""}${formatBytes(source.size)}</span>
          </div>
          <div class="archive-actions">
            <span class="archive-status ${statusClass}"><i class="${source.loading || isConverting ? "spin" : ""}" data-lucide="${icon}"></i><span data-source-status>${label}</span></span>
            <button class="icon-button remove-source" data-remove-source="${source.id}" title="移除 ${escapeHtml(source.name)}" ${state.running || source.loading ? "disabled" : ""}><i data-lucide="X"></i></button>
          </div>
        </div>
        <div class="archive-progress" role="progressbar" aria-label="${escapeHtml(source.name)} 进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><span style="width:${progress}%"></span></div>
        ${source.error ? `<p class="item-error">${escapeHtml(source.error)}</p>` : ""}
      </div>
    </article>
  `;
}

function renderItem(item: MediaItem) {
  const status = {
    loading: ["读取中", "loader-circle", "loading"],
    ready: ["待转换", "file-video", "ready"],
    converting: [`${item.progress}%`, "loader-circle", "converting"],
    done: ["已完成", "Check", "done"],
    error: ["失败", "circle-alert", "error"],
  }[item.status];
  const media = item.resultUrl
    ? `<img src="${item.resultUrl}" alt="${escapeHtml(outputName(item.name))} 预览" />`
    : `<video src="${item.sourceUrl}" muted loop playsinline autoplay aria-label="${escapeHtml(item.name)} 预览"></video>`;

  return `
    <article class="media-card" data-id="${item.id}">
      <div class="media-preview checkerboard">
        ${media}
        <span class="media-status ${status[2]}"><i class="${item.status === "loading" || item.status === "converting" ? "spin" : ""}" data-lucide="${status[1]}"></i>${status[0]}</span>
        ${item.status === "converting" ? `<div class="card-progress"><span style="width:${item.progress}%"></span></div>` : ""}
      </div>
      <div class="media-info">
        <div class="media-name-row">
          <div>
            <strong title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong>
            <span>${item.width ? `${item.width}×${item.height} · ${formatDuration(item.duration)}` : formatBytes(item.file.size)}</span>
          </div>
          ${item.result ? `
            <button class="icon-button download-one" data-download="${item.id}" title="下载 ${escapeHtml(outputName(item.name))}"><i data-lucide="Download"></i></button>
          ` : `
            <button class="icon-button remove-source" data-remove-source="${item.sourceId}" title="移除 ${escapeHtml(item.name)}" ${state.running ? "disabled" : ""}><i data-lucide="X"></i></button>
          `}
        </div>
        ${item.result ? `<div class="result-size"><span>GIF</span><strong>${formatBytes(item.result.size)}</strong></div>` : ""}
        ${item.error ? `<p class="item-error">${escapeHtml(item.error)}</p>` : ""}
      </div>
    </article>
  `;
}

function bindEvents() {
  const fileInput = document.querySelector<HTMLInputElement>("#file-input");
  const dropZone = document.querySelector<HTMLElement>("#drop-zone");
  const browseButton = document.querySelector<HTMLButtonElement>("#browse-button");

  browseButton?.addEventListener("click", (event) => {
    event.stopPropagation();
    fileInput?.click();
  });
  dropZone?.addEventListener("click", () => !state.running && fileInput?.click());
  dropZone?.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && !state.running) fileInput?.click();
  });
  fileInput?.addEventListener("change", () => {
    if (fileInput.files) void addInputFiles([...fileInput.files]);
    fileInput.value = "";
  });

  document.querySelector("#max-edge")?.addEventListener("input", (event) => {
    state.settings.maxEdge = Number((event.target as HTMLInputElement).value);
    const output = document.querySelector<HTMLOutputElement>("label[for='max-edge'] + output");
    if (output) output.value = `${state.settings.maxEdge}px`;
  });
  document.querySelectorAll<HTMLButtonElement>("[data-fps]").forEach((button) => {
    button.addEventListener("click", () => {
      state.settings.fps = Number(button.dataset.fps);
      render();
    });
  });
  document.querySelector<HTMLSelectElement>("#colors")?.addEventListener("change", (event) => {
    state.settings.colors = Number((event.target as HTMLSelectElement).value);
  });
  document.querySelector<HTMLInputElement>("#transparent")?.addEventListener("change", (event) => {
    state.settings.transparent = (event.target as HTMLInputElement).checked;
    render();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-color]").forEach((button) => {
    button.addEventListener("click", () => {
      state.settings.background = button.dataset.color!;
      render();
    });
  });
  document.querySelector("#reset-settings")?.addEventListener("click", () => {
    state.settings = { maxEdge: 320, fps: 12, colors: 128, transparent: true, background: "#ffffff" };
    render();
  });
  document.querySelector("#clear-all")?.addEventListener("click", clearAll);
  document.querySelector("#convert-all")?.addEventListener("click", () => void convertAll());
  document.querySelector("#cancel-button")?.addEventListener("click", cancelConversion);
  document.querySelector("#download-all")?.addEventListener("click", () => void downloadAll());
  document.querySelector("#dismiss-notice")?.addEventListener("click", () => {
    state.notice = "";
    render();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-remove-source]").forEach((button) => {
    button.addEventListener("click", () => removeSource(button.dataset.removeSource!));
  });
  document.querySelectorAll<HTMLButtonElement>("[data-download]").forEach((button) => {
    button.addEventListener("click", () => downloadOne(button.dataset.download!));
  });
}

let dragDepth = 0;
window.addEventListener("dragenter", (event) => {
  event.preventDefault();
  if (state.running) return;
  dragDepth += 1;
  if (!state.dragActive) {
    state.dragActive = true;
    render();
  }
});
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("dragleave", (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 && state.dragActive) {
    state.dragActive = false;
    render();
  }
});
window.addEventListener("drop", (event) => {
  event.preventDefault();
  dragDepth = 0;
  state.dragActive = false;
  if (!state.running && event.dataTransfer?.files.length) {
    void addInputFiles([...event.dataTransfer.files]);
  } else {
    render();
  }
});

async function addInputFiles(inputs: File[]) {
  state.notice = "";
  const jobs: Promise<void>[] = [];
  const sourceKeys = new Set(state.sources.map((source) => `${source.kind}:${source.name}:${source.size}`));
  const itemKeys = new Set(state.items.map((item) => `${item.name}:${item.file.size}`));
  let rejected = 0;

  for (const input of inputs) {
    const kind = /\.webm$/i.test(input.name) ? "webm" : /\.zip$/i.test(input.name) ? "zip" : null;
    if (!kind) {
      rejected += 1;
      continue;
    }
    const sourceKey = `${kind}:${input.name}:${input.size}`;
    if (sourceKeys.has(sourceKey)) {
      rejected += 1;
      continue;
    }
    if (kind === "webm" && itemKeys.has(`${input.name}:${input.size}`)) {
      rejected += 1;
      continue;
    }
    if (kind === "webm" && state.items.length >= MAX_ITEMS) {
      state.notice = `单次最多处理 ${MAX_ITEMS} 个 WebM 文件`;
      break;
    }

    sourceKeys.add(sourceKey);
    const source: InputSource = {
      id: crypto.randomUUID(),
      name: input.name,
      kind,
      size: input.size,
      itemIds: [],
      loading: true,
      loadProgress: 0,
    };
    state.sources.push(source);

    if (kind === "webm") {
      itemKeys.add(`${input.name}:${input.size}`);
      const item = createMediaItem(input, source.id);
      source.itemIds.push(item.id);
      state.items.push(item);
      jobs.push(readSingleSource(source, item));
    } else {
      jobs.push(readZipSource(source, input));
    }
  }

  state.sources.sort((a, b) => naturalSort(a.name, b.name));
  render();

  await Promise.all(jobs);
  state.items.sort((a, b) => naturalSort(a.name, b.name));
  if (rejected && !state.notice) state.notice = "已忽略重复或不支持的文件";
  render();
}

function createMediaItem(file: File, sourceId: string): MediaItem {
  return {
    id: crypto.randomUUID(),
    sourceId,
    file,
    name: file.name,
    sourceUrl: URL.createObjectURL(file),
    width: 0,
    height: 0,
    duration: 0,
    status: "loading",
    progress: 0,
  };
}

async function readSingleSource(source: InputSource, item: MediaItem) {
  await readMetadata(item);
  source.loading = false;
  source.loadProgress = 100;
}

async function readZipSource(source: InputSource, input: File) {
  try {
    const zip = await JSZip.loadAsync(input);
    const entries = Object.values(zip.files)
      .filter((entry) => !entry.dir && /\.webm$/i.test(entry.name))
      .sort((a, b) => naturalSort(a.name, b.name));
    if (!entries.length) throw new Error("压缩包中没有 WebM 文件");

    for (let index = 0; index < entries.length; index += 1) {
      if (state.items.length >= MAX_ITEMS) {
        state.notice = `单次最多处理 ${MAX_ITEMS} 个 WebM 文件，其余文件已跳过`;
        break;
      }
      const entry = entries[index];
      const blob = await entry.async("blob", ({ percent }) => {
        source.loadProgress = Math.round(((index + percent / 100) / entries.length) * 72);
        updateSourceLoadingProgress(source);
      });
      if (state.items.length >= MAX_ITEMS) {
        state.notice = `单次最多处理 ${MAX_ITEMS} 个 WebM 文件，其余文件已跳过`;
        break;
      }
      const cleanName = entry.name.split("/").filter(Boolean).pop() || "video.webm";
      const file = new File([blob], cleanName, {
        type: "video/webm",
        lastModified: input.lastModified,
      });
      const item = createMediaItem(file, source.id);
      source.itemIds.push(item.id);
      state.items.push(item);
    }

    const items = itemsForSource(source);
    if (!items.length) throw new Error("没有可处理的 WebM 文件");
    source.loadProgress = 75;
    render();
    let metadataRead = 0;
    await Promise.all(items.map(async (item) => {
      await readMetadata(item);
      metadataRead += 1;
      source.loadProgress = 75 + Math.round((metadataRead / items.length) * 25);
      updateSourceLoadingProgress(source);
    }));
    source.loading = false;
    source.loadProgress = 100;
    if (items.every((item) => item.status === "error")) {
      source.error = "压缩包中的 WebM 均无法解码";
    }
  } catch (error) {
    source.loading = false;
    source.loadProgress = 0;
    source.error = error instanceof Error ? error.message : "无法读取 ZIP 文件";
  }
}

function updateSourceLoadingProgress(source: InputSource) {
  const card = document.querySelector<HTMLElement>(`.archive-card[data-source-id="${source.id}"]`);
  const bar = card?.querySelector<HTMLElement>(".archive-progress span");
  const progress = card?.querySelector<HTMLElement>(".archive-progress");
  const status = card?.querySelector<HTMLElement>("[data-source-status]");
  if (bar) bar.style.width = `${source.loadProgress}%`;
  progress?.setAttribute("aria-valuenow", String(source.loadProgress));
  if (status) status.textContent = `正在读取 ${source.loadProgress}%`;
}

async function readMetadata(item: MediaItem) {
  const video = document.createElement("video");
  video.preload = "metadata";
  video.muted = true;
  video.src = item.sourceUrl;
  try {
    await waitForEvent(video, "loadedmetadata", "error", 12_000);
    item.width = video.videoWidth;
    item.height = video.videoHeight;
    item.duration = Number.isFinite(video.duration) ? video.duration : await detectVideoDuration(video);
    if (!item.width || !item.height || !Number.isFinite(item.duration) || item.duration <= 0) {
      throw new Error("无法读取视频信息");
    }
    item.status = "ready";
  } catch (error) {
    item.width = 0;
    item.height = 0;
    item.duration = 0;
    item.status = "error";
    item.error = error instanceof Error ? error.message : "浏览器无法解码此 WebM";
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

function detectVideoDuration(video: HTMLVideoElement) {
  return new Promise<number>((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error("无法读取视频时长")), 5_000);
    const onDurationChange = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) finish(undefined, video.duration);
    };
    const finish = (error?: Error, duration?: number) => {
      window.clearTimeout(timeout);
      video.removeEventListener("durationchange", onDurationChange);
      video.removeEventListener("timeupdate", onDurationChange);
      if (Number.isFinite(video.duration)) video.currentTime = 0;
      error ? reject(error) : resolve(duration!);
    };
    video.addEventListener("durationchange", onDurationChange);
    video.addEventListener("timeupdate", onDurationChange);
    try {
      video.currentTime = Number.MAX_SAFE_INTEGER;
    } catch {
      finish(new Error("无法读取视频时长"));
    }
  });
}

function waitForEvent(
  target: HTMLMediaElement,
  successEvent: string,
  errorEvent: string,
  timeoutMs: number,
) {
  return new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error("读取超时")), timeoutMs);
    const onSuccess = () => finish();
    const onError = () => finish(new Error("浏览器无法解码此 WebM"));
    const finish = (error?: Error) => {
      window.clearTimeout(timeout);
      target.removeEventListener(successEvent, onSuccess);
      target.removeEventListener(errorEvent, onError);
      error ? reject(error) : resolve();
    };
    target.addEventListener(successEvent, onSuccess, { once: true });
    target.addEventListener(errorEvent, onError, { once: true });
  });
}

function removeSource(id: string) {
  const sourceIndex = state.sources.findIndex((source) => source.id === id);
  if (sourceIndex < 0) return;
  const [source] = state.sources.splice(sourceIndex, 1);
  const itemIds = new Set(source.itemIds);
  state.items = state.items.filter((item) => {
    if (!itemIds.has(item.id)) return true;
    URL.revokeObjectURL(item.sourceUrl);
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
    return false;
  });
  render();
}

function clearAll() {
  state.items.forEach((item) => {
    URL.revokeObjectURL(item.sourceUrl);
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
  });
  state.sources = [];
  state.items = [];
  state.notice = "";
  render();
}

function cancelConversion() {
  state.cancelling = true;
  state.batchToken += 1;
  render();
}

async function convertAll() {
  const token = ++state.batchToken;
  state.running = true;
  state.cancelling = false;
  state.notice = "";
  state.items.forEach((item) => {
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
    item.result = undefined;
    item.resultUrl = undefined;
    item.progress = 0;
    if (item.status !== "loading") {
      item.status = isConvertible(item) ? "ready" : "error";
      if (isConvertible(item)) item.error = undefined;
    }
  });
  render();

  const candidates = state.items.filter((item) => isConvertible(item) && item.status !== "error");
  let nextIndex = 0;
  const runQueue = async () => {
    while (token === state.batchToken) {
      const item = candidates[nextIndex];
      nextIndex += 1;
      if (!item) break;
      item.status = "converting";
      item.progress = 1;
      render();
      try {
        const result = await convertItem(item, token);
        if (token !== state.batchToken) break;
        item.result = result;
        item.resultUrl = URL.createObjectURL(result);
        item.status = "done";
        item.progress = 100;
      } catch (error) {
        if (token !== state.batchToken) break;
        item.status = "error";
        item.progress = 0;
        item.error = error instanceof Error ? error.message : "转换失败";
      }
      render();
    }
  };
  const workerCount = Math.min(conversionConcurrency(), candidates.length);
  await Promise.all(Array.from({ length: workerCount }, runQueue));

  if (token !== state.batchToken) {
    state.items.forEach((item) => {
      if (item.status === "converting") {
        item.status = "ready";
        item.progress = 0;
      }
    });
  }
  state.running = false;
  state.cancelling = false;
  render();
}

async function convertItem(item: MediaItem, token: number) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = item.sourceUrl;
  await waitForEvent(video, "loadeddata", "error", 15_000);

  const scale = Math.min(1, state.settings.maxEdge / Math.max(item.width, item.height));
  const width = Math.max(1, Math.round(item.width * scale));
  const height = Math.max(1, Math.round(item.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true, alpha: true });
  if (!context) throw new Error("无法创建画布");

  const worker = new GifWorkerClient();
  const frameCount = Math.max(1, Math.ceil(item.duration * state.settings.fps));
  const delay = Math.max(20, Math.round(1000 / state.settings.fps));
  const pendingFrames: Promise<void>[] = [];
  worker.start(width, height, state.settings);

  try {
    for (let frame = 0; frame < frameCount; frame += 1) {
      if (token !== state.batchToken) throw new Error("转换已取消");
      const time = Math.min(frame / state.settings.fps, Math.max(0, item.duration - 0.001));
      await seekVideo(video, time);
      if (state.settings.transparent) {
        context.clearRect(0, 0, width, height);
      } else {
        context.fillStyle = state.settings.background;
        context.fillRect(0, 0, width, height);
      }
      context.drawImage(video, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data;
      pendingFrames.push(worker.addFrame(pixels, delay));
      if (pendingFrames.length >= 2) await pendingFrames.shift();
      item.progress = Math.min(96, Math.round(((frame + 1) / frameCount) * 96));
      updateCardProgress(item);
    }
    await Promise.all(pendingFrames);
    pendingFrames.length = 0;
    const bytes = await worker.finish();
    const result = new Blob([bytes], { type: "image/gif" });
    await validateGif(result, width, height);
    return result;
  } finally {
    worker.destroy();
    await Promise.allSettled(pendingFrames);
    video.removeAttribute("src");
    video.load();
  }
}

async function validateGif(blob: Blob, expectedWidth: number, expectedHeight: number) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (bytes.length < 14 || (signature !== "GIF87a" && signature !== "GIF89a") || bytes.at(-1) !== 0x3b) {
    throw new Error("生成的 GIF 文件不完整");
  }

  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  try {
    await Promise.race([
      image.decode(),
      new Promise<never>((_, reject) => {
        window.setTimeout(() => reject(new Error("生成的 GIF 验证超时")), 10_000);
      }),
    ]);
    if (image.naturalWidth !== expectedWidth || image.naturalHeight !== expectedHeight) {
      throw new Error("生成的 GIF 尺寸异常");
    }
  } catch (error) {
    throw error instanceof Error ? error : new Error("生成的 GIF 无法解码");
  } finally {
    URL.revokeObjectURL(url);
  }
}

function seekVideo(video: HTMLVideoElement, time: number) {
  if (Math.abs(video.currentTime - time) < 0.001 && video.readyState >= 2) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error("视频取帧超时")), 10_000);
    const onSeeked = () => finish();
    const onError = () => finish(new Error("视频取帧失败"));
    const finish = (error?: Error) => {
      window.clearTimeout(timeout);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      error ? reject(error) : resolve();
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    video.currentTime = time;
  });
}

function updateCardProgress(item: MediaItem) {
  const card = document.querySelector<HTMLElement>(`.media-card[data-id="${item.id}"]`);
  const bar = card?.querySelector<HTMLElement>(".card-progress span");
  const badge = card?.querySelector<HTMLElement>(".media-status");
  if (bar) bar.style.width = `${item.progress}%`;
  if (badge) badge.lastChild!.textContent = `${item.progress}%`;
  const source = state.sources.find((candidate) => candidate.id === item.sourceId);
  if (source?.kind === "zip") {
    const archive = document.querySelector<HTMLElement>(`.archive-card[data-source-id="${source.id}"]`);
    const sourceProgress = conversionProgress(itemsForSource(source));
    const sourceBar = archive?.querySelector<HTMLElement>(".archive-progress span");
    const sourceProgressElement = archive?.querySelector<HTMLElement>(".archive-progress");
    const sourceStatus = archive?.querySelector<HTMLElement>("[data-source-status]");
    if (sourceBar) sourceBar.style.width = `${sourceProgress}%`;
    sourceProgressElement?.setAttribute("aria-valuenow", String(sourceProgress));
    if (sourceStatus) sourceStatus.textContent = `正在转换 ${sourceProgress}%`;
  }
  const allProgress = conversionProgress();
  document.querySelectorAll<HTMLElement>(".progress-stat").forEach((element) => {
    element.textContent = `${allProgress}%`;
  });
  const overall = document.querySelector<HTMLElement>(".overall-progress");
  if (overall) overall.textContent = `总体进度 ${allProgress}%`;
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function downloadOne(id: string) {
  const item = state.items.find((candidate) => candidate.id === id);
  if (item?.result) downloadBlob(item.result, outputName(item.name));
}

async function downloadAll() {
  const completed = doneItems();
  if (!completed.length || state.preparingZip) return;
  state.preparingZip = true;
  render();
  try {
    const zip = new JSZip();
    const usedNames = new Set<string>();
    completed.forEach((item) => {
      const originalName = outputName(item.name);
      let name = originalName;
      let suffix = 2;
      while (usedNames.has(name)) {
        name = originalName.replace(/\.gif$/i, `-${suffix}.gif`);
        suffix += 1;
      }
      usedNames.add(name);
      zip.file(name, item.result!);
    });
    const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
    downloadBlob(blob, `WebM2GIF_${timestamp()}.zip`);
  } catch {
    state.notice = "打包失败，请尝试逐个下载";
  } finally {
    state.preparingZip = false;
    render();
  }
}

window.addEventListener("beforeunload", () => {
  state.items.forEach((item) => {
    URL.revokeObjectURL(item.sourceUrl);
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
  });
});

render();
