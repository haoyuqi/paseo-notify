import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { notifyMessages } from "../client/translations.ts";

const PASEO_OFFICIAL_LOCALES = ["ar", "en", "es", "fr", "ja", "ko", "pt-BR", "ru", "zh-CN"] as const;

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{([^}]+)\}\}/g)].map((match) => match[1].trim()).sort();
}

test("provides complete and consistent UI translations for all 9 Paseo official locales", () => {
  const resources = notifyMessages.resources as Record<string, Record<string, string>>;
  assert.deepEqual(Object.keys(resources).sort(), [...PASEO_OFFICIAL_LOCALES]);

  const englishKeys = Object.keys(resources.en).sort();
  for (const locale of PASEO_OFFICIAL_LOCALES) {
    const entries = resources[locale];
    assert.deepEqual(Object.keys(entries).sort(), englishKeys, `mismatched keys for ${locale}`);
    for (const key of englishKeys) {
      const value = entries[key];
      assert.equal(typeof value, "string", `${locale}.${key} must be a string`);
      assert.ok(value.trim().length > 0, `${locale}.${key} must not be empty`);
      assert.deepEqual(
        placeholders(value),
        placeholders(resources.en[key]),
        `mismatched placeholders for ${locale}.${key}`,
      );
    }
  }
  assert.ok(notifyMessages.message("detailTitle"));
  assert.ok(notifyMessages.message("inboxTitle"));
  assert.ok(notifyMessages.message("backToList"));
  assert.ok(notifyMessages.message("selectNotificationPrompt"));
});

test("paseo-plugin.json provides localized descriptions for all non-English Paseo locales", () => {
  const manifest = JSON.parse(readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8")) as {
    description: string;
    translations: Record<string, { description?: string }>;
  };
  assert.ok(manifest.description.trim().length > 0);
  const expectedLocalized = PASEO_OFFICIAL_LOCALES.filter((locale) => locale !== "en");
  assert.deepEqual(Object.keys(manifest.translations).sort(), expectedLocalized);
  for (const locale of expectedLocalized) {
    const description = manifest.translations[locale]?.description;
    assert.ok(typeof description === "string" && description.trim().length > 0, `missing description for ${locale}`);
  }
});

test("publishes valid OVERVIEW files for English and all non-English Paseo locales", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    files: string[];
  };
  assert.ok(pkg.files.includes("OVERVIEW.md"));
  assert.ok(pkg.files.includes("OVERVIEW.*.md"));

  const overviewFiles = [
    "OVERVIEW.md",
    ...PASEO_OFFICIAL_LOCALES.filter((locale) => locale !== "en").map((locale) => `OVERVIEW.${locale}.md`),
  ];
  const forbiddenInstallCommand = /\b(?:paseo\s+plugin\s+add|npm\s+install|npm\s+i)\b/i;
  for (const file of overviewFiles) {
    const content = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(content.trim().length > 0, `${file} must not be empty`);
    assert.doesNotMatch(content, forbiddenInstallCommand, `${file} must not contain install commands`);
  }
});
