import type { ITerminalOptions } from "@xterm/xterm";

// "light" follows ~/PROJECTS_report_style_guideline.html (warm grey page, white cards);
// its CSS is in light.css. "dark" is the original look and must stay unchanged.
export type ThemeName = "light" | "dark";

export function applyTheme(name: ThemeName) {
  document.documentElement.dataset.theme = name;
}

export const TERMINAL_THEMES: Record<ThemeName, Pick<ITerminalOptions, "theme" | "minimumContrastRatio">> = {
  dark: {
    theme: { background: "#151515", foreground: "#d4d4d4" },
    minimumContrastRatio: 1,
  },
  light: {
    // Black and white are swapped on purpose: programs set up for a dark terminal (Claude Code's
    // "dark-ansi" theme) write their main text in white and use black for filled areas.
    theme: {
      background: "#ffffff",
      foreground: "#1d1d1f",
      cursor: "#1d1d1f",
      cursorAccent: "#ffffff",
      selectionBackground: "#cfdffa",
      scrollbarSliderBackground: "#1d1d1f26",
      scrollbarSliderHoverBackground: "#1d1d1f40",
      scrollbarSliderActiveBackground: "#1d1d1f59",
      black: "#f7f6f3",
      red: "#c0392b",
      green: "#1f8a4c",
      yellow: "#b7791f",
      blue: "#2f6fde",
      magenta: "#8a4fd1",
      cyan: "#0f7c8a",
      white: "#4a4a4f",
      brightBlack: "#eeece7",
      brightRed: "#c2553a",
      brightGreen: "#1f8a4c",
      brightYellow: "#b7791f",
      brightBlue: "#2f6fde",
      brightMagenta: "#8a4fd1",
      brightCyan: "#0f7c8a",
      brightWhite: "#1d1d1f",
    },
    // Darkens colours that programs chose for a black background (256-colour, true colour)
    minimumContrastRatio: 4.5,
  },
};
