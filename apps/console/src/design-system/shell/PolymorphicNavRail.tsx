import type { ConsoleNavigationItem } from "@kernelbrand/sdk";
import ButtonBase from "@mui/material/ButtonBase";
import Tooltip from "@mui/material/Tooltip";
import type { ReactElement } from "react";

import { renderConsoleIcon, type ConsoleIconName } from "../tokens/index.js";
import {
  CONSOLE_SIDEBAR_GROUPS,
  findSidebarContext,
  type ConsoleSidebarNavGroup,
  type ConsoleSidebarNavItem,
  type PrimaryDomainId
} from "../../router/routes.js";
import { RippleButton } from "../primitives/index.js";

export type NavRailMode = "mini" | "expanded" | "dual";

export interface DynamicPluginNavigationLink extends ConsoleNavigationItem {
  /** Channel-backed interactive pages (e.g. WebChat) mount directly under "概览与对话". */
  placement?: "overview_chat" | "capabilities_ext";
  icon?: ConsoleIconName;
}

export interface PolymorphicNavRailProps {
  mode: NavRailMode;
  activeDomain: PrimaryDomainId;
  activePath?: string;
  extensionLinks?: readonly DynamicPluginNavigationLink[];
  className?: string;
  preferencesDisabled?: boolean;
  onModeChange?: (mode: NavRailMode) => void;
  onNavigate?: (path: string, domain: PrimaryDomainId) => void;
  hrefFor?: (path: string) => string;
}

export function PolymorphicNavRail(props: PolymorphicNavRailProps): ReactElement {
  const mini = props.mode === "mini";
  const currentNavId = props.activePath ? findSidebarContext(props.activePath)?.item.id : undefined;

  const chatPluginLinks: ConsoleSidebarNavItem[] = [];
  const otherPluginLinks: ConsoleSidebarNavItem[] = [];

  for (const link of props.extensionLinks ?? []) {
    const item: ConsoleSidebarNavItem = {
      id: link.id,
      label: link.label,
      path: link.path,
      domainId: link.placement === "overview_chat" ? "overview" : "capabilities",
      icon: link.icon ?? (link.placement === "overview_chat" ? "chat" : "sparkles"),
      matchPaths: [link.path]
    };
    if (link.placement === "overview_chat") {
      chatPluginLinks.push(item);
    } else {
      otherPluginLinks.push(item);
    }
  }

  const groups: ConsoleSidebarNavGroup[] = CONSOLE_SIDEBAR_GROUPS.map((group) => {
    if (group.id === "group_overview" && chatPluginLinks.length > 0) {
      return {
        ...group,
        items: [group.items[0]!, ...chatPluginLinks, ...group.items.slice(1)]
      };
    }
    if (group.id === "group_capabilities" && otherPluginLinks.length > 0) {
      return {
        ...group,
        items: [...group.items, ...otherPluginLinks]
      };
    }
    return group;
  });

  return (
    <aside data-mode={props.mode} className={"kernelbrand-polymorphic-nav-rail " + (props.className ?? "")}>
      <div className="kernelbrand-nav-rail__primary">
        {props.onModeChange ? (
          <div className="kernelbrand-nav-toggle">
            <RippleButton
              variant="ghost"
              size="sm"
              className="kernelbrand-icon-button"
              ariaLabel={mini ? "展开导航" : "折叠导航"}
              disabled={props.preferencesDisabled}
              onClick={() => props.onModeChange?.(mini ? "expanded" : "mini")}
            >
              {renderConsoleIcon("sidebar", 16)}
            </RippleButton>
          </div>
        ) : null}
        <nav aria-label="控制台主导航" className="kernelbrand-grouped-navigation">
          {groups.map((group) => (
            <div key={group.id} className="kernelbrand-nav-group" data-nav-group={group.id}>
              {!mini ? <div className="kernelbrand-nav-group__label">{group.title}</div> : null}
              {group.items.map((item) => {
                const isDynamic =
                  chatPluginLinks.some((entry) => entry.id === item.id) ||
                  otherPluginLinks.some((entry) => entry.id === item.id);
                const active = isDynamic
                  ? item.path === props.activePath
                  : currentNavId
                    ? currentNavId === item.id
                    : !props.activePath && item.domainId === props.activeDomain;
                const link = (
                  <ButtonBase
                    key={item.id}
                    component="a"
                    href={props.hrefFor?.(item.path) ?? item.path}
                    aria-label={mini ? item.label : undefined}
                    aria-current={active ? "page" : undefined}
                    data-domain-id={item.domainId}
                    data-nav-path={item.path}
                    className={"kernelbrand-nav-rail__item" + (active ? " is-active" : "")}
                    onClick={(event) => {
                      if (!props.onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      props.onNavigate(item.path, item.domainId);
                    }}
                  >
                    <span className="kernelbrand-nav-rail__indicator" aria-hidden="true" />
                    {renderConsoleIcon(item.icon, 16)}
                    {!mini ? <span className="kernelbrand-client-nav-label">{item.label}</span> : null}
                  </ButtonBase>
                );
                return mini ? (
                  <Tooltip key={item.id} describeChild placement="right" title={<>{item.label}</>}>
                    {link}
                  </Tooltip>
                ) : link;
              })}
            </div>
          ))}
        </nav>
      </div>
    </aside>
  );
}
