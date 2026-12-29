import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Modal } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, PixelRatio, Pressable, ScrollView, Text, View } from "react-native";
import { pdfInfoRpc, pdfPageRpc } from "../shared/rpc";
import {
  clampPageIndex,
  computeInlinePageFrame,
  makePdfPageCacheKey,
  PDF_MAX_ZOOM,
  PDF_MIN_ZOOM,
  PDF_ZOOM_STEP,
  quantizePdfRenderWidth,
  stepPdfZoom,
  type PdfPageDimensions,
} from "./pdf-preview";
import { notifyMessages } from "./translations";

type PdfInfo = RpcOutput<typeof pdfInfoRpc>;
type PdfPage = RpcOutput<typeof pdfPageRpc>;

const MAX_CLIENT_PAGE_CACHE = 16;

function currentPixelRatio(): number {
  return typeof PixelRatio?.get === "function" ? PixelRatio.get() : 1;
}

function formatAttachmentSize(size: number): string {
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function ModalPdfPage({
  eventId,
  attachmentIndex,
  pageIndex,
  pageCount,
  pageSize,
  viewportWidth,
  zoom,
  colors,
  loadPage,
}: {
  eventId: string;
  attachmentIndex: number;
  pageIndex: number;
  pageCount: number;
  pageSize: PdfPageDimensions;
  viewportWidth: number;
  zoom: number;
  colors: PluginScreenProps["theme"]["colors"];
  loadPage: (page: number, width: number) => Promise<PdfPage>;
}) {
  const { t } = useTranslation(notifyMessages);
  const [rendered, setRendered] = useState<PdfPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  const baseWidth = Math.max(220, viewportWidth - 32);
  const displayWidth = Math.round(baseWidth * zoom);
  const ratio = pageSize.width > 0 && pageSize.height > 0 ? pageSize.height / pageSize.width : 1.294;
  const displayHeight = Math.max(120, Math.round(displayWidth * ratio));
  const renderWidth = quantizePdfRenderWidth(baseWidth, currentPixelRatio(), zoom);

  useEffect(() => {
    let active = true;
    setFailed(false);
    void loadPage(pageIndex, renderWidth).then(
      (result) => {
        if (active) setRendered(result);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => { active = false; };
  }, [eventId, attachmentIndex, pageIndex, renderWidth, loadPage, retry]);

  const pageBox = (
    <View
      testID={`pdf-modal-page-box-${attachmentIndex}-${pageIndex}`}
      style={{
        width: displayWidth,
        height: displayHeight,
        backgroundColor: colors.surface1,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {failed ? (
        <View style={{ padding: 16, alignItems: "center" }}>
          <Text accessibilityRole="alert" style={{ color: colors.statusDanger, textAlign: "center" }}>
            {t("pdfError")}
          </Text>
          <Pressable
            testID={`pdf-modal-retry-${attachmentIndex}-${pageIndex}`}
            accessibilityRole="button"
            onPress={() => setRetry((count) => count + 1)}
            style={({ pressed }) => ({
              marginTop: 10,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface0 : "transparent",
            })}
          >
            <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "500" }}>{t("pdfRetry")}</Text>
          </Pressable>
        </View>
      ) : rendered ? (
        <Image
          testID={`pdf-modal-page-${attachmentIndex}-${pageIndex}`}
          accessibilityLabel={`${pageIndex + 1} / ${pageCount}`}
          source={{ uri: `data:${rendered.mime};base64,${rendered.base64}` }}
          resizeMode="contain"
          style={{ width: displayWidth, height: displayHeight }}
        />
      ) : (
        <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("pdfLoading")}</Text>
      )}
    </View>
  );

  return (
    <View style={{ alignItems: "center", paddingHorizontal: 16, paddingBottom: 16 }}>
      {zoom > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          style={{ width: "100%" }}
          contentContainerStyle={{ alignItems: "center", paddingBottom: 4 }}
        >
          {pageBox}
        </ScrollView>
      ) : pageBox}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 6 }}>
        {pageIndex + 1} / {pageCount}
      </Text>
    </View>
  );
}

export interface PdfAttachmentPreviewProps {
  readonly eventId: string;
  readonly attachmentIndex: number;
  readonly attachment: {
    readonly name: string;
    readonly size: number;
  };
  readonly colors: PluginScreenProps["theme"]["colors"];
  readonly compact: boolean;
}

export function PdfAttachmentPreview({
  eventId,
  attachmentIndex,
  attachment,
  colors,
  compact,
}: PdfAttachmentPreviewProps) {
  const { t } = useTranslation(notifyMessages);
  const requestPdfInfo = useRpc(pdfInfoRpc);
  const requestPdfPage = useRpc(pdfPageRpc);

  const [expanded, setExpanded] = useState(false);
  const [info, setInfo] = useState<PdfInfo | null>(null);
  const [infoError, setInfoError] = useState(false);
  const [infoRetry, setInfoRetry] = useState(0);

  const [pageIndex, setPageIndex] = useState(0);
  const [pageData, setPageData] = useState<PdfPage | null>(null);
  const [pageError, setPageError] = useState(false);
  const [pageRetry, setPageRetry] = useState(0);

  const [stageWidth, setStageWidth] = useState(compact ? 320 : 640);
  const [fullscreen, setFullscreen] = useState(false);
  const [modalWidth, setModalWidth] = useState(compact ? 340 : 760);
  const [zoom, setZoom] = useState(PDF_MIN_ZOOM);

  const pageCacheRef = useRef<Map<string, PdfPage>>(new Map());
  const inFlightRef = useRef<Map<string, Promise<PdfPage>>>(new Map());

  useEffect(() => {
    pageCacheRef.current.clear();
    inFlightRef.current.clear();
    setExpanded(false);
    setInfo(null);
    setInfoError(false);
    setPageIndex(0);
    setPageData(null);
    setPageError(false);
    setFullscreen(false);
    setZoom(PDF_MIN_ZOOM);
  }, [eventId, attachmentIndex]);

  const loadPage = useCallback(
    async (page: number, width: number): Promise<PdfPage> => {
      const key = makePdfPageCacheKey(eventId, attachmentIndex, page, width);
      const cached = pageCacheRef.current.get(key);
      if (cached) {
        pageCacheRef.current.delete(key);
        pageCacheRef.current.set(key, cached);
        return cached;
      }
      const existing = inFlightRef.current.get(key);
      if (existing) return existing;

      const input: RpcInput<typeof pdfPageRpc> = { eventId, attachmentIndex, page, width };
      const promise = requestPdfPage(input)
        .then((result) => {
          pageCacheRef.current.delete(key);
          pageCacheRef.current.set(key, result);
          while (pageCacheRef.current.size > MAX_CLIENT_PAGE_CACHE) {
            const oldest = pageCacheRef.current.keys().next().value;
            if (oldest === undefined) break;
            pageCacheRef.current.delete(oldest);
          }
          return result;
        })
        .finally(() => {
          inFlightRef.current.delete(key);
        });
      inFlightRef.current.set(key, promise);
      return promise;
    },
    [eventId, attachmentIndex, requestPdfPage],
  );

  useEffect(() => {
    if (!expanded || info) return;
    let active = true;
    setInfoError(false);
    setPageData(null);
    setPageError(false);

    void requestPdfInfo({ eventId, attachmentIndex }).then(
      (result) => {
        if (!active) return;
        setInfo(result);
        setPageIndex((current) => clampPageIndex(current, result.pageCount));
      },
      () => {
        if (active) setInfoError(true);
      },
    );
    return () => { active = false; };
  }, [expanded, info, eventId, attachmentIndex, requestPdfInfo, infoRetry]);

  const currentPageSize: PdfPageDimensions = info?.pages[pageIndex] ?? { width: 612, height: 792 };
  const inlineFrame = useMemo(
    () => computeInlinePageFrame(currentPageSize, Math.max(160, stageWidth - 24), compact ? 480 : 600),
    [currentPageSize, stageWidth, compact],
  );
  const inlineRenderWidth = quantizePdfRenderWidth(inlineFrame.width, currentPixelRatio(), 1);

  useEffect(() => {
    if (!expanded || !info) return;
    let active = true;
    setPageError(false);
    const cacheKey = makePdfPageCacheKey(eventId, attachmentIndex, pageIndex, inlineRenderWidth);
    const cached = pageCacheRef.current.get(cacheKey) ?? null;
    setPageData(cached);

    void loadPage(pageIndex, inlineRenderWidth).then(
      (result) => {
        if (!active) return;
        setPageData(result);
        // Silently warm the next page so pagination feels instantaneous.
        if (pageIndex + 1 < info.pageCount) {
          const nextSize = info.pages[pageIndex + 1]!;
          const nextFrame = computeInlinePageFrame(nextSize, Math.max(160, stageWidth - 24), compact ? 480 : 600);
          const nextWidth = quantizePdfRenderWidth(nextFrame.width, currentPixelRatio(), 1);
          void loadPage(pageIndex + 1, nextWidth).catch(() => undefined);
        }
      },
      () => {
        if (active) setPageError(true);
      },
    );
    return () => { active = false; };
  }, [expanded, info, eventId, attachmentIndex, pageIndex, inlineRenderWidth, loadPage, pageRetry, stageWidth, compact]);

  const modalPages = useMemo(
    () => (info ? info.pages.map((size, idx) => ({ index: idx, size })) : []),
    [info],
  );

  const canGoPrev = Boolean(info && pageIndex > 0);
  const canGoNext = Boolean(info && pageIndex + 1 < info.pageCount);
  const canZoomOut = zoom > PDF_MIN_ZOOM;
  const canZoomIn = zoom < PDF_MAX_ZOOM;

  return (
    <View
      testID={`pdf-card-${attachmentIndex}`}
      style={{
        marginTop: 18,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
          ...(expanded ? { borderBottomWidth: 1, borderBottomColor: colors.border } : {}),
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? t("pdfHidePreview") : t("pdfPreview")}
          onPress={() => setExpanded((current) => !current)}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Text
            numberOfLines={1}
            accessibilityRole="text"
            style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", lineHeight: 20 }}
          >
            {attachment.name}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16, marginTop: 2 }}>
            {formatAttachmentSize(attachment.size)} · PDF
            {expanded && info ? ` · ${t("pdfPageOf", { current: pageIndex + 1, total: info.pageCount })}` : ""}
          </Text>
        </Pressable>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {expanded && info ? (
            <Pressable
              testID={`pdf-fullscreen-open-${attachmentIndex}`}
              accessibilityRole="button"
              accessibilityLabel={t("pdfFullscreen")}
              onPress={() => {
                setZoom(PDF_MIN_ZOOM);
                setFullscreen(true);
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface0 : "transparent",
              })}
            >
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "500" }}>
                {t("pdfFullscreen")}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID={expanded ? `pdf-collapse-${attachmentIndex}` : `pdf-expand-${attachmentIndex}`}
            accessibilityRole="button"
            accessibilityLabel={expanded ? t("pdfHidePreview") : t("pdfPreview")}
            onPress={() => setExpanded((current) => !current)}
            style={({ pressed }) => ({
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface0 : "transparent",
            })}
          >
            <Text
              style={{
                color: expanded ? colors.foregroundMuted : colors.accent,
                fontSize: 12,
                fontWeight: "500",
              }}
            >
              {expanded ? t("pdfHidePreview") : t("pdfPreview")}
            </Text>
          </Pressable>
        </View>
      </View>

      {expanded ? (
        <View
          onLayout={(event) => {
            const measured = Math.floor(event.nativeEvent.layout.width);
            if (measured > 0 && Math.abs(measured - stageWidth) >= 16) {
              setStageWidth(measured);
            }
          }}
          style={{
            padding: 12,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface0,
            minHeight: info ? inlineFrame.height + 24 : 180,
          }}
        >
          {infoError || pageError ? (
            <View style={{ alignItems: "center", paddingVertical: 20 }}>
              <Text accessibilityRole="alert" style={{ color: colors.statusDanger, textAlign: "center" }}>
                {t("pdfError")}
              </Text>
              <Pressable
                testID={`pdf-retry-${attachmentIndex}`}
                accessibilityRole="button"
                onPress={() => {
                  if (infoError) setInfoRetry((count) => count + 1);
                  else setPageRetry((count) => count + 1);
                }}
                style={({ pressed }) => ({
                  marginTop: 10,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface1 : "transparent",
                })}
              >
                <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "500" }}>{t("pdfRetry")}</Text>
              </Pressable>
            </View>
          ) : info && pageData ? (
            <Pressable
              testID={`pdf-inline-page-box-${attachmentIndex}`}
              accessibilityRole="button"
              accessibilityLabel={t("pdfFullscreen")}
              onPress={() => {
                setZoom(PDF_MIN_ZOOM);
                setFullscreen(true);
              }}
              style={{
                width: inlineFrame.width,
                height: inlineFrame.height,
                backgroundColor: colors.surface1,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: colors.border,
                overflow: "hidden",
              }}
            >
              <Image
                testID={`pdf-preview-${attachmentIndex}`}
                accessibilityLabel={`${attachment.name} (${pageIndex + 1} / ${info.pageCount})`}
                source={{ uri: `data:${pageData.mime};base64,${pageData.base64}` }}
                resizeMode="contain"
                style={{ width: inlineFrame.width, height: inlineFrame.height }}
              />
            </Pressable>
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("pdfLoading")}</Text>
          )}
        </View>
      ) : null}

      {expanded && info && info.pageCount > 1 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Pressable
            testID={`pdf-prev-${attachmentIndex}`}
            accessibilityRole="button"
            disabled={!canGoPrev}
            onPress={() => setPageIndex((current) => clampPageIndex(current - 1, info.pageCount))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.border,
              opacity: canGoPrev ? 1 : 0.4,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>
              ‹ {t("pdfPrevPage")}
            </Text>
          </Pressable>
          <Text
            testID={`pdf-page-indicator-${attachmentIndex}`}
            style={{ color: colors.foregroundMuted, fontSize: 13 }}
          >
            {pageIndex + 1} / {info.pageCount}
          </Text>
          <Pressable
            testID={`pdf-next-${attachmentIndex}`}
            accessibilityRole="button"
            disabled={!canGoNext}
            onPress={() => setPageIndex((current) => clampPageIndex(current + 1, info.pageCount))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.border,
              opacity: canGoNext ? 1 : 0.4,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>
              {t("pdfNextPage")} ›
            </Text>
          </Pressable>
        </View>
      ) : null}

      {info && fullscreen && typeof Modal === "function" ? (
        <Modal title={attachment.name} open={fullscreen} onOpenChange={setFullscreen}>
          <Modal.Content
            scrollable={false}
            style={{ flex: 1, backgroundColor: colors.surface0 }}
            contentContainerStyle={{ flex: 1, padding: 0, gap: 0 }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
                {t("pdfPagesCount", { count: info.pageCount })}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  testID={`pdf-zoom-out-${attachmentIndex}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("pdfZoomOut")}
                  disabled={!canZoomOut}
                  onPress={() => setZoom((current) => stepPdfZoom(current, -PDF_ZOOM_STEP))}
                  style={{
                    minWidth: 32,
                    minHeight: 32,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    opacity: canZoomOut ? 1 : 0.4,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>−</Text>
                </Pressable>
                <Pressable
                  testID={`pdf-zoom-reset-${attachmentIndex}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("pdfResetZoom")}
                  onPress={() => setZoom(PDF_MIN_ZOOM)}
                  style={{
                    paddingHorizontal: 8,
                    minHeight: 32,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
                    {Math.round(zoom * 100)}%
                  </Text>
                </Pressable>
                <Pressable
                  testID={`pdf-zoom-in-${attachmentIndex}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("pdfZoomIn")}
                  disabled={!canZoomIn}
                  onPress={() => setZoom((current) => stepPdfZoom(current, PDF_ZOOM_STEP))}
                  style={{
                    minWidth: 32,
                    minHeight: 32,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    opacity: canZoomIn ? 1 : 0.4,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>+</Text>
                </Pressable>
              </View>
            </View>
            <View
              style={{ flex: 1 }}
              onLayout={(event) => {
                const measured = Math.floor(event.nativeEvent.layout.width);
                if (measured > 0 && Math.abs(measured - modalWidth) >= 16) {
                  setModalWidth(measured);
                }
              }}
            >
              <FlatList
                data={modalPages}
                keyExtractor={(item) => `${eventId}-${attachmentIndex}-${item.index}`}
                contentContainerStyle={{ paddingTop: 16, paddingBottom: 24 }}
                initialNumToRender={3}
                maxToRenderPerBatch={2}
                windowSize={5}
                renderItem={({ item }) => (
                  <ModalPdfPage
                    eventId={eventId}
                    attachmentIndex={attachmentIndex}
                    pageIndex={item.index}
                    pageCount={info.pageCount}
                    pageSize={item.size}
                    viewportWidth={modalWidth}
                    zoom={zoom}
                    colors={colors}
                    loadPage={loadPage}
                  />
                )}
              />
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
