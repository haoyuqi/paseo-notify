// Minimal host adapters for rendering the plugin's real screens in Node.
import { createElement, type ReactNode } from "react";

export const View = "section";
export const Pressable = "button";
export const Text = "span";
export const TextInput = "input";
export const ScrollView = "main";
export const FlatList = ({
  data = [],
  renderItem,
  keyExtractor,
}: {
  data?: unknown[];
  renderItem?: (info: { item: unknown; index: number }) => ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
}) =>
  createElement(
    "ul",
    null,
    data.map((item, index) =>
      createElement(
        "li",
        { key: keyExtractor ? keyExtractor(item, index) : String(index) },
        renderItem?.({ item, index }),
      ),
    ),
  );
export const Icon = "i";
export const Image = "img";
export const DocumentFrame = "iframe";
export const Markdown = ({ children }: { children: string }) =>
  createElement("article", { "data-markdown": "true" }, children);
export const PixelRatio = { get: () => 2 };
export const Modal = Object.assign(
  ({ open, title, children }: { open: boolean; title: string; onOpenChange: (open: boolean) => void; children: ReactNode }) =>
    open ? createElement("dialog", { "aria-label": title }, children) : null,
  {
    Content: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  },
);
export const AppState = undefined;
export const BackHandler = undefined;
export const SidebarRow = ({ trailing }: { trailing: ReactNode }) => createElement("aside", null, trailing);

export const handlers = new Map<string, (data: unknown) => Promise<unknown>>();
export const useRpc = ({ name }: { name: string }) => handlers.get(name);
export let currentHosts: Array<{ serverId: string; status: string }> = [];
export function setHosts(hosts: Array<{ serverId: string; status: string }>) {
  currentHosts = hosts;
}
export const useHosts = () => currentHosts;
export const useToast = () => ({ error: assertUnexpected, show: assertUnexpected });
export let publish: (snapshot: unknown) => void;
export function useSubscription(_contract: unknown, _input: unknown, onUpdate: typeof publish) {
  publish = onUpdate;
  return { status: "open" };
}
function assertUnexpected() {
  throw new Error("Unexpected toast during screen interaction");
}

export let currentLocale = "en";
export function setLocale(locale: string) {
  currentLocale = locale;
}

export function defineTranslations({ resources }: { resources: { en: Record<string, string> } }) {
  return {
    message: (key: string) => resources.en[key],
    t: (key: string, values: Record<string, unknown> = {}) =>
      resources.en[key].replace(/{{(.*?)}}/g, (_, field) => String(values[field])),
  };
}
export const useTranslation = (messages: ReturnType<typeof defineTranslations>) => ({
  ...messages,
  locale: currentLocale,
});
