/** Driver view of the rider's access needs: shown on the offer (before accepting) and on the trip. */
import { RiderNeeds } from './api';
import { Alert } from './ui';

export function RiderNeedsCard({ needs, languages }: { needs?: RiderNeeds | null; languages?: { rider: string; driver: string | null } }) {
  const lang = languages && languages.driver && languages.rider !== languages.driver ? `The rider reads ${languages.rider}. Your messages are translated for them.` : null;
  if (!needs && !lang) return null;
  const title = needs ? [needs.blind && 'Blind or low vision', needs.guideDog && 'Guide dog', needs.hearing && 'Deaf or hard of hearing'].filter(Boolean).join(' · ') : 'Different language';
  return (
    <Alert tone="info" title={title}>{[...(needs?.tips ?? []), ...(lang ? [lang] : [])].join('\n')}</Alert>
  );
}
