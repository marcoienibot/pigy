import { type FormEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  fieldZone,
  lastTimeInput,
  offeredTimes,
  type Schedule,
  suggestedTime,
  timeFromInput,
  timeProblem,
  timeToInput,
  timeWhenPressed,
} from "@/lib/queue";
import { useNow } from "@/lib/time";

/**
 * Asks for the time at which a post goes out: a date and a time on the
 * clocks of the zone that `schedule` reads times in, which the dialog
 * names. That is the time zone of the workspace, unless this device
 * cannot compute with it or the workspace has none: then it is UTC, and
 * the dialog says that and why. The
 * field is the browser's own for a date and a time, which a phone shows
 * as its wheels and a keyboard can type into. Next to it are a few times
 * that a press fills in, `offeredTimes`, and nothing is scheduled by that.
 *
 * `onSchedule` gets a time that is still to come, by the clock of this
 * device: an earlier one is said to be one, next to the field.
 */
export function ScheduleDialog({
  open,
  onOpenChange,
  title,
  schedule,
  initial,
  onSchedule,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the dialog is called: "Schedule this post". */
  title: string;
  schedule: Schedule;
  /** The time that the post has now, to begin with, if it has one. */
  initial?: number | null;
  onSchedule: (time: number) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {/* Made anew every time the dialog opens: it begins with a time
            that follows from the moment. */}
        {open && (
          <ScheduleForm
            title={title}
            schedule={schedule}
            initial={initial ?? null}
            onCancel={() => onOpenChange(false)}
            onSchedule={(time) => {
              onOpenChange(false);
              onSchedule(time);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ScheduleForm({
  title,
  schedule,
  initial,
  onCancel,
  onSchedule,
}: {
  title: string;
  schedule: Schedule;
  initial: number | null;
  onCancel: () => void;
  onSchedule: (time: number) => void;
}) {
  const id = useId();
  const { timeZone } = schedule;
  const [value, setValue] = useState(() => {
    const now = Date.now();
    // A time that has passed is nothing to begin with.
    return timeToInput(
      initial !== null && initial > now
        ? initial
        : suggestedTime(now, timeZone),
      timeZone,
    );
  });
  const [problem, setProblem] = useState<string | null>(null);
  const now = useNow();
  // As it was when the form opened. A browser that is given another
  // minimum empties a field in which somebody has typed a part of a time.
  // Whether the time has passed is asked when the form is sent.
  const [earliest] = useState(() => timeToInput(Date.now(), timeZone));
  const fill = (value: string) => {
    setValue(value);
    setProblem(null);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const time = timeFromInput(value, timeZone);
    const problem = timeProblem(time, Date.now());
    if (time === null || problem !== null) setProblem(problem);
    else onSchedule(time);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          pigy publishes the post at this time, to the accounts that are chosen.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-time`} className="font-medium">
          Date and time
        </label>
        <Input
          id={`${id}-time`}
          type="datetime-local"
          required
          autoFocus
          value={value}
          min={earliest}
          max={lastTimeInput}
          aria-invalid={problem !== null}
          aria-describedby={`${id}-zone ${id}-problem`}
          onChange={(event) => fill(event.target.value)}
        />
        <fieldset
          aria-label="Times to fill in"
          className="flex flex-wrap gap-1.5"
        >
          {offeredTimes(now, timeZone).map((offered) => (
            <Button
              key={offered.label}
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const time = timeWhenPressed(offered, Date.now(), timeZone);
                fill(timeToInput(time, timeZone));
              }}
            >
              {offered.label}
            </Button>
          ))}
        </fieldset>
        <p id={`${id}-zone`} className="text-xs text-muted-foreground">
          {fieldZone(schedule)}
        </p>
        <p
          id={`${id}-problem`}
          role="alert"
          className="text-xs text-destructive empty:hidden"
        >
          {problem}
        </p>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit">Schedule</Button>
      </DialogFooter>
    </form>
  );
}
