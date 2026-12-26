import { BrowserWindow, clipboard, nativeImage, session } from "electron";
import type { DownloadItem, Event } from "electron";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { Account } from "./contracts.js";
import { extractDoubaoIdentity, type DoubaoIdentity } from "./identity.js";
import {
  compareDoubaoVideoSettings,
  concreteDuration,
  doubaoAspectRatio,
  doubaoConversationId,
  durationToSliderValue,
  isDoubaoCreationPage,
  normalizeComposerText,
  newDoubaoAssistantReply,
  normalizedModelName,
  parseDoubaoImageAspectText,
  parseDoubaoVideoParameterText,
  parseExpectedVideoWaitMinutes,
  videoGenerationInProgress,
  videoSourceHasWatermark,
  videoConfirmationKind,
  type DoubaoAssistantReply,
  type DoubaoVideoSettings
} from "../src/doubao-video.js";
import { appendImageReferenceConstraint } from "../src/prompt-compose.js";
import {
  completedImageUrls,
  imageReplyText,
  newGeneratedImageUrls,
  stableImageUrl,
  type DoubaoImageCandidateSnapshot
} from "../src/doubao-image.js";
import { detectDoubaoRejection, refusalFailureMessage } from "../src/doubao-rejection.js";
import { inspectCreationTabs, type CreationTabs } from "./creation-tabs.js";

const DOUBAO_HOME = "https://www.doubao.com/";
const DOUBAO_CHAT = "https://www.doubao.com/chat/";
const DOUBAO_CREATION = new URL("create-image", DOUBAO_CHAT).href;
const DOUBAO_ACCOUNT_INFO = "/passport/account/info/v2/?aid=497858&account_sdk_source=web&sdk_version=2.2.11-doubao.0&device_platform=web";
const LOGIN_CHECK_INTERVAL = 10_000;
const HEALTH_CHECK_INTERVAL = 5 * 60_000;

interface AccountSessionEvents {
  onIdentity(accountId: string, identity: DoubaoIdentity): void;
  onLoginRequired(accountId: string): void;
  onDiagnostic(level: "info" | "warn" | "error", event: string, details?: Record<string, unknown>): void;
}

interface MonitorState {
  timer: NodeJS.Timeout | null;
  running: boolean;
  hasIdentity: boolean;
  loginRequiredReported: boolean;
  consecutiveMissing: number;
}

export interface PreparationProgress {
  stage: "image" | "video";
  state: "running";
  step: string;
}

export interface GenerationMonitorOptions {
  route: "image" | "video";
  prompt: string;
  outputFolder: string;
  baseName: string;
  generationIndex: number;
  autoClick: boolean;
  imageAspectRatio?: string;
  expectedReferenceCount?: number;
  videoSettings?: DoubaoVideoSettings;
  expectsFirstFrame?: boolean;
  retryRejected?: boolean;
  initialRefusalCount?: number;
  onProgress?: (state: "waiting" | "started" | "completed", step: string) => void;
  shouldCancel?: () => boolean;
}

export interface DownloadedGenerationCandidate {
  sourceUrl: string;
  filePath: string;
  hasWatermark: boolean;
}

export interface GenerationMonitorResult {
  items: DownloadedGenerationCandidate[];
  refusalCount: number;
}

class GenerationRejectedError extends Error {
  constructor(readonly responseText: string, readonly snapshot: GenerationSnapshot) {
    super(responseText);
  }
}

export class AccountSessionManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly windowLoads = new WeakMap<BrowserWindow, Promise<void>>();
  private readonly monitors = new Map<string, MonitorState>();
  private maxActiveWindows = 3;

  constructor(private readonly events: AccountSessionEvents) {}

  get activeWindowCount() {
    return this.windows.size;
  }

  get activeAccountIds() {
    return [...this.windows.keys()];
  }

  setMaxActiveWindows(value: number) {
    this.maxActiveWindows = Math.min(20, Math.max(1, Math.round(value)));
  }

  assertCanOpenAccountWindow(accountId?: string) {
    if (accountId && this.windows.has(accountId)) return;
    if (this.windows.size >= this.maxActiveWindows) {
      throw new Error(`同时打开的豆包窗口已达到上限（${this.maxActiveWindows} 个）。请先关闭一个账号窗口，或在设置中调高上限（最多 20 个）`);
    }
  }

  open(account: Account, route: "home" | "chat" | "image" | "video" = "home", visible = true) {
    const existing = this.windows.get(account.id);
    if (existing && !existing.isDestroyed()) {
      if (visible) {
        existing.show();
        existing.focus();
      }
      if (route !== "home") this.loadAccountPage(existing, route);
      this.scheduleMonitor(account, existing, 250);
      return existing;
    }

    this.assertCanOpenAccountWindow(account.id);

    const accountSession = session.fromPartition(account.partition, { cache: true });
    accountSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

    const win = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 900,
      minHeight: 640,
      title: `豆包 · ${account.label}`,
      show: visible,
      backgroundColor: "#f7f7f3",
      autoHideMenuBar: true,
      webPreferences: {
        partition: account.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false,
        spellcheck: false
      }
    });

    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-attach-webview", (event) => event.preventDefault());
    win.webContents.on("will-navigate", (event, url) => {
      if (!isAllowedNavigation(url)) event.preventDefault();
    });
    win.webContents.on("did-finish-load", () => this.scheduleMonitor(account, win, 1_500));
    win.on("closed", () => {
      this.stopMonitor(account.id);
      this.windows.delete(account.id);
      this.events.onDiagnostic("info", "account_window_closed", { accountId: shortAccountId(account.id) });
    });
    this.windows.set(account.id, win);
    this.monitors.set(account.id, {
      timer: null,
      running: false,
      hasIdentity: account.status === "ready",
      loginRequiredReported: account.status === "login_required",
      consecutiveMissing: 0
    });
    this.events.onDiagnostic("info", "account_window_opened", {
      accountId: shortAccountId(account.id),
      route,
      visible
    });
    this.loadAccountPage(win, route);
    return win;
  }

  private loadAccountPage(win: BrowserWindow, route: "home" | "chat" | "image" | "video") {
    const load = win.loadURL(routeUrl(route));
    this.windowLoads.set(win, load);
    // Preparation awaits this same promise. Opening an account on its own has no caller awaiting it.
    void load.catch(() => undefined);
  }

  async prepare(
    account: Account,
    route: "image" | "video",
    prompt: string,
    attachmentPath: string | null = null,
    videoSettings?: DoubaoVideoSettings,
    imageAspectRatio?: string,
    onProgress?: (progress: PreparationProgress) => void,
    imageReferencePaths: string[] = []
  ) {
    let preparedPrompt = prompt;
    onProgress?.({ stage: route, state: "running", step: route === "video" ? "打开视频页" : "打开生图页" });
    const win = this.open(account, route, true);
    try {
      await this.windowLoads.get(win);
    } catch (error) {
      this.events.onDiagnostic("warn", "ai_creation_navigation", {
        accountId: shortAccountId(account.id), route, requestedUrl: DOUBAO_CREATION,
        actualUrl: win.isDestroyed() ? "" : diagnosticUrl(win.webContents.getURL()), result: "load_failed"
      });
      throw error;
    }
    const actualUrl = win.webContents.getURL();
    const onCreationPage = isCreationPage(actualUrl);
    this.events.onDiagnostic(onCreationPage ? "info" : "warn", "ai_creation_navigation", {
      accountId: shortAccountId(account.id), route, requestedUrl: DOUBAO_CREATION,
      actualUrl: diagnosticUrl(actualUrl), result: onCreationPage ? "arrived" : "unexpected_url"
    });
    const logCreationTabs = (details: Record<string, unknown>) => this.events.onDiagnostic("warn", "ai_creation_tab_dom", {
      accountId: shortAccountId(account.id), route, ...details
    });
    if (!onCreationPage) {
      throw new Error(`豆包未进入「AI 创作」，实际停在 ${diagnosticUrl(actualUrl) || "未知页面"}`);
    }
    if (route === "video") {
      if (!videoSettings) throw new Error("缺少视频模型、比例和时长设置");
      const run = <T>(step: string, operation: () => Promise<T>) => runVideoStep(
        step, prompt, operation, (level, event, details) => this.events.onDiagnostic(level, event, {
          accountId: shortAccountId(account.id), step, ...details
        })
      );
      const runWithProgress = <T>(step: string, operation: () => Promise<T>) => {
        onProgress?.({ stage: "video", state: "running", step });
        return run(step, operation);
      };
      await runWithProgress("进入视频生成", () => enterCreationMode(win, "video", logCreationTabs));
      await runWithProgress("设置模型、比例和时长", () => applyVideoSettings(win, videoSettings));
      if (attachmentPath) {
        const previousThumbnailCount = await runWithProgress("上传首帧", () => attachFirstFrame(win, attachmentPath));
        await runWithProgress("等待首帧缩略图", async () => {
          if (!await waitForUploadedThumbnail(win, previousThumbnailCount)) {
            throw new Error("上传后没有检测到首帧缩略图");
          }
        });
      }
      await runWithProgress("填写提示词", async () => {
        if (!await fillAndConfirmComposer(win, prompt)) throw new Error("豆包输入框没有保留完整提示词");
      });
      await runWithProgress("回读并核对模型、比例和时长", async () => {
        const actual = await readVideoSettings(win);
        const mismatches = compareDoubaoVideoSettings(videoSettings, actual);
        if (mismatches.length) {
          throw new Error(`${mismatches.join("；")}。已停止在生成前`);
        }
      });
    } else {
      if (!imageAspectRatio) throw new Error("缺少生图画幅设置");
      onProgress?.({ stage: "image", state: "running", step: "进入图像生成" });
      await runImageStep("进入图像生成", prompt, () => enterCreationMode(win, "image", logCreationTabs), (level, event, details) => {
        this.events.onDiagnostic(level, event, { accountId: shortAccountId(account.id), step: "进入图像生成", ...details });
      });
      onProgress?.({ stage: "image", state: "running", step: "设置图片比例" });
      await runImageStep("设置图片比例", prompt, () => applyImageAspectRatio(win, imageAspectRatio), (level, event, details) => {
        this.events.onDiagnostic(level, event, { accountId: shortAccountId(account.id), step: "设置图片比例", ...details });
      });
      if (imageReferencePaths.length) {
        onProgress?.({ stage: "image", state: "running", step: "上传参考图" });
        await runImageStep("上传参考图", prompt, () => attachReferenceImages(win, imageReferencePaths), (level, event, details) => {
          this.events.onDiagnostic(level, event, { accountId: shortAccountId(account.id), step: "上传参考图", referenceCount: imageReferencePaths.length, ...details });
        });
        preparedPrompt = appendImageReferenceConstraint(prompt);
      }
      if (attachmentPath) await attachFirstFrame(win, attachmentPath);
      onProgress?.({ stage: "image", state: "running", step: "填写提示词" });
      await runImageStep("填写提示词", preparedPrompt, async () => {
        if (!await fillAndConfirmComposer(win, preparedPrompt)) throw new Error("豆包输入框未能精确保留提示词");
      }, (level, event, details) => {
        this.events.onDiagnostic(level, event, { accountId: shortAccountId(account.id), step: "填写提示词", ...details });
      });
    }
    return { win, prompt: preparedPrompt };
  }

  async monitorGeneration(account: Account, options: GenerationMonitorOptions): Promise<GenerationMonitorResult> {
    const win = this.windows.get(account.id);
    if (!win || win.isDestroyed()) throw new Error("豆包窗口已关闭，无法监测生成结果");
    let baseline = await readGenerationSnapshot(win, options.route);
    let refusalCount = Math.max(0, options.initialRefusalCount || 0);
    let automaticRetries = 0;
    if (options.route === "image") {
      this.events.onDiagnostic("info", "image_generation_baseline", {
        accountId: shortAccountId(account.id),
        candidateCount: baseline.imageCandidates.length,
        roleCounts: imageRoleCounts(baseline.imageCandidates)
      });
    }
    let shouldSubmitRetry = Boolean(options.retryRejected);
    let completed: GenerationSnapshot;
    while (true) {
      try {
        if (shouldSubmitRetry && options.route === "image") {
          options.onProgress?.("waiting", refusalCount ? `重试豆包拒绝生成（累计 ${refusalCount} 次）` : "重试豆包拒绝生成");
          if (!await retryRejectedGeneration(win, options.prompt)) throw new Error("没有找到“重新生成”按钮，也未能重新发送提示词");
        } else if (options.autoClick || shouldSubmitRetry) {
          options.onProgress?.("waiting", "自动点击生成");
          await dismissKnownPromos(win);
          await verifyBeforeSubmit(win, options);
          if (!await clickGenerateButton(win, options.videoSettings?.model)) {
            throw new Error("生成前核对已通过，但没有找到输入框的可点击提交按钮");
          }
          if (options.route === "video") options.onProgress?.("waiting", "已提交，等待豆包进入对话");
        } else {
          options.onProgress?.("waiting", "等待你在豆包点击生成");
        }
        const started = options.route === "video"
          ? await waitForVideoGenerationStart(win, baseline, options, options.autoClick || shouldSubmitRetry, (event, details) => {
            this.events.onDiagnostic("info", event, { accountId: shortAccountId(account.id), ...details });
          })
          : await waitForGenerationStart(win, baseline, options.route, 30 * 60_000, options.shouldCancel);
        if (!started) throw new Error("等待手动点击生成超时，请重新打开任务");
        options.onProgress?.("started", options.route === "image" ? "生图中" : "视频生成中");
        completed = await waitForGenerationCompletion(
          win,
          baseline,
          options.route,
          options.onProgress,
          options.shouldCancel,
          options.route === "image" ? (snapshot, urls) => this.events.onDiagnostic("info", "image_generation_result_detected", {
            accountId: shortAccountId(account.id),
            candidateCount: snapshot.imageCandidates.length,
            roleCounts: imageRoleCounts(snapshot.imageCandidates),
            newResultCount: urls.length
          }) : undefined
        );
        break;
      } catch (error) {
        if (!(error instanceof GenerationRejectedError)) throw error;
        refusalCount += 1;
        this.events.onDiagnostic("warn", "doubao_generation_rejected", {
          accountId: shortAccountId(account.id),
          route: options.route,
          refusalCount,
          responseLength: error.responseText.length
        });
        if (options.route === "video" || !options.autoClick || automaticRetries >= 2) {
          throw new Error(refusalFailureMessage(error.responseText, refusalCount));
        }
        automaticRetries += 1;
        options.onProgress?.("waiting", `豆包拒绝生成（第 ${refusalCount} 次），3 秒后自动重试 ${automaticRetries}/2`);
        await delay(3_000);
        baseline = error.snapshot;
        shouldSubmitRetry = true;
      }
    }
    options.onProgress?.("completed", options.route === "image" ? "下载分镜图候选" : "下载原视频");
    mkdirSync(options.outputFolder, { recursive: true });
    if (options.route === "image") {
      const results: DownloadedGenerationCandidate[] = [];
      for (let index = 0; index < completed.imageUrls.length; index += 1) {
        if (options.shouldCancel?.()) throw new Error("已取消重新生图");
        const result = await downloadOfficialImage(win, completed.imageUrls[index], options.outputFolder,
          `${options.baseName}_候选${index + 1}`, details =>
            this.events.onDiagnostic("warn", "image_candidate_click_blocked", {
              accountId: shortAccountId(account.id), candidateIndex: index + 1, ...details
            }));
        results.push(result.item);
        this.events.onDiagnostic("info", "image_official_download_completed", {
          accountId: shortAccountId(account.id), candidateIndex: index + 1,
          width: result.width, height: result.height, hasWatermark: result.item.hasWatermark
        });
      }
      return { items: results, refusalCount };
    }
    await delay(4_000);
    let item: DownloadedGenerationCandidate;
    try {
      item = await this.downloadLatestVideo(account, options.outputFolder, options.baseName, "automatic");
    } catch (error) {
      if (win.isDestroyed() || this.windows.get(account.id) !== win) throw error;
      this.events.onDiagnostic("warn", "video_download_auto_recheck", {
        accountId: shortAccountId(account.id), message: errorMessage(error)
      });
      await delay(3_000);
      item = await this.downloadLatestVideo(account, options.outputFolder, options.baseName, "automatic_recheck");
    }
    return { items: [item], refusalCount };
  }

  async downloadLatestVideo(account: Account, outputFolder: string, baseName: string, trigger = "manual_recheck") {
    const win = this.windows.get(account.id);
    if (!win || win.isDestroyed()) throw new Error("请先打开账号对应的豆包对话，再重新检查下载");
    return downloadOfficialOriginal(
      win,
      outputFolder,
      baseName,
      (level, event, details) => this.events.onDiagnostic(level, event, {
        accountId: shortAccountId(account.id),
        trigger,
        ...details
      })
    );
  }

  async verify(account: Account) {
    let win = this.windows.get(account.id);
    const temporary = !win || win.isDestroyed();
    if (temporary) {
      win = this.open(account, "home", false);
    }
    try {
      await waitForLoad(win!);
      const identity = await readIdentity(win!);
      if (!identity) throw new Error("尚未检测到已登录账号，请在账号窗口中完成登录");
      const monitor = this.monitors.get(account.id);
      if (monitor) {
        monitor.hasIdentity = true;
        monitor.loginRequiredReported = false;
        monitor.consecutiveMissing = 0;
      }
      return identity;
    } finally {
      if (temporary && win && !win.isDestroyed()) win.destroy();
    }
  }

  async clearCache(account: Account) {
    await session.fromPartition(account.partition).clearCache();
  }

  async remove(account: Account) {
    const win = this.windows.get(account.id);
    if (win && !win.isDestroyed()) win.destroy();
    this.stopMonitor(account.id);
    await session.fromPartition(account.partition).clearStorageData();
  }

  updateWindowLabel(account: Account) {
    const win = this.windows.get(account.id);
    if (win && !win.isDestroyed()) win.setTitle(`豆包 · ${account.label}`);
  }

  closeAll() {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) win.destroy();
    }
    for (const accountId of this.monitors.keys()) this.stopMonitor(accountId);
    this.windows.clear();
  }

  private scheduleMonitor(account: Account, win: BrowserWindow, delay: number) {
    const state = this.monitors.get(account.id);
    if (!state || win.isDestroyed()) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => void this.runMonitor(account, win), delay);
  }

  private async runMonitor(account: Account, win: BrowserWindow) {
    const state = this.monitors.get(account.id);
    if (!state || state.running || win.isDestroyed()) return;
    state.timer = null;
    state.running = true;
    let nextDelay = state.hasIdentity ? HEALTH_CHECK_INTERVAL : LOGIN_CHECK_INTERVAL;
    try {
      await waitForLoad(win);
      const identity = await readIdentity(win);
      if (identity) {
        const newlyDetected = !state.hasIdentity;
        state.hasIdentity = true;
        state.loginRequiredReported = false;
        state.consecutiveMissing = 0;
        this.events.onIdentity(account.id, identity);
        if (newlyDetected) {
          this.events.onDiagnostic("info", "account_login_detected", { accountId: shortAccountId(account.id) });
        }
        nextDelay = HEALTH_CHECK_INTERVAL;
      } else {
        state.consecutiveMissing += 1;
        nextDelay = LOGIN_CHECK_INTERVAL;
        if (state.consecutiveMissing >= 2 && !state.loginRequiredReported && (state.hasIdentity || account.doubaoUserId)) {
          state.hasIdentity = false;
          state.loginRequiredReported = true;
          this.events.onLoginRequired(account.id);
          this.events.onDiagnostic("warn", "account_login_expired", { accountId: shortAccountId(account.id) });
        }
      }
    } catch (error) {
      this.events.onDiagnostic("warn", "account_identity_check_failed", {
        accountId: shortAccountId(account.id),
        message: errorMessage(error)
      });
    } finally {
      state.running = false;
      if (!win.isDestroyed() && this.monitors.has(account.id)) {
        this.scheduleMonitor(account, win, nextDelay);
      }
    }
  }

  private stopMonitor(accountId: string) {
    const state = this.monitors.get(accountId);
    if (state?.timer) clearTimeout(state.timer);
    this.monitors.delete(accountId);
  }
}

async function runImageStep<T>(
  step: string,
  prompt: string,
  operation: () => Promise<T>,
  onDiagnostic?: (level: "info" | "error", event: string, details?: Record<string, unknown>) => void
) {
  onDiagnostic?.("info", "image_prepare_step_started");
  try {
    const result = await operation();
    onDiagnostic?.("info", "image_prepare_step_completed");
    return result;
  } catch (error) {
    clipboard.writeText(prompt);
    onDiagnostic?.("error", "image_prepare_step_failed", { message: errorMessage(error) });
    throw new Error(`生图准备停在【${step}】步骤：${errorMessage(error)}。提示词已复制到剪贴板`);
  }
}

type ImageAspectCandidate = { text: string; x: number; y: number };

async function applyImageAspectRatio(win: BrowserWindow, aspectRatio: string) {
  const expected = doubaoAspectRatio(aspectRatio);
  await waitUntil(async () => Boolean(await findImageAspectControl(win)), 12_000, 350);
  const control = await findImageAspectControl(win);
  if (!control) {
    const candidates = await readImageAspectCandidates(win);
    throw new Error(`等待图片比例选择器超时（页面候选：${candidates.map(item => item.text).join("/") || "未识别"}）`);
  }
  if (control.ratio === expected) return;
  await readImageAspectCandidates(win, "before-menu");
  try {
    await clickPoint(win, control.x, control.y);
    const clicked = await waitUntil(async () => {
      const options = await readImageAspectCandidates(win, "menu");
      const option = options.find(item => (parseDoubaoImageAspectText(item.text) ?? item.text) === expected);
      if (!option) return false;
      await clickPoint(win, option.x, option.y);
      return true;
    }, 4_000, 250);
    if (!clicked) throw new Error(`图片比例菜单未打开，或没有找到 ${expected}`);
    const applied = await waitUntil(async () => await readImageAspectRatio(win) === expected, 4_000, 250);
    if (!applied) {
      const actual = await readImageAspectRatio(win);
      throw new Error(`图片比例设置后仍为 ${actual || "未识别"}，应为 ${expected}`);
    }
    if ((await readImageAspectCandidates(win, "menu")).some(item =>
      item.text === "自动" || parseDoubaoImageAspectText(item.text) !== null)) {
      const trigger = await findImageAspectControl(win);
      if (trigger) await clickPoint(win, trigger.x, trigger.y);
    }
  } finally {
    if (!win.isDestroyed()) await win.webContents.executeJavaScript("delete window.__studioImageRatioBaseline").catch(() => undefined);
  }
}

async function findImageAspectControl(win: BrowserWindow): Promise<(ImageAspectCandidate & { ratio: string }) | null> {
  for (const candidate of await readImageAspectCandidates(win)) {
    const ratio = parseDoubaoImageAspectText(candidate.text);
    if (ratio) return { ...candidate, ratio };
  }
  return null;
}

async function readImageAspectRatio(win: BrowserWindow) {
  return (await findImageAspectControl(win))?.ratio ?? "";
}

async function readImageAspectCandidates(win: BrowserWindow, mode: "toolbar" | "before-menu" | "menu" = "toolbar") {
  return win.webContents.executeJavaScript(`
    (() => {
      const mode = ${JSON.stringify(mode)};
      const visible = element => {
        const r = element.getBoundingClientRect(), s = getComputedStyle(element);
        return r.width > 0 && r.height > 0 && s.visibility === 'visible' && s.display !== 'none';
      };
      const editors = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]'))
        .filter(element => visible(element) && element.getBoundingClientRect().width > 120);
      const composer = editors.find(element => [
        element.getAttribute('placeholder'), element.getAttribute('data-placeholder'),
        element.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')
      ].some(label => /描述.{0,12}(图像|图片)/.test(label || ''))) || editors[0];
      if (!composer) return [];
      const editor = composer.getBoundingClientRect();
      const controlSelector = 'button, [role="button"], [role="option"], [role="menuitem"], [aria-haspopup]';
      const elements = Array.from(document.querySelectorAll(controlSelector + ', [tabindex="0"], div, span')).filter(visible);
      if (mode === 'before-menu') {
        window.__studioImageRatioBaseline = new WeakSet(elements);
        return [];
      }
      const isToolbar = mode === 'toolbar';
      const seen = new Set();
      const candidates = [];
      for (const element of elements) {
        const button = element.closest(controlSelector) || element;
        if (seen.has(button) || !visible(button)) continue;
        const rect = button.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
        const text = (button.innerText || button.textContent || button.getAttribute('aria-label') || '').trim();
        if (!text || text.length > 40 || rect.width > 240 || rect.height > 110) continue;
        if (x < editor.left - 56 || x > editor.right + 56) continue;
        const popup = button.closest('[role="menu"], [role="listbox"], [role="option"], [role="menuitem"], [data-popper-placement], [data-side][data-state="open"]');
        const inToolbar = y >= editor.bottom - 32 && y <= editor.bottom + 120;
        if (isToolbar && (!inToolbar || popup || (window.__studioImageRatioBaseline && !window.__studioImageRatioBaseline.has(button)
          && !button.closest('#input-engine-container')))) continue;
        if (mode === 'menu' && (!window.__studioImageRatioBaseline || window.__studioImageRatioBaseline.has(button))) continue;
        if (!button.contains(document.elementFromPoint(x, y))) continue;
        seen.add(button);
        const score = isToolbar
          ? (button.matches(controlSelector) ? 30 : 0) + (/比例/.test(text) ? 20 : 0)
            + (button.matches('[aria-haspopup]') ? 30 : 0) - Math.abs(y - editor.bottom) / 10
          : (popup ? 30 : 0) + (button.matches(controlSelector) ? 15 : 0);
        candidates.push({ text, x, y, score });
      }
      return candidates.sort((a, b) => b.score - a.score);
    })()
  `, true) as Promise<ImageAspectCandidate[]>;
}

function routeUrl(route: "home" | "chat" | "image" | "video") {
  if (route === "chat") return DOUBAO_CHAT;
  if (route === "image" || route === "video") return DOUBAO_CREATION;
  return DOUBAO_HOME;
}

function isCreationPage(value: string) {
  return isDoubaoCreationPage(value);
}

function diagnosticUrl(value: string) {
  try {
    const url = new URL(value);
    return url.origin + url.pathname;
  } catch {
    return "";
  }
}

async function runVideoStep<T>(
  step: string,
  prompt: string,
  operation: () => Promise<T>,
  onDiagnostic?: (level: "info" | "error", event: string, details?: Record<string, unknown>) => void
) {
  onDiagnostic?.("info", "video_prepare_step_started");
  try {
    const result = await operation();
    onDiagnostic?.("info", "video_prepare_step_completed");
    return result;
  } catch (error) {
    clipboard.writeText(prompt);
    onDiagnostic?.("error", "video_prepare_step_failed", { message: errorMessage(error) });
    throw new Error(`视频准备停在【${step}】步骤：${errorMessage(error)}。提示词已复制到剪贴板`);
  }
}

async function attachFirstFrame(win: BrowserWindow, filePath: string) {
  if (win.isDestroyed()) throw new Error("豆包窗口已关闭");
  const deadline = Date.now() + 12_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await revealImageInput(win);
      const previousThumbnailCount = await countUploadedThumbnails(win);
      if (await setFileInput(win, filePath)) return previousThumbnailCount;
    } catch (error) {
      lastError = error;
    }
    await delay(400);
  }
  throw new Error(`没有找到可用的首帧图片上传控件${lastError ? `：${errorMessage(lastError)}` : ""}`);
}

async function attachReferenceImages(win: BrowserWindow, filePaths: string[]) {
  for (let index = 0; index < filePaths.length; index += 1) {
    const previousThumbnailCount = await attachFirstFrame(win, filePaths[index]);
    if (!await waitForUploadedThumbnail(win, previousThumbnailCount)) {
      throw new Error(`第 ${index + 1} 张角色参考图上传后没有检测到缩略图`);
    }
  }
}

async function enterCreationMode(win: BrowserWindow, mode: "image" | "video", logDom: (details: Record<string, unknown>) => void) {
  const label = mode === "image" ? "图像" : "视频";
  await dismissKnownPromos(win);

  let tabs = await readCreationTabs(win, mode);
  const imageReady = (state: CreationTabs) => mode === "image" && state.imagePlaceholder && state.hasSeedream;
  if (!tabs.target && !imageReady(tabs)) {
    await waitUntil(async () => {
      if (!isCreationPage(win.webContents.getURL()) || win.webContents.isLoadingMainFrame()) return false;
      tabs = await readCreationTabs(win, mode);
      return Boolean(tabs.target) || imageReady(tabs);
    }, 30_000, 350);
  }
  if (!tabs.target && !imageReady(tabs)) {
    const snapshot = await readCreationTabs(win, mode, true).catch(() => undefined);
    const actualUrl = diagnosticUrl(win.webContents.getURL());
    logDom({ actualUrl, ...(snapshot?.diagnostics ?? { reason: "could_not_read_tab_snapshot" }) });
    throw new Error(`等待「AI 创作 → ${label}」标签超时，当前页面：${actualUrl || "未知"}`);
  }
  if (tabs.target && !tabs.selected && !imageReady(tabs)) await clickPoint(win, tabs.target.x, tabs.target.y);

  const ready = await waitUntil(async () => {
    const snapshot = await readCreationTabs(win, mode);
    if (!snapshot.target && !imageReady(snapshot)) return false;
    if (mode === "image") {
      return (snapshot.selected || snapshot.imagePlaceholder)
        && snapshot.hasSeedream && Boolean(await findImageAspectControl(win));
    }
    const video = await readVideoSettings(win, true);
    return (snapshot.selected || snapshot.videoPlaceholder) && /Seedance/i.test(video.model) && Boolean(video.aspectRatio && video.duration);
  }, 12_000, 350);
  if (!ready) {
    const snapshot = await readCreationTabs(win, mode, true).catch(() => undefined);
    logDom({ actualUrl: diagnosticUrl(win.webContents.getURL()), ...(snapshot?.diagnostics ?? { reason: "could_not_read_tab_snapshot" }) });
    const candidates = mode === "image" ? (await readImageAspectCandidates(win)).slice(0, 10).map(item => item.text) : [];
    const details = mode === "image" ? `（底栏候选：${candidates.join("/") || "未识别"}）` : "";
    throw new Error(`「AI 创作 → ${label}」加载后未识别到模型或参数控件${details}`);
  }
}


async function readCreationTabs(win: BrowserWindow, mode: "image" | "video", debug = false): Promise<CreationTabs> {
  return win.webContents.executeJavaScript(
    `(${inspectCreationTabs.toString()})(${JSON.stringify(mode)}, ${debug})`, true
  ) as Promise<CreationTabs>;
}

async function applyVideoSettings(win: BrowserWindow, settings: DoubaoVideoSettings) {
  const initial = await readVideoSettings(win);
  if (normalizedModelName(initial.model) !== normalizedModelName(settings.model)) {
    if (!await clickVideoModelControl(win)) throw new Error("已进入视频生成，但没有找到模型选择器");
    if (!await waitUntil(() => clickVideoModelOption(win, settings.model), 4_000, 300)) {
      throw new Error(`豆包当前账号无法选择 ${settings.model}；如模型带“升级”标记，请先确认会员权限`);
    }
    let selectedModel = await readVideoSettings(win);
    if (!await waitUntil(async () => {
      selectedModel = await readVideoSettings(win);
      return normalizedModelName(selectedModel.model) === normalizedModelName(settings.model);
    }, 4_000, 250)) {
      throw new Error(`模型选择后回读失败：应为 ${settings.model}，页面为 ${selectedModel.model || "未识别"}`);
    }
  }

  const parameterControl = await clickVideoParameterControl(win);
  if (!parameterControl.clicked) {
    throw new Error(`已进入视频生成，但没有找到“比例 · 时长”按钮（候选控件：${parameterControl.candidates.join("/") || "未识别"}）`);
  }
  await delay(500);
  const ratio = doubaoAspectRatio(settings.aspectRatio);
  const ratioReady = await waitUntil(() => hasVisibleText(win, [ratio], true), 4_000, 250);
  if (!ratioReady) throw new Error(`“比例 · 时长”弹层未打开，或没有找到比例 ${ratio}`);
  if (!await clickVisibleText(win, [ratio], true)) throw new Error(`比例 ${ratio} 点击失败`);
  await delay(400);
  const duration = concreteDuration(settings.duration);
  const durationResult = await setVideoDuration(win, duration);
  const settingsApplied = durationResult.applied || await waitUntil(async () => {
    const actual = await readVideoSettings(win);
    return doubaoAspectRatio(actual.aspectRatio) === ratio && actual.duration === duration;
  }, 4_000, 250);
  if (!settingsApplied) {
    const actual = await readVideoSettings(win);
    throw new Error(`参数操作后页面仍为 ${actual.aspectRatio || "未识别"} · ${actual.duration || "未识别"}s，应为 ${ratio} · ${duration}s（时长控件：${durationResult.diagnostic}）`);
  }
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  await delay(500);
  const actual = await readVideoSettings(win);
  const mismatches = compareDoubaoVideoSettings(settings, actual);
  if (mismatches.length) throw new Error(`设置后回读不一致：${mismatches.join("；")}`);
}

async function clickVideoModelControl(win: BrowserWindow) {
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const target = Array.from(document.querySelectorAll('button, [role="button"], [tabindex], [class*="trigger" i]'))
        .filter(element => visible(element) && /Seedance/i.test(element.textContent || ''))
        .sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height)[0];
      if (!target) return null;
      window.__studioModelMenuBaseline = new WeakSet(Array.from(document.querySelectorAll('div, button, li, [role="option"], [role="menuitem"]')).filter(visible));
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `, true) as { x: number; y: number } | null;
  if (!point) return false;
  await clickPoint(win, point.x, point.y);
  return true;
}

async function clickVideoModelOption(win: BrowserWindow, model: string) {
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const target = ${JSON.stringify(model.toLowerCase())};
      const text = element => (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const names = label => label.match(/seedance\\s+\\d+\\.\\d+(?:\\s+(?:flash|fast|mini|pro|lite|turbo))?/g) || [];
      const baseline = window.__studioModelMenuBaseline;
      if (!baseline) return null;
      const rows = document.querySelectorAll('div, button, li, [role="option"], [role="menuitem"]');
      for (const row of Array.from(rows).reverse()) {
        const rect = row.getBoundingClientRect();
        if (!rect.width || !rect.height || baseline.has(row) || names(text(row))[0] !== target) continue;
        let option = row;
        while (option.parentElement && option.parentElement !== document.body) {
          const parent = option.parentElement;
          if (baseline.has(parent) || names(text(parent)).length !== 1) break;
          option = parent;
        }
        const label = text(option);
        if (names(label).length !== 1 || /升级|订阅解锁|会员专享|付费解锁/.test(label)
            || option.closest('[disabled], [aria-disabled="true"], [data-disabled]')) continue;
        const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
        const hit = document.elementFromPoint(x, y);
        if (hit && option.contains(hit) && getComputedStyle(row).visibility === 'visible') return { x, y };
      }
      return null;
    })()
  `, true) as { x: number; y: number } | null;
  if (!point) return false;
  await clickPoint(win, point.x, point.y);
  return true;
}

async function clickVideoParameterControl(win: BrowserWindow) {
  const candidates = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      return Array.from(document.querySelectorAll('button, [role="button"], [tabindex], [class*="select" i], [class*="trigger" i]'))
        .filter(visible)
        .map(element => {
          const rect = element.getBoundingClientRect();
          return {
            text: (element.textContent || '').trim(),
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            area: rect.width * rect.height
          };
        });
    })()
  `, true) as Array<{ text: string; x: number; y: number; area: number }>;
  const point = candidates
    .filter((candidate) => parseDoubaoVideoParameterText(candidate.text) !== null)
    .sort((a, b) => a.area - b.area)[0];
  if (!point) {
    return {
      clicked: false,
      candidates: candidates
        .map((candidate) => candidate.text.replace(/\s+/g, " ").trim())
        .filter((text) => /自动|\d+:\d+|\d+\s*s/i.test(text))
        .slice(0, 8)
    };
  }
  await clickPoint(win, point.x, point.y);
  return { clicked: true, candidates: [point.text.replace(/\s+/g, " ").trim()] };
}

async function setVideoDuration(win: BrowserWindow, desired: number) {
  const exactLabels = [`${desired}s`, `${desired}秒`];
  if (await clickVisibleText(win, exactLabels, true)) {
    await delay(450);
    if ((await readVideoSettings(win)).duration === desired) {
      return { applied: true, diagnostic: `精确选项 ${exactLabels.join("/")}` };
    }
  }

  const currentDuration = (await readVideoSettings(win)).duration;
  const control = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const selectors = 'input[type="range"], [role="slider"], [aria-valuemin][aria-valuemax], [class*="slider" i] [tabindex]';
      const slider = Array.from(document.querySelectorAll(selectors)).find(visible);
      if (!slider) return null;
      const min = Number(slider.getAttribute('min') || slider.getAttribute('aria-valuemin') || 0);
      const max = Number(slider.getAttribute('max') || slider.getAttribute('aria-valuemax') || 30);
      const currentValue = Number(slider instanceof HTMLInputElement ? slider.value : (slider.getAttribute('aria-valuenow') || min));
      const rect = slider.getBoundingClientRect();
      slider.focus();
      const track = slider.closest('[class*="slider" i]') || slider.parentElement || slider;
      const trackRect = track.getBoundingClientRect();
      return {
        min,
        max,
        currentValue,
        tag: slider.tagName,
        role: slider.getAttribute('role') || '',
        value: slider instanceof HTMLInputElement ? slider.value : (slider.getAttribute('aria-valuenow') || ''),
        isNative: slider instanceof HTMLInputElement && slider.type === 'range',
        trackLeft: trackRect.left,
        trackWidth: trackRect.width,
        y: Math.round(trackRect.top + trackRect.height / 2)
      };
    })()
  `, true) as {
    min: number;
    max: number;
    currentValue: number;
    tag: string;
    role: string;
    value: string;
    isNative: boolean;
    trackLeft: number;
    trackWidth: number;
    y: number;
  } | null;

  if (!control) return { applied: false, diagnostic: "未识别到滑块或目标秒数超出范围" };
  const sliderValue = durationToSliderValue(desired, currentDuration, control.currentValue, control.min, control.max);
  if (sliderValue === null) {
    return { applied: false, diagnostic: describeDurationControl(control, "目标秒数无法映射到滑块档位", currentDuration, null) };
  }

  if (control.isNative) {
    await win.webContents.executeJavaScript(`
      (() => {
        const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
        const slider = Array.from(document.querySelectorAll('input[type="range"]')).find(visible);
        if (!slider) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(slider, ${JSON.stringify(String(sliderValue))});
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()
    `, true);
  }
  await delay(350);
  if ((await readVideoSettings(win)).duration === desired) {
    return { applied: true, diagnostic: describeDurationControl(control, "原生赋值", currentDuration, sliderValue) };
  }

  await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const selectors = 'input[type="range"], [role="slider"], [aria-valuemin][aria-valuemax], [class*="slider" i] [tabindex]';
      Array.from(document.querySelectorAll(selectors)).find(visible)?.focus();
    })()
  `, true);
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Home" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Home" });
  await delay(100);
  for (let value = control.min; value < sliderValue; value += 1) {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Right" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Right" });
    await delay(45);
  }
  await delay(350);
  if ((await readVideoSettings(win)).duration === desired) {
    return { applied: true, diagnostic: describeDurationControl(control, "键盘", currentDuration, sliderValue) };
  }

  const x = Math.round(control.trackLeft + Math.max(0, Math.min(1, (sliderValue - control.min) / Math.max(1, control.max - control.min))) * control.trackWidth);
  await clickPoint(win, x, control.y);
  await delay(500);
  return {
    applied: (await readVideoSettings(win)).duration === desired,
    diagnostic: describeDurationControl(control, "原生赋值/键盘/滑轨点击均已尝试", currentDuration, sliderValue)
  };
}

function describeDurationControl(
  control: { min: number; max: number; tag: string; role: string; value: string; isNative: boolean },
  method: string,
  currentDuration: number,
  targetSliderValue: number | null
) {
  return `${control.tag}${control.role ? `[role=${control.role}]` : ""}，范围 ${control.min}-${control.max}，当前 ${currentDuration}s/档位 ${control.value || "未知"}，目标档位 ${targetSliderValue ?? "无法映射"}，原生滑块 ${control.isNative ? "是" : "否"}，方式 ${method}`;
}

async function readVideoSettings(win: BrowserWindow, composerOnly = false): Promise<DoubaoVideoSettings> {
  const controls = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const scope = ${composerOnly} ? document.querySelector('#input-engine-container') : document;
      if (!scope) return [];
      const selector = 'button, [role="button"], [tabindex], [class*="select" i], [class*="trigger" i]' + (${composerOnly} ? ', div, span' : '');
      return Array.from(scope.querySelectorAll(selector)).filter(visible).filter(node => !${composerOnly} ||
        (node.getBoundingClientRect().height <= 70 &&
          !node.closest('[role="menu"], [role="listbox"], [role="option"], [data-popper-placement], [contenteditable="true"]'))).map(element => ({
        text: (element.textContent || '').trim(),
        area: element.getBoundingClientRect().width * element.getBoundingClientRect().height
      }));
    })()
  `, true) as Array<{ text: string; area: number }>;
  const model = controls
    .filter((item) => composerOnly ? /^(?:模型\s*)?Seedance\s+\d+(?:\.\d+)?(?:\s+(?:Fast|Mini|Flash))?\s*[›>]?$/i.test(item.text) : /Seedance/i.test(item.text))
    .sort((a, b) => a.text.length - b.text.length || a.area - b.area)[0]?.text || "";
  const parameter = controls
    .map((item) => ({ ...item, parsed: parseDoubaoVideoParameterText(item.text) }))
    .filter((item) => item.parsed !== null)
    .sort((a, b) => a.area - b.area)[0]?.parsed;
  return {
    model,
    aspectRatio: parameter?.aspectRatio || "",
    duration: parameter?.duration || 0
  };
}

async function clickVisibleText(win: BrowserWindow, labels: string[], exact: boolean, includeDivs = false) {
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const labels = ${JSON.stringify(labels)}.map(value => value.toLowerCase());
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const elements = Array.from(document.querySelectorAll('button, a, [role="button"], [role="option"], [role="menuitem"], [role="tab"], li, [tabindex]' + (${includeDivs} ? ', div' : ''))).filter(visible);
      const matches = elements.filter(element => {
        const text = (element.textContent || element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return labels.some(label => ${exact} ? text === label : text.includes(label));
      }).sort((a, b) => (a.getBoundingClientRect().width * a.getBoundingClientRect().height) - (b.getBoundingClientRect().width * b.getBoundingClientRect().height));
      if (!matches[0]) return null;
      const rect = matches[0].getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `, true) as { x: number; y: number } | null;
  if (!point) return false;
  await clickPoint(win, point.x, point.y);
  return true;
}

async function hasVisibleText(win: BrowserWindow, labels: string[], exact: boolean) {
  return win.webContents.executeJavaScript(`
    (() => {
      const labels = ${JSON.stringify(labels)}.map(value => value.toLowerCase());
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      return Array.from(document.querySelectorAll('button, a, [role="button"], [role="option"], [role="menuitem"], li, [tabindex]')).filter(visible).some(element => {
        const text = (element.textContent || element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return labels.some(label => ${exact} ? text === label : text.includes(label));
      });
    })()
  `, true) as Promise<boolean>;
}

async function clickPoint(win: BrowserWindow, x: number, y: number) {
  win.webContents.sendInputEvent({ type: "mouseMove", x, y });
  win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
  await delay(120);
}

async function countUploadedThumbnails(win: BrowserWindow) {
  return win.webContents.executeJavaScript(`
    (() => {
      const imageComposer = location.pathname === '/chat/create-image' && document.querySelector('#input-engine-container');
      if (imageComposer) {
        return Array.from(imageComposer.querySelectorAll('[data-testid="attachment-image-card"]')).filter(card => {
          const rect = card.getBoundingClientRect(), style = getComputedStyle(card);
          return rect.width >= 32 && rect.height >= 32 && style.visibility === 'visible' && style.display !== 'none'
            && !card.querySelector('[role="progressbar"]')
            && Array.from(card.querySelectorAll('img')).some(image => image.complete && image.naturalWidth > 0);
        }).length;
      }
      const composer = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).find(element => {
        const r = element.getBoundingClientRect(); return r.width > 120 && r.height > 20;
      });
      if (!composer) return 0;
      const composerRect = composer.getBoundingClientRect();
      return Array.from(document.querySelectorAll('img, [style*="background-image"]')).filter(element => {
        const r = element.getBoundingClientRect();
        return r.width >= 32 && r.height >= 32 && r.top < composerRect.bottom && r.bottom > composerRect.top - 260;
      }).length;
    })()
  `, true) as Promise<number>;
}

async function waitForUploadedThumbnail(win: BrowserWindow, previousCount: number) {
  return waitUntil(async () => await countUploadedThumbnails(win) > previousCount, 15_000, 500);
}

async function fillAndConfirmComposer(win: BrowserWindow, prompt: string) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (await fillComposer(win, prompt)) {
      await delay(450);
      if (await composerContains(win, prompt)) return true;
      await delay(500);
      if (await fillComposer(win, prompt)) {
        await delay(450);
        return composerContains(win, prompt);
      }
    }
    await delay(400);
  }
  return false;
}

async function composerContains(win: BrowserWindow, prompt: string) {
  const values = await win.webContents.executeJavaScript(`
    (() => {
      return Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).filter(element => {
        const r = element.getBoundingClientRect();
        const s = getComputedStyle(element);
        return r.width > 120 && r.height > 20 && s.display !== 'none' && s.visibility !== 'hidden';
      }).map(element => element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
        ? element.value
        : (element.innerText || element.textContent || ''));
    })()
  `, true) as string[];
  const expected = normalizeComposerText(prompt);
  return values.some((value) => normalizeComposerText(value) === expected);
}

async function waitUntil(check: () => Promise<boolean>, timeout: number, interval = 300) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await delay(interval);
  }
  return false;
}

async function revealImageInput(win: BrowserWindow) {
  const marked = await win.webContents.executeJavaScript(`
    (() => {
      document.querySelectorAll('[data-doubao-studio-upload]').forEach(element => element.removeAttribute('data-doubao-studio-upload'));
      const markInput = () => {
        const imageComposer = location.pathname === '/chat/create-image' && document.querySelector('#input-engine-container');
        const inputs = Array.from((imageComposer || document).querySelectorAll('input[type="file"]'));
        const target = inputs.filter(input => /image|png|jpe?g|webp/i.test(input.accept || '')).pop() || inputs.pop();
        target?.setAttribute('data-doubao-studio-upload', 'true');
        return Boolean(target);
      };
      if (markInput()) return true;
      const labels = ['首帧', '上传图片', '上传', '参考图', '添加图片'];
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], label'));
      const target = candidates.find(element => {
        const text = (element.textContent || element.getAttribute('aria-label') || '').trim();
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && labels.some(label => text.includes(label));
      });
      target?.click();
      return markInput() || Boolean(target);
    })()
  `, true) as boolean;
  if (marked) return;
  await delay(300);
  await win.webContents.executeJavaScript(`
    (() => {
      if (document.querySelector('input[data-doubao-studio-upload="true"]')) return true;
      const imageComposer = location.pathname === '/chat/create-image' && document.querySelector('#input-engine-container');
      const inputs = Array.from((imageComposer || document).querySelectorAll('input[type="file"]'));
      const target = inputs.filter(input => /image|png|jpe?g|webp/i.test(input.accept || '')).pop() || inputs.pop();
      target?.setAttribute('data-doubao-studio-upload', 'true');
      return Boolean(target);
    })()
  `, true);
}

async function setFileInput(win: BrowserWindow, filePath: string) {
  const debuggerApi = win.webContents.debugger;
  const alreadyAttached = debuggerApi.isAttached();
  if (!alreadyAttached) debuggerApi.attach("1.3");
  try {
    const documentResult = await debuggerApi.sendCommand("DOM.getDocument", { depth: -1, pierce: true }) as { root: { nodeId: number } };
    const selectors = ['input[data-doubao-studio-upload="true"]'];
    for (const selector of selectors) {
      const result = await debuggerApi.sendCommand("DOM.querySelector", {
        nodeId: documentResult.root.nodeId,
        selector
      }) as { nodeId: number };
      if (!result.nodeId) continue;
      await debuggerApi.sendCommand("DOM.setFileInputFiles", { files: [filePath], nodeId: result.nodeId });
      return true;
    }
    return false;
  } finally {
    if (!alreadyAttached && debuggerApi.isAttached()) debuggerApi.detach();
  }
}

async function fillComposer(win: BrowserWindow, prompt: string) {
  if (win.isDestroyed()) return false;
  return win.webContents.executeJavaScript(`
    (() => {
      const selectors = [
        '[contenteditable="true"][class*="editor"]',
        'div[contenteditable="true"]',
        '[contenteditable="true"]',
        'textarea'
      ];
      const candidates = selectors
        .flatMap(selector => Array.from(document.querySelectorAll(selector)))
        .filter(element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 120 && rect.height > 20 && style.visibility !== 'hidden' && style.display !== 'none';
        })
        .sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return (br.width * br.height) - (ar.width * ar.height);
        });
      const element = candidates[0];
      if (!element) return false;
      const value = ${JSON.stringify(prompt)};
      element.focus();
      if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
        const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        setter?.call(element, value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(element);
        selection?.removeAllRanges();
        selection?.addRange(range);
        if (!document.execCommand('insertText', false, value)) element.textContent = value;
        element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      }
      return true;
    })()
  `, true) as Promise<boolean>;
}

interface GenerationSnapshot {
  url: string;
  bodyText: string;
  composerText: string;
  imageUrls: string[];
  imageCandidates: DoubaoImageCandidateSnapshot[];
  videoCardCount: number;
  gateText: string;
  imageGenerating?: boolean;
  assistantReplies?: DoubaoAssistantReply[];
  responseStreaming?: boolean;
}

async function readGenerationSnapshot(win: BrowserWindow, route: "image" | "video"): Promise<GenerationSnapshot> {
  return win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const composer = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).filter(visible).sort((a, b) => {
        const ar = a.getBoundingClientRect(); const br = b.getBoundingClientRect();
        return br.width * br.height - ar.width * ar.height;
      })[0];
      const composerText = composer ? (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement ? composer.value : (composer.innerText || composer.textContent || '')) : '';
      const isImageReply = (${imageReplyText.toString()});
      const controlSelector = 'button, [role="button"], [role="menuitem"], [data-testid]';
      const controls = node => Array.from(node.querySelectorAll(controlSelector));
      const controlLabel = node => ['data-testid', 'aria-label', 'title', 'data-tooltip'].map(attr => node.getAttribute(attr) || '').join(' ');
      const responseStreaming = controls(document).some(node => {
        const label = controlLabel(node);
        return (/停止(?:生成|回答|回复)|stop[_ -]?(?:generat|respond|answer)|chat_input_stop/i.test(label) ||
          (node.matches('button, [role="button"]') && /^(停止生成|停止回答|停止回复)$/.test((node.innerText || '').trim()))) && visible(node);
      });
      const resultMessages = Array.from(document.querySelectorAll('[data-message-role="assistant"], [data-testid="receive_message"]'));
      const imageCandidates = Array.from(document.images).filter(image => {
        const src = image.currentSrc || image.src || '';
        const rect = image.getBoundingClientRect();
        return !image.closest('[data-testid="canvas_panel_container"], [data-testid="image_editor_panel"]') &&
          image.naturalWidth >= 256 && image.naturalHeight >= 256 && rect.width >= 96 && rect.height >= 96 &&
          visible(image) &&
          /^(?:https?:|blob:|data:image)/i.test(src) &&
          (!/^https?:/i.test(src) || !/avatar|emoji|icon|logo|video_dsz|sticker/i.test(new URL(src).pathname));
      }).map(image => {
        const src = image.currentSrc || image.src || '';
        const composerRoot = composer ? composer.closest('form, [class*="input" i], [class*="composer" i], [class*="send" i]') : null;
        const inComposer = Boolean((composerRoot && composerRoot.contains(image)) || image.closest('form, #input-engine-container, [data-testid="attachment-image-card"], [class*="upload-preview" i], [class*="attachment-preview" i]'));
        const message = image.closest('[data-message-role], [data-testid="receive_message"], [data-testid="send_message"]');
        const messageRole = message?.getAttribute('data-message-role');
        let role = messageRole === 'user' || message?.matches('[data-testid="send_message"]') ? 'user'
          : messageRole === 'assistant' || message?.matches('[data-testid="receive_message"]') ? 'assistant' : 'unknown';
        let contextText = message ? message.innerText || '' : '';
        let node = image.parentElement;
        for (let depth = 0; !message && node && depth < 8; depth += 1, node = node.parentElement) {
          const marker = [node.id, node.className, node.getAttribute('data-testid'), node.getAttribute('data-role'), node.getAttribute('data-message-author'), node.getAttribute('aria-label')]
            .filter(value => typeof value === 'string').join(' ').toLowerCase();
          if (role === 'unknown' && /(?:^|[-_ ])user(?:$|[-_ ])|question|sent-message|message-user/.test(marker)) role = 'user';
          if (role === 'unknown' && /assistant|bot|answer|receive|ai-message|message-ai/.test(marker)) role = 'assistant';
          const text = (node.innerText || '').replace(/\\s+/g, ' ').trim();
          if (text && text.length <= 2000 && (role === 'assistant' || !contextText)) contextText = text;
          if (role !== 'unknown') break;
        }
        if (role === 'unknown' && isImageReply(contextText) && image.closest('[data-testid="message_image_content"], [data-testid="mdbox_image"]')) role = 'assistant';
        const grid = image.closest('[data-testid="message_image_content"]');
        const reply = message?.closest('[data-testid="union_message"]') || message;
        const hasCompletionControl = role === 'assistant' && (
          grid?.getAttribute('data-finished') === 'true' ||
          Boolean(reply && controls(reply).some(control => {
            const label = controlLabel(control);
            return /点赞|点踩|重新生成|下载原图|(?:^|[_ -])(?:dislike|regenerate|download|like)(?:$|[_ -])/i.test(label) && visible(control);
          }))
        );
        const box = image.getBoundingClientRect();
        const replyIndex = message ? resultMessages.indexOf(message) : -1;
        const slot = replyIndex < 0 ? undefined : [replyIndex, box.left, box.top, box.width, box.height].map(Math.round);
        const topImage = replyIndex >= 0 && document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          .find(node => node.tagName === 'IMG' && node.naturalWidth >= 256 && node.naturalHeight >= 256);
        return { url: src, role, inComposer, contextText, hasCompletionControl, slot, front: topImage === image,
          isGenerating: grid?.getAttribute('data-finished') === 'false' };
      });
      const imageUrls = imageCandidates.map(item => item.url).filter((value, index, values) => value && values.indexOf(value) === index);
      return {
        url: location.href,
        bodyText: document.body.innerText || '',
        gateText: Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], [role="alert"], [class*="captcha" i], iframe[src*="captcha" i]'))
          .filter(visible).map(element => element.matches('iframe[src*="captcha" i]') ? '人机验证' : element.innerText || element.getAttribute('aria-label') || '').join('\\n'),
        composerText,
        assistantReplies: Array.from(document.querySelectorAll(
          '[data-message-role="assistant"], [data-testid="receive_message"]'
        )).filter(node => visible(node) && !node.closest('#input-engine-container, [data-testid="canvas_panel_container"]'))
          .slice(-12).map(node => ({
            id: node.getAttribute('data-message-id') || node.querySelector('[data-message-id]')?.getAttribute('data-message-id') || '',
            selector: node.getAttribute('data-message-role') === 'assistant' ? '[data-message-role="assistant"]' : '[data-testid="receive_message"]',
            text: (node.innerText || '').trim().slice(-4000)
          })).filter(reply => reply.text),
        imageUrls,
        imageCandidates,
        responseStreaming,
        imageGenerating: ${route === "image"} && responseStreaming,
        videoCardCount: document.querySelectorAll('[class*="block-video"]').length
      };
    })()
  `, true) as Promise<GenerationSnapshot>;
}

async function verifyBeforeSubmit(win: BrowserWindow, options: GenerationMonitorOptions) {
  if (!await composerContains(win, options.prompt)) throw new Error("自动生成已拦截：提示词回读不一致");
  if (options.route === "image") {
    const expected = doubaoAspectRatio(options.imageAspectRatio || "");
    const actual = doubaoAspectRatio(await readImageAspectRatio(win));
    if (!expected || actual !== expected) throw new Error(`自动生成已拦截：图片比例为 ${actual || "未识别"}，应为 ${expected || "未设置"}`);
    if (options.expectedReferenceCount && await countUploadedThumbnails(win) < options.expectedReferenceCount) {
      throw new Error("自动生成已拦截：参考图缩略图数量与任务不符");
    }
    return;
  }
  if (!options.videoSettings) throw new Error("自动生成已拦截：缺少视频参数");
  const mode = await readCreationTabs(win, "video");
  if (!isCreationPage(win.webContents.getURL()) || !mode.target || !(mode.selected || mode.videoPlaceholder)) {
    throw new Error("自动生成已拦截：当前不在「AI 创作 → 视频」，请重新打开任务");
  }
  const mismatches = compareDoubaoVideoSettings(options.videoSettings, await readVideoSettings(win, true));
  if (mismatches.length) throw new Error(`自动生成已拦截：${mismatches.join("；")}`);
  if (options.expectsFirstFrame && await countUploadedThumbnails(win) < 1) {
    throw new Error("自动生成已拦截：没有回读到首帧缩略图");
  }
}

async function clickGenerateButton(win: BrowserWindow, expectedVideoModel?: string) {
  win.webContents.focus();
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const send = '[data-testid="chat_input_send_button"]';
      const selector = send + ', .send-btn-wrapper button, button[aria-label="发送"], button[aria-label="生成"]';
      const creation = (${isDoubaoCreationPage.toString()})(location.href);
      const composer = document.querySelector('#input-engine-container');
      const expectedModel = ${JSON.stringify(expectedVideoModel ?? "")};
      if (expectedModel) {
        if (!creation || !composer || !visible(composer)) return null;
        const mode = (${inspectCreationTabs.toString()})('video', false);
        if (!mode.target || !(mode.selected || mode.videoPlaceholder)) return null;
        const normalizeModel = (${normalizedModelName.toString()});
        if (!Array.from(composer.querySelectorAll('button, [role="button"], [tabindex], div, span')).some(node =>
          visible(node) && node.getBoundingClientRect().height <= 70 && !node.closest('[role="menu"], [role="listbox"], [role="option"], [data-popper-placement], [contenteditable="true"]') &&
          normalizeModel(node.textContent || '') === normalizeModel(expectedModel))) return null;
      }
      const scope = composer && visible(composer) ? composer : document;
      const candidates = Array.from(scope.querySelectorAll(creation && scope === document ? send : selector)).filter(element => {
        if (!visible(element) || element.closest(':disabled, [aria-disabled="true"], [data-disabled]:not([data-disabled="false"])')) return false;
        const r = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      });
      const target = candidates.find(element => element.matches(send)) || candidates.at(-1);
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()
  `, true) as { x: number; y: number } | null;
  if (!point) return false;
  await clickPoint(win, point.x, point.y);
  return true;
}

async function retryRejectedGeneration(win: BrowserWindow, prompt: string) {
  if (await clickLatestVisibleText(win, ["重新生成", "重新尝试", "再试一次", "重试"])) {
    await delay(500);
    return true;
  }
  if (!await fillAndConfirmComposer(win, prompt)) return false;
  return clickGenerateButton(win);
}

async function clickLatestVisibleText(win: BrowserWindow, labels: string[]) {
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const labels = ${JSON.stringify(labels)}.map(value => value.replace(/\\s+/g, '').toLowerCase());
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const matches = Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], [tabindex]')).filter(element => {
        if (!visible(element) || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
        const text = (element.textContent || element.getAttribute('aria-label') || element.getAttribute('title') || '').replace(/\\s+/g, '').toLowerCase();
        return labels.some(label => text === label || text.includes(label));
      }).sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      const element = matches[0];
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `, true) as { x: number; y: number } | null;
  if (!point) return false;
  await clickPoint(win, point.x, point.y);
  return true;
}

function throwIfGenerationRejected(baseline: GenerationSnapshot, current: GenerationSnapshot) {
  const responseText = detectDoubaoRejection(baseline.bodyText, current.bodyText);
  const hasNewImage = newGeneratedImageUrls(new Set(baseline.imageUrls), current.imageCandidates).length > 0;
  const hasNewVideo = current.videoCardCount > baseline.videoCardCount;
  if (responseText && !hasNewImage && !hasNewVideo) throw new GenerationRejectedError(responseText, current);
}

async function waitForGenerationStart(
  win: BrowserWindow,
  baseline: GenerationSnapshot,
  route: "image" | "video",
  timeout: number,
  shouldCancel?: () => boolean
) {
  return waitUntil(async () => {
    if (shouldCancel?.()) throw new Error("已取消重新生图");
    if (win.isDestroyed()) throw new Error("豆包窗口已关闭");
    const current = await readGenerationSnapshot(win, route);
    throwIfGenerationRejected(baseline, current);
    const failure = generationFailure(newPageText(current, baseline));
    if (failure) throw new Error(failure);
    const composerCleared = normalizeComposerText(current.composerText) === "" && normalizeComposerText(baseline.composerText) !== "";
    const progress = route === "image"
      ? current.imageGenerating || /正在生成图片|图片生成中|已生成图片/.test(current.bodyText) ||
        completedImageUrls(baseline.imageUrls, current.imageCandidates, false, newPageText(current, baseline)).length > 0
      : /大约需要\s*\d+\s*[-–—至]\s*\d+\s*分钟|视频生成好后|视频生成中|你的视频生成好了/.test(current.bodyText);
    return current.url !== baseline.url || composerCleared || progress;
  }, timeout, 1_000);
}

const VIDEO_CONFIRMATION_TIMEOUT_MS = 90_000;

async function waitForVideoGenerationStart(
  win: BrowserWindow,
  baseline: GenerationSnapshot,
  options: GenerationMonitorOptions,
  autoClick: boolean,
  log: (event: string, details: Record<string, unknown>) => void
) {
  const baselineReplies = baseline.assistantReplies ?? [];
  let confirmationAttemptedAt: number | undefined;
  let lastNotice = "";
  const startedAt = Date.now();
  while (true) {
    if (options.shouldCancel?.()) throw new Error("已取消视频生成");
    if (win.isDestroyed()) throw new Error("豆包窗口已关闭");
    await dismissKnownPromos(win);
    const current = await readGenerationSnapshot(win, "video");
    const reply = newDoubaoAssistantReply(current.url, current.assistantReplies ?? [], baselineReplies);
    const confirmation = reply && videoConfirmationKind(reply.text);
    if (reply && confirmation && lastNotice !== confirmation) {
      log("video_confirmation_detected", {
        kind: confirmation, selector: reply.selector, messageId: reply.id, responseLength: reply.text.length
      });
      lastNotice = confirmation;
    }

    if (confirmation === "safety" || /人机验证|验证码|安全确认|素材授权|请先登录/.test(current.gateText)) {
      options.onProgress?.("waiting", "请在豆包完成安全确认");
      await delay(1_000);
      continue;
    }

    const generatingReply = reply?.text ?? "";
    const rejection = reply && !confirmation && detectDoubaoRejection("", reply.text);
    const generationStarted = !rejection && videoGenerationInProgress(generatingReply);
    if (current.videoCardCount > baseline.videoCardCount || (generationStarted && !confirmation)) return true;

    if (reply && confirmation === "generation" && !confirmationAttemptedAt) {
      if (!autoClick) {
        options.onProgress?.("waiting", "等待在豆包确认");
      } else if (!current.responseStreaming && normalizeComposerText(current.composerText) === "") {
        const message = "确认生成";
        options.onProgress?.("waiting", "豆包要求确认，自动补发一次");
        if (!await fillAndConfirmComposer(win, message)) {
          throw new Error("豆包要求确认生成，但未能填写确认消息");
        }
        const beforeClick = await readGenerationSnapshot(win, "video");
        const latestReply = newDoubaoAssistantReply(beforeClick.url, beforeClick.assistantReplies ?? [], baselineReplies);
        if (/人机验证|验证码|安全确认|素材授权|请先登录/.test(beforeClick.gateText) ||
            doubaoConversationId(beforeClick.url) !== doubaoConversationId(current.url) ||
            normalizeComposerText(beforeClick.composerText) !== message ||
            beforeClick.responseStreaming || latestReply?.text !== reply.text || latestReply?.id !== reply.id ||
            beforeClick.videoCardCount > current.videoCardCount) {
          throw new Error("确认生成前页面状态发生变化，请核对原对话");
        }
        if (!await clickGenerateButton(win)) {
          throw new Error("豆包要求确认生成，但未找到可点击的确认消息发送按钮");
        }
        confirmationAttemptedAt = Date.now();
        log("video_confirmation_sent", { selector: reply.selector, messageId: reply.id });
        options.onProgress?.("waiting", "已补发确认，等待豆包开始生成");
      }
    } else if (rejection && !current.responseStreaming) {
      throw new GenerationRejectedError(rejection, current);
    }

    if (confirmationAttemptedAt && Date.now() - confirmationAttemptedAt >= VIDEO_CONFIRMATION_TIMEOUT_MS) {
      throw new Error("已补发一次「确认生成」，豆包仍未开始生成，请检查原对话");
    }
    const elapsedMinutes = Math.floor((Date.now() - startedAt) / 60_000);
    if (elapsedMinutes >= 30 && lastNotice !== "尚未确认开始，继续监听") {
      options.onProgress?.("waiting", "尚未确认开始，继续监听");
      lastNotice = "尚未确认开始，继续监听";
    }
    await delay(1_000);
  }
}

async function waitForGenerationCompletion(
  win: BrowserWindow,
  baseline: GenerationSnapshot,
  route: "image" | "video",
  onProgress?: GenerationMonitorOptions["onProgress"],
  shouldCancel?: () => boolean,
  onImageDetected?: (snapshot: GenerationSnapshot, urls: string[]) => void
) {
  const startedAt = Date.now();
  let expectedMinutes = 0;
  let lastProgressMinute = -1;
  let lastExpectedMinutes = -1;
  let overdueReported = false;
  const beforeImages = new Set(baseline.imageUrls);
  let pendingImages: { key: string; since: number } | undefined;
  while (true) {
    if (shouldCancel?.()) throw new Error("已取消重新生图");
    if (win.isDestroyed()) throw new Error("豆包窗口已关闭");
    const current = await readGenerationSnapshot(win, route);
    const failure = generationFailure(newPageText(current, baseline));
    if (failure && route === "image") throw new Error(failure);
    if (route === "image") {
      const replyText = newPageText(current, baseline);
      const generating = Boolean(current.imageGenerating) || /^(?:正在生成(?:图片|图像)?[.…。 ]*|(?:图片|图像)?生成中[.…。 ]*|停止生成)$/m.test(replyText);
      const imageUrls = completedImageUrls(beforeImages, current.imageCandidates, generating, replyText);
      const key = imageUrls.map(stableImageUrl).sort().join("\n");
      if (!key) pendingImages = undefined;
      else if (pendingImages?.key !== key) pendingImages = { key, since: Date.now() };
      else if (Date.now() - pendingImages.since >= 2_000) {
        onImageDetected?.(current, imageUrls);
        return { ...current, imageUrls };
      }
    }
    if (route === "video" && current.videoCardCount > baseline.videoCardCount && /视频生成好了|视频已生成|视频生成完成|视频(?:生成)?任务(?:已完成|生成成功)/.test(newPageText(current, baseline))) {
      return current;
    }
    if (route === "video") {
      expectedMinutes = parseExpectedVideoWaitMinutes(current.bodyText) || expectedMinutes;
      const elapsedMinutes = Math.floor((Date.now() - startedAt) / 60_000);
      if (failure) onProgress?.("waiting", `${failure.replace("豆包报告生成失败：", "豆包提示：")} · 仍在继续监听`);
      else if (elapsedMinutes !== lastProgressMinute || expectedMinutes !== lastExpectedMinutes) {
        const estimate = expectedMinutes ? `预计 ${expectedMinutes} 分钟 · ` : "";
        onProgress?.("started", `${estimate}已等 ${elapsedMinutes} 分钟`);
        lastProgressMinute = elapsedMinutes;
        lastExpectedMinutes = expectedMinutes;
      }
      const overdueMinutes = Math.max(30, expectedMinutes * 2);
      if (elapsedMinutes >= overdueMinutes && !overdueReported) {
        onProgress?.("waiting", "可能仍在生成，请去豆包查看 · 工作台继续监听");
        overdueReported = true;
      }
    } else {
      const elapsedMinutes = Math.floor((Date.now() - startedAt) / 60_000);
      if (elapsedMinutes >= 8 && !overdueReported) {
        onProgress?.("waiting", "已超过 8 分钟，仍在监听豆包出图");
        overdueReported = true;
      }
    }
    await delay(route === "image" ? (pendingImages ? 500 : 1_500) : 3_000);
  }
}

function imageRoleCounts(candidates: DoubaoImageCandidateSnapshot[]) {
  return candidates.reduce<Record<string, number>>((counts, candidate) => {
    counts[candidate.role] = (counts[candidate.role] || 0) + 1;
    if (candidate.inComposer) counts.composer = (counts.composer || 0) + 1;
    return counts;
  }, {});
}

function generationFailure(bodyText: string) {
  const match = /(视频|图片)?(?:生成)?(?:失败|未通过审核|审核未通过|涉嫌违规|内容违规|请求失败|出错了)/.exec(bodyText.slice(-6_000));
  return match ? `豆包报告生成失败：${match[0]}` : "";
}

function newPageText(current: GenerationSnapshot, baseline: GenerationSnapshot) {
  const previous = new Set(baseline.bodyText.split(/\r?\n/).map(line => line.trim()));
  return current.bodyText.split(/\r?\n/).filter(line => !previous.has(line.trim())).join("\n").slice(-6_000);
}

async function openLatestVideoPreview(win: BrowserWindow) {
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const preview = Array.from(document.querySelectorAll('video')).some(video => {
        const rect = video.getBoundingClientRect();
        return !video.closest('[class*="block-video"]') && rect.width > 120 && rect.height > 80
          && video.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      });
      if (preview) return { alreadyOpen: true, x: 0, y: 0 };
      const cards = Array.from(document.querySelectorAll('[class*="block-video"]'));
      const element = cards[cards.length - 1];
      if (!element) return null;
      element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      return { alreadyOpen: false, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `, true) as { alreadyOpen: boolean; x: number; y: number } | null;
  if (!point) throw new Error("已检测到视频完成，但没有找到最新视频卡片");
  if (point.alreadyOpen) return;
  win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
  await delay(500);
  await clickPoint(win, point.x, point.y);
  await waitUntil(async () => {
    await pauseAndMuteVideos(win);
    return win.webContents.executeJavaScript(`
      (() => Array.from(document.querySelectorAll('video')).some(video => {
        const rect = video.getBoundingClientRect();
        return rect.width > 120 && rect.height > 80;
      }))()
    `, true) as Promise<boolean>;
  }, 15_000, 400);
}

async function pauseAndMuteVideos(win: BrowserWindow) {
  await win.webContents.executeJavaScript(`
    (() => {
      document.querySelectorAll('video').forEach(video => {
        video.muted = true;
        video.pause();
        video.removeAttribute('autoplay');
        video.loop = false;
      });
    })()
  `, true);
}

async function revealLatestVideoControls(win: BrowserWindow) {
  const point = await win.webContents.executeJavaScript(`
    (() => {
      const videos = Array.from(document.querySelectorAll('video')).map(video => {
        const rect = video.getBoundingClientRect();
        const style = getComputedStyle(video);
        return { rect, visible: rect.width > 120 && rect.height > 80 && style.display !== 'none' && style.visibility !== 'hidden' };
      }).filter(item => item.visible).sort((a, b) => (b.rect.width * b.rect.height) - (a.rect.width * a.rect.height));
      const video = videos[0]?.rect;
      return video ? { x: Math.round(video.left + video.width / 2), y: Math.round(video.top + Math.min(video.height / 2, 120)) } : null;
    })()
  `, true) as { x: number; y: number } | null;
  if (point) win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
}

async function clickOfficialDownloadControl(win: BrowserWindow, onStarted: () => boolean) {
  const labelledPoint = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const describe = element => [
        element.textContent,
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.getAttribute('data-tooltip'),
        element.getAttribute('data-testid'),
        typeof element.className === 'string' ? element.className : '',
        ...Array.from(element.querySelectorAll('svg, use, path')).flatMap(node => [node.getAttribute('aria-label'), node.getAttribute('title'), node.getAttribute('data-icon'), node.getAttribute('href'), node.getAttribute('xlink:href')])
      ].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
      const videos = Array.from(document.querySelectorAll('video')).filter(visible).map(video => video.getBoundingClientRect());
      const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex], [data-testid*="download" i], [class*="download" i]')).filter(visible).map(element => {
        const label = describe(element);
        const rect = element.getBoundingClientRect();
        const nearVideo = videos.some(video => rect.left >= video.left - 120 && rect.left <= video.right + 180 && rect.top >= video.top - 140 && rect.top <= video.bottom + 80);
        const previewScore = rect.left > innerWidth * .5 ? 20 : 0;
        const topScore = rect.top < 280 ? 10 : 0;
        return { label, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), area: rect.width * rect.height, score: (nearVideo ? 100 : 0) + previewScore + topScore };
      }).filter(item => item.score >= 100 && /下载|download/i.test(item.label) && !/下载豆包|下载电脑版|desktop/i.test(item.label)).sort((a, b) => b.score - a.score || a.area - b.area);
      return candidates[0] || null;
    })()
  `, true) as { x: number; y: number } | null;
  if (labelledPoint) {
    await clickPoint(win, labelledPoint.x, labelledPoint.y);
    await delay(600);
    if (!onStarted() && await hasVisibleText(win, ["下载原片"], true)) await clickVisibleText(win, ["下载原片"], true);
    return true;
  }

  const candidates = await win.webContents.executeJavaScript(`
    (() => {
      const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width >= 16 && r.height >= 16 && r.width <= 72 && r.height <= 72 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const videos = Array.from(document.querySelectorAll('video')).filter(video => { const r = video.getBoundingClientRect(); return r.width > 120 && r.height > 80; }).map(video => video.getBoundingClientRect());
      return Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex]')).filter(visible).map(element => {
        const rect = element.getBoundingClientRect();
        const nearVideo = videos.some(video => rect.left >= video.left - 120 && rect.left <= video.right + 180 && rect.top >= video.top - 140 && rect.top <= video.bottom + 80);
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), score: (nearVideo ? 100 : 0) + (rect.left > innerWidth * .55 ? 20 : 0) + (rect.top < 280 ? 10 : 0) };
      }).filter(item => item.score >= 100).sort((a, b) => b.score - a.score).slice(0, 24);
    })()
  `, true) as Array<{ x: number; y: number }>;
  for (const candidate of candidates) {
    win.webContents.sendInputEvent({ type: "mouseMove", x: candidate.x, y: candidate.y });
    await delay(350);
    const tooltip = await win.webContents.executeJavaScript(`
      (() => {
        const visible = element => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
        return Array.from(document.querySelectorAll('[role="tooltip"], [class*="tooltip" i], [class*="popper" i]')).filter(visible).map(element => element.textContent || '').join(' ').replace(/\\s+/g, ' ').trim();
      })()
    `, true) as string;
    if (/下载|download/i.test(tooltip)) {
      await clickPoint(win, candidate.x, candidate.y);
      return true;
    }
  }
  return false;
}

type DownloadDiagnostic = (
  level: "info" | "warn" | "error",
  event: string,
  details?: Record<string, unknown>
) => void;

async function downloadOfficialOriginal(
  win: BrowserWindow,
  outputFolder: string,
  baseName: string,
  onDiagnostic?: DownloadDiagnostic
): Promise<DownloadedGenerationCandidate> {
  mkdirSync(outputFolder, { recursive: true });
  const finalPath = uniqueDownloadPath(path.join(outputFolder, `${baseName}.mp4`));
  try {
    await openLatestVideoPreview(win);
    await pauseAndMuteVideos(win);
    const first = await runOfficialDownloadWithRetry(win, `${finalPath}.attempt1.mp4`, "primary", onDiagnostic);
    let selected = first;
    if (videoSourceHasWatermark(first.sourceUrl)) {
      try {
        selected = await runOfficialDownloadWithRetry(win, `${finalPath}.attempt2.mp4`, "unwatermarked_retry", onDiagnostic);
      } catch (error) {
        onDiagnostic?.("warn", "video_unwatermarked_retry_unavailable", { message: errorMessage(error) });
      }
    }
    for (const attempt of [first, selected]) {
      if (attempt.filePath !== selected.filePath && existsSync(attempt.filePath)) unlinkSync(attempt.filePath);
    }
    if (!existsSync(selected.filePath) || statSync(selected.filePath).size <= 0) throw new Error("官方下载完成但文件校验失败，下载页已保留");
    renameSync(selected.filePath, finalPath);
    await pauseAndMuteVideos(win);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await delay(250);
    return { sourceUrl: selected.sourceUrl, filePath: finalPath, hasWatermark: videoSourceHasWatermark(selected.sourceUrl) };
  } catch (error) {
    await pauseAndMuteVideos(win).catch(() => undefined);
    onDiagnostic?.("error", "video_download_failed_after_retries", { message: errorMessage(error) });
    throw error;
  }
}

async function runOfficialDownloadWithRetry(
  win: BrowserWindow,
  savePath: string,
  phase: "primary" | "unwatermarked_retry",
  onDiagnostic?: DownloadDiagnostic
) {
  const waits = [1_200, 2_500, 4_000];
  let lastError: unknown = new Error("没有识别到豆包视频下载入口");
  for (let index = 0; index < waits.length; index += 1) {
    const attempt = index + 1;
    onDiagnostic?.("info", "video_download_attempt_started", { phase, attempt, maxAttempts: waits.length, waitMilliseconds: waits[index] });
    await pauseAndMuteVideos(win);
    await revealLatestVideoControls(win);
    await delay(waits[index]);
    try {
      const result = await runOfficialDownloadAttempt(win, savePath);
      onDiagnostic?.("info", "video_download_attempt_succeeded", { phase, attempt });
      return result;
    } catch (error) {
      lastError = error;
      onDiagnostic?.("warn", "video_download_attempt_failed", { phase, attempt, message: errorMessage(error) });
      await pauseAndMuteVideos(win).catch(() => undefined);
    }
  }
  throw new Error(`自动等待并重试 ${waits.length} 次后仍未完成官方下载：${errorMessage(lastError)}`);
}

function inspectPromoClose() {
    const visible = (node: Element) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.visibility === "visible" && style.display !== "none" &&
            !node.closest('[aria-hidden="true"], [hidden], [inert]');
    };
    const closeControl = 'button, [role="button"], [aria-label], [title], [data-testid], [class*="close" i], [tabindex]';
    for (const heading of document.querySelectorAll('h1,h2,h3,h4,[role="heading"],div,span,p')) {
        const title = heading.textContent?.replace(/\s+/g, "") || "";
        const canvas = title === "在画布中自由编辑";
        const desktop = /^下载(?:豆包)?(?:电脑版|桌面版)(?:使用完整功能|使用全部功能)?$/.test(title);
        if ((!canvas && !desktop) || !visible(heading))
            continue;
        for (let panel = heading.parentElement, depth = 0; panel && panel !== document.body && depth < 8; panel = panel.parentElement, depth++) {
            if (panel.matches('main, #input-engine-container, [data-message-role], [data-testid="receive_message"]'))
                break;
            const content = ((panel as HTMLElement).innerText || "").replace(/\s+/g, "");
            if (canvas ? !content.includes("打开画布") : !/使用(?:完整|全部)功能/.test(content)) continue;
            const bounds = panel.getBoundingClientRect();
            if (bounds.width < 220 || bounds.height < 150) continue;
            if (desktop) {
                const later = Array.from(panel.querySelectorAll<HTMLElement>(closeControl)).find(node =>
                    visible(node) && /^(?:下次提醒我|下次再说)$/.test(node.innerText?.trim()));
                if (later) {
                    const rect = later.getBoundingClientRect();
                    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
                    if (later.contains(document.elementFromPoint(x, y))) return { x, y };
                }
            }
            const candidates = Array.from(panel.querySelectorAll(closeControl)).filter(node => {
                if (!visible(node)) return false;
                const rect = node.getBoundingClientRect();
                return rect.width <= 65 && rect.height <= 65 && rect.top >= bounds.top - 16 &&
                    rect.top <= bounds.top + 64 && rect.right >= bounds.right - 75 && rect.right <= bounds.right + 16;
            });
            for (const node of candidates) {
                const label = [(node as HTMLElement).innerText, node.getAttribute("aria-label"), node.getAttribute("title")].map(value => value?.trim());
                const marker = [node.getAttribute("data-testid"), node.getAttribute("class")].join(" ");
                if (!label.some(value => /^(?:×|✕|✖|X|关闭(?:弹窗)?|close)$/i.test(value || "")) &&
                    !/(?:^|[ _-])close(?:$|[ _-])/i.test(marker) && !node.querySelector("svg")) continue;
                const rect = node.getBoundingClientRect();
                const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
                if (node.contains(document.elementFromPoint(x, y))) return { x, y };
            }
        }
    }
    return null;
}
async function dismissKnownPromos(win: BrowserWindow) {
    const point = await win.webContents.executeJavaScript(`(${inspectPromoClose.toString()})()`, true);
    if (point) {
      await clickPoint(win, point.x, point.y);
      await delay(300);
    }
}
function locateGeneratedImageCard(expected: string, previewSelector: string, imageKey: (value: string) => string) {
    const dialog = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-slot="dialog-overlay"]';
    const composer = '#input-engine-container';
    const excluded = previewSelector + ', ' + dialog + ', ' + composer +
        ', [data-message-role="user"], [data-testid="send_message"]';
    const isCardImage = (node: Element) => {
        const rect = node.getBoundingClientRect();
        return rect.width >= 96 && rect.height >= 96;
    };
    const matches = Array.from(document.images).filter(node =>
        !node.closest(excluded) && isCardImage(node) && imageKey(node.currentSrc || node.src) === expected);
    if (!matches.length) return null;
    const replySelector = '[data-message-role="assistant"], [data-testid="receive_message"]';
    const imageScope = '[data-testid="mdbox_image"], [data-testid="message_image_content"], figure, picture';
    const ordered = matches.reverse().sort((a, b) => Number(Boolean(b.closest(replySelector))) - Number(Boolean(a.closest(replySelector))));
    let failure: Extract<ReturnType<typeof inspectPoint>, { blocked: true }> | undefined;
    for (const image of ordered) {
        image.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const rect = image.getBoundingClientRect();
        const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.left + rect.width);
        const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.top + rect.height);
        if (right - left < 32 || bottom - top < 32) continue;
        for (const [u, v] of [[.5, .5], [.32, .45], [.68, .55], [.5, .32], [.5, .68]]) {
            const x = Math.round(left + (right - left) * u), y = Math.round(top + (bottom - top) * v);
            const result = inspectPoint(image, rect, x, y);
            if (!("blocked" in result)) return result;
            if (!failure) failure = result;
            if (result.reason === "dialog_overlay" || result.reason === "composer_overlay") return result;
        }
    }
    return failure ?? { blocked: true as const, reason: "image_outside_viewport", hit: null };

    function inspectPoint(image: HTMLImageElement, rect: DOMRect, x: number, y: number) {
        const stack = document.elementsFromPoint(x, y);
        const hit = stack[0];
        const blocked = (reason: string) => ({ blocked: true as const, reason, hit: hit ? {
            tagName: hit.tagName,
            className: (hit.getAttribute("class") || "").slice(0, 200),
            dataTestId: (hit.getAttribute("data-testid") || "").slice(0, 160),
            textContent: (hit.textContent || "").trim().replace(/\s+/g, " ").slice(0, 160),
            targetInStack: stack.includes(image), stackDepth: stack.length,
            targetSize: [Math.round(rect.width), Math.round(rect.height)],
            hitSize: [Math.round(hit.getBoundingClientRect().width), Math.round(hit.getBoundingClientRect().height)],
            sameReply: Boolean(image.closest(replySelector) && image.closest(replySelector) === hit.closest(replySelector))
        } : null });
        if (!hit) return blocked("empty_hit_stack");
        if (hit.closest(dialog)) return blocked("dialog_overlay");
        if (hit.closest(composer)) return blocked("composer_overlay");
        // An edit-named card or a decorative overlay is not an action control.
        const control = hit.closest('button, a, [role="button"], [role="menuitem"]');
        if (control && [
            control.getAttribute("aria-label"), control.getAttribute("title"),
            control.getAttribute("data-testid"), control.textContent
        ].some(label => /^(?:下载(?:原图|图片)?|保存(?:原图|图片)?|删除(?:图片)?|关闭(?:弹窗|预览)?|[×✕✖])$|(?:^|[^a-z])(?:download|save|delete|close)(?:[^a-z]|$)/i.test((label || "").trim()))) {
            return blocked("action_control");
        }
        if (hit.closest(excluded)) return blocked("excluded_overlay");
        // Inline replies can render a placeholder and a full-resolution IMG in one visual slot.
        // The IMG with pointer-events:none never appears in elementsFromPoint.
        const foreground = stack.find((node): node is HTMLImageElement => node.tagName === "IMG" && isCardImage(node));
        if (foreground && foreground !== image) {
            const sameSource = imageKey(foreground.currentSrc || foreground.src) === expected;
            const other = foreground.getBoundingClientRect();
            const sameSlot = ["left", "top", "width", "height"].every(key => Math.abs(other[key as "left" | "top" | "width" | "height"] - rect[key as "left" | "top" | "width" | "height"]) <= 4);
            const group = image.closest(imageScope);
            const sameCard = (group && group.contains(foreground)) ||
                (image.parentElement && image.parentElement === foreground.parentElement);
            const sameReply = image.closest(replySelector) && image.closest(replySelector) === foreground.closest(replySelector);
            if (foreground.closest(excluded) || !(sameSource || (sameSlot && (sameCard || sameReply))))
                return blocked("different_image_at_point");
            return { x, y };
        }
        if (stack.includes(image)) return { x, y };
        const wrapper = image.closest(imageScope) || image.parentElement;
        if (wrapper && wrapper.contains(hit) && !wrapper.matches('main, body, [data-message-role], [data-testid="receive_message"]') &&
            Array.from(wrapper.querySelectorAll("img")).filter(isCardImage).every(node => {
                const box = node.getBoundingClientRect();
                return Math.abs(box.left - rect.left) <= 4 && Math.abs(box.top - rect.top) <= 4 &&
                    Math.abs(box.width - rect.width) <= 4 && Math.abs(box.height - rect.height) <= 4;
            })) return { x, y };
        const inlineReply = image.closest(replySelector);
        if (inlineReply && inlineReply.contains(hit) && !hit.closest("a, input, textarea, [role='menu'], [contenteditable='true']")) {
            const bounds = hit.getBoundingClientRect();
            if (["left", "top", "width", "height"].every(key => Math.abs(bounds[key as "left" | "top" | "width" | "height"] - rect[key as "left" | "top" | "width" | "height"]) <= 4))
                return { x, y };
        }
        return blocked("target_image_missing_from_hit_stack");
    }
}
async function downloadOfficialImage(
  win: BrowserWindow, candidateUrl: string, outputFolder: string, baseName: string,
  onBlocked?: (details: { reason: string; hit: { tagName: string; className: string; dataTestId: string; textContent: string } | null }) => void
) {
  await dismissKnownPromos(win);
  const previewSelector = '[data-testid="image_editor_panel"], [data-testid="canvas_panel_container"][data-visible="true"]';
  const previewOpen = () => win.webContents.executeJavaScript(`
    Array.from(document.querySelectorAll(${JSON.stringify(previewSelector)})).some(node => {
      const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
      return rect.width > 0 && rect.height > 0 && style.visibility === 'visible' && style.display !== 'none';
    })
  `, true) as Promise<boolean>;

  if (await previewOpen()) {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    if (!await waitUntil(async () => !await previewOpen(), 1_500, 200)) {
      const close = await win.webContents.executeJavaScript(`
        (() => {
          const panel = document.querySelector('[data-testid="image_editor_panel"]');
          const save = panel?.querySelector('[data-testid="edit_image_download_button"]');
          if (!save) return null;
          const anchor = save.getBoundingClientRect();
          const controls = Array.from(panel.querySelectorAll('button, [role="button"]')).map(node => node.getBoundingClientRect());
          const last = controls.filter(rect => rect.width > 0 && rect.height > 0 && rect.left > anchor.right &&
            Math.abs(rect.top + rect.height / 2 - anchor.top - anchor.height / 2) <= 10).at(-1);
          return last ? { x: Math.round(last.left + last.width / 2), y: Math.round(last.top + last.height / 2) } : null;
        })()
      `, true) as { x: number; y: number } | null;
      if (close) await clickPoint(win, close.x, close.y);
      if (!await waitUntil(async () => !await previewOpen(), 3_000, 250)) {
        throw new Error("上一个图片预览仍打开，请关闭后检查官方下载");
      }
    }
  }

  const card = await win.webContents.executeJavaScript(
    `(${locateGeneratedImageCard.toString()})(${JSON.stringify(stableImageUrl(candidateUrl))}, ${JSON.stringify(previewSelector)}, (${stableImageUrl.toString()}))`, true
  ) as ReturnType<typeof locateGeneratedImageCard>;
  if (!card) throw new Error("已识别出图，但找不到此次生成的图片卡片，豆包页面已保留");
  if ("blocked" in card) {
    onBlocked?.({ reason: card.reason, hit: card.hit });
    throw new Error("已找到此次生成的图片卡片，但点击位置被其他控件或弹窗遮挡，豆包页面已保留");
  }
  await clickPoint(win, card.x, card.y);

  const saveButton = '[data-testid="image_editor_panel"] [data-testid="edit_image_download_button"]';
  const findSave = () => win.webContents.executeJavaScript(`
    (() => {
      const node = document.querySelector(${JSON.stringify(saveButton)});
      if (!node || node.matches(':disabled, [aria-disabled="true"]')) return null;
      const rect = node.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      return rect.width && rect.height && node.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()
  `, true) as Promise<{ x: number; y: number } | null>;
  await waitUntil(async () => Boolean(await findSave()), 12_000, 300);
  const save = await findSave();
  if (!save) throw new Error("已打开候选图，但没有找到豆包官方「保存」按钮，豆包页面已保留");

  const temporaryPath = uniqueDownloadPath(path.join(outputFolder, `${baseName}.download`));
  const download = await captureOfficialDownload(win, temporaryPath,
    item => /^image\/(?:png|jpeg|webp)(?:$|;)/i.test(item.getMimeType()) || /\.(?:png|jpe?g|webp)$/i.test(item.getFilename()),
    async () => { await clickPoint(win, save.x, save.y); return true; },
    async onStarted => {
      const retry = await findSave();
      if (retry && !onStarted()) await clickPoint(win, retry.x, retry.y);
    });
  const bytes = readFileSync(download.filePath);
  const extension = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? ".png"
    : bytes.subarray(0, 3).toString("hex") === "ffd8ff" ? ".jpg"
    : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? ".webp" : "";
  const image = extension ? nativeImage.createFromBuffer(bytes) : nativeImage.createEmpty();
  const { width, height } = image.getSize();
  if (!extension || image.isEmpty() || width < 256 || height < 256) {
    throw new Error("官方保存返回的图片无效或尺寸过小，未将其登记为候选图");
  }
  const filePath = uniqueDownloadPath(path.join(outputFolder, baseName + extension));
  renameSync(download.filePath, filePath);
  const hasWatermark = videoSourceHasWatermark(download.sourceUrl) ||
    /image[_-]gen[_-]watermark|[?&](?:has_watermark|watermark)=1(?:&|$)/i.test(download.sourceUrl);
  return { item: { sourceUrl: download.sourceUrl, filePath, hasWatermark }, width, height };
}

async function runOfficialDownloadAttempt(win: BrowserWindow, savePath: string) {
  if (existsSync(savePath)) unlinkSync(savePath);
  return captureOfficialDownload(win, savePath,
    item => /\.mp4$/i.test(item.getFilename()) || item.getMimeType().startsWith("video/"),
    onStarted => clickOfficialDownloadControl(win, onStarted));
}

async function captureOfficialDownload(
  win: BrowserWindow, savePath: string, accepts: (item: DownloadItem) => boolean,
  click: (onStarted: () => boolean) => Promise<boolean>,
  retryClick?: (onStarted: () => boolean) => Promise<void>
) {
  const downloadSession = win.webContents.session;
  let started = false;
  let listener: ((_event: Event, item: DownloadItem, contents: BrowserWindow["webContents"]) => void) | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const onStarted = () => started;
  const download = new Promise<{ sourceUrl: string; filePath: string }>((resolve, reject) => {
    timeout = setTimeout(() => {
      if (listener) downloadSession.removeListener("will-download", listener);
      reject(new Error("点击官方下载入口后 30 秒内没有收到下载任务，下载页已保留"));
    }, 30_000);
    listener = (_event, item, contents) => {
      if (contents !== win.webContents) return;
      if (!accepts(item)) return;
      if (listener) downloadSession.removeListener("will-download", listener);
      started = true;
      if (timeout) clearTimeout(timeout);
      clearTimeout(retryTimer);
      item.setSavePath(savePath);
      item.once("done", (_doneEvent, state) => {
        if (state !== "completed") reject(new Error(`官方下载失败（${state}），下载页已保留`));
        else resolve({ sourceUrl: item.getURL(), filePath: savePath });
      });
    };
    downloadSession.on("will-download", listener);
  });
  void download.catch(() => undefined);
  try {
    if (!await click(onStarted)) {
      throw new Error("没有识别到豆包官方下载入口，页面已保留");
    }
    if (retryClick && !started) {
      retryTimer = setTimeout(() => {
        if (!started && !win.isDestroyed()) void retryClick(onStarted).catch(() => undefined);
      }, 5_000);
    }
    return await download;
  } finally {
    if (timeout) clearTimeout(timeout);
    clearTimeout(retryTimer);
    if (listener) downloadSession.removeListener("will-download", listener);
  }
}

function uniqueDownloadPath(target: string) {
  if (!existsSync(target)) return target;
  const extension = path.extname(target);
  const stem = target.slice(0, -extension.length);
  let index = 2;
  while (existsSync(`${stem}_${index}${extension}`)) index += 1;
  return `${stem}_${index}${extension}`;
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function readIdentity(win: BrowserWindow) {
  const payload = await win.webContents.executeJavaScript(`
    fetch(${JSON.stringify(DOUBAO_ACCOUNT_INFO)}, {
      credentials: 'include',
      headers: { accept: 'application/json, text/plain, */*' }
    })
      .then(async response => ({ status: response.status, body: await response.json() }))
  `, true) as { status: number; body: unknown };
  if (payload.status !== 200) throw new Error(`账号接口返回 HTTP ${payload.status}`);
  return extractDoubaoIdentity(payload.body);
}

function isAllowedNavigation(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && (
      parsed.hostname === "doubao.com"
      || parsed.hostname.endsWith(".doubao.com")
      || parsed.hostname === "doubao.cn"
      || parsed.hostname.endsWith(".doubao.cn")
    );
  } catch {
    return false;
  }
}

function waitForLoad(win: BrowserWindow) {
  if (!win.webContents.isLoading()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("豆包页面加载超时")), 30_000);
    win.webContents.once("did-finish-load", () => {
      clearTimeout(timer);
      resolve();
    });
    win.webContents.once("did-fail-load", (_event, code, description) => {
      clearTimeout(timer);
      reject(new Error(`豆包页面加载失败：${code} ${description}`));
    });
  });
}

function shortAccountId(accountId: string) {
  return accountId.slice(0, 8);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
