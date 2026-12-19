import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { FlatList, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  MAX_INBOX_QUERY,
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
import { notifyMessages, severityKeys } from "./translations";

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
  const [menu, setMenu] = useState<"severity" | "source" | null>(null);
  const severityMenuOpen = menu === "severity";
  const [sources, setSources] = useState<string[]>([]);
  const [source, setSource] = useState<string>();
  const [searchText, setSearchText] = useState("");
  const [query, setQuery] = useState("");
  const hasFilters = severityFilter !== "all" || source !== undefined || query !== "";
  const searchPending = searchText.trim() !== query;

  useEffect(() => {
    const next = searchText.trim();
    if (!next) {
      setQuery("");
      return;
    }
    const timer = setTimeout(() => setQuery(next), 300);
    return () => clearTimeout(timer);
  }, [searchText]);

  function clearFilters() {
    setMenu(null);
    setSeverityFilter("all");
    setSource(undefined);
    setSearchText("");
    setQuery("");
    setReadFilter("all");
  }

  const filters = useMemo(() => ({
    filter: readFilter,
    severity: severityFilter === "all" ? undefined : severityFilter,
    source,
    query: query || undefined,
  }), [readFilter, severityFilter, source, query]);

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
      setLoadingMore(false);
      if (!options?.silent) {
        setLoading(true);
        setLoadError(false);
      }
      try {
        const result = await listEvents({
          ...filters,
          includeSources: true,
          limit: 30,
        });
        if (requestSeq.current !== seq) return;
        setSources(result.sources ?? []);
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
    [listEvents, filters],
  );

  refreshTriggerRef.current = () => {
    void fetchFirstPage({ silent: hasLoadedOnce });
  };

  useEffect(() => {
    setSummary(null);
    setSources([]);
    setSource(undefined);
    setSearchText("");
    setQuery("");
    loadedSnapshotRef.current = null;
  }, [host.id]);

  useEffect(() => {
    setItems([]);
    setNextCursor(null);
    setHasLoadedOnce(false);
    void fetchFirstPage();
  }, [fetchFirstPage, host.id]);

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
    if (!nextCursor || loadingMore || loading) return;
    const seq = requestSeq.current;
    setLoadingMore(true);
    try {
      const result = await listEvents({
        ...filters,
        limit: 30,
        cursor: nextCursor,
      });
      if (seq !== requestSeq.current) return;
      setItems((prev) => mergeInboxPages(prev, result.items));
      setNextCursor(result.nextCursor);
      setSummary((current) => reconcileInboxSnapshot(current, result.summary).snapshot);
    } catch {
      if (seq === requestSeq.current) toast.error(t("offlineListTitle"));
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  }

  async function handleMarkAllRead() {
    if (markingAll) return;
    setMarkingAll(true);
    try {
      await markAllRead({});
      // Filters or incoming notifications may have changed during the mutation.
      refreshTriggerRef.current();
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
    return sev === "all" ? t("sevAll") : t(severityKeys[sev]);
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
      root: {
        flex: 1,
        width: "100%" as const,
        maxWidth: 880,
        alignSelf: "center" as const,
        backgroundColor: theme.colors.surface0,
      },
      toolbar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        columnGap: 16,
        paddingHorizontal: padH,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      tab: (active: boolean) => ({
        minHeight: 48,
        minWidth: 44,
        justifyContent: "center" as const,
        alignItems: "center" as const,
        borderBottomWidth: 2,
        borderBottomColor: active ? theme.colors.accent : "transparent",
      }),
      label: (active: boolean) => ({
        fontSize: 14,
        fontWeight: active ? "600" as const : "400" as const,
        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      }),
      action: { minHeight: 44, justifyContent: "center" as const },
      textAction: { fontSize: 14, fontWeight: "600" as const, color: theme.colors.foreground },
      filterMenu: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        paddingHorizontal: padH,
        paddingVertical: 6,
        backgroundColor: theme.colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      groupHeader: {
        paddingHorizontal: padH,
        paddingVertical: 13,
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.foregroundMuted,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 10,
        paddingHorizontal: padH,
        paddingVertical: 14,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      title: (unread: boolean) => ({
        flex: 1,
        fontSize: 16,
        lineHeight: 22,
        fontWeight: unread ? "700" as const : "400" as const,
        color: theme.colors.foreground,
      }),
      time: {
        fontSize: 13,
        lineHeight: 22,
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
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.foregroundMuted,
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
      <View style={styles.toolbar}>
        {(["unread", "all"] as const).map((filter) => (
          <Pressable
            key={filter}
            accessibilityRole="tab"
            accessibilityState={{ selected: readFilter === filter }}
            style={styles.tab(readFilter === filter)}
            onPress={() => setReadFilter(filter)}
          >
            <Text style={styles.label(readFilter === filter)}>
              {filter === "unread" && unreadCount > 0
                ? t("unreadWithCount", { count: unreadCount })
                : t(filter)}
            </Text>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: severityMenuOpen }}
          accessibilityLabel={t("levelFilter", { level: severityLabel(severityFilter) })}
          style={{ ...styles.action, marginLeft: "auto" }}
          onPress={() => setMenu(severityMenuOpen ? null : "severity")}
        >
          <Text style={styles.label(severityFilter !== "all" || severityMenuOpen)}>
            {severityLabel(severityFilter)} {severityMenuOpen ? "▴" : "▾"}
          </Text>
        </Pressable>
      </View>
      <View style={{ ...styles.toolbar, columnGap: 12, paddingVertical: 4 }}>
        <TextInput
          accessibilityLabel={t("searchInbox")}
          placeholder={t("searchInbox")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={MAX_INBOX_QUERY}
          value={searchText}
          onChangeText={(text) => setSearchText(text.replace(/[\u0000-\u001f\u007f]/gu, " "))}
          onFocus={() => setMenu(null)}
          style={{
            flex: 1, minWidth: 130, height: 40, paddingHorizontal: 10, borderRadius: 8,
            color: theme.colors.foreground, backgroundColor: theme.colors.surface1, fontSize: 14,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sourceFilter", { source: source ?? t("allSources") })}
          accessibilityState={{ expanded: menu === "source" }}
          style={{ ...styles.action, maxWidth: "40%" }}
          onPress={() => setMenu(menu === "source" ? null : "source")}
        >
          <Text numberOfLines={1} style={styles.label(!!source || menu === "source")}>
            {source ?? t("allSources")} {menu === "source" ? "▴" : "▾"}
          </Text>
        </Pressable>
        {hasFilters || searchPending ? (
          <Pressable accessibilityRole="button" style={styles.action} onPress={clearFilters}>
            <Text style={styles.textAction}>{t("clearFilter")}</Text>
          </Pressable>
        ) : null}
      </View>
      {menu === "source" ? (
        <FlatList
          style={{ maxHeight: 180, flexGrow: 0, backgroundColor: theme.colors.surface1 }}
          keyboardShouldPersistTaps="handled"
          data={[null, ...sources]}
          keyExtractor={(option) => option ?? ""}
          renderItem={({ item }) => {
            const selected = (item ?? undefined) === source;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected }}
                style={{ ...styles.action, paddingHorizontal: padH,
                  backgroundColor: selected ? theme.colors.surface2 : "transparent" }}
                onPress={() => {
                  setSource(item ?? undefined);
                  setMenu(null);
                }}
              >
                <Text style={styles.label(selected)}>{item ?? t("allSources")}</Text>
              </Pressable>
            );
          }}
        />
      ) : null}
      {severityMenuOpen ? (
        <View style={styles.filterMenu}>
          {SEVERITY_OPTIONS.map((option) => (
            <Pressable
              key={option}
              accessibilityRole="button"
              accessibilityState={{ selected: severityFilter === option }}
              style={{
                ...styles.action,
                minWidth: 44,
                alignItems: "center",
                paddingHorizontal: layout.compact ? 5 : 12,
                borderRadius: 6,
                backgroundColor: severityFilter === option ? theme.colors.surface2 : "transparent",
              }}
              onPress={() => {
                setSeverityFilter(option);
                setMenu(null);
              }}
            >
              <Text style={styles.label(severityFilter === option)}>{severityLabel(option)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {hasLoadedOnce && (hostStatus !== "online" || loadError) ? (
        <View style={{ ...styles.toolbar, backgroundColor: theme.colors.surface1, minHeight: 44 }}>
          <Text accessibilityRole="alert" style={{ ...styles.meta, flex: 1 }}>
            {hostStatus === "connecting" ? t("connectingStrip")
              : hostStatus !== "online" ? t("offlineStrip") : t("refreshFailed")}
          </Text>
          {hostStatus !== "connecting" ? (
            <Pressable accessibilityRole="button" style={styles.action} onPress={() => void fetchFirstPage()}>
              <Text style={styles.textAction}>{t("retry")}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <ScrollView
        key={JSON.stringify([host.id, filters])}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 32 }}
      >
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
              {hasFilters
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
              {hasFilters
                ? t("emptyFilteredDesc")
                : readFilter === "unread"
                  ? t("emptyUnreadDesc")
                  : t("emptyAllDesc")}
            </Text>
            {!hasFilters && readFilter === "unread" ? (
              <Pressable
                accessibilityRole="button"
                style={styles.action}
                onPress={() => setReadFilter("all")}
              >
                <Text style={styles.textAction}>{t("viewAllNotifications")}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <>
            {grouped.map((group, index) => (
              <View key={group.bucket}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={styles.groupHeader}>{bucketLabel(group.bucket)}</Text>
                  {index === 0 && unreadCount > 0 && !hasFilters && !searchPending && hostStatus === "online" ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={markingAll}
                      style={{ ...styles.action, paddingHorizontal: padH }}
                      onPress={() => void handleMarkAllRead()}
                    >
                      <Text style={{ ...styles.meta, fontWeight: "600" }}>{t("markAllRead")}</Text>
                    </Pressable>
                  ) : null}
                </View>
                {group.items.map((item) => {
                  const metaParts = [item.source];
                  if (item.attachmentCount === 1) metaParts.push(t("attachmentOne"));
                  else if (item.attachmentCount > 1) {
                    metaParts.push(t("attachmentsMany", { count: item.attachmentCount }));
                  }
                  if (item.conversationId) metaParts.push(t("conversationLinked"));

                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      accessibilityLabel={[item.unread && t("unread"), item.title, severityLabel(item.severity),
                        ...metaParts, formatRelative(item.inboxAt), item.bodyPreview].filter(Boolean).join(", ")}
                      style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.colors.surface1 }]}
                      onPress={() => handleOpenItem(item)}
                    >
                      <View style={{ width: 10, paddingTop: 7, alignItems: "center" }}>
                        {item.unread ? (
                          <View
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 999,
                              backgroundColor: theme.colors.accent,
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
                        <View style={{ marginTop: 7, flexDirection: "row", gap: 8, alignItems: "center" }}>
                          {item.severity !== "info" ? (
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                              <View style={{
                                width: 3, height: 12, borderRadius: 2,
                                backgroundColor: item.severity === "warning"
                                  ? theme.colors.statusWarning : theme.colors.statusDanger,
                              }} />
                              <Text style={{ ...styles.meta, color: theme.colors.foreground, fontWeight: "600" }}>
                                {severityLabel(item.severity)}
                              </Text>
                            </View>
                          ) : null}
                          <Text numberOfLines={1} style={{ ...styles.meta, flex: 1 }}>{metaParts.join(" · ")}</Text>
                        </View>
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
