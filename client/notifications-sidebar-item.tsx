import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { inboxSummaryRpc, inboxUpdatesSubscription } from "../shared/rpc";
import { reconcileInboxSnapshot } from "./inbox-state";

type InboxSnapshot = RpcOutput<typeof inboxSummaryRpc>;

const SUBSCRIPTION_INPUT = {} as const;

export function NotificationsSidebarItem({
  theme,
  host,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const hosts = useHosts();
  const hostStatus = hosts.find((entry) => entry.serverId === host.id)?.status ?? "online";
  const hostStatusRef = useRef(hostStatus);
  hostStatusRef.current = hostStatus;
  const prevHostStatus = useRef(hostStatus);
  const requestSeq = useRef(0);
  const fetchSummary = useRpc(inboxSummaryRpc);
  const [snapshot, setSnapshot] = useState<InboxSnapshot | null>(null);

  const applySnapshot = useCallback((incoming: InboxSnapshot) => {
    setSnapshot((current) => reconcileInboxSnapshot(current, incoming).snapshot);
  }, []);

  const subState = useSubscription(inboxUpdatesSubscription, SUBSCRIPTION_INPUT, applySnapshot);

  const refreshSummary = useCallback(async () => {
    const seq = (requestSeq.current += 1);
    try {
      const next = await fetchSummary({});
      if (requestSeq.current !== seq) return;
      applySnapshot(next);
    } catch {
      // Preserve last known badge on transient transport failure.
    }
  }, [fetchSummary, applySnapshot]);

  // Reset host-scoped snapshot when host switches and fetch initial summary.
  useEffect(() => {
    prevHostStatus.current = hostStatusRef.current;
    setSnapshot(null);
    void refreshSummary();
    return () => {
      requestSeq.current += 1;
    };
  }, [host.id, refreshSummary]);

  // Reconcile when host transitions back online.
  useEffect(() => {
    const previous = prevHostStatus.current;
    prevHostStatus.current = hostStatus;
    if (previous !== "online" && hostStatus === "online") {
      void refreshSummary();
    }
  }, [hostStatus, refreshSummary]);

  // Recurring fallback polling while subscription is closed or errored and host is online.
  useEffect(() => {
    if (hostStatus !== "online") return;
    if (subState.status !== "closed" && subState.status !== "error") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        if (cancelled) return;
        void refreshSummary().finally(() => {
          if (!cancelled) schedule();
        });
      }, 5_000);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [host.id, hostStatus, subState.status, refreshSummary]);

  const unreadCount = snapshot?.unreadCount ?? 0;
  const hasCritical = snapshot?.hasCriticalUnread ?? false;
  const active =
    currentScreen?.screenId === "notifications" || currentScreen?.screenId === "event-detail";

  const badgeText = unreadCount > 99 ? "99+" : String(unreadCount);

  return (
    <SidebarRow
      icon="Bell"
      label="Paseo Notify"
      active={active}
      onPress={() => openScreen({ screenId: "notifications" })}
      trailing={
        unreadCount > 0 ? (
          <View
            style={{
              minWidth: 20,
              height: 20,
              paddingHorizontal: 6,
              borderRadius: 999,
              backgroundColor: hasCritical ? "#dc2626" : theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: hasCritical ? "#ffffff" : theme.colors.accentForeground,
                fontSize: 12,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {badgeText}
            </Text>
          </View>
        ) : undefined
      }
    />
  );
}
