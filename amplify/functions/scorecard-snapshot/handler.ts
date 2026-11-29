import { getSql } from '../common/db';
import { takeSnapshot } from '../common/governance/scorecard';
import { toneSweep } from '../common/authoring/tone-store';
import { purgeQaLog } from '../common/qa-retention';
import { sendAckReminders } from '../common/hr/acks';
import { sweepExceptions } from '../common/governance/exceptions';
import { sweepReviewDue, sweepEvidenceExpiry } from '../common/governance/review-cadence';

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
    // Acknowledgement reminders (one per user/campaign per ack_reminder_days window).
    try {
        const rem = await sendAckReminders(sql);
        console.log('nightly ack reminders', JSON.stringify(rem));
    } catch (e) {
        console.error('nightly ack reminders failed', e);
    }
    // R3a governance sweeps: exception expiry/warnings, per-policy review reminders, evidence expiry.
    for (const [name, run] of [
        ['exceptions', () => sweepExceptions(sql)],
        ['review due', () => sweepReviewDue(sql)],
        ['evidence expiry', () => sweepEvidenceExpiry(sql)],
    ] as const) {
        try {
            console.log(`nightly ${name}`, JSON.stringify(await run()));
        } catch (e) {
            console.error(`nightly ${name} failed`, e);
        }
    }
    return { ok: true };
};
