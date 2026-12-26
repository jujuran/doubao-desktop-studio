import { describe, expect, it } from "vitest";
import { completedImageUrls, imageReplyText, newGeneratedImageUrls } from "../src/doubao-image";

describe("Doubao image result detection", () => {
  it("keeps only new assistant result images", () => {
    expect(newGeneratedImageUrls(["https://example/reference.png"], [
      { url: "https://example/reference.png", role: "user", inComposer: false, contextText: "参考图" },
      { url: "https://example/composer.png", role: "unknown", inComposer: true, contextText: "" },
      { url: "https://example/result.png", role: "assistant", inComposer: false, contextText: "已生成。这版保留了角色特征。" }
    ])).toEqual(["https://example/result.png"]);
  });

  it("recognizes the current short Doubao completion wording", () => {
    expect(imageReplyText("已生成。这版保留了手绘风格。")).toBe(true);
    expect(imageReplyText("已完成：保留参考图柯基的脸部和毛色。")).toBe(true);
    expect(imageReplyText("已为你制作角色设定图。")).toBe(true);
    expect(imageReplyText("正在上传参考图")).toBe(false);
  });

  it("accepts a new finished assistant card without depending on wording, after generation stops", () => {
    const result = {
      url: "https://example/result.png", role: "assistant" as const, inComposer: false,
      contextText: "请查看图片。", hasCompletionControl: true
    };
    const user = { ...result, url: "https://example/new-upload.png", role: "user" as const };
    const gallery = { ...result, url: "https://example/recommended.png", role: "unknown" as const, hasCompletionControl: false };
    expect(completedImageUrls([], [user, gallery, result], false, "")).toEqual([result.url]);
    expect(completedImageUrls([], [result], true, "已完成：测试")).toEqual([]);
    expect(completedImageUrls([], [{ ...result, isGenerating: true }], false, "已完成：测试")).toEqual([]);
    expect(completedImageUrls([], [{ ...result, hasCompletionControl: false }], false, "已完成：测试")).toEqual([result.url]);
    expect(completedImageUrls([result.url], [result], false, "")).toEqual([]);
    expect(newGeneratedImageUrls([], [gallery])).toEqual([]);
  });

  it("does not treat a refreshed reference-image signature as a new result", () => {
    expect(newGeneratedImageUrls(["https://example/reference.png?sign=old"], [
      { url: "https://example/reference.png?sign=new", role: "unknown", inComposer: false, contextText: "" }
    ])).toEqual([]);
  });
});
