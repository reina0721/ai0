import Tooltip from "@mui/material/Tooltip";
import type { ReactElement, ReactNode } from "react";

export type HoverTooltipPosition = "top" | "right" | "bottom" | "left";

export interface HoverTooltipProps {
  children?: ReactNode;
  content: ReactNode;
  id?: string;
  field?: string;
  formula?: string;
  position?: HoverTooltipPosition;
  className?: string;
  interactiveChild?: boolean;
}

export function HoverTooltip(props: HoverTooltipProps): ReactElement {
  return (
    <Tooltip
      id={props.id}
      placement={props.position ?? "top"}
      describeChild
      title={<>
        {props.field ? <strong className="kernelbrand-tooltip__field">{props.field}</strong> : null}
        <span className="kernelbrand-tooltip__content">{props.content}</span>
        {props.formula ? <code className="kernelbrand-tooltip__formula">{props.formula}</code> : null}
      </>}
    >
      <span className={"kernelbrand-tooltip " + (props.className ?? "")} tabIndex={props.interactiveChild ? undefined : 0}>{props.children}</span>
    </Tooltip>
  );
}
