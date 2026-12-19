import { loadNotificationDetail } from "./detail-retry";
import { createPdfPreviewUrl } from "./pdf-preview";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useTranslation } from "@getpaseo/plugin/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import { DocumentFrame, useToast } from "@getpaseo/plugin/client/ui";
import {
  attachmentChunkRpc,
  eventDetailV2Rpc,
  markUnreadRpc,
  notificationOpenedV2Rpc,
  startConversationRpc,
} from "../shared/rpc";
import { getNotificationTapAction, nextAttachmentOffset } from "./notification-routing";
import { notifyMessages } from "./translations";

type DetailV2Result = RpcOutput<typeof eventDetailV2Rpc>;
type EventDetail = Extract<DetailV2Result, { ok: true }>["event"];
type Attachment = EventDetail["attachments"][number];

function AttachmentPreview({
  eventId,
  attachment,
  index,
  platform,
  requestChunk,
}: {
  eventId: string;
  attachment: Attachment;
  index: number;
  platform: "ios" | "android" | "web";
  requestChunk: (input: RpcInput<typeof attachmentChunkRpc>) => Promise<RpcOutput<typeof attachmentChunkRpc>>;
}) {
  const { t } = useTranslation(notifyMessages);
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setUri(null);
    setError(false);
    if (attachment.mime === "application/pdf" && platform !== "web") return () => { active = false; };

    void (async () => {
      try {
        let offset = 0;
        let base64 = "";
        for (let chunks = 0; chunks < 128; chunks += 1) {
          const part = await requestChunk({ eventId, attachmentIndex: index, offset });
          base64 += part.base64;
          offset = nextAttachmentOffset(offset, part.base64);
          if (part.done) {
            if (active) {
              if (attachment.mime === "application/pdf") {
                objectUrl = createPdfPreviewUrl(base64);
                setUri(objectUrl);
              } else {
                setUri(`data:${attachment.mime};base64,${base64}`);
              }
            }
            return;
          }
          if (!part.base64) throw new Error("Empty attachment chunk");
        }
        throw new Error("Attachment exceeded the supported preview size");
      } catch {
        if (active) setError(true);
      }
    })();
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.mime, eventId, index, platform, requestChunk, retryCount]);

  return (
    <View style={{ marginTop: 12 }}>
      <Text accessibilityRole="text" style={{ color: "#46505a", marginBottom: 6 }}>
        {attachment.name} · {(attachment.size / 1024).toFixed(0)} KB
      </Text>
      {attachment.mime === "application/pdf" ? error ? (
        <View>
          <Text accessibilityRole="alert" style={{ color: "#a32626" }}>{t("pdfError")}</Text>
          <Pressable accessibilityRole="button" onPress={() => setRetryCount((count) => count + 1)}>
            <Text style={{ color: "#315ea8", marginTop: 8 }}>{t("pdfRetry")}</Text>
          </Pressable>
        </View>
      ) : (
        platform === "web" && uri ? (
          <View style={{ height: 440, width: "100%" }}>
            <DocumentFrame url={uri} testID={`pdf-preview-${index}`} />
          </View>
        ) : platform === "web" ? (
          <Text style={{ color: "#66717c" }}>{t("pdfLoading")}</Text>
        ) : (
          <Text style={{ color: "#66717c" }}>{t("pdfMobileUnavailable")}</Text>
        )
      ) : error ? (
        <Text accessibilityRole="alert" style={{ color: "#a32626" }}>{t("imageError")}</Text>
      ) : uri ? (
        <Image
          accessibilityLabel={`Preview of ${attachment.name}`}
          source={{ uri }}
          resizeMode="contain"
          style={{ width: "100%", height: 280, backgroundColor: "#f2f4f6" }}
        />
      ) : (
        <Text style={{ color: "#66717c" }}>{t("imageLoading")}</Text>
      )}
    </View>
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
  const { t } = useTranslation(notifyMessages);
  const toast = useToast();
  const hosts = useHosts();
  const hostStatus = hosts.find((entry) => entry.serverId === host.id)?.status ?? "online";
  const prevHostStatus = useRef(hostStatus);

  const latestEventId = useRef(params.eventId);
  latestEventId.current = params.eventId;

  const getDetail = useRpc(eventDetailV2Rpc);
  const markOpened = useRpc(notificationOpenedV2Rpc);
  const markUnread = useRpc(markUnreadRpc);
  const requestChunk = useRpc(attachmentChunkRpc);
  const startConversation = useRpc(startConversationRpc);

  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [markingUnread, setMarkingUnread] = useState(false);
  const [detailRetry, setDetailRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setDetail(null);
    setNotFound(false);
    setConfirming(false);
    setStarting(false);
    setLoading(true);
    setError(null);
    const eventId = params.eventId;
    if (!eventId) {
      setError(t("missingEventId"));
      setLoading(false);
      return;
    }
    void loadNotificationDetail(() => getDetail({ eventId }), () => active).then(
      (result) => {
        if (!active || !result) return;
        if (!result.ok) {
          setNotFound(true);
          return;
        }
        const loaded = result.event;
        setDetail(loaded);
        setConfirming(getNotificationTapAction(loaded).kind === "confirm-conversation");
        if (loaded.status !== "opened" || loaded.unread) {
          void markOpened({
            eventId,
            expectedInboxVersion: loaded.inboxVersion,
          })
            .then((openedResult) => {
              if (!active || !openedResult.opened) return;
              setDetail((current) =>
                current && current.id === eventId
                  ? {
                      ...current,
                      status: "opened",
                      unread: openedResult.unread ?? false,
                      inboxVersion: openedResult.inboxVersion ?? current.inboxVersion,
                    }
                  : current,
              );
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
  }, [getDetail, markOpened, params.eventId, detailRetry, t]);

  // Automatically retry loading when host transitions back online after an error/disconnect.
  useEffect(() => {
    const previous = prevHostStatus.current;
    prevHostStatus.current = hostStatus;
    if (previous !== "online" && hostStatus === "online" && !detail && !notFound && Boolean(params.eventId)) {
      setDetailRetry((count) => count + 1);
    }
  }, [hostStatus, detail, notFound, params.eventId]);

  const visibleDetail = detail?.id === params.eventId ? detail : null;

  const styles = useMemo(() => ({
    screen: { flex: 1, backgroundColor: theme.colors.surface0, padding: layout.compact ? 16 : 24 },
    text: { color: theme.colors.foreground },
    muted: { color: theme.colors.foregroundMuted },
    button: { backgroundColor: theme.colors.accent, padding: 14, borderRadius: 10, marginTop: 14 },
    buttonText: { color: theme.colors.accentForeground, fontWeight: "600" as const, textAlign: "center" as const },
    secondaryButton: { borderWidth: 1, borderColor: theme.colors.border, padding: 12, borderRadius: 10, marginTop: 10 },
  }), [theme, layout.compact]);

  async function confirmStart() {
    if (!visibleDetail) return;
    const targetEventId = visibleDetail.id;
    setConfirming(false);
    setStarting(true);
    setError(null);
    try {
      const result = await startConversation({ eventId: targetEventId, confirmed: true });
      if (latestEventId.current === targetEventId) navigation?.openAgent({ agentId: result.conversationId });
    } catch {
      if (latestEventId.current === targetEventId) {
        setError(t("conversationStartError"));
      }
    } finally {
      if (latestEventId.current === targetEventId) setStarting(false);
    }
  }

  async function handleMarkUnread() {
    if (!visibleDetail || markingUnread) return;
    setMarkingUnread(true);
    try {
      const result = await markUnread({ eventId: visibleDetail.id });
      if (result.ok) {
        toast.show(t("markedUnread"));
        openScreen({ screenId: "notifications" });
      }
    } catch {
      toast.error(t("offlineDetailError"));
    } finally {
      setMarkingUnread(false);
    }
  }

  const showConnectingState = !visibleDetail && !notFound && hostStatus === "connecting";

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: 32 }}>
      {loading && !showConnectingState ? <Text style={styles.text}>{t("loadingNotification")}</Text> : null}

      {showConnectingState ? (
        <View>
          <Text style={{ ...styles.text, fontSize: 17, fontWeight: "600" }}>{t("connectingTitle")}</Text>
          <Text style={{ ...styles.muted, marginTop: 8, lineHeight: 20 }}>{t("connectingDetailDesc")}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.secondaryButton}
            onPress={() => openScreen({ screenId: "notifications" })}
          >
            <Text style={{ ...styles.text, textAlign: "center" }}>{t("viewAllNotifications")}</Text>
          </Pressable>
        </View>
      ) : notFound ? (
        <View>
          <Text style={{ ...styles.text, fontSize: 17, fontWeight: "600" }}>{t("notFoundTitle")}</Text>
          <Text style={{ ...styles.muted, marginTop: 8, lineHeight: 20 }}>{t("notFoundDesc")}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={() => openScreen({ screenId: "notifications" })}
          >
            <Text style={styles.buttonText}>{t("viewAllNotifications")}</Text>
          </Pressable>
        </View>
      ) : null}

      {!showConnectingState && error ? (
        <View style={{ marginBottom: 10 }}>
          <Text accessibilityRole="alert" style={{ color: "#ef4444", marginBottom: 6 }}>{error}</Text>
          {!visibleDetail && Boolean(params.eventId) ? (
            <Text style={{ ...styles.muted, lineHeight: 20 }}>{t("offlineDetailHint")}</Text>
          ) : null}
        </View>
      ) : null}

      {!showConnectingState && error && !visibleDetail ? (
        <View>
          {Boolean(params.eventId) ? (
            <Pressable
              accessibilityRole="button"
              style={styles.button}
              onPress={() => setDetailRetry((count) => count + 1)}
            >
              <Text style={styles.buttonText}>{t("retry")}</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            style={styles.secondaryButton}
            onPress={() => openScreen({ screenId: "notifications" })}
          >
            <Text style={{ ...styles.text, textAlign: "center" }}>{t("viewAllNotifications")}</Text>
          </Pressable>
        </View>
      ) : null}

      {confirming && visibleDetail && !visibleDetail.conversationId ? (
        <View accessibilityRole="alert" style={{ marginTop: 18, padding: 16, borderRadius: 12, backgroundColor: theme.colors.surface1 }}>
          <Text style={{ ...styles.text, fontSize: 17, fontWeight: "700" }}>{t("confirmConversationTitle")}</Text>
          <Text style={{ ...styles.text, marginTop: 8 }}>{t("confirmConversationBody")}</Text>
          <Pressable accessibilityRole="button" style={styles.button} onPress={() => void confirmStart()}>
            <Text style={styles.buttonText}>{t("confirmAndStart")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.secondaryButton} onPress={() => setConfirming(false)}>
            <Text style={{ ...styles.text, textAlign: "center" }}>{t("cancel")}</Text>
          </Pressable>
        </View>
      ) : null}

      {visibleDetail ? (
        <>
          <Text style={{ ...styles.text, fontSize: 22, fontWeight: "700", marginBottom: 8 }}>{visibleDetail.title}</Text>
          <Text style={styles.muted}>{visibleDetail.source} · {visibleDetail.severity}</Text>
          <Text style={{ ...styles.muted, marginTop: 4 }}>{new Date(visibleDetail.occurredAt).toLocaleString()}</Text>
          {visibleDetail.tags.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
              {visibleDetail.tags.map((tag, index) => (
                <View
                  key={`${visibleDetail.id}-tag-${index}`}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 999,
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ ...styles.muted, fontSize: 12 }}>{tag}</Text>
                </View>
              ))}
            </View>
          ) : null}
          <Text selectable style={{ ...styles.text, fontSize: 16, lineHeight: 24, marginTop: 20 }}>{visibleDetail.body}</Text>
          {visibleDetail.attachments.map((attachment, index) => (
            <AttachmentPreview
              key={`${visibleDetail.id}-${attachment.name}-${index}`}
              eventId={visibleDetail.id}
              attachment={attachment}
              index={index}
              platform={layout.platform}
              requestChunk={requestChunk}
            />
          ))}
          {visibleDetail.conversationId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("openConversation")}
              style={styles.button}
              onPress={() => navigation?.openAgent({ agentId: visibleDetail.conversationId! })}
            >
              <Text style={styles.buttonText}>{t("openConversation")}</Text>
            </Pressable>
          ) : !confirming && getNotificationTapAction(visibleDetail).kind === "confirm-conversation" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("startConversation")}
              disabled={starting}
              style={styles.button}
              onPress={() => setConfirming(true)}
            >
              <Text style={styles.buttonText}>{starting ? t("startingConversation") : t("startConversation")}</Text>
            </Pressable>
          ) : null}
          {visibleDetail.status !== "failed" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("markUnread")}
              disabled={markingUnread}
              style={styles.secondaryButton}
              onPress={() => void handleMarkUnread()}
            >
              <Text style={{ ...styles.text, textAlign: "center" }}>{t("markUnread")}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}
