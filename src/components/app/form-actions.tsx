import type { ReactNode } from "react";

import { cn } from "../../lib/utils.js";

/**
 * The button row under a form. On a phone the buttons stack full width with the primary one on
 * top, which is why the row is reversed: the primary button is the last child in the markup, so
 * it is the last thing the keyboard reaches and the first thing the thumb finds.
 */
export function FormActions({
  children,
  pinned = false,
  docked = false,
}: {
  children: ReactNode;
  /**
   * Hold the row against the bottom of a phone screen, over the scrolling page. From `sm` there
   * is room for it where it belongs.
   */
  pinned?: boolean;
  /**
   * The same phone bar, placed under a scroller by the caller so fields move above it instead
   * of underneath. From `sm` it is the ordinary row.
   */
  docked?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        (pinned || docked) && "border-t bg-background py-3 sm:border-0 sm:bg-transparent sm:py-0",
        pinned && "sticky bottom-0 sm:static",
      )}
    >
      {children}
    </div>
  );
}
