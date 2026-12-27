import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * What a screen offers next to its title, for `actions` of `Page`: an icon
 * with a label, and the key that does the same. The header of a phone has
 * the bell, the switch, the indicator and the menu in it too, and no room
 * for a label next to a title that can be read: there the button is its
 * icon, with the label as its name and in a tooltip.
 */
export function HeaderAction({
  icon: Icon,
  label,
  shortcut,
  ...props
}: {
  icon: LucideIcon;
  label: string;
  shortcut?: string;
} & Omit<ComponentProps<typeof Button>, "children" | "size" | "variant">) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            className="max-sm:w-7 max-sm:px-0"
            {...props}
          />
        }
      >
        <Icon aria-hidden="true" />
        <span className="max-sm:sr-only">{label}</span>
        {shortcut && <Kbd className="hidden md:inline-flex">{shortcut}</Kbd>}
      </TooltipTrigger>
      {/* Only where the button does not say it itself. */}
      <TooltipContent side="bottom" className="sm:hidden">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
