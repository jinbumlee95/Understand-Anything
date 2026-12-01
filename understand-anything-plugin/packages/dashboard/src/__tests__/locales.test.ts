import { describe, expect, it } from "vitest";
import { getLocale, locales, resolveLocaleKey } from "../locales";

function keyShape(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => keyShape(item).map((key) => `${index}.${key}`));
  }
  if (value !== null && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .flatMap((key) => keyShape((value as Record<string, unknown>)[key]).map((child) => `${key}.${child}`));
  }
  return [];
}

describe("resolveLocaleKey", () => {
  it("resolves Korean codes and friendly names", () => {
    for (const v of ["ko", "ko-KR", "ko_kr", "korean", "Korean", "한국어"]) {
      expect(resolveLocaleKey(v)).toBe("ko");
    }
  });

  it("falls back to English for every other language", () => {
    for (const v of ["xx", "zh", "ja", "vi", "ru", "en", undefined]) {
      expect(resolveLocaleKey(v)).toBe("en");
    }
  });
});

describe("locales", () => {
  it("exposes a Korean locale with the English key shape", () => {
    expect(keyShape(locales.ko)).toEqual(keyShape(locales.en));
    expect(locales.ko.onboarding.steps).toHaveLength(locales.en.onboarding.steps.length);
  });

  it("lists every locale in the record", () => {
    expect(Object.keys(locales).sort()).toEqual(["en", "ko"]);
  });

  it("returns the Korean locale via getLocale", () => {
    expect(getLocale("ko")).toBe(locales.ko);
  });
});
