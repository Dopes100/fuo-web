/**
 * Trip state machine. Every status change in the system goes through transition(),
 * so an illegal jump (e.g. requested -> completed) is impossible.
 *
 *   pending_provider (VIP: provider approval / quotation) --> scheduled | requested
 *   scheduled --> requested --> offered --> accepted --> arrived --> in_progress --> completed
 *                     ^            |            (PIN verified)
 *                     +------------+ (offer declined / expired: back to requested)
 *   accepted --> in_progress  with the right PIN too: the rider is with the driver ("arrived" needs GPS near the pickup)
 *   requested/offered --> no_driver (after SEARCH_TIMEOUT_S, or MAX_DISPATCH_ATTEMPTS refusals)
 *   any live state before in_progress --> cancelled
 *   in_progress --> cancelled  only by admin/security (e.g. after an incident)
 */
export type TripStatus = 'pending_provider' | 'scheduled' | 'requested' | 'offered' | 'accepted' | 'arrived' | 'in_progress' | 'completed' | 'cancelled' | 'no_driver';
export type Actor = 'rider' | 'driver' | 'system' | 'admin' | 'security';

const T: Record<TripStatus, Partial<Record<TripStatus, Actor[]>>> = {
  // VIP bookings waiting for a security provider's approval or quotation
  pending_provider: { scheduled: ['system'], requested: ['system'], cancelled: ['rider', 'admin', 'system'] },
  scheduled:   { requested: ['system'], cancelled: ['rider', 'admin', 'system'] },
  requested:   { offered: ['system'], cancelled: ['rider', 'admin', 'system'], no_driver: ['system'] },
  offered:     { accepted: ['driver'], requested: ['driver', 'system'], cancelled: ['rider', 'admin', 'system'], no_driver: ['system'] },
  // A driver who drops a trip sends it back to the search (the rider is not left without a car).
  accepted:    { arrived: ['driver'], in_progress: ['driver'], requested: ['driver', 'rider', 'system'], cancelled: ['rider', 'driver', 'admin', 'security'] },
  arrived:     { in_progress: ['driver'], requested: ['driver'], cancelled: ['rider', 'driver', 'admin', 'security'] },
  in_progress: { completed: ['driver', 'admin'], cancelled: ['admin', 'security'] },
  completed:   {},
  cancelled:   {},
  no_driver:   {},
};

export const LIVE: TripStatus[] = ['requested', 'offered', 'accepted', 'arrived', 'in_progress'];

export function canTransition(from: TripStatus, to: TripStatus, actor: Actor): boolean {
  return (T[from]?.[to] ?? []).includes(actor);
}

export function assertTransition(from: TripStatus, to: TripStatus, actor: Actor) {
  if (!canTransition(from, to, actor)) {
    const e = new Error(`A ${actor} cannot move a trip from ${from} to ${to}`) as Error & { code: string };
    e.code = 'illegal_transition';
    throw e;
  }
}

/** Trip PIN: 4 digits, never a palindrome, so the reversed PIN can be the silent duress code. */
export function newPin(rand: (n: number) => number): string {
  for (;;) {
    const p = String(1000 + rand(9000));
    if (p !== [...p].reverse().join('')) return p;
  }
}
export type PinCheck = 'ok' | 'duress' | 'wrong';
export function checkPin(pin: string, entered: string): PinCheck {
  if (entered === pin) return 'ok';
  if (entered === [...pin].reverse().join('')) return 'duress';
  return 'wrong';
}
