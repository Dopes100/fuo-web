/**
 * FUO Women: a confidential review. For riders who believe they are eligible, and for respectful gender corrections.
 * A trained FUO agent decides (never an automated guess from a photo). Changing the profile does not unlock FUO Women.
 */
import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Input, Button, Alert, Chip, Row, errMsg } from '../ui';

const GENDERS: [string, string][] = [['female', 'Female'], ['male', 'Male'], ['non_binary', 'Non-binary'], ['undisclosed', 'Prefer not to say']];

export default function WomenReview() {
  const { me, reload } = useSession();
  const [kind, setKind] = useState<'appeal' | 'gender_correction'>(me?.identity?.verified ? 'appeal' : 'gender_correction');
  const [gender, setGender] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [list, setList] = useState<any[]>([]);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [done, setDone] = useState('');
  useEffect(() => { api<any[]>('GET', '/v1/me/women-review').then(setList).catch(() => {}); }, []);
  const open = list.find((x) => x.status === 'open');
  const send = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/me/women-review', { kind, ...(kind === 'gender_correction' ? { requestedGender: gender } : {}), ...(note.trim() ? { note: note.trim() } : {}) });
      setDone(r.message); await reload();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Screen>
      <T v="h1">Confidential review</T>
      <T v="sm">Only trained FUO agents see this. We never decide from your photo or appearance.</T>
      {done ? <Alert tone="ok" title="Request received">{done}</Alert> : open ? (
        <Alert tone="info" title="Your review is in progress">{`Sent ${new Date(open.created_at).toLocaleDateString()}. We’ll let you know.`}</Alert>
      ) : (
        <>
          <Row>
            <Chip label="FUO Women eligibility" on={kind === 'appeal'} onPress={() => setKind('appeal')} />
            <Chip label="Correct my gender" on={kind === 'gender_correction'} onPress={() => setKind('gender_correction')} />
          </Row>
          {kind === 'appeal' && !me?.identity?.verified ? <Alert tone="warn" title="Verify your identity first">Then you can ask for a review.</Alert> : null}
          {kind === 'gender_correction' ? (
            <>
              <T v="ey">The gender that should be on your account</T>
              <Row>{GENDERS.map(([k, n]) => <Chip key={k} label={n} on={gender === k} onPress={() => setGender(k)} />)}</Row>
            </>
          ) : null}
          <Input label="Anything you’d like us to know (optional)" value={note} onChangeText={setNote} multiline maxLength={500} style={{ minHeight: 90, textAlignVertical: 'top' }} />
          <Button title="Send for review" onPress={send} busy={busy} disabled={(kind === 'gender_correction' && !gender) || (kind === 'appeal' && !me?.identity?.verified)} />
        </>
      )}
      {list.filter((x) => x.status !== 'open').map((x) => (
        <T key={x.id} v="xs">{`${x.kind === 'appeal' ? 'Eligibility review' : 'Gender correction'} · ${x.status} · ${new Date(x.decided_at ?? x.created_at).toLocaleDateString()}`}</T>
      ))}
      {err ? <Alert tone="sos" title={err} /> : null}
      <Button title="Back" kind="ghost" onPress={() => router.back()} />
    </Screen>
  );
}
