import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

export type ThemeMode = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

/**
 * Optional theme hint from `meta.json`. Older graphs carry a `presetId`
 * from the previous preset system (`dark-gold`, `light-minimal`, ...);
 * only its light/dark half is honoured now.
 */
export interface ThemeConfig {
  mode?: ThemeMode;
  presetId?: string;
}

const STORAGE_KEY = "ua-theme-mode";

interface ThemeContextValue {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readStoredMode(): ThemeMode | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "light" || v === "dark" || v === "system" ? v : null;
  } catch {
    return null;
  }
}

function modeFromMeta(meta?: ThemeConfig | null): ThemeMode | null {
  if (!meta) return null;
  if (meta.mode) return meta.mode;
  if (meta.presetId) return meta.presetId.startsWith("light") ? "light" : "dark";
  return null;
}

function systemPrefersDark(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
}

export function ThemeProvider({
  metaTheme,
  children,
}: {
  metaTheme?: ThemeConfig | null;
  children: ReactNode;
}) {
  const [mode, setModeState] = useState<ThemeMode>(() => readStoredMode() ?? "system");
  const [systemDark, setSystemDark] = useState(systemPrefersDark);

  // meta.json arrives async; it only wins when the viewer has no saved choice.
  useEffect(() => {
    const fromMeta = modeFromMeta(metaTheme);
    if (fromMeta && !readStoredMode()) setModeState(fromMeta);
  }, [metaTheme]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const resolved: ResolvedTheme = mode === "system" ? (systemDark ? "dark" : "light") : mode;

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", resolved === "dark");
    root.setAttribute("data-theme", resolved);
  }, [resolved]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // storage unavailable — keep the in-memory choice
    }
  }, []);

  return (
    <ThemeContext.Provider value={{ mode, resolved, setMode }}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within ThemeProvider");
  return ctx;
}
