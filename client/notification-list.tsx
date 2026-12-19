import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  eventListRpc,
  inboxUpdatesSubscription,
  markAllReadRpc,
  notificationOpenedV2Rpc,
} from "../shared/rpc";
import {
  dayBucketKey,
  mergeInboxPages,
  reconcileInboxSnapshot,
  relativeTimeParts,
  type DayBucket,
} from "./inbox-state";
import { notifyMessages } from "./translations";

type ListOutput = RpcOutput<typeof eventListRpc>;
type InboxItem = ListOutput["items"][number];
type InboxCursor = NonNullable<ListOutput["nextCursor"]>;
type InboxSnapshot = ListOutput["summary"];
type ReadFilter = "unread" | "all";
type SeverityFilter = "all" | "critical" | "error" | "warning" | "info";

const SUBSCRIPTION_INPUT = {} as const;
const SEVERITY_OPTIONS: readonly SeverityFilter[] = ["all", "critical", "error", "warning", "info"];

export function NotificationListScreen({
  theme,
  host,
  layout,
  openScreen,
  navigation,
}: PluginScreenProps) {
  const { t } = useTranslation(notifyMessages);
  const toast = useToast();
  const hosts = useHosts();
  const hostStatus = hosts.find((entry) => entry.serverId === host.id)?.status ?? "online";
  const prevHostStatus = useRef(hostStatus);

  const listEvents = useRpc(eventListRpc);
  const markAllRead = useRpc(markAllReadRpc);
  const markOpened = useRpc(notificationOpenedV2Rpc);

  const [readFilter, setReadFilter] = useState<ReadFilter>("unread");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [severityMenuOpen, setSeverityMenuOpen] = useState(false);

  const [items, setItems] = useState<InboxItem[]>([]);
  const [nextCursor, setNextCursor] = useState<InboxCursor | null>(null);
  const [summary, setSummary] = useState<InboxSnapshot | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [loadError, setLoadError] = useState(false);

  const requestSeq = useRef(0);
  const loadedSnapshotRef = useRef<InboxSnapshot | null>(null);
  const refreshTriggerRef = useRef<() => void>(() => {});

  const fetchFirstPage = useCallback(
    async (options?: { silent?: boolean }) => {
      const seq = (requestSeq.current += 1);
      if (!options?.silent) {
        setLoading(true);
        setLoadError(false);
      }
      try {
        const result = await listEvents({
          filter: readFilter,
          severity: severityFilter === "all" ? undefined : severityFilter,
          limit: 30,
        });
        if (requestSeq.current !== seq) return;
        setItems(result.items);
        setNextCursor(result.nextCursor);
        setSummary((current) => {
          const reconciled = reconcileInboxSnapshot(current, result.summary);
          loadedSnapshotRef.current = reconciled.snapshot;
          return reconciled.snapshot;
        });
        setHasLoadedOnce(true);
        setLoadError(false);
      } catch {
        if (requestSeq.current !== seq) return;
        setLoadError(true);
      } finally {
        if (requestSeq.current === seq) {
          setLoading(false);
        }
      }
    },
    [listEvents, readFilter, severityFilter],
  );

  refreshTriggerRef.current = () => {
    void fetchFirstPage({ silent: hasLoadedOnce });
  };

  useEffect(() => {
    setHasLoadedOnce(false);
    setItems([]);
    setNextCursor(null);
    setSummary(null);
    loadedSnapshotRef.current = null;
  }, [host.id]);

  useEffect(() => {
    void fetchFirstPage();
  }, [fetchFirstPage]);

  // Auto-refresh when host transitions back online.
  useEffect(() => {
    const previous = prevHostStatus.current;
    prevHostStatus.current = hostStatus;
    if (previous !== "online" && hostStatus === "online") {
      refreshTriggerRef.current();
    }
  }, [hostStatus]);

  // Live subscription: reconcile snapshot and refresh first page on new revision/epoch.
  const onInboxUpdate = useCallback((incoming: InboxSnapshot) => {
    const reconciled = reconcileInboxSnapshot(loadedSnapshotRef.current, incoming);
    if (!reconciled.changed) return;
    setSummary(reconciled.snapshot);
    loadedSnapshotRef.current = reconciled.snapshot;
    refreshTriggerRef.current();
  }, []);

  useSubscription(inboxUpdatesSubscription, SUBSCRIPTION_INPUT, onInboxUpdate);

  async function handleLoadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const result = await listEvents({
        filter: readFilter,
        severity: severityFilter === "all" ? undefined : severityFilter,
        limit: 30,
        cursor: nextCursor,
      });
      setItems((prev) => mergeInboxPages(prev, result.items));
      setNextCursor(result.nextCursor);
      setSummary((current) => reconcileInboxSnapshot(current, result.summary).snapshot);
    } catch {
      toast.error(t("offlineListTitle"));
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleMarkAllRead() {
    if (markingAll) return;
    setMarkingAll(true);
    try {
      const result = await markAllRead({});
      setSummary((current) => {
        const next = reconcileInboxSnapshot(current, result.summary).snapshot;
        loadedSnapshotRef.current = next;
        return next;
      });
      if (result.markedCount > 0) {
        if (readFilter === "unread") {
          setItems([]);
          setNextCursor(null);
        } else {
          setItems((prev) => prev.map((item) => ({ ...item, unread: false })));
        }
      }
    } catch {
      toast.error(t("offlineListTitle"));
    } finally {
      setMarkingAll(false);
    }
  }

  function handleOpenItem(item: InboxItem) {
    if (item.clickBehavior === "conversation" && item.conversationId && navigation) {
      navigation.openAgent({ agentId: item.conversationId });
      if (item.status !== "opened" || item.unread) {
        void markOpened({ eventId: item.id }).catch(() => undefined);
      }
      return;
    }
    openScreen({ screenId: "event-detail", params: { eventId: item.id } });
  }

  function severityLabel(sev: SeverityFilter): string {
    if (sev === "critical") return t("sevCritical");
    if (sev === "error") return t("sevError");
    if (sev === "warning") return t("sevWarning");
    if (sev === "info") return t("sevInfo");
    return t("sevAll");
  }

  function formatRelative(iso: string): string {
    const parts = relativeTimeParts(iso);
    if (parts.kind === "justNow") return t("justNow");
    if (parts.kind === "minutes") return t("minutesAgo", { count: parts.count });
    if (parts.kind === "hours") return t("hoursAgo", { count: parts.count });
    return t("daysAgo", { count: parts.count });
  }

  function bucketLabel(bucket: DayBucket): string {
    if (bucket === "today") return t("today");
    if (bucket === "yesterday") return t("yesterday");
    return t("earlier");
  }

  const unreadCount = summary?.unreadCount ?? 0;

  const grouped = useMemo(() => {
    const out: Array<{ bucket: DayBucket; items: InboxItem[] }> = [];
    for (const item of items) {
      const bucket = dayBucketKey(item.inboxAt);
      const last = out.at(-1);
      if (last && last.bucket === bucket) {
        last.items.push(item);
      } else {
        out.push({ bucket, items: [item] });
      }
    }
    return out;
  }, [items]);

  const padH = layout.compact ? 16 : 24;

  const styles = useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      toolbar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingHorizontal: padH,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      toolbarLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flexShrink: 1,
      },
      segmented: {
        flexDirection: "row" as const,
        backgroundColor: theme.colors.surface1,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        padding: 2,
      },
      segBtn: (active: boolean) => ({
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: active ? theme.colors.surface0 : "transparent",
      }),
      segText: (active: boolean) => ({
        fontSize: 13,
        fontWeight: "500" as const,
        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      }),
      filterTrigger: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      filterMenu: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        paddingHorizontal: padH,
        paddingVertical: 8,
        backgroundColor: theme.colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      filterOption: (active: boolean) => ({
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface0,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
      }),
      filterOptionText: (active: boolean) => ({
        fontSize: 13,
        fontWeight: "500" as const,
        color: active ? theme.colors.accentForeground : theme.colors.foreground,
      }),
      textAction: {
        fontSize: 13,
        fontWeight: "500" as const,
        color: theme.colors.accent,
      },
      groupHeader: {
        paddingHorizontal: padH,
        paddingTop: 12,
        paddingBottom: 6,
        fontSize: 12,
        fontWeight: "500" as const,
        color: theme.colors.foregroundMuted,
      },
      row: (unread: boolean, critical: boolean) => ({
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 10,
        paddingHorizontal: padH,
        paddingVertical: 13,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        borderLeftWidth: 3,
        borderLeftColor: unread && critical ? "#dc2626" : "transparent",
        backgroundColor: unread ? theme.colors.surface1 : theme.colors.surface0,
      }),
      title: (unread: boolean) => ({
        flex: 1,
        fontSize: 15,
        lineHeight: 21,
        fontWeight: unread ? ("600" as const) : ("400" as const),
        color: unread ? theme.colors.foreground : theme.colors.foregroundMuted,
      }),
      time: {
        fontSize: 12,
        lineHeight: 21,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      preview: {
        marginTop: 4,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.foregroundMuted,
      },
      meta: {
        marginTop: 6,
        fontSize: 12,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      secondaryBtn: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderRadius: 10,
        alignItems: "center" as const,
      },
      primaryBtn: {
        backgroundColor: theme.colors.accent,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderRadius: 10,
        alignItems: "center" as const,
      },
    }),
    [theme, padH],
  );

  const showOfflineBeforeLoad = !hasLoadedOnce && (loadError || hostStatus !== "online");

  return (
    <View style={styles.root}>
      {hostStatus !== "online" ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: padH,
            paddingVertical: 9,
            backgroundColor: hostStatus === "connecting" ? "rgba(245, 158, 11, 0.14)" : "rgba(239, 68, 68, 0.14)",
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text
            style={{
              fontSize: 13,
              color: hostStatus === "connecting" ? "#f59e0b" : "#ef4444",
            }}
          >
            {hostStatus === "connecting" ? t("connectingStrip") : t("offlineStrip")}
          </Text>
          {hostStatus !== "connecting" ? (
            <Pressable accessibilityRole="button" onPress={() => void fetchFirstPage()}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: "#ef4444" }}>{t("retry")}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <View style={styles.toolbar}>
        <View style={styles.toolbarLeft}>
          <View style={styles.segmented}>
            <Pressable
              accessibilityRole="button"
              style={styles.segBtn(readFilter === "unread")}
              onPress={() => setReadFilter("unread")}
            >
              <Text style={styles.segText(readFilter === "unread")}>
                {unreadCount > 0 ? t("unreadWithCount", { count: unreadCount }) : t("unread")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              style={styles.segBtn(readFilter === "all")}
              onPress={() => setReadFilter("all")}
            >
              <Text style={styles.segText(readFilter === "all")}>{t("all")}</Text>
            </Pressable>
          </View>

          <Pressable
            accessibilityRole="button"
            style={styles.filterTrigger}
            onPress={() => setSeverityMenuOpen((open) => !open)}
          >
            <Text style={{ fontSize: 13, fontWeight: "500", color: theme.colors.foreground }}>
              {severityLabel(severityFilter)}
            </Text>
          </Pressable>
        </View>

        {unreadCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            disabled={markingAll}
            onPress={() => void handleMarkAllRead()}
          >
            <Text style={styles.textAction}>{t("markAllRead")}</Text>
          </Pressable>
        ) : null}
      </View>

      {severityMenuOpen ? (
        <View style={styles.filterMenu}>
          {SEVERITY_OPTIONS.map((option) => (
            <Pressable
              key={option}
              accessibilityRole="button"
              style={styles.filterOption(severityFilter === option)}
              onPress={() => {
                setSeverityFilter(option);
                setSeverityMenuOpen(false);
              }}
            >
              <Text style={styles.filterOptionText(severityFilter === option)}>
                {severityLabel(option)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 32 }}>
        {loading && !hasLoadedOnce ? (
          <View style={{ padding: 24 }}>
            <Text style={{ fontSize: 14, color: theme.colors.foregroundMuted }}>
              {t("loadingNotifications")}
            </Text>
          </View>
        ) : showOfflineBeforeLoad ? (
          <View style={{ padding: 24, gap: 10 }}>
            <Text style={{ fontSize: 16, fontWeight: "600", color: theme.colors.foreground }}>
              {hostStatus === "connecting" ? t("connectingTitle") : t("offlineListTitle")}
            </Text>
            <Text style={{ fontSize: 14, lineHeight: 20, color: theme.colors.foregroundMuted }}>
              {hostStatus === "connecting" ? t("connectingListDesc") : t("offlineListDesc")}
            </Text>
            {hostStatus !== "connecting" ? (
              <Pressable
                accessibilityRole="button"
                style={{ ...styles.primaryBtn, marginTop: 8 }}
                onPress={() => void fetchFirstPage()}
              >
                <Text style={{ color: theme.colors.accentForeground, fontWeight: "600" }}>
                  {t("retry")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : items.length === 0 ? (
          <View style={{ paddingHorizontal: 24, paddingVertical: 56, alignItems: "center", gap: 8 }}>
            <Text style={{ fontSize: 15, fontWeight: "500", color: theme.colors.foreground }}>
              {severityFilter !== "all"
                ? t("emptyFilteredTitle")
                : readFilter === "unread"
                  ? t("emptyUnreadTitle")
                  : t("emptyAllTitle")}
            </Text>
            <Text
              style={{
                fontSize: 14,
                lineHeight: 20,
                color: theme.colors.foregroundMuted,
                textAlign: "center",
              }}
            >
              {severityFilter !== "all"
                ? t("emptyFilteredDesc")
                : readFilter === "unread"
                  ? t("emptyUnreadDesc")
                  : t("emptyAllDesc")}
            </Text>
            {severityFilter !== "all" ? (
              <Pressable
                accessibilityRole="button"
                style={{ marginTop: 6 }}
                onPress={() => setSeverityFilter("all")}
              >
                <Text style={styles.textAction}>{t("clearFilter")}</Text>
              </Pressable>
            ) : readFilter === "unread" ? (
              <Pressable
                accessibilityRole="button"
                style={{ marginTop: 6 }}
                onPress={() => setReadFilter("all")}
              >
                <Text style={styles.textAction}>{t("viewAllNotifications")}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <>
            {grouped.map((group) => (
              <View key={group.bucket}>
                <Text style={styles.groupHeader}>{bucketLabel(group.bucket)}</Text>
                {group.items.map((item) => {
                  const dotColor =
                    item.severity === "critical" || item.severity === "error"
                      ? "#ef4444"
                      : item.severity === "warning"
                        ? "#f59e0b"
                        : theme.colors.accent;
                  const metaParts = [item.source];
                  if (item.severity !== "info") metaParts.push(severityLabel(item.severity));
                  if (item.attachmentCount === 1) metaParts.push(t("attachmentOne"));
                  else if (item.attachmentCount > 1) {
                    metaParts.push(t("attachmentsMany", { count: item.attachmentCount }));
                  }
                  if (item.conversationId) metaParts.push(t("conversationLinked"));

                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      style={styles.row(item.unread, item.severity === "critical")}
                      onPress={() => handleOpenItem(item)}
                    >
                      <View style={{ width: 10, paddingTop: 7, alignItems: "center" }}>
                        {item.unread ? (
                          <View
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 999,
                              backgroundColor: dotColor,
                            }}
                          />
                        ) : null}
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                          <Text numberOfLines={2} style={styles.title(item.unread)}>
                            {item.title}
                          </Text>
                          <Text style={styles.time}>{formatRelative(item.inboxAt)}</Text>
                        </View>
                        {item.bodyPreview ? (
                          <Text numberOfLines={2} style={styles.preview}>
                            {item.bodyPreview}
                          </Text>
                        ) : null}
                        <Text style={styles.meta}>{metaParts.join(" · ")}</Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            ))}
            {nextCursor ? (
              <View style={{ padding: 16, alignItems: "center" }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={loadingMore}
                  style={styles.secondaryBtn}
                  onPress={() => void handleLoadMore()}
                >
                  <Text style={{ fontSize: 14, fontWeight: "500", color: theme.colors.foreground }}>
                    {loadingMore ? t("loadingMore") : t("loadMore")}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}
