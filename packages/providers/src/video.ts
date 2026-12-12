import { ProviderError } from "./errors.ts";

// About twelve minutes across workflow sleeps, as on Bluesky and Mastodon.
// After that the workflow can still ask on its own retry schedule.
export const maxVideoWaits = 15;
const delays = [2, 5, 10, 30];

export function videoWait(network: string, waited: number): number {
  if (waited >= maxVideoWaits) {
    throw new ProviderError(
      "retry",
      `${network} is still preparing the video.`,
    );
  }
  return delays[waited] ?? 60;
}
