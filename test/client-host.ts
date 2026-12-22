// Minimal host adapters for rendering the plugin's real screens in Node.
import { createElement, type ReactNode } from "react";

export const View = "section";
export const Pressable = "button";
export const Text = "span";
export const TextInput = "input";
export const ScrollView = "main";
export const FlatList = "ul";
export const Image = "img";
export const DocumentFrame = "iframe";
export const AppState = undefined;
export const SidebarRow = ({ trailing }: { trailing: ReactNode }) => createElement("aside", null, trailing);

export const handlers = new Map<string, (data: unknown) => Promise<unknown>>();
export const useRpc = ({ name }: { name: string }) => handlers.get(name);
export const useHosts = () => [];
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
