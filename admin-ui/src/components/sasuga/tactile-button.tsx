import * as React from "react";
import { Button, type ButtonProps } from "@/components/ui/button";

export interface TactileButtonProps extends ButtonProps {
  /** @deprecated 保留以兼容旧调用，已无视觉效果。 */
  glint?: boolean;
}

export const TactileButton = React.forwardRef<HTMLButtonElement, TactileButtonProps>(
  ({ glint: _glint, ...props }, ref) => <Button ref={ref} {...props} />
);
TactileButton.displayName = "TactileButton";
