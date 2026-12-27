import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { useTheme } from "@/components/theme-provider";

const Toaster = ({ style, ...props }: ToasterProps) => {
  const { theme } = useTheme();

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          // The letters of the app, where the library sets those of the system.
          fontFamily: "inherit",
          // Over a dialog, whose layer is 50, and under what a menu or a
          // popover opens, 70: somebody has just asked for that.
          zIndex: 60,
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
          ...style,
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          // In a narrow place, a button that does not fit beside the text
          // goes under it.
          //
          // What a notice behind another one holds is not seen, and not
          // there for a pointer or the keyboard either, also where it is
          // the taller one. Nor is a notice beyond the three that are shown.
          toast:
            "cn-toast flex-wrap! p-3! data-[visible=false]:invisible data-[expanded=false]:data-[front=false]:overflow-clip data-[expanded=false]:data-[front=false]:*:invisible",
          content: "basis-30!",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
