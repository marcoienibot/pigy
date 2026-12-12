import type { Clock } from "@pigy/core";
import { ProviderError } from "../errors.ts";
import { retryAfter } from "../http.ts";

const dayMs = 24 * 60 * 60 * 1000;

/** Rate limits and outages apply to signed uploads as well as API calls. */
export function retryableFailure(
  status: number,
  headers: Headers,
  now: Clock,
): ProviderError | undefined {
  if (status === 429) {
    const today = now();
    return new ProviderError(
      "retry",
      "LinkedIn is limiting how often pigy may ask today.",
      {
        status,
        // Unless LinkedIn says otherwise, its daily quota resets at midnight UTC.
        retryAt:
          retryAfter(headers, today) ??
          new Date((Math.floor(today.getTime() / dayMs) + 1) * dayMs),
      },
    );
  }
  if (status >= 500) {
    return new ProviderError(
      "retry",
      `LinkedIn is having trouble (HTTP ${status}).`,
      { status, retryAt: retryAfter(headers, now()) },
    );
  }
}
