import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  BackHandler,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  MAX_INBOX_QUERY,
  eventListRpc,
  inboxUpdatesSubscription,
} from "../shared/rpc";
import {
  dayBucketFromEpochMs,
  mergeInboxPages,
  mergeRetainedReadItems,
  parseTimestampMs,
  reconcileInboxSnapshot,
  relativeTimePartsFromEpochMs,
  type DayBucket,
} from "./inbox-state";
import { refreshInboxPages, sameRevision } from "./inbox-pages";
import { EventDetailView } from "./event-detail";
import { notifyMessages, severityKeys } from "./translations";

type ListOutput = RpcOutput<typeof eventListRpc>;
type InboxItem = ListOutput["items"][number];
type InboxCursor = NonNullable<ListOutput["nextCursor"]>;
type InboxSnapshot = ListOutput["summary"];
type ReadFilter = "unread" | "all";
type SeverityFilter = "all" | "critical" | "error" | "warning" | "info";

const SUBSCRIPTION_INPUT = {} as const;
const SEVERITY_OPTIONS: readonly SeverityFilter[] = ["all", "critical", "error", "warning", "info"];
const WIDE_BREAKPOINT = 820;

export function NotificationListScreen(props: PluginScreenProps) {
  // Never send a previous host's private search or selection to a newly selected host.
  return <HostInbox key={props.host.id} {...props} />;
}

function HostInbox({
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

  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const isWide = containerWidth !== null ? containerWidth > WIDE_BREAKPOINT : !layout.compact;

  const [readFilter, setReadFilter] = useState<ReadFilter>("unread");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [menu, setMenu] = useState<"severity" | "source" | null>(null);
  const severityMenuOpen = menu === "severity";
  const [sources, setSources] = useState<string[]>([]);
  const [source, setSource] = useState<string>();
  const [searchText, setSearchText] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectionRev, setSelectionRev] = useState(0);
  const [selectionSession, setSelectionSession] = useState(0);
  const [retainedReadItems, setRetainedReadItems] = useState<ReadonlyMap<string, InboxItem>>(
    () => new Map(),
  );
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
  const [loadedFilters, setLoadedFilters] = useState<typeof filters | null>(null);
  const hasLoadedOnce = loadedFilters === filters;
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);

  const [now, setNow] = useState(Date.now);
  const loadedItems = useRef<InboxItem[]>([]);
  const scrollViewRef = useRef<NativeScrollView | null>(null);
  const scrollOffsetRef = useRef(0);
  const filterSessionRef = useRef(0);
  const openedCandidatesRef = useRef<Map<string, InboxItem>>(new Map());
  const readFilterRef = useRef(readFilter);
  readFilterRef.current = readFilter;
  const pageSnapshot = useRef<InboxSnapshot | null>(null);
  const refreshing = useRef(false);
  const requestSeq = useRef(0);
  const loadedSnapshotRef = useRef<InboxSnapshot | null>(null);
  const pendingSnapshotRef = useRef<InboxSnapshot | null>(null);
  const hasAttemptedInitialFetchRef = useRef(false);
  const refreshTriggerRef = useRef<() => void>(() => {});

  const retainOpenedItem = useCallback((eventId: string, inboxVersion: number | undefined, sessionId: number) => {
    if (
      sessionId !== filterSessionRef.current ||
      readFilterRef.current !== "unread" ||
      !openedCandidatesRef.current.has(eventId)
    ) {
      return;
    }
    const base =
      loadedItems.current.find((entry) => entry.id === eventId) ??
      openedCandidatesRef.current.get(eventId);
    if (!base) return;
    const readCopy: InboxItem = {
      ...base,
      unread: false,
      status: "opened",
      inboxVersion: inboxVersion ?? base.inboxVersion,
    };
    setRetainedReadItems((current) => {
      const existing = current.get(eventId);
      if (
        existing &&
        !existing.unread &&
        existing.status === "opened" &&
        existing.inboxVersion === readCopy.inboxVersion
      ) {
        return current;
      }
      const next = new Map(current);
      next.set(eventId, readCopy);
      return next;
    });
  }, []);

  const fetchFirstPage = useCallback(
    async (options?: { silent?: boolean }) => {
      const seq = (requestSeq.current += 1);
      hasAttemptedInitialFetchRef.current = true;
      refreshing.current = true;
      setLoadingMore(false);
      if (!options?.silent) {
        setLoading(true);
        setLoadError(false);
      }
      let needsFollowUpRefresh = false;
      try {
        const result = await refreshInboxPages(
          loadedItems.current,
          (limit, cursor) => listEvents({
            ...filters,
            includeSources: !cursor,
            limit,
            cursor,
          }),
          () => requestSeq.current === seq,
        );
        if (!result || requestSeq.current !== seq) return;
        const latest = loadedSnapshotRef.current;
        if (latest?.epoch === result.summary.epoch && latest.revision > result.summary.revision) {
          setLoadError(true);
          return;
        }
        loadedItems.current = result.items;
        pageSnapshot.current = loadedSnapshotRef.current = result.summary;
        setSources(result.sources ?? []);
        setItems(result.items);
        setNextCursor(result.nextCursor);
        setLoadedFilters(filters);
        setLoadError(false);

        const pending = pendingSnapshotRef.current;
        pendingSnapshotRef.current = null;
        if (pending) {
          const reconciled = reconcileInboxSnapshot(result.summary, pending);
          if (reconciled.changed) {
            loadedSnapshotRef.current = reconciled.snapshot;
            needsFollowUpRefresh = true;
          }
        }

        // If the user opened an unread item in this session (including on narrow screen
        // before returning, or when live refresh beats the detail callback) and the server
        // now omits it from the unread list, retain it in-place as read.
        if (filters.filter === "unread" && openedCandidatesRef.current.size > 0) {
          const serverIds = new Set(result.items.map((entry) => entry.id));
          setRetainedReadItems((current) => {
            let next: Map<string, InboxItem> | null = null;
            for (const [id, candidate] of openedCandidatesRef.current) {
              if (!serverIds.has(id) && !current.has(id)) {
                next ??= new Map(current);
                next.set(id, { ...candidate, unread: false, status: "opened" });
              }
            }
            return next ?? current;
          });
        }
      } catch {
        if (requestSeq.current !== seq) return;
        pendingSnapshotRef.current = null;
        setLoadError(true);
      } finally {
        if (requestSeq.current === seq) {
          refreshing.current = false;
          setLoading(false);
        }
      }
      if (needsFollowUpRefresh && requestSeq.current === seq) {
        void fetchFirstPage({ silent: true });
      }
    },
    [listEvents, filters],
  );

  refreshTriggerRef.current = () => {
    void fetchFirstPage({ silent: hasLoadedOnce });
  };

  useEffect(() => {
    filterSessionRef.current += 1;
    loadedItems.current = [];
    scrollOffsetRef.current = 0;
    openedCandidatesRef.current.clear();
    pageSnapshot.current = null;
    setItems([]);
    setRetainedReadItems(new Map());
    setNextCursor(null);
    setLoadedFilters(null);
    void fetchFirstPage();
    return () => { requestSeq.current += 1; };
  }, [fetchFirstPage, host.id]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      const current = Date.now();
      setNow(current);
      timer = setTimeout(tick, 60_000 - (current % 60_000));
    }
    tick();
    const subscription = AppState?.addEventListener("change", (state) => {
      if (state !== "active") return;
      clearTimeout(timer);
      tick();
      refreshTriggerRef.current();
    });
    return () => {
      clearTimeout(timer);
      subscription?.remove();
    };
  }, []);

  // Auto-refresh when host transitions back online.
  useEffect(() => {
    const previous = prevHostStatus.current;
    prevHostStatus.current = hostStatus;
    if (previous !== "online" && hostStatus === "online") {
      refreshTriggerRef.current();
    }
  }, [hostStatus]);

  // Live subscription: reconcile snapshot and refresh loaded pages on new revision/epoch.
  const onInboxUpdate = useCallback((incoming: InboxSnapshot) => {
    if (loadedSnapshotRef.current === null && (refreshing.current || !hasAttemptedInitialFetchRef.current)) {
      pendingSnapshotRef.current = reconcileInboxSnapshot(pendingSnapshotRef.current, incoming).snapshot;
      return;
    }
    const reconciled = reconcileInboxSnapshot(loadedSnapshotRef.current, incoming);
    if (!reconciled.changed) return;
    loadedSnapshotRef.current = reconciled.snapshot;
    refreshTriggerRef.current();
  }, []);

  useSubscription(inboxUpdatesSubscription, SUBSCRIPTION_INPUT, onInboxUpdate);

  async function handleLoadMore() {
    if (!nextCursor || loadingMore || loading || refreshing.current) return;
    const seq = ++requestSeq.current;
    setLoadingMore(true);
    try {
      const result = await listEvents({
        ...filters,
        limit: 30,
        cursor: nextCursor,
      });
      if (seq !== requestSeq.current) return;
      if (!pageSnapshot.current || !sameRevision(pageSnapshot.current, result.summary)) {
        refreshTriggerRef.current();
        return;
      }
      loadedItems.current = mergeInboxPages(loadedItems.current, result.items);
      setItems(loadedItems.current);
      setNextCursor(result.nextCursor);
      loadedSnapshotRef.current = reconcileInboxSnapshot(loadedSnapshotRef.current, result.summary).snapshot;
    } catch {
      if (seq === requestSeq.current) toast.error(t("offlineListTitle"));
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  }

  const handleOpenItem = useCallback((item: InboxItem) => {
    if (readFilterRef.current === "unread") {
      openedCandidatesRef.current.set(item.id, item);
    }
    setSelectedId(item.id);
    setSelectionRev((rev) => rev + 1);
    setSelectionSession(filterSessionRef.current);
  }, []);

  const handleCloseNarrowDetail = useCallback(() => {
    setSelectedId(null);
  }, []);

  const handleEventRead = useCallback(
    (id: string, version: number) => retainOpenedItem(id, version, selectionSession),
    [retainOpenedItem, selectionSession],
  );

  function handleListScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    const y = event?.nativeEvent?.contentOffset?.y;
    if (typeof y === "number" && Number.isFinite(y)) {
      scrollOffsetRef.current = y;
    }
  }

  const showNarrowDetail = !isWide && selectedId !== null;

  useEffect(() => {
    if (!showNarrowDetail) {
      if (scrollOffsetRef.current > 0) {
        scrollViewRef.current?.scrollTo?.({ y: scrollOffsetRef.current, animated: false });
      }
      return;
    }
    const subscription = BackHandler?.addEventListener("hardwareBackPress", () => {
      setSelectedId(null);
      return true;
    });
    return () => {
      subscription?.remove();
    };
  }, [showNarrowDetail]);

  function handleLayout(event: LayoutChangeEvent) {
    const nextWidth = event?.nativeEvent?.layout?.width;
    if (typeof nextWidth === "number" && nextWidth > 0 && nextWidth !== containerWidth) {
      setContainerWidth(nextWidth);
    }
  }

  const severityLabels = useMemo(
    () => ({
      all: t("sevAll"),
      critical: t(severityKeys.critical),
      error: t(severityKeys.error),
      warning: t(severityKeys.warning),
      info: t(severityKeys.info),
    }),
    [t],
  );

  function severityLabel(sev: SeverityFilter): string {
    return severityLabels[sev];
  }

  const rowStrings = useMemo(
    () => ({
      unread: t("unread"),
      sensitivePreview: t("sensitivePreview"),
      attachmentOne: t("attachmentOne"),
      conversationLinked: t("conversationLinked"),
    }),
    [t],
  );

  function bucketLabel(bucket: DayBucket): string {
    if (bucket === "today") return t("today");
    if (bucket === "yesterday") return t("yesterday");
    return t("earlier");
  }

  const displayItems = useMemo(
    () => (readFilter === "unread" ? mergeRetainedReadItems(items, retainedReadItems) : items),
    [items, readFilter, retainedReadItems],
  );

  const grouped = useMemo(() => {
    const out: Array<{
      bucket: DayBucket;
      entries: Array<{ item: InboxItem; relativeTime: string; attachmentA11y: string | undefined }>;
    }> = [];
    for (const item of displayItems) {
      const ts = parseTimestampMs(item.inboxAt);
      const bucket = dayBucketFromEpochMs(ts, now);
      const parts = relativeTimePartsFromEpochMs(ts, now);
      const relativeTime =
        parts.kind === "justNow"
          ? t("justNow")
          : parts.kind === "minutes"
            ? t("minutesAgo", { count: parts.count })
            : parts.kind === "hours"
              ? t("hoursAgo", { count: parts.count })
              : t("daysAgo", { count: parts.count });
      const attachmentA11y =
        item.attachmentCount === 1
          ? rowStrings.attachmentOne
          : item.attachmentCount > 1
            ? t("attachmentsMany", { count: item.attachmentCount })
            : undefined;
      const entry = { item, relativeTime, attachmentA11y };
      const last = out.at(-1);
      if (last && last.bucket === bucket) {
        last.entries.push(entry);
      } else {
        out.push({ bucket, entries: [entry] });
      }
    }
    return out;
  }, [displayItems, now, t, rowStrings.attachmentOne]);

  const scrollFilterKey = useMemo(() => JSON.stringify([host.id, filters]), [host.id, filters]);

  const padH = isWide ? 24 : 16;

  const styles = useMemo(
    () => ({
      shell: {
        flex: 1,
        width: "100%" as const,
        maxWidth: isWide ? 1460 : undefined,
        alignSelf: "center" as const,
        backgroundColor: theme.colors.surface0,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        minHeight: isWide ? 60 : 54,
        paddingHorizontal: padH,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      headerTitle: {
        fontSize: isWide ? 23 : 21,
        lineHeight: isWide ? 28 : 26,
        fontWeight: "700" as const,
        color: theme.colors.foreground,
      },
      panes: {
        flex: 1,
        flexDirection: isWide ? ("row" as const) : ("column" as const),
        minHeight: 0,
      },
      listPane: isWide
        ? {
            width: "39%" as const,
            minWidth: 350,
            flexShrink: 0,
            borderRightWidth: 1,
            borderRightColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }
        : {
            flex: 1,
            width: "100%" as const,
            backgroundColor: theme.colors.surface0,
          },
      detailPane: {
        flex: 1,
        minWidth: 0,
        backgroundColor: theme.colors.surface0,
      },
      tabBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        columnGap: isWide ? 24 : 18,
        paddingHorizontal: padH,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      tab: (active: boolean) => ({
        minHeight: 44,
        minWidth: 40,
        justifyContent: "center" as const,
        alignItems: "center" as const,
        borderBottomWidth: 2,
        borderBottomColor: active ? theme.colors.accent : "transparent",
      }),
      label: (active: boolean) => ({
        fontSize: 14,
        fontWeight: active ? "600" as const : "400" as const,
        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
      }),
      searchBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        columnGap: 12,
        rowGap: 8,
        paddingHorizontal: padH,
        paddingVertical: 12,
      },
      searchBox: {
        flex: 1,
        minWidth: 140,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 12,
        minHeight: 40,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
      },
      searchInput: {
        flex: 1,
        minWidth: 0,
        height: 40,
        color: theme.colors.foreground,
        fontSize: 14,
      },
      action: {
        minHeight: 40,
        justifyContent: "center" as const,
      },
      filterLabel: (active: boolean) => ({
        fontSize: 13,
        fontWeight: active ? "600" as const : "400" as const,
        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
      }),
      textAction: {
        fontSize: 13,
        fontWeight: "500" as const,
        color: theme.colors.accent,
      },
      filterMenu: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        paddingHorizontal: padH,
        paddingVertical: 6,
        gap: 4,
        backgroundColor: theme.colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      groupHeader: {
        paddingHorizontal: padH,
        paddingVertical: 7,
        backgroundColor: theme.colors.surface1,
        borderTopWidth: 1,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
      },
      groupHeaderText: {
        fontSize: 12,
        lineHeight: 16,
        fontWeight: "500" as const,
        color: theme.colors.foregroundMuted,
      },
      row: (selected: boolean, pressed: boolean) => ({
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        paddingHorizontal: padH,
        paddingVertical: 14,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: selected
          ? theme.colors.surface2
          : pressed
            ? theme.colors.surface1
            : theme.colors.surface0,
      }),
      dotColumn: {
        width: 16,
        paddingTop: 7,
        alignItems: "flex-start" as const,
        flexShrink: 0,
      },
      unreadDot: {
        width: 7,
        height: 7,
        borderRadius: 999,
        backgroundColor: theme.colors.accent,
      },
      title: (unread: boolean) => ({
        fontSize: 15,
        lineHeight: 22,
        fontWeight: unread ? "600" as const : "400" as const,
        color: theme.colors.foreground,
      }),
      preview: {
        marginTop: 3,
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.foregroundMuted,
      },
      metaRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        minWidth: 0,
      },
      metaText: {
        fontSize: 12,
        lineHeight: 17,
        color: theme.colors.foregroundMuted,
      },
      timeText: {
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
        textAlign: "right" as const,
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
    [theme, padH, isWide],
  );

  const showOfflineBeforeLoad = !hasLoadedOnce && (loadError || hostStatus !== "online");

  return (
    <View style={styles.shell} onLayout={handleLayout}>
      {showNarrowDetail ? (
        <EventDetailView
          eventId={selectedId}
          theme={theme}
          host={host}
          layout={layout}
          navigation={navigation}
          openScreen={openScreen}
          embedded={false}
          isWide={false}
          reloadKey={selectionRev}
          onBack={handleCloseNarrowDetail}
          onEventRead={handleEventRead}
        />
      ) : (
        <>
          <View style={styles.header}>
            <Text accessibilityRole="header" style={styles.headerTitle}>
              {t("inboxTitle")}
            </Text>
          </View>

          <View style={styles.panes}>
            <View style={styles.listPane}>
          <View style={styles.tabBar}>
            {(["unread", "all"] as const).map((filter) => (
              <Pressable
                key={filter}
                accessibilityRole="tab"
                accessibilityState={{ selected: readFilter === filter }}
                style={styles.tab(readFilter === filter)}
                onPress={() => setReadFilter(filter)}
              >
                <Text style={styles.label(readFilter === filter)}>
                  {t(filter)}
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
              <Text style={styles.filterLabel(severityFilter !== "all" || severityMenuOpen)}>
                {severityLabel(severityFilter)} {severityMenuOpen ? "▴" : "▾"}
              </Text>
            </Pressable>
          </View>

          <View style={styles.searchBar}>
            <View style={styles.searchBox}>
              <Icon name="Search" size={16} color={theme.colors.foregroundMuted} />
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
                style={styles.searchInput}
              />
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("sourceFilter", { source: source ?? t("allSources") })}
              accessibilityState={{ expanded: menu === "source" }}
              style={{ ...styles.action, maxWidth: "40%" }}
              onPress={() => setMenu(menu === "source" ? null : "source")}
            >
              <Text numberOfLines={1} style={styles.filterLabel(Boolean(source) || menu === "source")}>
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
              style={{
                maxHeight: 180,
                flexGrow: 0,
                backgroundColor: theme.colors.surface1,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
              }}
              keyboardShouldPersistTaps="handled"
              data={[null, ...sources]}
              keyExtractor={(option) => option ?? ""}
              renderItem={({ item }) => {
                const selected = (item ?? undefined) === source;
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={{
                      ...styles.action,
                      paddingHorizontal: padH,
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                    }}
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
                    paddingHorizontal: isWide ? 12 : 8,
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
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingHorizontal: padH,
                minHeight: 44,
                backgroundColor: theme.colors.surface1,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
              }}
            >
              <Text accessibilityRole="alert" style={{ ...styles.metaText, flex: 1 }}>
                {hostStatus === "connecting"
                  ? t("connectingStrip")
                  : hostStatus !== "online"
                    ? t("offlineStrip")
                    : t("refreshFailed")}
              </Text>
              {hostStatus !== "connecting" ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.action}
                  onPress={() => void fetchFirstPage()}
                >
                  <Text style={styles.textAction}>{t("retry")}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <ScrollView
            ref={scrollViewRef}
            key={scrollFilterKey}
            style={{ flex: 1 }}
            onScroll={handleListScroll}
            scrollEventThrottle={16}
            maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 8 }}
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
                  {hostStatus === "connecting"
                    ? t("connectingListDesc")
                    : hostStatus !== "online"
                      ? t("offlineListDesc")
                      : t("loadFailedDesc")}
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
            ) : displayItems.length === 0 ? (
              <View style={{ paddingHorizontal: 24, paddingVertical: 64, alignItems: "center", gap: 8 }}>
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
                {hasFilters ? (
                  <Pressable
                    accessibilityRole="button"
                    style={{ ...styles.action, marginTop: 4 }}
                    onPress={clearFilters}
                  >
                    <Text style={styles.textAction}>{t("clearFilter")}</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <>
                {grouped.map((group) => (
                  <Fragment key={group.bucket}>
                    <View style={styles.groupHeader}>
                      <Text style={styles.groupHeaderText}>{bucketLabel(group.bucket)}</Text>
                    </View>
                    {group.entries.map(({ item, relativeTime, attachmentA11y }) => (
                      <InboxRow
                        key={item.id}
                        item={item}
                        selected={isWide && selectedId === item.id}
                        isWide={isWide}
                        relativeTime={relativeTime}
                        severityText={severityLabels[item.severity]}
                        unreadLabel={rowStrings.unread}
                        sensitivePreviewText={rowStrings.sensitivePreview}
                        attachmentA11y={attachmentA11y}
                        conversationLinkedText={rowStrings.conversationLinked}
                        foregroundMuted={theme.colors.foregroundMuted}
                        styles={styles}
                        onOpen={handleOpenItem}
                      />
                    ))}
                  </Fragment>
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

        {isWide ? (
          <View style={styles.detailPane}>
            <EventDetailView
              eventId={selectedId}
              theme={theme}
              host={host}
              layout={layout}
              navigation={navigation}
              openScreen={openScreen}
              embedded={true}
              isWide={isWide}
              reloadKey={selectionRev}
              onEventRead={handleEventRead}
            />
          </View>
        ) : null}
          </View>
        </>
      )}
    </View>
  );
}

interface InboxRowStyles {
  readonly row: (selected: boolean, pressed: boolean) => object;
  readonly dotColumn: object;
  readonly unreadDot: object;
  readonly title: (unread: boolean) => object;
  readonly preview: object;
  readonly metaRow: object;
  readonly metaText: object;
  readonly timeText: object;
}

interface InboxRowProps {
  readonly item: InboxItem;
  readonly selected: boolean;
  readonly isWide: boolean;
  readonly relativeTime: string;
  readonly severityText: string;
  readonly unreadLabel: string;
  readonly sensitivePreviewText: string;
  readonly attachmentA11y: string | undefined;
  readonly conversationLinkedText: string;
  readonly foregroundMuted: PluginScreenProps["theme"]["colors"]["foregroundMuted"];
  readonly styles: InboxRowStyles;
  readonly onOpen: (item: InboxItem) => void;
}

const InboxRow = memo(function InboxRow({
  item,
  selected,
  isWide,
  relativeTime,
  severityText,
  unreadLabel,
  sensitivePreviewText,
  attachmentA11y,
  conversationLinkedText,
  foregroundMuted,
  styles,
  onOpen,
}: InboxRowProps) {
  const preview = item.sensitive ? sensitivePreviewText : item.bodyPreview;
  const a11yLabel = [
    item.unread && unreadLabel,
    item.title,
    item.source,
    severityText,
    attachmentA11y,
    item.conversationId && conversationLinkedText,
    relativeTime,
    preview,
  ]
    .filter(Boolean)
    .join(", ");

  const metaLine = `${item.source} · ${severityText}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={a11yLabel}
      style={({ pressed }) => styles.row(selected, pressed)}
      onPress={() => onOpen(item)}
    >
      <View style={styles.dotColumn}>
        {item.unread ? <View style={styles.unreadDot} /> : null}
      </View>

      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={2} style={styles.title(item.unread)}>
          {item.title}
        </Text>
        {preview ? (
          <Text numberOfLines={isWide ? 1 : 2} style={styles.preview}>
            {preview}
          </Text>
        ) : null}
        <View style={{ ...styles.metaRow, marginTop: 6 }}>
          <Text numberOfLines={1} style={{ ...styles.metaText, flexShrink: 1 }}>
            {metaLine}
          </Text>
          {item.attachmentCount > 0 ? (
            <Icon
              name="Paperclip"
              size={13}
              color={foregroundMuted}
            />
          ) : null}
        </View>
      </View>

      <View style={{ marginLeft: 12, paddingTop: 2, alignSelf: "flex-start" }}>
        <Text accessible={false} style={styles.timeText}>
          {relativeTime}
        </Text>
      </View>
    </Pressable>
  );
});
