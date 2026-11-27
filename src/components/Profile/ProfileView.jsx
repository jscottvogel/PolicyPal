import { useEffect, useState } from 'react';
import { mutate } from '../../lib/api';
import { useApi, PageHeader, Loading } from '../ui';

export function ProfileView() {
  const prof = useApi('profile.get', {});
  const [f, setF] = useState({ role: '', department: '', jurisdiction: '', hireDate: '' });
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const p = prof.data;
    if (p) setF({ role: p.role || '', department: p.department || '', jurisdiction: p.jurisdiction || '', hireDate: String(p.hireDate || p.hire_date || '').slice(0, 10) });
  }, [prof.data]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await mutate('profile.upsert', { ...f, hireDate: f.hireDate || undefined });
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
          <label className="field"><span>Role</span>
            <select id="profile-role" value={f.role} onChange={set('role')}>
              <option value="">Select…</option>
              {['employee', 'manager', 'contractor', 'executive', 'hr'].map((r) => <option key={r}>{r}</option>)}
            </select>
          </label>
          <label className="field"><span>Department</span><input id="profile-department" value={f.department} onChange={set('department')} placeholder="Engineering" /></label>
          <label className="field"><span>Jurisdiction</span><input id="profile-jurisdiction" value={f.jurisdiction} onChange={set('jurisdiction')} placeholder="US-CA" /></label>
          <label className="field"><span>Hire date</span><input id="profile-hire" type="date" value={f.hireDate} onChange={set('hireDate')} /></label>
          {msg && <div className={`banner banner-${msg.tone} span-2`} role="status">{msg.text}</div>}
          <div className="span-2 row-end"><button type="submit" id="profile-save" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save profile'}</button></div>
        </form>
      )}
    </section>
  );
}

export default ProfileView;
