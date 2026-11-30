import ButtonBase from "@mui/material/ButtonBase";
import { useAnimate, useReducedMotion } from "motion/react";
import { useEffect, type MouseEvent, type ReactElement, type ReactNode } from "react";

import { useConsole } from "../../context/ConsoleContext.js";
import { CompactSelect, HoverTooltip, RippleButton } from "../primitives/index.js";
import { renderConsoleIcon } from "../tokens/index.js";
import { CONSOLE_ROUTES, findSidebarContext, resolveConsoleRoute, type ConsoleRoute, type PrimaryDomainId } from "../../router/routes.js";

export interface InternalStickySubNavProps {
  domainId: PrimaryDomainId;
  activePath: string;
  onNavigate?: (path: string, route: ConsoleRoute) => void;
  onToggleInspector?: () => void;
}

export function InternalStickySubNav(props: InternalStickySubNavProps): ReactElement {
  const ctx = useConsole();
  const group = findSidebarContext(props.activePath);
  const active = resolveConsoleRoute(props.activePath);
  const siblings = group ? CONSOLE_ROUTES.filter((route) =>
    findSidebarContext(route.defaultConcretePath ?? route.path)?.item.id === group.item.id
  ) : [];
  const navigate = (route: ConsoleRoute) => {
    const url = route.defaultConcretePath ?? route.path;
    if (props.onNavigate) props.onNavigate(url, route);
    else ctx?.navigateConsole(url);
  };

  return (
    <nav aria-label="当前工作区" className="kernelbrand-internal-sticky-sub-nav">
      <div className="kernelbrand-workspace-heading">
        <div className="kernelbrand-breadcrumb">
          {group ? renderConsoleIcon(group.item.icon, 14) : null}
          <span>{group?.groupTitle ?? "控制台"}</span>
          {siblings.length <= 1 ? <>
            <span className="kernelbrand-breadcrumb__sep" aria-hidden="true">/</span>
            <span className="kernelbrand-breadcrumb__current">{active?.label ?? "系统概览"}</span>
          </> : null}
        </div>
        {siblings.length > 1 ? (
          <>
            <div className="kernelbrand-workspace-tabs" aria-label="相关页面">
              {siblings.map((route) => {
                const url = route.defaultConcretePath ?? route.path;
                return (
                  <ButtonBase
                    key={route.id}
                    component="a"
                    href={ctx?.getConsoleHref(url) ?? url}
                    aria-current={route.id === active?.id ? "page" : undefined}
                    className="kernelbrand-workspace-tab"
                    onClick={(event: MouseEvent<HTMLAnchorElement>) => {
                      if ((!props.onNavigate && !ctx) || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      navigate(route);
                    }}
                  >
                    {route.label}
                  </ButtonBase>
                );
              })}
            </div>
            <CompactSelect
              className="kernelbrand-workspace-select"
              ariaLabel="相关页面"
              value={active?.id ?? siblings[0]!.id}
              options={siblings.map((route) => ({ value: route.id, label: route.label }))}
              onChange={(id) => {
                const route = siblings.find((item) => item.id === id);
                if (route) navigate(route);
              }}
            />
          </>
        ) : null}
      </div>
      {<HoverTooltip content="运行检视" interactiveChild>
        <RippleButton variant="ghost" size="sm" className="kernelbrand-workspace-inspector-button"
          data-open-inspector={ctx?.inspectorView ?? "trace"} ariaLabel="打开或关闭运行检视"
          ariaExpanded={ctx ? ctx.inspectorMode !== "mini" : undefined}
          onClick={props.onToggleInspector ?? ctx?.toggleInspector}>
          {renderConsoleIcon("inspector", 15)}
          <span>运行检视</span>
        </RippleButton>
      </HoverTooltip>}
    </nav>
  );
}

export interface MainScrollableBodyProps {
  children?: ReactNode;
  className?: string;
  pathname?: string;
}

export function MainScrollableBody({ children, className, pathname }: MainScrollableBodyProps): ReactElement {
  const [scope, animate] = useAnimate<HTMLElement>();
  const reduced = useReducedMotion();

  useEffect(() => {
    const viewport = scope.current;
    if (!viewport) return;
    viewport.scrollTop = 0;
    if (reduced || !pathname) return;
    const animation = animate(viewport, { opacity: [0.78, 1], y: [3, 0] }, { duration: 0.18 });
    return () => { animation.stop(); };
  }, [animate, pathname, reduced, scope]);

  return (
    <section ref={scope} className={"kernelbrand-main-scrollable-body " + (className ?? "")}>
      {children}
    </section>
  );
}

export interface MainRoundedCardOutletProps extends InternalStickySubNavProps {
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

export function MainRoundedCardOutlet(props: MainRoundedCardOutletProps): ReactElement {
  const route = resolveConsoleRoute(props.activePath);
  return (
    <main
      className={"kernelbrand-main-rounded-card-outlet " + (props.className ?? "")}
      data-domain-id={props.domainId}
      data-workspace-id={route?.id}
    >
      <InternalStickySubNav {...props} />
      <MainScrollableBody pathname={props.activePath}>{props.children}</MainScrollableBody>
      {props.footer ? <footer className="kernelbrand-main-rounded-card-outlet__footer">{props.footer}</footer> : null}
    </main>
  );
}
