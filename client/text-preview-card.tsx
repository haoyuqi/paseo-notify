import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { textPageBytes, textPageRpc } from "../shared/rpc";
import { notifyMessages } from "./translations";

interface TextPreviewProps {
  eventId: string;
  attachmentIndex: number;
  name: string;
  size: number;
  colors: PluginScreenProps["theme"]["colors"];
}

function TextPage({ eventId, attachmentIndex, page, colors }: TextPreviewProps & { page: number }) {
  const { t } = useTranslation(notifyMessages);
  const readPage = useRpc(textPageRpc);
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState<string | null>();

  useEffect(() => {
    let active = true;
    setText(undefined);
    void readPage({ eventId, attachmentIndex, page }).then(
      (result) => { if (active) setText(result.text); },
      () => { if (active) setText(null); },
    );
    return () => { active = false; };
  }, [readPage, eventId, attachmentIndex, page, attempt]);

  if (text === undefined) return <Text style={{ color: colors.foregroundMuted }}>{t("imageLoading")}</Text>;
  if (text === null) {
    return (
      <View>
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("textPreviewError")}</Text>
        <Pressable accessibilityRole="button" onPress={() => setAttempt((value) => value + 1)}>
          <Text style={{ paddingVertical: 12, color: colors.accent }}>{t("retry")}</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <ScrollView nestedScrollEnabled style={{ maxHeight: 360 }}>
      <Text selectable style={{ color: colors.foreground, fontSize: 14, lineHeight: 21 }}>{text}</Text>
    </ScrollView>
  );
}

export function TextAttachmentPreview(props: TextPreviewProps) {
  const { name, size, colors, attachmentIndex } = props;
  const { t } = useTranslation(notifyMessages);
  const [page, setPage] = useState<number | null>(null);
  const count = Math.ceil(size / textPageBytes);
  const action = { color: colors.accent, paddingVertical: 12 };
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, borderRadius: 12, paddingHorizontal: 12 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: page !== null }}
        testID={`text-toggle-${attachmentIndex}`}
        onPress={() => setPage(page === null ? 0 : null)}
        style={{ flexDirection: "row", alignItems: "center", gap: 12 }}
      >
        <Text numberOfLines={2} style={{ flex: 1, color: colors.foreground, fontWeight: "600" }}>{name}</Text>
        <Text style={action}>{page === null ? t("pdfPreview") : t("pdfHidePreview")}</Text>
      </Pressable>
      {page !== null && (
        <View style={{ paddingBottom: 12 }}>
          {count > 1 && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
              <Pressable accessibilityRole="button" disabled={page === 0} onPress={() => setPage(page - 1)}>
                <Text style={[action, page === 0 && { color: colors.foregroundMuted }]}>{t("pdfPrevPage")}</Text>
              </Pressable>
              <Text style={{ color: colors.foregroundMuted }}>{page + 1} / {count}</Text>
              <Pressable accessibilityRole="button" testID={`text-next-${attachmentIndex}`}
                disabled={page + 1 >= count} onPress={() => setPage(page + 1)}>
                <Text style={[action, page + 1 >= count && { color: colors.foregroundMuted }]}>{t("pdfNextPage")}</Text>
              </Pressable>
            </View>
          )}
          <TextPage key={page} {...props} page={page} />
        </View>
      )}
    </View>
  );
}
