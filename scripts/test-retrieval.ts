/**
 * W2 integration check: retrieve() + verifyAnswer() against Neon + Bedrock.
 *   AWS_PROFILE=AdministratorAccess-520477993393 AWS_REGION=us-east-1 \
 *     npx tsx --env-file=.env.local scripts/test-retrieval.ts ["question"] [--jurisdiction US-CA] [--role Employee]
 * Retries for a few minutes if no clauses are in force yet (ingest may be running).
 */
process.env.AWS_REGION ||= 'us-east-1';
process.env.AWS_PROFILE ||= 'AdministratorAccess-520477993393';

const { retrieve } = await import('../amplify/functions/common/retrieval');
const { verifyAnswer } = await import('../amplify/functions/common/verifier');
const { complete } = await import('../amplify/functions/common/llm');
const { formatContext, remapCitations, toCitation, escalationReason } = await import('../amplify/functions/chat/handler');
const authz = await import('../amplify/functions/common/authz');
const { getSql } = await import('../amplify/functions/common/db');

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const jurisdiction = flag('jurisdiction') ?? 'US-CA';
const role = flag('role') ?? 'Employee';
const question = args[0] ?? 'How many vacation days do I get?';
const profile = { userId: 'w2-integration', role, jurisdiction, department: 'Engineering', tenureMonths: 18 };

authz.loadCedar();
console.log(`engine=${authz.engineName} profile=${JSON.stringify(profile)}\nQ: ${question}`);

const sql = getSql();
let clauses: Awaited<ReturnType<typeof retrieve>> = [];
for (let attempt = 1; attempt <= 10; attempt++) {
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM clauses_as_of(current_date)`;
    if (n > 0) {
        clauses = await retrieve({ query: question, profile });
        if (clauses.length) break;
    }
    console.log(`attempt ${attempt}: ${n} clauses in force, ${clauses.length} retrieved; waiting 30s...`);
    await new Promise((r) => setTimeout(r, 30_000));
}
if (!clauses.length) { console.error('No clauses retrieved.'); process.exit(1); }

console.table(clauses.map((c) => ({ doc: c.docTitle, v: c.versionLabel, eid: c.eid, num: c.num, heading: c.heading?.slice(0, 40), score: c.score.toFixed(4), via: c.viaEdge ?? '' })));

const t0 = Date.now();
const draft = await complete(`Answer ONLY from the clauses with [n] citations after each sentence.\n\nClauses:\n${formatContext(clauses)}`, question, 800, 0);
const v = await verifyAnswer(draft, clauses);
const { answer, citations } = remapCitations(v.answer, clauses.map(toCitation));
console.log(`\nDRAFT:\n${draft}\n\nVERIFIED ANSWER:\n${answer}\n`);
console.log('claims:', v.claims.map((c) => `${c.label}(${c.score}) ${c.text}`));
console.log({ supportedRatio: v.supportedRatio, confidence: v.confidence, contradiction: v.contradiction, removed: v.removedSentences, escalate: escalationReason(clauses.length, v), citations: citations.map((c) => `${c.docTitle} ${c.num ?? c.eid}`), ms: Date.now() - t0 });
