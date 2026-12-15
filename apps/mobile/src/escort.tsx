/**
 * FUO VIP Escort is for security-company drivers only. Plain-language wording for the server's checklist codes,
 * and the driver's "join your security company" card (shown in Driver setup).
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { useTheme } from './theme';
import { T, Button, Card, Row, Chip, Input, Alert, errMsg } from './ui';
import { pickAndUpload } from './upload';

const WORDS: Record<string, string> = {
  escort_no_security_company: 'Join a security company',
  escort_company_pending: 'FUO is still checking your company\'s PSIRA licence',
  escort_company_rejected: 'FUO did not approve your company',
  escort_company_suspended: 'Your company is suspended',
  escort_company_licence_expired: 'Your company\'s PSIRA licence has expired',
  escort_company_confirmation_requested: 'Your company still has to confirm you',
  escort_company_confirmation_rejected: 'Your company did not confirm you',
  escort_company_confirmation_removed: 'Your company removed you',
  escort_vehicle_not_in_company_fleet: 'Drive a vehicle from your company\'s fleet',
  document_psira_officer_missing: 'Send your PSIRA security-officer certificate',
  document_psira_officer_pending: 'FUO is checking your PSIRA certificate',
  document_psira_officer_rejected: 'Your PSIRA certificate was not accepted: send it again',
  document_psira_officer_expired: 'Your PSIRA certificate has expired',
};
export const checklistWord = (m: string) => WORDS[m] ?? m.replace(/^document_/, '').replace(/_/g, ' ');

export function DriverEscortCard({ onChange }: { onChange?: () => void }) {
  const { c } = useTheme();
  const [st, setSt] = useState<any>(null);
  const [cos, setCos] = useState<any[]>([]);
  const [pick, setPick] = useState(''); const [no, setNo] = useState('');
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    try { setSt(await api('GET', '/v1/driver/escort')); setCos(await api('GET', '/v1/security-companies')); } catch (e) { setErr(errMsg(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const done = (m: string) => () => { setMsg(m); setErr(''); onChange?.(); return load(); };
  const fail = (e: unknown) => { setErr(errMsg(e)); setMsg(''); };
  const joined = st?.companyId && !['rejected', 'removed'].includes(st?.status);

  return (
    <Card>
      <T v="h3">FUO VIP Escort</T>
      <T v="xs">For security companies only. Your company must be PSIRA-licensed and approved by FUO, confirm you as its driver and load your vehicle into its fleet.</T>
      {st?.cleared ? <Alert tone="ok" title={`Cleared for VIP Escort · ${st.companyName}`} />
        : st?.problems?.length && st.companyId ? <Alert tone="warn" title={st.companyName ?? 'Still needed'}>{st.problems.map(checklistWord).join(' · ')}</Alert> : null}
      {!joined ? (
        <>
          <T v="sm">Your security company</T>
          {cos.length ? <Row style={{ flexWrap: 'wrap' }}>{cos.map((x) => <Chip key={x.id} label={x.name} on={pick === x.id} onPress={() => setPick(x.id)} />)}</Row>
            : <T v="xs" color={c.mut}>No approved security companies yet. Your company registers under Account › Security company.</T>}
          <Input placeholder="Your PSIRA security-officer number" autoCapitalize="characters" value={no} onChangeText={setNo} />
          <Button title="Ask to join" disabled={!pick || no.trim().length < 4}
            onPress={() => api('POST', '/v1/driver/escort', { companyId: pick, psiraOfficerNo: no }).then(done('Sent. Your company must confirm you.')).catch(fail)} />
        </>
      ) : null}
      {st && !st.problems?.some((p: string) => p.startsWith('document_psira_officer')) ? null : (
        <Button kind="ghost" title="Send PSIRA officer certificate" onPress={() => pickAndUpload('driver_document', 'camera')
          .then((key) => key ? api('POST', '/v1/driver/documents', { kind: 'psira_officer', storageKey: key }).then(done('Certificate sent. FUO will check it.')) : undefined).catch(fail)} />
      )}
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Card>
  );
}
