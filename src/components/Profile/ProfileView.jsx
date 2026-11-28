import { useEffect, useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, Loading } from '../ui';

export function ProfileView() {
  const prof = useApi('profile.get', {});
  const [f, setF] = useState({ displayName: '', role: '', department: '', jurisdiction: '', hireDate: '' });
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const canEdit = !!prof.data?.canEditAccessFields;
  useEffect(() => {
    const p = prof.data;
    if (p) setF({ displayName: p.displayName || '', role: p.role || '', department: p.department || '', jurisdiction: p.jurisdiction || '', hireDate: String(p.hireDate || p.hire_date || '').slice(0, 10) });
  }, [prof.data]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      // Department / jurisdiction / hire date / role drive access control: only HR admins may change them.
      const payload = canEdit
        ? { ...f, role: f.role || undefined, hireDate: f.hireDate || undefined }
        : { displayName: f.displayName };
      await mutate('profile.upsert', payload);
      setMsg({ tone: 'green', text: 'Profile saved. Your answers will now be tailored to these attributes.' });
    } catch (e2) {
      setMsg({ tone: 'red', text: e2.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="fade-in narrow-page">
      <PageHeader title="My Profile" subtitle="Attributes used for attribute-based access control (ABAC)" />
      <div className="banner banner-indigo">
        ℹ PolicyPal filters clauses by your role, department, jurisdiction and tenure (via Cedar policies) so answers
        only cite rules that actually apply to you.
      </div>
      {prof.loading ? <Loading /> : (
        <form className="panel glass form-grid" onSubmit={save}>
          {prof.error && <div className="banner banner-amber span-2">Couldn’t load your profile ({prof.error}). You can still save a new one.</div>}
          {!canEdit && <div className="banner banner-indigo span-2">Role, department, jurisdiction and hire date are managed by HR. Contact HR to correct them.</div>}
          <label className="field span-2"><span>Display name</span><input id="profile-display-name" value={f.displayName} onChange={set('displayName')} placeholder="How should we address you?" /></label>
          <label className="field"><span>Role</span>
            <select id="profile-role" value={f.role.toLowerCase()} onChange={set('role')} disabled={!canEdit}>
              <option value="">Select…</option>
              {['employee', 'manager', 'hr', 'admin'].map((r) => <option key={r}>{r}</option>)}
            </select>
          </label>
          <label className="field"><span>Department</span><input id="profile-department" value={f.department} onChange={set('department')} placeholder="Engineering" disabled={!canEdit} /></label>
          <label className="field"><span>Jurisdiction</span><input id="profile-jurisdiction" value={f.jurisdiction} onChange={set('jurisdiction')} placeholder="US-CA" disabled={!canEdit} /></label>
          <label className="field"><span>Hire date</span><input id="profile-hire" type="date" value={f.hireDate} onChange={set('hireDate')} disabled={!canEdit} /></label>
          {msg && <div className={`banner banner-${msg.tone} span-2`} role="status">{msg.text}</div>}
          <div className="span-2 row-end"><button type="submit" id="profile-save" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save profile'}</button></div>
        </form>
      )}
    </section>
  );
}

export default ProfileView;
