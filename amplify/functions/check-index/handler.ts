import type { Schema } from '../../data/resource';
import { getSql } from '../common/db';

/** Lists source paths of documents ingested into Neon (replaces the S3 vectors/index.json scan). */
export const handler: Schema["getIndexedFiles"]["functionHandler"] = async () => {
    try {
        const rows = (await getSql().query(
            `SELECT DISTINCT d.source_path FROM policy_document d
             WHERE d.source_path IS NOT NULL
               AND EXISTS (SELECT 1 FROM policy_version pv WHERE pv.document_id = d.id)
             ORDER BY d.source_path`)) as { source_path: string }[];
        return rows.map((r) => r.source_path);
    } catch (error) {
        console.error("Error checking index:", error);
        return [];
    }
};
