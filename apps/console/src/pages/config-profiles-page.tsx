import type { ReactElement } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { MainRoundedCardOutlet } from "../design-system/shell/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import { resolveConsoleRoute, type ConsoleRoute } from "../router/routes.js";
import { ProfilesEditor } from "./profiles-editor.js";
import { RoutingRulesEditor } from "./routing-rules-editor.js";

export interface ConfigProfilesPageProps {
  pathname: string;
  snapshot?: ConsoleLiveSnapshot;
  onNavigate?: (path: string, route?: ConsoleRoute) => void;
}

export function ConfigProfilesPage(props: ConfigProfilesPageProps): ReactElement {
  const ctx = useConsole();
  const snap = props.snapshot ?? ctx?.snapshot;
  const route = resolveConsoleRoute(props.pathname);

  return (
    <MainRoundedCardOutlet domainId="config" activePath={props.pathname} onNavigate={props.onNavigate}>
      {route?.id === "config.routing" ? <RoutingRulesEditor snapshot={snap} /> : <ProfilesEditor snapshot={snap} />}
    </MainRoundedCardOutlet>
  );
}
