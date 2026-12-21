"use client";

import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { App, Button, Card, Flex, Input, Progress, Segmented, Select, Space, Spin, Switch, Tooltip, Typography } from "antd";
import { CopyOutlined, DownloadOutlined, EditOutlined, HighlightOutlined, SwapOutlined, ThunderboltOutlined } from "@ant-design/icons";
import type { LocaleCode } from "js-opencc";
import { useTranslations } from "next-intl";
import StatsFooter from "@/app/components/StatsFooter";
import UploadSourceCard from "@/app/components/UploadSourceCard";
import { createProtectedConverter, effectiveCount, useProtectedRules, type ProtectedRule } from "@/app/components/protectedRuleManager";
import { useCopyToClipboard } from "@/app/hooks/useCopyToClipboard";
import { useLockExportFolder } from "@/app/components/ExportFolder";
import { useFileExport } from "@/app/hooks/useFileExport";
import { TextBatchExport, useBatchReport } from "@/app/components/TextBatchExport";
import { AUTO_ZIP_COUNT, processTextFiles, type BatchProgress } from "@/app/lib/processTextFiles";
import useFileUpload from "@/app/hooks/useFileUpload";
import { useLocalStorage } from "@/app/hooks/useLocalStorage";
import { useResetOnSourceChange } from "@/app/hooks/useResetOnSourceChange";
import { useRevealResult } from "@/app/hooks/useRevealResult";
import { useTextStats } from "@/app/hooks/useTextStats";
import { tryAutoReload } from "@/app/lib/autoReload";
import { cleanLines, getFileTypePresetConfig, isChapterTitleLine, punctuationEndRegex, pureNumberRegex, specialLineStartRegex } from "@/app/utils";
import styles from "./chineseConversion.module.css";
import { computeConversionDiff } from "./conversionDiff";

const ProtectedRuleDrawer = dynamic(() => import("@/app/components/protectedRuleManager/ProtectedRuleDrawer"), { ssr: false });

const { TextArea } = Input;

const uploadFileTypes = getFileTypePresetConfig("richText");

type TraditionalStandard = "t" | "tw" | "twp" | "hk" | "hkp";
type PhraseMode = "auto" | "on" | "off";
type LastRunMeta = { from: LocaleCode; to: LocaleCode; sourceSnapshot: string };

const VALID_TRADITIONAL_STANDARDS = new Set<TraditionalStandard>(["t", "tw", "twp", "hk", "hkp"]);

const TRADITIONAL_STANDARDS: { value: TraditionalStandard; labelKey: string; hasPhraseTooltip?: boolean }[] = [
  { value: "t", labelKey: "stdOpenCC" },
  { value: "tw", labelKey: "stdTaiwan" },
  { value: "twp", labelKey: "stdTaiwanPhrase", hasPhraseTooltip: true },
  { value: "hk", labelKey: "stdHongKong" },
  { value: "hkp", labelKey: "stdHongKongPhrase" },
];

// 哪一个 protectedDict（s2t / t2s）应在这次转换里生效。
// protectedDict 只在涉及简体（cn）的方向被应用；tw↔hk、t↔jp 等纯繁体间转换不适用。
const getProtectedDirection = (from: string, to: string): "s2t" | "t2s" | null => {
  if (from === "cn" && to !== "cn") return "s2t";
  if (to === "cn" && from !== "cn") return "t2s";
  return null;
};

// 章节标题前后都要断行:specialLineStartRegex 的 `第.*[章节卷]`
// 分支锚定行尾,"第一章 初见" 这类带副标题的行两个方向都测不中,
// 标题会与正文无分隔地黏成一行("第一章 初见他推开门。")。
// 排除【数词开头】的行:chapterTitleRegex 的编号分支接受无「第」的
// "一部/三幕/十集…" —— 硬折行首的量词短语("一部手机递了过来。")
// 会被当标题在句子中间插空行。无第前缀的纯数词标题在本合并启发式
// 里与量词散文不可区分,放弃支持(novel-processor 不受影响)。
const applySmartLineBreak = (text: string): string => {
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

const ChineseConversion = () => {
  const { message } = App.useApp();
  const exportFile = useFileExport();
  const { copyToClipboard } = useCopyToClipboard();
  const t = useTranslations("ChineseConversion");
  const tCommon = useTranslations("common");
  const tPR = useTranslations("ProtectedRuleManager");

  // 显式标注类型:值会原样交给 js-opencc,不标注的话 "hpk" 这类拼写错误
  // 编译期查不出来(下面已无 as LocaleCode 强转兜底),要到点击时才炸。
  const localizedCnLanguages: { value: LocaleCode; label: string }[] = [
    { value: "cn", label: t("langSimplified") },
    { value: "tw", label: t("langTaiwan") },
    { value: "twp", label: t("langTaiwanPhrase") },
    { value: "hk", label: t("langHongKong") },
    { value: "hkp", label: t("langHongKongPhrase") },
    { value: "t", label: t("langOpenCC") },
    { value: "jp", label: t("langJapanese") },
    { value: "seal", label: t("langSeal") },
  ];

  const upload = useFileUpload("chinese-conversion");
  const { isFileProcessing, fileList, multipleFiles, readFile, sourceText, setSourceText, uploadMode, singleFileMode, setSingleFileMode } = upload;

  const [result, setResult] = useState("");
  const [lastRun, setLastRun] = useState<LastRunMeta | null>(null);
  const [viewMode, setViewMode] = useState<"edit" | "diff">("edit");
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  // Single-text & batch conversions load js-opencc asynchronously — track processing
  // so buttons reflect progress and prevent double-submission.
  const [processing, setProcessing] = useState(false);
  const [exporting, setExporting] = useState(false);
  useLockExportFolder(processing || exporting);

  const mounted = useRef(true);
  const { batchReport, setBatchReport, retryExport } = useBatchReport(setProcessing, mounted);
  const [batchZip, setBatchZip] = useLocalStorage("chinese-conversion-batchZip", false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sourceStats = useTextStats(sourceText);
  const resultStats = useTextStats(result);
  const resultRef = useRevealResult(processing, Boolean(result || batchReport));

  // Migrate legacy phraseConversion flag to the explicit Traditional standard selector
  // while keeping existing users' "Taiwan + regional terms" preference intact.
  const [legacyPhraseConversion] = useLocalStorage("chinese-conversion-phraseConversion", false);
  const [storedStandard, setStoredStandard] = useLocalStorage<TraditionalStandard | "">("chinese-conversion-traditionalStandard", "");
  const traditionalStandard: TraditionalStandard =
    storedStandard && VALID_TRADITIONAL_STANDARDS.has(storedStandard) ? storedStandard : legacyPhraseConversion ? "twp" : "t";

  const [directExport, setDirectExport] = useLocalStorage("chinese-conversion-directExport", false);
  const [smartLineBreak, setSmartLineBreak] = useLocalStorage("chinese-conversion-smartLineBreak", false);
  const [customFrom, setCustomFrom] = useLocalStorage<LocaleCode>("chinese-conversion-customFrom", "cn");
  const [customTo, setCustomTo] = useLocalStorage<LocaleCode>("chinese-conversion-customTo", "twp");
  const [storedPhraseMode, setPhraseMode] = useLocalStorage<PhraseMode>("chinese-conversion-phraseMode", "auto");
  const phraseMode = storedPhraseMode === "on" || storedPhraseMode === "off" ? storedPhraseMode : "auto";

  const [s2tRules, setS2tRules] = useProtectedRules("s2t");
  const [t2sRules, setT2sRules] = useProtectedRules("t2s");
  const [enableProtectedRules, setEnableProtectedRules] = useLocalStorage("chinese-conversion-enableProtectedRules", true);
  const [ruleDrawerOpen, setRuleDrawerOpen] = useState(false);

  const activeS2tCount = effectiveCount(s2tRules);
  const activeT2sCount = effectiveCount(t2sRules);
  const totalRuleCount = activeS2tCount + activeT2sCount;

  const clearOutcome = () => {
    setResult("");
    setLastRun(null);
    setViewMode("edit");
    setBatchProgress(null);
    setBatchReport(null);
  };

  useResetOnSourceChange(sourceText, clearOutcome);

  const deferredResult = useDeferredValue(result);
  const deferredLastRun = useDeferredValue(lastRun);
  const diffSummary = useMemo(() => (deferredResult && deferredLastRun ? computeConversionDiff(deferredLastRun.sourceSnapshot, deferredResult) : null), [deferredLastRun, deferredResult]);
  const canShowDiff = Boolean(diffSummary && !diffSummary.tooLarge && diffSummary.changeCount > 0);
  const effectiveViewMode = viewMode === "diff" && canShowDiff ? "diff" : "edit";

  const localeLabel = (code: LocaleCode) => localizedCnLanguages.find((o) => o.value === code)?.label ?? code;
  const controlsLocked = processing || isFileProcessing || ruleDrawerOpen;

  const singleFileName = multipleFiles[0]?.name || "jianfan.txt";
  const handleExportFile = async () => {
    setExporting(true);
    try {
      await exportFile(result, singleFileName);
    } finally {
      setExporting(false);
    }
  };

  const handleMoveResultToSource = () => {
    if (!result) return;
    setSourceText(result);
    clearOutcome();
  };

  const handleSwapCustomLanguages = () => {
    const nextFrom = customTo;
    const nextTo = customFrom;
    setCustomFrom(nextFrom);
    setCustomTo(nextTo);
  };

  const loadConverter = async (from: LocaleCode, to: LocaleCode): Promise<((input: string) => string) | null> => {
    // localStorage 里的值只有【编译期】类型,JSON.parse 出来什么都可能(旧版本残留、
    // 手改 devtools)。坏值会让 createConverter 同步抛 Unknown locale —— 那一步正是
    // 下面唯一允许重载的地方,先挡在门外以免刷掉用户输入。
    if (!localizedCnLanguages.some((o) => o.value === from) || !localizedCnLanguages.some((o) => o.value === to)) {
      message.error(t("conversionFailed"));
      return null;
    }

    const direction = getProtectedDirection(from, to);
    const activeRules: ProtectedRule[] = enableProtectedRules ? (direction === "s2t" ? s2tRules : direction === "t2s" ? t2sRules : []) : [];
    try {
      return await createProtectedConverter({ from, to, loadCustomPhrases: phraseMode === "auto" ? undefined : phraseMode === "on" }, activeRules);
    } catch (err) {
      console.error("chinese-conversion converter load failed", err);
      // 自愈只包转换器与字典加载：chunk 404 时重载可修复；后续转换/导出报错只弹提示不刷新。
      if (tryAutoReload()) return null;
      message.error(tCommon("dictLoadFailed"));
      return null;
    }
  };

  const convertTextWith = (converter: (input: string) => string, input: string): string => {
    const converted = converter(input);
    return smartLineBreak ? applySmartLineBreak(converted) : converted;
  };

  const runBatchConversion = async (converter: (input: string) => string) => {
    if (multipleFiles.length === 0) {
      message.error(t("uploadFilesFirst"));
      return;
    }
    const report = await processTextFiles({
      zipPreferred: multipleFiles.length < AUTO_ZIP_COUNT && batchZip,
      archiveName: "converted.zip",
      fileList, readFile, processText: (input) => convertTextWith(converter, input),
      isMounted: () => mounted.current, onProgress: setBatchProgress,
      t: tCommon, processError: t("conversionFailed"),
    });
    if (report && mounted.current) setBatchReport(report);
  };

  const executeConversion = async (from: LocaleCode, to: LocaleCode) => {
    if (controlsLocked) return;
    if (uploadMode === "single" && !sourceText.trim()) {
      message.warning(tCommon("noSourceText"));
      return;
    }

    clearOutcome();
    setProcessing(true);
    try {
      const converter = await loadConverter(from, to);
      if (!converter || !mounted.current) return;

      if (uploadMode === "multiple") {
        await runBatchConversion(converter);
        return;
      }

      // 转换与排版为同步 CPU 运算，先让出主线程一帧使点击态与加载态及时绘制（改善 INP）。
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (!mounted.current) return;

      let convertedText: string;
      try {
        convertedText = convertTextWith(converter, sourceText);
      } catch (err) {
        console.error("chinese-conversion failed", err);
        if (mounted.current) message.error(t("conversionFailed"));
        return;
      }

      if (!mounted.current) return;
      const showResult = () => {
        if (!mounted.current) return;
        setResult(convertedText);
        setLastRun({ from, to, sourceSnapshot: sourceText });
      };
      if (directExport) {
        await exportFile(convertedText, singleFileName, undefined, undefined, showResult);
      } else {
        showResult();
      }
    } finally {
      if (mounted.current) {
        setBatchProgress(null);
        setProcessing(false);
      }
    }
  };

  const runQuick = async (direction: "t2s" | "s2t") => {
    const fromLang: LocaleCode = direction === "t2s" ? traditionalStandard : "cn";
    const toLang: LocaleCode = direction === "t2s" ? "cn" : traditionalStandard;
    await executeConversion(fromLang, toLang);
  };

  const handleCustomConversion = async () => {
    if (customFrom === customTo) {
      message.warning(t("sameLangError"));
      return;
    }
    await executeConversion(customFrom, customTo);
  };

  const isBatchMode = uploadMode === "multiple";
  const resultEditable = !controlsLocked && resultStats.isEditable;
  const displayResult = resultStats.isTooLong ? resultStats.displayText : result;

  return (
    <Spin spinning={isFileProcessing} description={tCommon("pleaseWait")} size="large">
      <div className={styles.workspace}>
        {/* ── Tier 1: 50/50 Side-by-Side Workbench (Single) or Batch Stack ────── */}
        <div className={isBatchMode ? styles.workbenchBatch : styles.workbench}>
          <div className={styles.paneSlot}>
            <UploadSourceCard
              className="h-full"
              upload={upload}
              stats={sourceStats}
              fileTypes={uploadFileTypes}
              formatsHint={uploadFileTypes.formatLabel({ maxVisible: 8, separator: " " })}
              multiFile
              locked={controlsLocked}
              onClear={clearOutcome}
              onSourceChange={clearOutcome}
              textDirection="auto"
            />
          </div>

          {processing && batchProgress && (
            <div className={styles.batchProgressCard}>
              <Flex vertical gap={6}>
                <Typography.Text type="secondary" className="!text-xs">
                  {tCommon("batchProcessing", {
                    current: batchProgress.current,
                    total: batchProgress.total,
                    fileName: batchProgress.fileName,
                  })}
                </Typography.Text>
                <Progress percent={Math.round((batchProgress.current / batchProgress.total) * 100)} size="small" showInfo={false} />
              </Flex>
            </div>
          )}

          <div ref={resultRef} className={styles.paneSlot}>
            {!isBatchMode && !result && (
              <div className={styles.resultEmptyCard}>
                <div className={styles.emptyHead}>
                  <span className={styles.accentDot} aria-hidden />
                  <span>{tCommon("result")}</span>
                </div>
                <div className={styles.emptyBody}>
                  <span className={styles.emptyBadge} aria-hidden>
                    <ThunderboltOutlined />
                  </span>
                  <p className={styles.emptyHint}>{t("resultEmptyHint")}</p>
                </div>
              </div>
            )}

            {!isBatchMode && result && (
              <Card
                className={styles.resultCard}
                title={
                  <Space size={8} wrap>
                    <span className={styles.accentDot} aria-hidden />
                    <span>{tCommon("result")}</span>
                    {lastRun && (
                      <span className={styles.directionPill}>
                        <span>{localeLabel(lastRun.from)}</span>
                        <span className={styles.directionArrow} aria-hidden>
                          →
                        </span>
                        <span>{localeLabel(lastRun.to)}</span>
                      </span>
                    )}
                  </Space>
                }
                extra={
                  <Space wrap size="small">
                    <Tooltip title={tCommon("resultToSourceTooltip")}>
                      <Button type="text" size="small" icon={<SwapOutlined aria-hidden />} disabled={controlsLocked} onClick={handleMoveResultToSource}>
                        {tCommon("resultToSource")}
                      </Button>
                    </Tooltip>
                    <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => void copyToClipboard(result)}>
                      {tCommon("copy")}
                    </Button>
                    <Button type="primary" size="small" icon={<DownloadOutlined aria-hidden />} loading={exporting} onClick={handleExportFile}>
                      {tCommon("exportFile")}
                    </Button>
                  </Space>
                }>
                {diffSummary && (
                  <div className={styles.diffBar}>
                    <span className={diffSummary.changeCount > 0 ? styles.diffBadge : styles.diffBadgeMuted}>
                      {diffSummary.tooLarge
                        ? t("diffSkippedLarge")
                        : diffSummary.changeCount === 0
                          ? t("diffNoChanges")
                          : t("diffChangesCount", { count: diffSummary.changeCount, chars: diffSummary.changedChars })}
                    </span>
                    {canShowDiff && (
                      <Segmented
                        size="small"
                        value={effectiveViewMode}
                        onChange={(v) => setViewMode(v as "edit" | "diff")}
                        options={[
                          { value: "edit", label: t("viewEdit"), icon: <EditOutlined aria-hidden /> },
                          { value: "diff", label: t("viewDiff"), icon: <HighlightOutlined aria-hidden /> },
                        ]}
                      />
                    )}
                  </div>
                )}

                {effectiveViewMode === "diff" && diffSummary?.segments ? (
                  <div className={styles.diffView} dir="auto">
                    {diffSummary.segments.map((seg, index) =>
                      seg.changed ? (
                        <mark key={index} className={styles.diffMark} title={seg.original ? `${seg.original} → ${seg.text}` : undefined}>
                          {seg.text}
                        </mark>
                      ) : (
                        <React.Fragment key={index}>{seg.text}</React.Fragment>
                      )
                    )}
                  </div>
                ) : (
                  <TextArea
                    value={displayResult}
                    onChange={resultEditable ? (e) => setResult(e.target.value) : undefined}
                    readOnly={!resultEditable}
                    dir="auto"
                    rows={10}
                    aria-label={tCommon("result")}
                  />
                )}

                <StatsFooter charCount={resultStats.charCount} lineCount={resultStats.lineCount} isReadOnly={!resultStats.isEditable} />
              </Card>
            )}

            {isBatchMode && batchReport && (
              <TextBatchExport tool="ChineseConversion" report={batchReport} disabled={controlsLocked} onRetry={retryExport} />
            )}
          </div>
        </div>

        {/* ── Tier 2: Full-width Control Hub ───────────────────────────────────── */}
        <section className={styles.hub} aria-label={t("conversionSettings")}>
          {/* Row 1: Primary Quick CTAs + Traditional Standard Selector */}
          <div className={styles.hubPrimary}>
            <div className={styles.quickActions}>
              <Button
                type="primary"
                size="large"
                className={styles.quickBtn}
                loading={processing}
                disabled={controlsLocked}
                aria-label={tPR("directionT2s")}
                onClick={() => void runQuick("t2s")}>
                {tPR("directionT2s")}
              </Button>
              <Button
                type="primary"
                size="large"
                className={styles.quickBtn}
                loading={processing}
                disabled={controlsLocked}
                aria-label={tPR("directionS2t")}
                onClick={() => void runQuick("s2t")}>
                {tPR("directionS2t")}
              </Button>
            </div>

            <span className={styles.hubDivider} aria-hidden />

            <div className={styles.standardGroup}>
              <span className={styles.groupLabel}>{t("traditionalStandard")}</span>
              <div className={styles.standardPills}>
                {TRADITIONAL_STANDARDS.map((std) => {
                  const active = traditionalStandard === std.value;
                  const button = (
                    <button
                      key={std.value}
                      type="button"
                      disabled={controlsLocked}
                      aria-pressed={active}
                      className={`${styles.standardPill} ${active ? styles.standardPillActive : ""}`}
                      onClick={() => setStoredStandard(std.value)}>
                      {t(std.labelKey)}
                    </button>
                  );
                  return std.hasPhraseTooltip ? (
                    <Tooltip key={std.value} title={t("phraseConversionTooltip")}>
                      {button}
                    </Tooltip>
                  ) : (
                    button
                  );
                })}
              </div>
            </div>
          </div>

          {/* Row 2: Custom Direction + Swap + Inactive-Rules Warning */}
          <div className={styles.hubCustom}>
            <div className={styles.customRow}>
              <span className={styles.groupLabel}>{t("customLanguage")}</span>
              <Select
                className={styles.customSelect}
                size="small"
                disabled={controlsLocked}
                value={customFrom}
                onChange={setCustomFrom}
                options={localizedCnLanguages}
                aria-label={t("customSourceLanguage")}
              />
              <Tooltip title={t("swapLanguages")}>
                <Button
                  size="small"
                  icon={<SwapOutlined aria-hidden />}
                  aria-label={t("swapLanguages")}
                  disabled={controlsLocked}
                  onClick={handleSwapCustomLanguages}
                />
              </Tooltip>
              <Select
                className={styles.customSelect}
                size="small"
                disabled={controlsLocked}
                value={customTo}
                onChange={setCustomTo}
                options={localizedCnLanguages}
                aria-label={t("customTargetLanguage")}
              />
              <Button size="small" icon={<SwapOutlined aria-hidden />} loading={processing} disabled={controlsLocked} onClick={() => void handleCustomConversion()}>
                {t("customConvert")}
              </Button>
            </div>
            {(customFrom === "seal" || customTo === "seal") && (
              <Typography.Text type="secondary" className="!text-xs">{t("sealFontHint")}</Typography.Text>
            )}
            {enableProtectedRules && getProtectedDirection(customFrom, customTo) === null && totalRuleCount > 0 && (
              <Typography.Text type="warning" className="!text-xs">
                {t("customRulesNotActive")}
              </Typography.Text>
            )}
          </div>
        </section>

        {/* ── Tier 3: Options & Integrated Custom Replacement Rules Strip ──────── */}
        <section className={styles.optionsCard} aria-label={tPR("customReplace")}>
          <div className={styles.optionsGroup}>
            <Space size={6} wrap>
              <Tooltip title={t("taiwanPhraseHint")}>
                <label className={styles.groupLabel} htmlFor="chinese-phrase-mode">{t("taiwanPhraseList")}</label>
              </Tooltip>
              <Select<PhraseMode>
                id="chinese-phrase-mode"
                popupMatchSelectWidth={false}
                size="small"
                disabled={controlsLocked}
                value={phraseMode}
                onChange={setPhraseMode}
                options={[
                  { value: "auto", label: t("phraseAuto") },
                  { value: "on", label: t("phraseOn") },
                  { value: "off", label: t("phraseOff") },
                ]}
              />
            </Space>
            <Tooltip title={t("smartLineBreakTooltip")}>
              <label className={styles.inlineToggle}>
                <Switch size="small" disabled={controlsLocked} checked={smartLineBreak} onChange={setSmartLineBreak} aria-label={tCommon("smartLineBreak")} />
                <span>{tCommon("smartLineBreak")}</span>
              </label>
            </Tooltip>
            <Tooltip title={tCommon("singleFileModeTooltip")}>
              <label className={styles.inlineToggle}>
                <Switch size="small" disabled={controlsLocked} checked={singleFileMode} onChange={setSingleFileMode} aria-label={tCommon("singleFileMode")} />
                <span>{tCommon("singleFileMode")}</span>
              </label>
            </Tooltip>
            {multipleFiles.length >= AUTO_ZIP_COUNT ? (
              <Typography.Text type="secondary" className="wrap-anywhere">{t("autoZip", { count: AUTO_ZIP_COUNT })}</Typography.Text>
            ) : isBatchMode ? (
              <label className={styles.inlineToggle}>
                <Switch size="small" disabled={controlsLocked} checked={batchZip} onChange={setBatchZip} aria-label={t("zipFiles")} />
                <span>{t("zipFiles")}</span>
              </label>
            ) : (
              <Tooltip title={t("directExportTooltip")}>
                <label className={styles.inlineToggle}>
                  <Switch size="small" disabled={controlsLocked} checked={directExport} onChange={setDirectExport} aria-label={tCommon("directExport")} />
                  <span>{tCommon("directExport")}</span>
                </label>
              </Tooltip>
            )}
          </div>

          <div className={styles.rulesStrip}>
            <Tooltip title={tPR("enableProtectedRulesTooltip")}>
              <label className={styles.inlineToggle}>
                <Switch
                  size="small"
                  disabled={processing || isFileProcessing}
                  checked={enableProtectedRules}
                  onChange={setEnableProtectedRules}
                  aria-label={tPR("enableProtectedRules")}
                />
                <span>{tPR("customReplace")}</span>
              </label>
            </Tooltip>
            <span className={`${styles.ruleCounts} ${!enableProtectedRules ? styles.ruleCountsDim : ""}`} title={tPR("customReplaceTooltip")}>
              {totalRuleCount === 0 ? (
                <span>{tPR("noRulesYet")}</span>
              ) : (
                <>
                  <span>
                    {tPR("directionS2t")} <span className={styles.ruleCountNum}>{activeS2tCount}</span>
                  </span>
                  <span>
                    {tPR("directionT2s")} <span className={styles.ruleCountNum}>{activeT2sCount}</span>
                  </span>
                </>
              )}
            </span>
            <Button size="small" icon={<EditOutlined aria-hidden />} disabled={processing || isFileProcessing} onClick={() => setRuleDrawerOpen(true)}>
              {tPR("manageRules")}
            </Button>
          </div>
        </section>
      </div>

      {ruleDrawerOpen && (
        <ProtectedRuleDrawer
          open={ruleDrawerOpen}
          onClose={() => setRuleDrawerOpen(false)}
          s2tRules={s2tRules}
          setS2tRules={setS2tRules}
          t2sRules={t2sRules}
          setT2sRules={setT2sRules}
        />
      )}
    </Spin>
  );
};

export default ChineseConversion;
