import { describe, expect, it } from "vitest";
import { compareDoubaoVideoSettings, concreteDuration, doubaoAspectRatio, durationToSliderValue, isDoubaoVideoModeActive, normalizeComposerText, normalizedModelName, parseDoubaoImageAspectText, parseDoubaoVideoParameterText, parseExpectedVideoWaitMinutes, videoSourceHasWatermark } from "../src/doubao-video";
import { newDoubaoAssistantReply, videoConfirmationKind } from "../src/doubao-video";

describe("Doubao video confirmation", () => {
  it("waits for a real conversation and a reply after the submission", () => {
    const reply = { id: "new", selector: '[data-testid="receive_message"]', text: "是否确认生成视频？" };
    const previous = [{ ...reply, id: "old" }];
    const url = "https://www.doubao.com/chat/";
    for (const suffix of ["create-image", "create-video", "local_123"]) {
      expect(newDoubaoAssistantReply(url + suffix, [reply], [])).toBeUndefined();
    }
    expect(newDoubaoAssistantReply(url + "123", previous, previous)).toBeUndefined();
    expect(newDoubaoAssistantReply(url + "123", [...previous, reply], previous)).toEqual(reply);
  });

  it("separates an explicit generation request from generation progress and safety verification", () => {
    expect(videoConfirmationKind("是否确认开始生成本视频？")).toBe("generation");
    expect(videoConfirmationKind("要我现在开始生成视频吗？")).toBe("generation");
    expect(videoConfirmationKind("确认后，我再开始生成视频。")).toBe("generation");
    expect(videoConfirmationKind("确认生成视频后已开始，预计等待 5 分钟")).toBeUndefined();
    expect(videoConfirmationKind("请先完成人机验证，再确认生成视频？")).toBe("safety");
  });
});

describe("Doubao video setting verification", () => {
  it("normalizes labels shown by Doubao", () => {
    expect(normalizedModelName("模型 Seedance 2.0 Mini ✓")).toBe("seedance 2.0 mini");
    expect(doubaoAspectRatio("adaptive")).toBe("自动");
    expect(concreteDuration(-1)).toBe(10);
  });

  it("parses the parameter labels returned by the real Doubao DOM", () => {
    expect(parseDoubaoVideoParameterText("自动 · 10")).toEqual({ aspectRatio: "自动", duration: 10 });
    expect(parseDoubaoVideoParameterText("16:9 · 6s")).toEqual({ aspectRatio: "16:9", duration: 6 });
    expect(parseDoubaoVideoParameterText("自动播报")).toBeNull();
  });

  it("parses the image aspect-ratio control", () => {
    expect(parseDoubaoImageAspectText("自动比例")).toBe("自动");
    expect(parseDoubaoImageAspectText("比例 自动")).toBe("自动");
    expect(parseDoubaoImageAspectText("比例 3:4")).toBe("3:4");
    expect(parseDoubaoImageAspectText("比例\n16:9")).toBe("16:9");
    for (const ratio of ["3:4", "16:9", "4:3", "1:1", "9:16", "21:9"]) {
      expect(parseDoubaoImageAspectText(ratio)).toBe(ratio);
    }
    expect(parseDoubaoImageAspectText("自动")).toBeNull();
    expect(parseDoubaoImageAspectText("16:9 · 8s")).toBeNull();
    expect(parseDoubaoImageAspectText("视频比例 16:9")).toBeNull();
  });

  it("maps seconds to Doubao slider indexes from the current observed value", () => {
    expect(durationToSliderValue(6, 10, 6, 0, 11)).toBe(2);
    expect(durationToSliderValue(6, 10, 10, 4, 15)).toBe(6);
    expect(durationToSliderValue(20, 10, 6, 0, 11)).toBeNull();
  });

  it("compares rich-text composer content without layout-only whitespace", () => {
    const prompt = "镜头：小狗奔跑\n动作：抬头看向镜头";
    const richTextValue = "镜头：小狗奔跑\n\n动作：抬头看向镜头\u200B";
    expect(normalizeComposerText(richTextValue)).toBe(normalizeComposerText(prompt));
    expect(normalizeComposerText("镜头：小狗奔跑")).not.toBe(normalizeComposerText(prompt));
  });

  it("reports every setting mismatch before generation", () => {
    expect(compareDoubaoVideoSettings(
      { model: "Seedance 2.0 mini", aspectRatio: "9:16", duration: 10 },
      { model: "Seedance 2.0 Fast", aspectRatio: "16:9", duration: 6 }
    )).toEqual([
      "模型应为 Seedance 2.0 mini，页面为 Seedance 2.0 Fast",
      "比例应为 9:16，页面为 16:9",
      "时长应为 10s，页面为 6s"
    ]);
  });

  it("recognizes the active video chip when visual-only text is missing from the DOM", () => {
    expect(isDoubaoVideoModeActive({
      modeLabels: ["视频生成"],
      composerPlaceholders: [],
      controlTexts: ["模型 Seedance 2.0 Mini", "自动 · 10"]
    })).toBe(true);
  });

  it("does not treat an inactive homepage skill button as active", () => {
    expect(isDoubaoVideoModeActive({
      modeLabels: ["视频生成"],
      composerPlaceholders: ["有什么我能帮你的吗？"],
      controlTexts: []
    })).toBe(false);
  });

  it("recognizes the selected AI creation video tab", () => {
    expect(isDoubaoVideoModeActive({
      modeLabels: ["视频"],
      composerPlaceholders: [],
      controlTexts: ["模型 Seedance 2.0 Mini", "16:9 · 4s"]
    })).toBe(true);
  });

  it("does not mistake an unwatermarked rendition for a watermarked video", () => {
    expect(videoSourceHasWatermark("https://v26-vdl.doubao.com/video.mp4?lr=unwatermarked")).toBe(false);
    expect(videoSourceHasWatermark("https://example.com/video_gen_watermark_dyn/video.mp4")).toBe(true);
    expect(videoSourceHasWatermark("https://example.com/video.mp4?lr=watermarked")).toBe(true);
    expect(videoSourceHasWatermark("https://example.com/video.mp4?has_watermark=1")).toBe(true);
    expect(videoSourceHasWatermark("https://example.com/video.mp4?has_watermark=0")).toBe(false);
    expect(videoSourceHasWatermark("https://example.com/video.mp4")).toBe(false);
  });

  it("reads both observed Doubao wait-time messages", () => {
    expect(parseExpectedVideoWaitMinutes("预计等待 5 分钟")).toBe(5);
    expect(parseExpectedVideoWaitMinutes("本次使用 Seedance 2.0 Mini 生成，大约需要 1-3 分钟")).toBe(3);
    expect(parseExpectedVideoWaitMinutes("预计 等待\u200b 8 分钟")).toBe(8);
  });
});
