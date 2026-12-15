/**
 * Rider access needs, as the driver sees them on the offer and the trip.
 * The rider sets them once (PATCH /v1/me {access}); every driver who gets their trip is told what to do.
 */
export interface RiderNeeds { blind?: boolean; guideDog?: boolean; hearing?: boolean; tips: string[] }

export function riderNeedsView(needs: Record<string, unknown> | null | undefined): RiderNeeds | null {
  const n = needs ?? {};
  const tips: string[] = [];
  if (n.blind) tips.push('The rider is blind or has low vision. Go to the door, say your name and "FUO", and guide them to the car.',
    'Tell them the car colour and make and which door to use. Read the PIN check out loud together.');
  if (n.guideDog) tips.push('The rider travels with a guide dog. Guide dogs are always accepted and never charged as pets.');
  if (n.hearing) tips.push('The rider is deaf or hard of hearing. Send a message instead of calling, and face them when you speak.');
  if (!tips.length) return null;
  return { ...(n.blind ? { blind: true } : {}), ...(n.guideDog ? { guideDog: true } : {}), ...(n.hearing ? { hearing: true } : {}), tips };
}
