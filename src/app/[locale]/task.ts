import { createProtectedConverter, type Conversion } from "@/app/components/protectedRuleManager/createProtectedConverter";
import { cleanLines, isChapterTitleLine, punctuationEndRegex, pureNumberRegex, specialLineStartRegex } from "@/app/utils";

// 章节标题前后都要断行:specialLineStartRegex 的 `第.*[章节卷]`
// 分支锚定行尾,"第一章 初见" 这类带副标题的行两个方向都测不中,
// 标题会与正文无分隔地黏成一行("第一章 初见他推开门。")。
// 排除【数词开头】的行:chapterTitleRegex 的编号分支接受无「第」的
// "一部/三幕/十集…" —— 硬折行首的量词短语("一部手机递了过来。")
// 会被当标题在句子中间插空行。无第前缀的纯数词标题在本合并启发式
// 里与量词散文不可区分,放弃支持(novel-processor 不受影响)。
export const applySmartLineBreak = (text: string): string => {
  const lines = cleanLines(text, true);
  if (lines.length === 0) return "";
  const isTitleForBreak = (line: string) => isChapterTitleLine(line) && !/^[\d〇零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]/.test(line);
  return lines.reduce((merged, current, index, arr) => {
    if (index === 0) return current;
    const shouldAddNewline =
      punctuationEndRegex.test(arr[index - 1]) ||
      pureNumberRegex.test(current) ||
      pureNumberRegex.test(arr[index - 1]) ||
      specialLineStartRegex.test(current) ||
      isTitleForBreak(current) ||
      isTitleForBreak(arr[index - 1]);
    return merged + (shouldAddNewline ? "\n\n" : "") + current;
  }, "");
};

export async function run({ source, conversion, smartLineBreak }: { source: string; conversion: Conversion; smartLineBreak: boolean }) {
  const convert = await createProtectedConverter(conversion.options, conversion.rules);
  const result = convert(source);
  return smartLineBreak ? applySmartLineBreak(result) : result;
}
