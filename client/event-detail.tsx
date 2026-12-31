import { loadNotificationDetail } from "./detail-retry";
import { TextAttachmentPreview } from "./text-preview-card";
import { PdfAttachmentPreview } from "./pdf-preview-card";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import {
  attachmentChunkBytes,
  attachmentChunkRpc,
  eventDetailV2Rpc,
  normalizeConversationLocale,
  notificationOpenedV2Rpc,
  startConversationRpc,
} from "../shared/rpc";
import { getNotificationTapAction, nextAttachmentOffset } from "./notification-routing";
import { notifyMessages, severityKeys } from "./translations";

type DetailV2Result = RpcOutput<typeof eventDetailV2Rpc>;
type EventDetail = Extract<DetailV2Result, { ok: true }>["event"];
type Attachment = EventDetail["attachments"][number];

const MAX_ATTACHMENT_CHUNKS = 128;
const ATTACHMENT_CHUNK_CONCURRENCY = 6;

function ImageAttachmentPreview({
  colors,
  eventId,
  attachment,
  index,
  requestChunk,
}: {
  colors: PluginScreenProps["theme"]["colors"];
  eventId: string;
  attachment: Attachment;
  index: number;
  requestChunk: (input: RpcInput<typeof attachmentChunkRpc>) => Promise<RpcOutput<typeof attachmentChunkRpc>>;
}) {
  const { t } = useTranslation(notifyMessages);
  const [aspectRatio, setAspectRatio] = useState(1);
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    setUri(null);
    setAspectRatio(1);
    setError(false);

    const applyCompletedBase64 = (completed: string) => {
      if (!active) return;
      const source = `data:${attachment.mime};base64,${completed}`;
      setUri(source);
      // Some hosts omit intrinsic dimensions from the image load event.
      if (typeof Image.getSize === "function") {
        Image.getSize(source, (width, height) => {
          if (active && width > 0 && height > 0) setAspectRatio(width / height);
        }, () => { /* The rendered image handles load errors. */ });
      }
    };

    void (async () => {
      try {
        const first = await requestChunk({ eventId, attachmentIndex: index, offset: 0 });
        if (!active) return;
        if (first.done) {
          applyCompletedBase64(first.base64);
          return;
        }
        if (!first.base64) throw new Error("Empty attachment chunk");

        const firstBytes = nextAttachmentOffset(0, first.base64);
        if (firstBytes === attachmentChunkBytes && attachment.size > attachmentChunkBytes) {
          const offsets: number[] = [];
          for (let nextOffset = firstBytes; nextOffset < attachment.size; nextOffset += firstBytes) {
            offsets.push(nextOffset);
          }
          if (offsets.length + 1 > MAX_ATTACHMENT_CHUNKS) {
            throw new Error("Attachment exceeded the supported preview size");
          }
          const parts = new Array<string>(offsets.length + 1);
          parts[0] = first.base64;
          let cursor = 0;
          let sawDone = false;
          let failed: unknown = null;
          const workers = Math.min(ATTACHMENT_CHUNK_CONCURRENCY, offsets.length);
          await Promise.all(
            Array.from({ length: workers }, async () => {
              while (active && failed === null) {
                const slot = cursor;
                if (slot >= offsets.length) return;
                cursor += 1;
                try {
                  const part = await requestChunk({ eventId, attachmentIndex: index, offset: offsets[slot]! });
                  if (!part.base64 && !part.done) throw new Error("Empty attachment chunk");
                  parts[slot + 1] = part.base64;
                  if (part.done) sawDone = true;
                } catch (err) {
                  failed = err;
                  return;
                }
              }
            }),
          );
          if (!active) return;
          if (failed !== null) throw failed;
          let base64 = parts.join("");
          if (!sawDone) {
            let offset = offsets.length > 0 ? offsets[offsets.length - 1]! + firstBytes : firstBytes;
            for (let chunks = offsets.length + 1; chunks < MAX_ATTACHMENT_CHUNKS; chunks += 1) {
              const part = await requestChunk({ eventId, attachmentIndex: index, offset });
              base64 += part.base64;
              offset = nextAttachmentOffset(offset, part.base64);
              if (part.done) {
                sawDone = true;
                break;
              }
              if (!part.base64) throw new Error("Empty attachment chunk");
            }
            if (!sawDone) throw new Error("Attachment exceeded the supported preview size");
          }
          applyCompletedBase64(base64);
          return;
        }

        let offset = firstBytes;
        let base64 = first.base64;
        for (let chunks = 1; chunks < MAX_ATTACHMENT_CHUNKS; chunks += 1) {
          const part = await requestChunk({ eventId, attachmentIndex: index, offset });
          base64 += part.base64;
          offset = nextAttachmentOffset(offset, part.base64);
          if (part.done) {
            applyCompletedBase64(base64);
            return;
          }
          if (!part.base64) throw new Error("Empty attachment chunk");
        }
        throw new Error("Attachment exceeded the supported preview size");
      } catch {
        if (active) setError(true);
      }
    })();
    return () => { active = false; };
  }, [attachment.mime, attachment.size, eventId, index, requestChunk]);

  return (
    <View style={{ marginTop: 18 }}>
      <Text
        accessibilityRole="text"
        style={{ color: colors.foreground, fontSize: 14, lineHeight: 20, marginBottom: 8 }}
      >
        {attachment.name} · {(attachment.size / 1024).toFixed(0)} KB
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("imageError")}</Text>
      ) : uri ? (
        <Image
          testID={`image-preview-${index}`}
          accessibilityLabel={`Preview of ${attachment.name}`}
          source={{ uri }}
          resizeMode="contain"
          onLoad={({ nativeEvent }) => {
            const { width, height } = nativeEvent?.source ?? {};
            if (width > 0 && height > 0) setAspectRatio(width / height);
          }}
          onError={() => setError(true)}
          style={{ width: "100%", aspectRatio, maxHeight: 560, borderRadius: 8 }}
        />
      ) : (
        <Text style={{ color: colors.foregroundMuted }}>{t("imageLoading")}</Text>
      )}
    </View>
  );
}

export interface EventDetailViewProps {
  eventId?: string | null;
  theme: PluginScreenProps["theme"];
  host: PluginScreenProps["host"];
  layout: PluginScreenProps["layout"];
  navigation?: PluginScreenProps["navigation"];
  openScreen: PluginScreenProps["openScreen"];
  embedded?: boolean;
  isWide?: boolean;
  reloadKey?: number;
  onBack?: () => void;
  onEventRead?: (eventId: string, inboxVersion: number) => void;
}

export function EventDetailView({
  eventId,
  theme,
  host,
  layout,
  navigation,
  openScreen,
  embedded = false,
  isWide = !layout.compact,
  reloadKey = 0,
  onBack,
  onEventRead,
}: EventDetailViewProps) {
  const { t, locale } = useTranslation(notifyMessages);
  const hosts = useHosts();
  const hostStatus = hosts.find((entry) => entry.serverId === host.id)?.status ?? "online";
  const prevHostStatus = useRef(hostStatus);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const latestEventId = useRef(eventId ?? undefined);
  latestEventId.current = eventId ?? undefined;
  const onEventReadRef = useRef(onEventRead);
  onEventReadRef.current = onEventRead;

  const getDetail = useRpc(eventDetailV2Rpc);
  const markOpened = useRpc(notificationOpenedV2Rpc);
  const requestChunk = useRpc(attachmentChunkRpc);
  const startConversation = useRpc(startConversationRpc);

  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(eventId));
  const [shareAttachments, setShareAttachments] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [detailRetry, setDetailRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setDetail(null);
    setNotFound(false);
    setConfirming(false);
    setStarting(false);
    startingRef.current = false;
    setError(null);

    if (!eventId) {
      if (!embedded) setError(t("missingEventId"));
      setLoading(false);
      return () => { active = false; };
    }

    setLoading(true);
    void loadNotificationDetail(() => getDetail({ eventId }), () => active).then(
      (result) => {
        if (!active || !result) return;
        if (!result.ok) {
          setNotFound(true);
          return;
        }
        const loaded = result.event;
        setDetail(loaded);
        if (loaded.status !== "opened" || loaded.unread) {
          void markOpened({
            eventId,
            expectedInboxVersion: loaded.inboxVersion,
          })
            .then((openedResult) => {
              if (!active || !openedResult.opened) return;
              const nextVersion = openedResult.inboxVersion ?? loaded.inboxVersion;
              const nextUnread = openedResult.unread ?? false;
              setDetail((current) =>
                current && current.id === eventId
                  ? {
                      ...current,
                      status: "opened",
                      unread: nextUnread,
                      inboxVersion: nextVersion,
                    }
                  : current,
              );
              if (!nextUnread) {
                onEventReadRef.current?.(eventId, nextVersion);
              }
            })
            .catch(() => undefined);
        }
      },
      () => {
        if (active) setError(t("offlineDetailError"));
      },
    ).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [getDetail, markOpened, eventId, detailRetry, reloadKey, embedded, t]);

  // Automatically retry loading when host transitions back online after an error/disconnect.
  useEffect(() => {
    const previous = prevHostStatus.current;
    prevHostStatus.current = hostStatus;
    if (previous !== "online" && hostStatus === "online" && !detail && !notFound && Boolean(eventId)) {
      setDetailRetry((count) => count + 1);
    }
  }, [hostStatus, detail, notFound, eventId]);

  const visibleDetail = eventId && detail?.id === eventId ? detail : null;

  const styles = useMemo(() => ({
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    container: {
      width: "100%" as const,
      maxWidth: 820,
      alignSelf: "center" as const,
      paddingHorizontal: isWide ? 40 : 18,
      paddingVertical: isWide ? 32 : 18,
      paddingBottom: 40,
    },
    text: { color: theme.colors.foreground },
    muted: { color: theme.colors.foregroundMuted },
    metaRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      flexWrap: "wrap" as const,
      columnGap: 12,
      rowGap: 6,
    },
    backButton: {
      minHeight: 36,
      justifyContent: "center" as const,
      paddingRight: 4,
    },
    backText: {
      fontSize: 14,
      fontWeight: "500" as const,
      color: theme.colors.accent,
    },
    metaText: {
      fontSize: 13,
      lineHeight: 20,
      color: theme.colors.foregroundMuted,
    },
    title: {
      color: theme.colors.foreground,
      fontSize: isWide ? 25 : 22,
      lineHeight: isWide ? 34 : 30,
      fontWeight: "700" as const,
      marginTop: 18,
      marginBottom: 16,
    },
    body: {
      color: theme.colors.foreground,
      fontSize: 15,
      lineHeight: 26,
    },
    agentSection: {
      marginTop: 28,
      paddingTop: 20,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    actionRow: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 10,
      marginTop: 14,
    },
    outlineButton: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      paddingHorizontal: 16,
      paddingVertical: 10,
      minHeight: 40,
      borderRadius: 8,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      alignSelf: "flex-start" as const,
    },
    outlineButtonText: {
      color: theme.colors.accent,
      fontSize: 14,
      fontWeight: "500" as const,
    },
    primaryButton: {
      backgroundColor: theme.colors.accent,
      paddingHorizontal: 16,
      paddingVertical: 12,
      minHeight: 44,
      borderRadius: 10,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      marginTop: 14,
    },
    primaryButtonText: {
      color: theme.colors.accentForeground,
      fontSize: 14,
      fontWeight: "600" as const,
      textAlign: "center" as const,
    },
    secondaryButton: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      paddingHorizontal: 16,
      paddingVertical: 12,
      minHeight: 44,
      borderRadius: 10,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      marginTop: 10,
    },
  }), [theme, isWide]);

  async function confirmStart() {
    if (!visibleDetail || startingRef.current) return;
    const targetEventId = visibleDetail.id;
    startingRef.current = true;
    setConfirming(false);
    setStarting(true);
    setError(null);
    try {
      const preferredLocale = normalizeConversationLocale(locale);
      const result = await startConversation({
        eventId: targetEventId,
        confirmed: true,
        ...(shareAttachments && visibleDetail.attachments.length ? { includeAttachments: true as const } : {}),
        ...(preferredLocale ? { locale: preferredLocale } : {}),
      });
      if (mountedRef.current && latestEventId.current === targetEventId) {
        if ("error" in result) {
          setError(t("attachmentSharingError"));
          return;
        }
        setDetail((current) =>
          current && current.id === targetEventId
            ? { ...current, conversationId: result.conversationId }
            : current,
        );
        navigation?.openAgent({ agentId: result.conversationId });
      }
    } catch {
      if (mountedRef.current && latestEventId.current === targetEventId) {
        setError(t("conversationStartError"));
      }
    } finally {
      startingRef.current = false;
      if (mountedRef.current && latestEventId.current === targetEventId) {
        setStarting(false);
      }
    }
  }

  function handleBack() {
    if (onBack) {
      onBack();
      return;
    }
    const browserHistory = (globalThis as { history?: { length?: number; back?: () => void } }).history;
    if (
      layout.platform === "web" &&
      browserHistory &&
      typeof browserHistory.length === "number" &&
      browserHistory.length > 1 &&
      typeof browserHistory.back === "function"
    ) {
      browserHistory.back();
      return;
    }
    openScreen({ screenId: "notifications" });
  }

  if (embedded && !eventId) {
    return (
      <View style={{ ...styles.screen, alignItems: "center", justifyContent: "center", padding: 32 }}>
        <Text style={{ fontSize: 14, color: theme.colors.foregroundMuted, textAlign: "center" }}>
          {t("selectNotificationPrompt")}
        </Text>
      </View>
    );
  }

  const showConnectingState = !visibleDetail && !notFound && hostStatus === "connecting";
  const canStartAgent = visibleDetail
    ? Boolean(visibleDetail.conversationId) || getNotificationTapAction(visibleDetail).kind === "confirm-conversation"
    : false;

  return (
    <ScrollView
      key={eventId ?? "empty"}
      style={styles.screen}
      contentContainerStyle={styles.container}
    >
      {!embedded && !visibleDetail ? (
        <View style={{ marginBottom: 14 }}>
          <Pressable
            accessibilityRole="button"
            style={styles.backButton}
            onPress={handleBack}
          >
            <Text style={styles.backText}>‹ {t("backToList")}</Text>
          </Pressable>
        </View>
      ) : null}

      {loading && !showConnectingState ? (
        <Text style={styles.muted}>{t("loadingNotification")}</Text>
      ) : null}

      {showConnectingState ? (
        <View>
          <Text style={{ ...styles.text, fontSize: 17, fontWeight: "600" }}>{t("connectingTitle")}</Text>
          <Text style={{ ...styles.muted, marginTop: 8, lineHeight: 20 }}>{t("connectingDetailDesc")}</Text>
          {!embedded ? (
            <Pressable
              accessibilityRole="button"
              style={styles.secondaryButton}
              onPress={() => (onBack ? onBack() : openScreen({ screenId: "notifications" }))}
            >
              <Text style={{ ...styles.text, textAlign: "center" }}>{t("viewAllNotifications")}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : notFound ? (
        <View>
          <Text style={{ ...styles.text, fontSize: 17, fontWeight: "600" }}>{t("notFoundTitle")}</Text>
          <Text style={{ ...styles.muted, marginTop: 8, lineHeight: 20 }}>{t("notFoundDesc")}</Text>
          {!embedded ? (
            <Pressable
              accessibilityRole="button"
              style={styles.primaryButton}
              onPress={() => (onBack ? onBack() : openScreen({ screenId: "notifications" }))}
            >
              <Text style={styles.primaryButtonText}>{t("viewAllNotifications")}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!showConnectingState && error ? (
        <View style={{ marginBottom: 12 }}>
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, marginBottom: 6 }}>
            {error}
          </Text>
          {!visibleDetail && Boolean(eventId) ? (
            <Text style={{ ...styles.muted, lineHeight: 20 }}>{t("offlineDetailHint")}</Text>
          ) : null}
        </View>
      ) : null}

      {!showConnectingState && error && !visibleDetail ? (
        <View>
          {Boolean(eventId) ? (
            <Pressable
              accessibilityRole="button"
              style={styles.primaryButton}
              onPress={() => setDetailRetry((count) => count + 1)}
            >
              <Text style={styles.primaryButtonText}>{t("retry")}</Text>
            </Pressable>
          ) : null}
          {!embedded ? (
            <Pressable
              accessibilityRole="button"
              style={styles.secondaryButton}
              onPress={() => (onBack ? onBack() : openScreen({ screenId: "notifications" }))}
            >
              <Text style={{ ...styles.text, textAlign: "center" }}>{t("viewAllNotifications")}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {visibleDetail ? (
        <>
          <View style={styles.metaRow}>
            {!embedded ? (
              <Pressable
                accessibilityRole="button"
                style={styles.backButton}
                onPress={handleBack}
              >
                <Text style={styles.backText}>‹ {t("backToList")}</Text>
              </Pressable>
            ) : null}
            <Text style={styles.metaText}>
              {visibleDetail.source} · {t(severityKeys[visibleDetail.severity])}
            </Text>
            <Text style={styles.metaText}>
              {new Date(visibleDetail.occurredAt).toLocaleString()}
            </Text>
          </View>

          <Text style={styles.title}>{visibleDetail.title}</Text>

          {Markdown ? (
            <View style={{ width: "100%" }}>
              <Markdown>{visibleDetail.body}</Markdown>
            </View>
          ) : (
            <Text selectable style={styles.body}>{visibleDetail.body}</Text>
          )}

          {visibleDetail.attachments.map((attachment, index) => (
            attachment.mime === "application/pdf" ? (
              <PdfAttachmentPreview
                key={`${visibleDetail.id}-${attachment.name}-${index}`}
                eventId={visibleDetail.id}
                attachmentIndex={index}
                attachment={attachment}
                colors={theme.colors}
                compact={layout.compact}
              />
            ) : attachment.mime === "image/png" || attachment.mime === "image/jpeg" ? (
              <ImageAttachmentPreview
                key={`${visibleDetail.id}-${attachment.name}-${index}`}
                eventId={visibleDetail.id}
                colors={theme.colors}
                attachment={attachment}
                index={index}
                requestChunk={requestChunk}
              />
            ) : (
              <TextAttachmentPreview
                key={JSON.stringify([visibleDetail.id, index, attachment.name])}
                eventId={visibleDetail.id}
                attachmentIndex={index}
                name={attachment.name}
                size={attachment.size}
                colors={theme.colors}
              />
            )
          ))}

          {canStartAgent ? (
            <View style={styles.agentSection}>
              {visibleDetail.conversationId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("openConversation")}
                  style={({ pressed }) => [
                    styles.outlineButton,
                    pressed && { backgroundColor: theme.colors.surface1 },
                  ]}
                  onPress={() => navigation?.openAgent({ agentId: visibleDetail.conversationId! })}
                >
                  <Text style={styles.outlineButtonText}>{t("openConversation")}</Text>
                </Pressable>
              ) : confirming ? (
                <View accessibilityRole="alert">
                  <Text style={{ ...styles.text, fontSize: 16, fontWeight: "700" }}>
                    {t("confirmConversationTitle")}
                  </Text>
                  <Text style={{ ...styles.muted, fontSize: 14, lineHeight: 22, marginTop: 8 }}>
                    {t("confirmConversationBody")}
                  </Text>
                  {visibleDetail.attachments.length > 0 && (
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityLabel={t("shareAttachments")}
                      accessibilityState={{ checked: shareAttachments }}
                      aria-checked={shareAttachments}
                      onPress={() => setShareAttachments((value) => !value)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12 }}
                    >
                      <Text style={styles.outlineButtonText}>{shareAttachments ? "☑" : "☐"}</Text>
                      <Text style={[styles.text, { flex: 1 }]}>{t("shareAttachments")}</Text>
                    </Pressable>
                  )}
                  <View style={styles.actionRow}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={starting}
                      style={({ pressed }) => [
                        styles.outlineButton,
                        pressed && { backgroundColor: theme.colors.surface1 },
                        starting && { opacity: 0.5 },
                      ]}
                      onPress={() => void confirmStart()}
                    >
                      <Text style={styles.outlineButtonText}>
                        {starting ? t("startingConversation") : t("confirmAndStart")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={starting}
                      style={({ pressed }) => [
                        styles.outlineButton,
                        pressed && { backgroundColor: theme.colors.surface1 },
                        starting && { opacity: 0.5 },
                      ]}
                      onPress={() => setConfirming(false)}
                    >
                      <Text style={{ ...styles.outlineButtonText, color: theme.colors.foregroundMuted }}>
                        {t("cancel")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("startConversation")}
                  disabled={starting}
                  style={({ pressed }) => [
                    styles.outlineButton,
                    pressed && { backgroundColor: theme.colors.surface1 },
                    starting && { opacity: 0.5 },
                  ]}
                  onPress={() => {
                    setShareAttachments(false);
                    setConfirming(true);
                  }}
                >
                  <Text style={styles.outlineButtonText}>
                    {starting ? t("startingConversation") : t("startConversation")}
                  </Text>
                </Pressable>
              )}
            </View>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

export function EventDetailScreen({
  theme,
  host,
  layout,
  params,
  navigation,
  openScreen,
}: PluginScreenProps) {
  return (
    <EventDetailView
      eventId={params.eventId}
      theme={theme}
      host={host}
      layout={layout}
      navigation={navigation}
      openScreen={openScreen}
      embedded={false}
    />
  );
}
