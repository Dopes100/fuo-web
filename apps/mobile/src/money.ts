/** All amounts from the API are cents. */
export const R = (cents: number) => `R${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
export const km = (m: number) => `${(m / 1000).toFixed(1)} km`;
export const mins = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;
