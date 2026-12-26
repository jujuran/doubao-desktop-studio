export interface DoubaoVideoSettings {
  model: string;
  aspectRatio: string;
  duration: number;
}

export interface DoubaoVideoModeSnapshot {
  modeLabels: string[];
  composerPlaceholders: string[];
  controlTexts: string[];
}

export interface DoubaoVideoParameterValue {
  aspectRatio: string;
  duration: number;
}

export interface DoubaoAssistantReply {
  id: string;
  selector: string;
  text: string;
}

export function doubaoConversationId(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.origin !== "https://www.doubao.com") return undefined;
  const id = /^\/chat\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)?.[1];
  if (!id || /^(?:create.*|local_.*|workbench|skills|cron-jobs|drive|login|new)$/i.test(id)) return undefined;
  return id;
}

export function newDoubaoAssistantReply(
  url: string, current: DoubaoAssistantReply[], baseline: DoubaoAssistantReply[]
) {
  if (!doubaoConversationId(url)) return undefined;
  const reply = current.at(-1);
  if (!reply || baseline.some(old => reply.id && old.id ? reply.id === old.id : reply.text === old.text)) return undefined;
  return reply;
}

export function videoConfirmationKind(text: string) {
  if (/安全确认|上传素材.{0,30}(?:已获|获得).{0,12}授权|确认.{0,20}(?:拥有|获得).{0,12}授权|请.{0,12}(?:验证码|安全验证|人机验证|滑块验证)/.test(text)) {
    return "safety";
  }
  if (/是否(?:现在)?(?:确认|同意)(?:现在)?(?:开始)?(?:生成|制作)(?:此|该|本|这段|这个)?视频|(?:您|你)?(?:确定|确认)(?:要|现在)(?:生成|制作)视频[？?]|确认后[，,]?(?:我)?再开始生成视频|请确认(?:是否)?(?:开始)?生成视频|确认生成视频[吗？?]|(?:要我|需要我)(?:现在)?(?:开始)?生成(?:这段|这个)?视频吗/.test(text)) {
    return "generation";
  }
  if (/(?:需要我|要我)(?:现在)?(?:直接)?开始生成(?:视频)?吗[？?]?|是否(?:按|按照|根据)(?:以上|上述|这些)(?:的)?参数(?:直接)?开始生成视频[？?]?/.test(text) &&
      !/(?:无法|不能|暂不支持|没办法).{0,40}(?:生成|制作)/.test(text)) {
    return "generation";
  }
  return undefined;
}

export function parseDoubaoVideoParameterText(value: string): DoubaoVideoParameterValue | null {
  const match = value.trim().match(/^(自动|\d+:\d+)\s*[·•]\s*(\d+)\s*s?$/i);
  if (!match) return null;
  return { aspectRatio: match[1], duration: Number(match[2]) };
}

export function parseDoubaoImageAspectText(value: string) {
  const label = value.replace(/\s+/g, "").replace(/：/g, ":").replace(/[·•・]保留背景$/, "");
  if (label === "自动比例" || label === "比例自动") return "自动";
  const match = label.match(/^(?:比例:?)?(21:9|16:9|4:3|1:1|3:4|9:16)$/);
  return match?.[1] || null;
}

export function isDoubaoVideoModeActive(snapshot: DoubaoVideoModeSnapshot) {
  const labels = snapshot.modeLabels.map((value) => value.replace(/\s+/g, "").trim());
  const hasModeLabel = labels.some((value) => /^视频生成(?:[×✕✖xX])?$/.test(value) || value === "视频");
  const hasModel = snapshot.controlTexts.some((value) => /Seedance/i.test(value));
  const hasParameters = snapshot.controlTexts.some((value) => parseDoubaoVideoParameterText(value) !== null);
  return hasModeLabel && hasModel && hasParameters;
}

export function videoGenerationInProgress(text: string) {
  return /视频生成好后|视频生成中|正在生成视频|预计等待\s*\d+\s*分钟|大约需要\s*\d+\s*(?:[-–—至]\s*\d+\s*)?分钟|视频(?:已生成|生成好了)|(?:已在|正在)后台(?:生成|制作)(?:视频)?|已(?:将视频(?:生成)?任务)?(?:提交|加入)(?:至|到)后台|视频(?:生成)?任务已在后台/.test(text);
}

export function isDoubaoCreationPage(value: string) {
  try {
    const url = new URL(value);
    return url.origin === "https://www.doubao.com" && /^\/chat\/create(?:-image|-video)?\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

export function videoSourceHasWatermark(sourceUrl: string) {
  let normalized = sourceUrl.toLowerCase();
  try {
    normalized = decodeURIComponent(normalized);
    const parsed = new URL(sourceUrl);
    const flag = parsed.searchParams.get("has_watermark");
    if (flag === "0") return false;
    if (flag === "1") return true;
    const rendition = parsed.searchParams.get("lr")?.toLowerCase() || "";
    if (rendition === "unwatermarked") return false;
    if (rendition.includes("watermark")) return true;
  } catch {
    // Fall back to URL text matching for malformed or partially escaped URLs.
  }
  if (normalized.includes("unwatermarked")) return false;
  return /video_gen_watermark|video_dsz_watermark|watermark_dyn|(?:^|[\/_?&=.-])watermarked(?:$|[\/_?&=.-])/.test(normalized);
}

export function parseExpectedVideoWaitMinutes(bodyText: string) {
  const compact = bodyText.replace(/[\u00a0\u2000-\u200b]/g, " ");
  const exact = /预\s*计\s*等\s*待\s*(\d+)\s*分\s*钟/i.exec(compact);
  if (exact) return Number(exact[1]);
  const range = /大\s*约\s*需\s*要\s*(\d+)\s*[-–—至~～]\s*(\d+)\s*分\s*钟/i.exec(compact);
  return range ? Math.max(Number(range[1]), Number(range[2])) : 0;
}

export function normalizedModelName(value: string) {
  return value
    .replace(/模型/gi, "")
    .replace(/升级|\d+\s*倍消耗|[✓✔›>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function doubaoAspectRatio(value: string) {
  const normalized = value.trim().toLowerCase();
  return normalized === "adaptive" || normalized === "自适应" ? "自动" : normalized;
}

export function concreteDuration(value: number) {
  return value === -1 ? 10 : value;
}

export function durationToSliderValue(
  desiredDuration: number,
  currentDuration: number,
  currentSliderValue: number,
  minimum: number,
  maximum: number
) {
  const offset = currentDuration - currentSliderValue;
  const value = desiredDuration - offset;
  return value >= minimum && value <= maximum ? value : null;
}

export function normalizeComposerText(value: string) {
  return value
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function compareDoubaoVideoSettings(expected: DoubaoVideoSettings, actual: DoubaoVideoSettings) {
  const mismatches: string[] = [];
  if (normalizedModelName(actual.model) !== normalizedModelName(expected.model)) {
    mismatches.push(`模型应为 ${expected.model}，页面为 ${actual.model || "未识别"}`);
  }
  if (doubaoAspectRatio(actual.aspectRatio) !== doubaoAspectRatio(expected.aspectRatio)) {
    mismatches.push(`比例应为 ${doubaoAspectRatio(expected.aspectRatio)}，页面为 ${actual.aspectRatio || "未识别"}`);
  }
  if (actual.duration !== concreteDuration(expected.duration)) {
    mismatches.push(`时长应为 ${concreteDuration(expected.duration)}s，页面为 ${actual.duration || "未识别"}s`);
  }
  return mismatches;
}
