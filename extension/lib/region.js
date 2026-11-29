// Finding the "closest" peers.
// We do not use GPS or look up IP addresses. We only use the computer's time zone (like
// "Asia/Tashkent"), which is enough to prefer peers in the same part of the world.
// After connecting, we measure the real ping to each peer and prefer the fastest ones.

export function myRegion() {
  let tz = 'UTC';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    // keep UTC
  }
  return { tz, offset: -new Date().getTimezoneOffset() }; // offset in minutes, e.g. +300 for UTC+5
}

export function validRegion(region) {
  return (
    region !== null &&
    typeof region === 'object' &&
    typeof region.tz === 'string' &&
    region.tz.length <= 64 &&
    /^[A-Za-z0-9_+\-/]+$/.test(region.tz) &&
    Number.isInteger(region.offset) &&
    Math.abs(region.offset) <= 14 * 60
  );
}

/** A smaller number means closer. Same time zone = 0. */
export function regionDistance(a, b) {
  if (!validRegion(a) || !validRegion(b)) return 100;
  if (a.tz === b.tz) return 0;
  const hours = Math.abs(a.offset - b.offset) / 60;
  const hoursApart = Math.min(hours, 24 - hours); // the world is round
  const sameContinent = a.tz.split('/')[0] === b.tz.split('/')[0];
  return (sameContinent ? 1 : 4) + hoursApart;
}

/** "Asia/Tashkent" -> "Tashkent, Asia" */
export function describeRegion(region) {
  if (!validRegion(region)) return 'somewhere';
  const [area, ...rest] = region.tz.split('/');
  return rest.length ? `${rest.at(-1).replace(/_/g, ' ')}, ${area}` : area;
}
