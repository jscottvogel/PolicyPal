import { getSql } from '../common/db';
import { takeSnapshot } from '../common/governance/scorecard';
import { toneSweep } from '../common/authoring/tone-store';
import { purgeQaLog } from '../common/qa-retention';

export const handler = async () => {
    const sql = getSql() as any;
    const snap = await takeSnapshot(sql, 'nightly');
    console.log('nightly scorecard snapshot', JSON.stringify(snap).slice(0, 500));
    // Tone re-evaluation of overdue / profile-changed published policies (capped by tone_sweep_cap).
    try {
        const sweep = await toneSweep(sql);
        console.log('nightly tone sweep', JSON.stringify(sweep));
    } catch (e) {
        console.error('nightly tone sweep failed', e);
    }
    // Q&A retention purge (qa_retention_days; legal-hold and open-ticket rows kept).
    try {
        const purge = await purgeQaLog(sql);
        console.log('nightly qa purge', JSON.stringify(purge));
    } catch (e) {
        console.error('nightly qa purge failed', e);
    }
    return { ok: true };
};
