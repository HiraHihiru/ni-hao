import * as React from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface TactileButtonProps extends ButtonProps {
  glint?: boolean;
}

export const TactileButton = React.forwardRef<HTMLButtonElement, TactileButtonProps>(
  ({ className, glint = true, children, ...props }, ref) => (
    <Button
      ref={ref}
      className={cn(
        "relative overflow-hidden font-mono uppercase tracking-wider transition-transform duration-100 active:translate-y-[1px] active:scale-[0.98]",
        glint && "tactile-glint",
        className
      )}
      {...props}
    >
      {children}
    </Button>
  )
);
TactileButton.displayName = "TactileButton";
