import en from "./en";
import ko from "./ko";

export type LocaleKey = "en" | "ko";
export type Locale = typeof en;

export const locales: Record<LocaleKey, Locale> = { en, ko };

export function getLocale(key: LocaleKey): Locale {
  return locales[key] ?? locales.en;
}

/** Only English and Korean ship; every other language falls back to English. */
export function resolveLocaleKey(lang: string | undefined): LocaleKey {
  if (!lang) return "en";
  const normalized = lang.toLowerCase().replace(/[_\s]/g, "-");
  if (normalized === "ko" || normalized === "korean" || normalized === "ko-kr" || normalized === "한국어") {
    return "ko";
  }
  return "en";
}

export { en, ko };
