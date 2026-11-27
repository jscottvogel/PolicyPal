import { getSql } from '../common/db';
import { takeSnapshot } from '../common/governance/scorecard';

export const handler = async () => {
    const snap = await takeSnapshot(getSql() as any, 'nightly');
    console.log('nightly scorecard snapshot', JSON.stringify(snap).slice(0, 500));
    return { ok: true };
};
