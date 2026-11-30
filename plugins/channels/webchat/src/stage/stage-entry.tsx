import { createTheme, StyledEngineProvider, ThemeProvider } from "@mui/material/styles";
import { type ConsolePageModule, type KernelBrandChannelStageHostBridge, type KernelBrandChannelStageHostState } from "@kernelbrand/sdk";
import { domAnimation, LazyMotion, MotionConfig } from "motion/react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { WebChatWorkspace } from "./WebChatWorkspace.js";
import "./webchat.css";

function createStageTheme(mode: "light" | "dark", fallbackContainer: HTMLElement) {
  const portalRoot = () => document.querySelector<HTMLElement>("[data-console-root]") ?? fallbackContainer;
  return createTheme({
    cssVariables: { cssVarPrefix: "kernelbrand-webchat-mui", nativeColor: true },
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
        defaultProps: { container: portalRoot, transitionDuration: 180 },
        styleOverrides: {
          paper: { border: "1px solid var(--kernelbrand-line)", borderRadius: 14, boxShadow: "var(--kernelbrand-shadow-float)" }
        }
      },
      MuiDrawer: {
        defaultProps: { ModalProps: { container: portalRoot }, transitionDuration: 220 },
        styleOverrides: {
          paper: { borderColor: "var(--kernelbrand-line)", boxShadow: "var(--kernelbrand-shadow-float)" }
        }
      },
      MuiPopover: { defaultProps: { container: portalRoot } },
      MuiPopper: { defaultProps: { container: portalRoot } },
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

function MountedWebChatApp({ host, container }: { host: KernelBrandChannelStageHostBridge; container: HTMLElement }) {
  const [hostState, setHostState] = useState<KernelBrandChannelStageHostState>(() => host.getState());

  useEffect(() => {
    setHostState(host.getState());
    return host.subscribe(setHostState);
  }, [host]);

  const [themes] = useState(() => ({
    light: createStageTheme("light", container),
    dark: createStageTheme("dark", container)
  }));

  return (
    <StyledEngineProvider injectFirst>
      <ThemeProvider theme={themes[hostState.appearance]}>
        <MotionConfig reducedMotion="user">
          <LazyMotion features={domAnimation}>
            <WebChatWorkspace host={host} hostState={hostState} />
          </LazyMotion>
        </MotionConfig>
      </ThemeProvider>
    </StyledEngineProvider>
  );
}

let stageMounts = 0;

const page: ConsolePageModule<HTMLElement> = {
  mountPage(container, host) {
    if (!host.channel) throw new Error("WebChat 需要已登记的交互通道接入能力。");
    const root = createRoot(container, { identifierPrefix: `kernelbrand-webchat-${++stageMounts}-` });
    root.render(<MountedWebChatApp host={host.channel} container={container} />);
    return {
      unmount() {
        root.unmount();
      }
    };
  }
};

export const mountPage = page.mountPage;
export default page;
