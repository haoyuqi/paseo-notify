import { loadNotificationDetail } from "./detail-retry";
import { createPdfPreviewUrl } from "./pdf-preview";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import { DocumentFrame } from "@getpaseo/plugin/client/ui";
import {
  attachmentChunkRpc,
  eventDetailRpc,
  notificationOpenedRpc,
  startConversationRpc,
} from "../shared/rpc";
import { getNotificationTapAction, nextAttachmentOffset } from "./notification-routing";

type EventDetail = RpcOutput<typeof eventDetailRpc>;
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
          <Text accessibilityRole="alert" style={{ color: "#a32626" }}>PDF preview could not be loaded.</Text>
          <Pressable accessibilityRole="button" onPress={() => setRetryCount((count) => count + 1)}>
            <Text style={{ color: "#315ea8", marginTop: 8 }}>Retry PDF preview</Text>
          </Pressable>
        </View>
      ) : (
        platform === "web" && uri ? (
          <View style={{ height: 440, width: "100%" }}>
            <DocumentFrame url={uri} testID={`pdf-preview-${index}`} />
          </View>
        ) : platform === "web" ? (
          <Text style={{ color: "#66717c" }}>Loading PDF preview…</Text>
        ) : (
          <Text style={{ color: "#66717c" }}>PDF preview is unavailable in this mobile client.</Text>
        )
      ) : error ? (
        <Text accessibilityRole="alert" style={{ color: "#a32626" }}>Image preview could not be loaded.</Text>
      ) : uri ? (
        <Image
          accessibilityLabel={`Preview of ${attachment.name}`}
          source={{ uri }}
          resizeMode="contain"
          style={{ width: "100%", height: 280, backgroundColor: "#f2f4f6" }}
        />
      ) : (
        <Text style={{ color: "#66717c" }}>Loading preview…</Text>
      )}
    </View>
  );
}

export function EventDetailScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const latestEventId = useRef(params.eventId);
  latestEventId.current = params.eventId;
  const getDetail = useRpc(eventDetailRpc);
  const markOpened = useRpc(notificationOpenedRpc);
  const requestChunk = useRpc(attachmentChunkRpc);
  const startConversation = useRpc(startConversationRpc);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [detailRetry, setDetailRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setDetail(null);
    setConfirming(false);
    setStarting(false);
    setLoading(true);
    setError(null);
    const eventId = params.eventId;
    if (!eventId) {
      setError("This notification is missing its event ID.");
      setLoading(false);
      return;
    }
    void loadNotificationDetail(() => getDetail({ eventId }), () => active).then(
      (result) => {
        if (!active || !result) return;
        setDetail(result);
        setConfirming(getNotificationTapAction(result).kind === "confirm-conversation");
        if (result.status !== "opened") void markOpened({ eventId }).catch(() => undefined);
      },
      () => { if (active) setError("This notification could not be opened. Check your connection and try again."); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [getDetail, markOpened, params.eventId, detailRetry]);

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
        setError("The conversation could not be started. The notification details are still available.");
      }
    } finally {
      if (latestEventId.current === targetEventId) setStarting(false);
    }
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: 32 }}>
      {loading ? <Text style={styles.text}>Loading notification…</Text> : null}
      {error ? <Text accessibilityRole="alert" style={{ color: "#a32626", marginBottom: 10 }}>{error}</Text> : null}
      {error && !visibleDetail && Boolean(params.eventId) ? (
        <Pressable accessibilityRole="button" style={styles.secondaryButton} onPress={() => setDetailRetry((count) => count + 1)}>
          <Text style={{ ...styles.text, textAlign: "center" }}>Retry</Text>
        </Pressable>
      ) : null}
      {confirming && visibleDetail && !visibleDetail.conversationId ? (
        <View accessibilityRole="alert" style={{ marginTop: 18, padding: 16, borderRadius: 12, backgroundColor: theme.colors.surface1 }}>
          <Text style={{ ...styles.text, fontSize: 17, fontWeight: "700" }}>Start an Agent conversation?</Text>
          <Text style={{ ...styles.text, marginTop: 8 }}>The event details will be shared with the selected model provider.</Text>
          <Pressable accessibilityRole="button" style={styles.button} onPress={() => void confirmStart()}>
            <Text style={styles.buttonText}>Confirm and start</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.secondaryButton} onPress={() => setConfirming(false)}>
            <Text style={{ ...styles.text, textAlign: "center" }}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}
      {visibleDetail ? (
        <>
          <Text style={{ ...styles.text, fontSize: 24, fontWeight: "700", marginBottom: 8 }}>{visibleDetail.title}</Text>
          <Text style={styles.muted}>{visibleDetail.source} · {visibleDetail.severity.toUpperCase()}</Text>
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
              accessibilityLabel="Open existing conversation"
              style={styles.button}
              onPress={() => navigation?.openAgent({ agentId: visibleDetail.conversationId! })}
            >
              <Text style={styles.buttonText}>Open conversation</Text>
            </Pressable>
          ) : !confirming && getNotificationTapAction(visibleDetail).kind === "confirm-conversation" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Start conversation"
              disabled={starting}
              style={styles.button}
              onPress={() => setConfirming(true)}
            >
              <Text style={styles.buttonText}>{starting ? "Starting conversation…" : "Start conversation"}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}
