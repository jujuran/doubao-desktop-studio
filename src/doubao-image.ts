export type DoubaoImageRole = "assistant" | "user" | "unknown";

export interface DoubaoImageCandidateSnapshot {
  url: string;
  role: DoubaoImageRole;
  inComposer: boolean;
  contextText: string;
  hasCompletionControl?: boolean;
  isGenerating?: boolean;
  slot?: [reply: number, left: number, top: number, width: number, height: number];
  front?: boolean;
}

export function newGeneratedImageUrls(
  baselineUrls: Iterable<string>,
  candidates: DoubaoImageCandidateSnapshot[]
) {
  const baseline = new Set([...baselineUrls].map(stableImageUrl));
  const unique = new Map<string, DoubaoImageCandidateSnapshot>();
  for (const candidate of candidates) {
    if (!candidate.url || baseline.has(stableImageUrl(candidate.url)) || candidate.inComposer || candidate.role === "user") continue;
    const key = stableImageUrl(candidate.url);
    const existing = unique.get(key);
    if (!existing || (candidate.role === "assistant" && existing.role !== "assistant") ||
        (candidate.role === existing.role && candidate.hasCompletionControl && !existing.hasCompletionControl)) {
      unique.set(key, candidate);
    }
  }
  // Collapse stacked render layers only within the same reply and bounds.
  const eligible: DoubaoImageCandidateSnapshot[] = [];
  for (const candidate of unique.values()) {
    const slot = candidate.slot;
    const index = slot && candidate.role === "assistant" ? eligible.findIndex(old =>
      old.role === "assistant" && old.slot?.[0] === slot[0] &&
      slot.slice(1).every((value, i) => Math.abs(old.slot![i + 1] - value) <= 4)) : -1;
    if (index < 0) eligible.push(candidate);
    else if (candidate.front || (!eligible[index].front && candidate.hasCompletionControl)) eligible[index] = candidate;
  }
  const assistant = eligible.filter((candidate) => candidate.role === "assistant" || imageReplyText(candidate.contextText));
  return assistant.map((candidate) => candidate.url);
}

export function stableImageUrl(value: string) {
  if (!/^https?:/i.test(value)) return value;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return value;
  }
}

export function imageReplyText(value: string) {
  return /(?:^|[\s，。！：:])(?:已完成|已为你|已生成|生成完成|这版|为你生成|生成的图片)/.test(value.slice(-2_000));
}

export function completedImageUrls(
  baseline: Iterable<string>, candidates: DoubaoImageCandidateSnapshot[], generating: boolean, replyText: string
) {
  if (generating) return [];
  const eligible = candidates.filter(candidate => !candidate.isGenerating && (candidate.hasCompletionControl ||
    imageReplyText(candidate.contextText) || (candidate.role === "assistant" && imageReplyText(replyText))));
  return newGeneratedImageUrls(baseline, eligible);
}
