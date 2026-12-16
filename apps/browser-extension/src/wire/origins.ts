import type { Offer } from "./messages.ts";

const TRAILING_DOTS = /\.+$/;

/** The http(s) origin of a URL in the engine's form, or null for anything else. */
export function originOf(raw: string): string | null {
  if (!URL.canParse(raw)) {
    return null;
  }
  const url = new URL(raw);
  if (url.username || url.password) {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  const host = url.hostname.replace(TRAILING_DOTS, "");
  if (!host) {
    return null;
  }
  url.hostname = host;
  return url.origin;
}

/** The offer's origins, normalized; entries that are not http(s) origins are dropped. */
export function grantOrigins(offer: Pick<Offer, "origins">): Set<string> {
  const origins = new Set<string>();
  for (const entry of offer.origins) {
    const origin = originOf(entry);
    if (origin) {
      origins.add(origin);
    }
  }
  return origins;
}

export function urlAllowed(url: string, origins: ReadonlySet<string>): boolean {
  const origin = originOf(url);
  return origin !== null && origins.has(origin);
}

/** Offers still waiting for a grant: the badge count. */
export function pendingOffers(
  offers: readonly Offer[],
  now: number,
  grantedEpoch?: number
): Offer[] {
  return offers.filter(
    (offer) => offer.expiresMs > now && offer.epoch !== grantedEpoch
  );
}
