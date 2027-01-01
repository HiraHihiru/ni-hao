import * as React from "react";
import {
  Button,
  ButtonLink,
  type ButtonAsButtonProps,
  type ButtonLinkProps,
} from "@/components/ui/button";

interface TactileExtraProps {
  /** @deprecated 保留以兼容旧调用，已无视觉效果。 */
  glint?: boolean;
}

export type TactileButtonProps =
  | (ButtonAsButtonProps & TactileExtraProps)
  | (ButtonLinkProps & TactileExtraProps);

export const TactileButton = React.forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  TactileButtonProps
>((props, ref) => {
  if (typeof props.href === "string") {
    const { glint: _glint, ...linkProps } = props;
    return <ButtonLink ref={ref as React.ForwardedRef<HTMLAnchorElement>} {...linkProps} />;
  }

  const { glint: _glint, ...buttonProps } = props;
  return <Button ref={ref as React.ForwardedRef<HTMLButtonElement>} {...buttonProps} />;
});
TactileButton.displayName = "TactileButton";
