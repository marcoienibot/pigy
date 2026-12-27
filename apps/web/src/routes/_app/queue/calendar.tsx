import type { Tables } from "@pigy/core";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useCallback, useMemo } from "react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useNewDraft } from "@/lib/drafts";
import { emptyPost } from "@/lib/post-name";
import {
  addMonths,
  type CalendarEntry,
  clockTime,
  dayName,
  dayOfTime,
  entriesByDay,
  type Month,
  monthFromSearch,
  monthName,
  monthOf,
  monthToSearch,
  selectCalendar,
  selectSchedule,
  weekdayName,
  weekdays,
  weeksOf,
} from "@/lib/queue";
import { useNow } from "@/lib/time";
import { cn } from "@/lib/utils";
import { versionsLabel } from "@/lib/versions";
import { useSynced } from "@/sync/react";

type CalendarSearch = {
  /** The month that is shown, "2026-11", where it is not this one. */
  month?: string;
};

export const Route = createFileRoute("/_app/queue/calendar")({
  validateSearch: ({ month }): CalendarSearch =>
    typeof month === "string" && monthFromSearch(month) ? { month } : {},
  component: Calendar,
});

const kindWords: Record<CalendarEntry["kind"], string> = {
  scheduled: "Scheduled",
  queued: "Queued",
  held: "Missed",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
};

const kindStyles: Record<CalendarEntry["kind"], string> = {
  scheduled: "border-primary/40 bg-primary/10",
  queued: "border-sky-500/40 bg-sky-500/10",
  held: "border-amber-500/60 bg-amber-500/15",
  sending: "border-border bg-muted",
  sent: "border-border bg-muted text-muted-foreground",
  failed: "border-destructive/50 bg-destructive/10",
};

/**
 * How many posts a day of the grid lists before it counts the rest, which
 * a press on the count shows.
 */
const shownPerDay = 3;

/**
 * A month of posts: those that are scheduled, at their times, those of
 * the queue, at their slots, and those that went out. On a wide screen
 * it is a grid of weeks. On a phone and a tablet, where seven columns
 * leave no room for a word next to a time, it is the days of the month
 * that have a post, as a list. A day of the grid that is not over offers
 * to begin a draft for it.
 * Read from the local copy, on the clocks of the time zone of the
 * workspace.
 */
function Calendar() {
  const { timeZone } = useSynced(selectSchedule);
  const now = useNow();
  const today = dayOfTime(now, timeZone);
  // In the address, for the way back from a post. An address without one
  // follows the month of today, also over midnight at its end.
  const chosen = monthFromSearch(Route.useSearch().month);
  const thisMonth = monthOf(now, timeZone);
  const month = chosen ?? thisMonth;
  const { year, month: number } = month;
  const entries = useSynced(
    useCallback(
      (tables: Tables) => selectCalendar(tables, { year, month: number }),
      [year, number],
    ),
  );
  const newDraft = useNewDraft();
  const navigate = Route.useNavigate();
  const show = (next: Month) => {
    const search = monthToSearch(next);
    void navigate({
      search: search === monthToSearch(thisMonth) ? {} : { month: search },
      // One step back leaves the calendar, however many months were seen.
      replace: true,
    });
  };
  const days = useMemo(
    () => entriesByDay(entries, timeZone),
    [entries, timeZone],
  );
  const weeks = weeksOf(month);
  const inMonth = weeks
    .flat()
    .filter((day) => day.inMonth && days.has(day.key));

  return (
    <section aria-label="Calendar">
      <div className="mb-3 flex items-center gap-2">
        <h2 aria-live="polite" className="mr-auto font-medium">
          {monthName(month)}
        </h2>
        <Button
          variant="outline"
          size="sm"
          disabled={chosen === undefined}
          onClick={() => show(thisMonth)}
        >
          Today
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Previous month"
          onClick={() => show(addMonths(month, -1))}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="Next month"
          onClick={() => show(addMonths(month, 1))}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>

      {/* The grid, where there is room for it. */}
      <table className="hidden w-full table-fixed border-collapse lg:table">
        <caption className="sr-only">{monthName(month)}</caption>
        <thead>
          <tr>
            {weekdays.map((weekday) => (
              <th
                key={weekday}
                scope="col"
                className="pb-1 text-left text-xs font-normal text-muted-foreground"
              >
                <span aria-hidden="true">{weekdayName(weekday, "short")}</span>
                <span className="sr-only">{weekdayName(weekday)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={week[0]?.key}>
              {week.map((day) => {
                const posts = days.get(day.key) ?? [];
                return (
                  <td
                    key={day.key}
                    aria-label={dayName(day)}
                    aria-current={day.key === today ? "date" : undefined}
                    className={cn(
                      "group/day h-24 border p-1 align-top",
                      !day.inMonth && "bg-muted/40 text-muted-foreground",
                    )}
                  >
                    <div className="flex items-start justify-between">
                      <span
                        className={cn(
                          "inline-flex size-5 items-center justify-center rounded-full text-xs tabular-nums",
                          day.key === today &&
                            "bg-primary font-medium text-primary-foreground",
                        )}
                      >
                        {day.day}
                      </span>
                      {day.key >= today && (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Write for ${dayName(day)}`}
                          title="Write for this day"
                          // There all the time for a finger, which nothing
                          // shows it to.
                          className="-mb-1 opacity-0 group-focus-within/day:opacity-100 group-hover/day:opacity-100 pointer-coarse:opacity-100"
                          onClick={() => newDraft("", day.key)}
                        >
                          <Plus aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                    <ul className="mt-0.5 flex flex-col gap-0.5">
                      {posts.slice(0, shownPerDay).map((entry) => (
                        <li key={entry.id}>
                          <EntryLink
                            entry={entry}
                            timeZone={timeZone}
                            compact
                          />
                        </li>
                      ))}
                      {posts.length > shownPerDay && (
                        <li>
                          <Popover>
                            <PopoverTrigger
                              aria-label={`${posts.length - shownPerDay} more on ${dayName(day)}`}
                              className="block w-full rounded-md px-1 py-0.5 text-left text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {posts.length - shownPerDay} more
                            </PopoverTrigger>
                            <PopoverContent align="start">
                              <PopoverTitle>{dayName(day)}</PopoverTitle>
                              {/* All of the day, also what the grid shows.
                                  The padding is room for the ring of the
                                  focus, which scrolling would cut off. */}
                              <DayPosts
                                posts={posts}
                                timeZone={timeZone}
                                className="-m-1 max-h-72 overflow-y-auto p-1"
                              />
                            </PopoverContent>
                          </Popover>
                        </li>
                      )}
                    </ul>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>

      {/* The days that have a post, where the grid has no room. */}
      <div className="lg:hidden">
        {inMonth.length === 0 ? (
          <p className="rounded-lg border border-dashed px-3 py-8 text-center text-muted-foreground">
            Nothing in {monthName(month)}.
          </p>
        ) : (
          <ul aria-label={monthName(month)} className="flex flex-col gap-4">
            {inMonth.map((day) => (
              <li key={day.key}>
                <h3
                  className={cn(
                    "mb-1 text-sm",
                    day.key === today ? "font-medium" : "text-muted-foreground",
                  )}
                >
                  {dayName(day)}
                  {day.key === today && " · Today"}
                </h3>
                <DayPosts posts={days.get(day.key) ?? []} timeZone={timeZone} />
              </li>
            ))}
          </ul>
        )}
      </div>

      <ul
        aria-label="Legend"
        className="mt-4 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground"
      >
        {(["scheduled", "queued", "sent", "failed", "held"] as const).map(
          (kind) => (
            <li key={kind} className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn("size-2.5 rounded-sm border", kindStyles[kind])}
              />
              {kindWords[kind]}
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

/** The posts of one day, each on lines of its own. */
function DayPosts({
  posts,
  timeZone,
  className,
}: {
  posts: readonly CalendarEntry[];
  timeZone: string;
  className?: string;
}) {
  return (
    <ul className={cn("flex flex-col gap-1", className)}>
      {posts.map((entry) => (
        <li key={entry.id}>
          <EntryLink entry={entry} timeZone={timeZone} />
        </li>
      ))}
    </ul>
  );
}

/**
 * A post of the calendar: its time, what it is, and on a line of its own
 * how it begins, which a column of the grid has no room for next to a
 * time of a 12-hour clock. It
 * leads to the post where it is: in the list of the queue for one that is
 * to go out, on the Sent screen for one that has.
 */
function EntryLink({
  entry,
  timeZone,
  compact = false,
}: {
  entry: CalendarEntry;
  timeZone: string;
  compact?: boolean;
}) {
  const versions = versionsLabel(entry.versions);
  const waits =
    entry.kind === "scheduled" ||
    entry.kind === "queued" ||
    entry.kind === "held";
  const className = cn(
    "block rounded-md border outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
    compact ? "px-1 py-px text-xs" : "px-2.5 py-1.5",
    kindStyles[entry.kind],
  );
  const content = (
    <>
      <span className="tabular-nums">{clockTime(entry.time, timeZone)}</span>{" "}
      <span className={compact ? "sr-only" : "text-xs text-muted-foreground"}>
        {kindWords[entry.kind]}
        {compact ? ": " : versions && " · "}
      </span>
      {versions && (
        <span className="text-xs whitespace-nowrap text-muted-foreground">
          {versions}
        </span>
      )}
      <span dir="auto" className="block truncate text-left">
        {entry.title || emptyPost}
      </span>
    </>
  );
  return (
    <Link
      to={waits ? "/queue" : "/sent"}
      search={{ post: entry.id }}
      className={className}
    >
      {content}
    </Link>
  );
}
