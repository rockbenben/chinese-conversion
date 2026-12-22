import { diffChars } from "diff";

import {
  CONVERSION_WHOLE_CHARS as MAX_WHOLE_DIFF_CHARS,
  CONVERSION_LINES_CHARS as MAX_LINE_DIFF_CHARS,
  CONVERSION_LINE_CHARS as MAX_SINGLE_LINE_CHARS,
} from "@/app/lib/largeTextPolicy";

export { MAX_WHOLE_DIFF_CHARS, MAX_LINE_DIFF_CHARS, MAX_SINGLE_LINE_CHARS };

export type DiffSegment = {
  text: string;
  changed: boolean;
  original?: string;
};

export type ConversionDiffSummary = {
  changeCount: number;
  changedChars: number;
  segments: DiffSegment[] | null;
  tooLarge: boolean;
};

const appendSegment = (out: DiffSegment[], seg: DiffSegment) => {
  if (!seg.text) return;
  const prev = out[out.length - 1];
  if (!seg.changed && prev && !prev.changed) {
    prev.text += seg.text;
    return;
  }
  out.push(seg);
};

const diffPair = (src: string, dst: string, out: DiffSegment[]) => {
  const changes = diffChars(src, dst);
  let changeCount = 0;
  let changedChars = 0;

  for (let i = 0; i < changes.length; i++) {
    const part = changes[i];
    if (!part.added && !part.removed) {
      appendSegment(out, { text: part.value, changed: false });
      continue;
    }
    if (part.removed) {
      const next = changes[i + 1];
      if (next?.added) {
        appendSegment(out, { text: next.value, changed: true, original: part.value });
        changeCount += 1;
        changedChars += next.count;
        i += 1;
      }
      continue;
    }
    if (part.added) {
      appendSegment(out, { text: part.value, changed: true });
      changeCount += 1;
      changedChars += part.count;
    }
  }

  return { changeCount, changedChars };
};

/**
 * 计算简繁转换前后的字符级差异与变更计数。
 * 行数一致时按行只 diff 发生变化的段落，避免长文章直接全篇 diffChars 卡顿；
 * 超过安全阈值时自动降级返回 `tooLarge: true, segments: null`。
 */
export const computeConversionDiff = (source: string, output: string): ConversionDiffSummary => {
  if (source === output) {
    return {
      changeCount: 0,
      changedChars: 0,
      segments: output ? [{ text: output, changed: false }] : [],
      tooLarge: false,
    };
  }

  // Both fallback paths reject texts above this limit. Check before allocating
  // a pair of line arrays for a potentially book-sized conversion.
  if (Math.max(source.length, output.length) > MAX_LINE_DIFF_CHARS) {
    return { changeCount: 0, changedChars: 0, segments: null, tooLarge: true };
  }
  const srcLines = source.split("\n");
  const dstLines = output.split("\n");
  const segments: DiffSegment[] = [];
  let changeCount = 0;
  let changedChars = 0;

  if (srcLines.length === dstLines.length) {
    if (
      srcLines.some((line) => line.length > MAX_SINGLE_LINE_CHARS) ||
      dstLines.some((line) => line.length > MAX_SINGLE_LINE_CHARS)
    ) {
      return { changeCount: 0, changedChars: 0, segments: null, tooLarge: true };
    }

    for (let i = 0; i < srcLines.length; i++) {
      if (i > 0) appendSegment(segments, { text: "\n", changed: false });
      if (srcLines[i] === dstLines[i]) {
        appendSegment(segments, { text: dstLines[i], changed: false });
        continue;
      }
      const res = diffPair(srcLines[i], dstLines[i], segments);
      changeCount += res.changeCount;
      changedChars += res.changedChars;
    }

    return { changeCount, changedChars, segments, tooLarge: false };
  }

  if (Math.max(source.length, output.length) > MAX_WHOLE_DIFF_CHARS) {
    return { changeCount: 0, changedChars: 0, segments: null, tooLarge: true };
  }

  const res = diffPair(source, output, segments);
  return {
    changeCount: res.changeCount,
    changedChars: res.changedChars,
    segments,
    tooLarge: false,
  };
};
