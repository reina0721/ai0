import { createTheme } from "@mui/material/styles";

function consoleRoot(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.querySelector("[data-console-root]");
}

function createConsoleMaterialTheme(mode: "light" | "dark") {
  return createTheme({
    cssVariables: { cssVarPrefix: "kernelbrand-mui", nativeColor: true },
    palette: {
      mode,
      primary: { main: "var(--kernelbrand-action-fill)", contrastText: "var(--kernelbrand-action-text)" },
      secondary: { main: "var(--kernelbrand-accent-secondary)" },
      text: {
        primary: "var(--kernelbrand-on-surface)",
        secondary: "var(--kernelbrand-on-surface-muted)",
        disabled: "var(--kernelbrand-interaction-disabled)"
      },
      background: {
        default: "var(--kernelbrand-surface-frame-base)",
        paper: "var(--kernelbrand-surface-main-card)"
      },
      divider: "var(--kernelbrand-line)",
      action: {
        hover: "var(--kernelbrand-interaction-hover)",
        selected: "var(--kernelbrand-accent-tint)",
        disabled: "var(--kernelbrand-interaction-disabled)",
        disabledBackground: "var(--kernelbrand-interaction-hover)"
      },
      error: { main: "var(--kernelbrand-danger)" },
      warning: { main: "var(--kernelbrand-warning)" },
      success: { main: "var(--kernelbrand-success)" }
    },
    typography: {
      fontFamily: "var(--kernelbrand-font-sans)",
      fontSize: 13,
      button: { textTransform: "none", fontWeight: 560 }
    },
    shape: { borderRadius: 8 },
    components: {
      MuiBackdrop: {
        styleOverrides: { root: { "&:not(.MuiBackdrop-invisible)": { backgroundColor: "var(--kernelbrand-overlay)" } } }
      },
      MuiDialog: {
        defaultProps: { container: consoleRoot, transitionDuration: 180 },
        styleOverrides: {
          paper: { border: "1px solid var(--kernelbrand-line)", borderRadius: 14, boxShadow: "var(--kernelbrand-shadow-float)" }
        }
      },
      MuiDrawer: {
        defaultProps: { ModalProps: { container: consoleRoot }, transitionDuration: 220 },
        styleOverrides: {
          paper: { borderColor: "var(--kernelbrand-line)", boxShadow: "var(--kernelbrand-shadow-float)" }
        }
      },
      MuiPopover: { defaultProps: { container: consoleRoot } },
      MuiPopper: { defaultProps: { container: consoleRoot } },
      MuiMenu: {
        styleOverrides: { paper: { border: "1px solid var(--kernelbrand-line)", boxShadow: "var(--kernelbrand-shadow-float)" } }
      },
      MuiMenuItem: {
        defaultProps: { dense: true },
        styleOverrides: { root: { minHeight: 32, fontSize: "12.5px" } }
      },
      MuiPaper: {
        styleOverrides: {
          root: { backgroundColor: "var(--kernelbrand-surface-main-card)", backgroundImage: "none", color: "var(--kernelbrand-on-surface)" }
        }
      },
      MuiButtonBase: {
        styleOverrides: {
          root: {
            "&.Mui-focusVisible": { outline: "2px solid var(--kernelbrand-focus-ring)", outlineOffset: "-2px" }
          }
        }
      },
      MuiButton: {
        defaultProps: { size: "small", disableElevation: true },
        styleOverrides: {
          root: { minHeight: "var(--kernelbrand-ctrl-height-md)", fontSize: "12.5px" }
        }
      },
      MuiInputBase: {
        styleOverrides: {
          root: { color: "inherit", font: "inherit" },
          input: {
            font: "inherit",
            "&::placeholder": { color: "var(--kernelbrand-on-surface-subtle)", opacity: 1 },
            "&.Mui-disabled": { WebkitTextFillColor: "var(--kernelbrand-interaction-disabled)" }
          }
        }
      },
      MuiOutlinedInput: {
        styleOverrides: {
          root: {
            backgroundColor: "var(--kernelbrand-surface-container-low)",
            "&:hover .MuiOutlinedInput-notchedOutline": { borderColor: "var(--kernelbrand-on-surface-subtle)" },
            "&.Mui-focused .MuiOutlinedInput-notchedOutline": { borderColor: "var(--kernelbrand-focus-ring)" }
          },
          notchedOutline: { borderColor: "var(--kernelbrand-line)" }
        }
      },
      MuiTableCell: {
        styleOverrides: { root: { borderColor: "var(--kernelbrand-line)" } }
      },
      MuiTooltip: {
        defaultProps: { arrow: true, enterDelay: 300 },
        styleOverrides: {
          tooltip: {
            backgroundColor: "var(--kernelbrand-surface-container-high)",
            color: "var(--kernelbrand-on-surface)",
            border: "1px solid var(--kernelbrand-line)",
            boxShadow: "var(--kernelbrand-shadow-float)",
            fontSize: "12px"
          },
          arrow: { color: "var(--kernelbrand-surface-container-high)" }
        }
      }
    }
  });
}

export const consoleMaterialThemes = {
  light: createConsoleMaterialTheme("light"),
  dark: createConsoleMaterialTheme("dark")
};
