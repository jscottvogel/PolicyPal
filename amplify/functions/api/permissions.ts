/**
 * R3a: declared authorization class for EVERY action in the policyApi registry.
 *
 * The handler runs `precheck()` before dispatch: 'admin' and 'hr-admin' actions are rejected for callers without
 * the Cognito group before any handler code (and therefore any DB access) runs. The other classes rely on the
 * per-action checks that already exist (they stay in place — this is defence in depth, not a replacement):
 *   - public-read:  any signed-in tenant user; content filtered by access.ts (published-only / ABAC).
 *   - self-service: caller acts on their own rows (tickets, acks, profile, exception requests, notifications).
 *   - reviewer:     row-level role checks inside the action (area reviewers, policy/control owners, approvers).
 *   - hr-admin:     Cognito Admins or HRAdmins.
 *   - admin:        Cognito Admins.
 * A registry action missing from this map fails the registry-wide authz test and is rejected at runtime.
 */
import { isHrAdmin, UserError, type ActionContext } from './types';

export type ActionClass = 'public-read' | 'self-service' | 'reviewer' | 'hr-admin' | 'admin';

const group = (cls: ActionClass, names: string[]) => Object.fromEntries(names.map((n) => [n, cls])) as Record<string, ActionClass>;

export const ACTION_CLASS: Record<string, ActionClass> = {
    ...group('public-read', [
        'library.listDocuments', 'library.getDocument', 'library.getVersionTree', 'library.getClauseHistory', 'library.clausesAsOf',
        'library.exportAkn', 'library.graph', 'library.history', 'library.versionAsOf', 'library.impact',
        'lifecycle.events', 'lifecycle.diff', 'lifecycle.toProsemirror', 'lifecycle.toMarkdown',
        'governance.listFrameworks', 'governance.listControls', 'governance.coverage', 'governance.exportOscal', 'governance.suggestMappings',
        'controls.get', 'controls.textStatus',
        'templates.list', 'templates.recommend', 'templates.get',
        'scorecard.get', 'scorecard.history', 'scorecard.exportCsv',
        'settings.listAreas', 'rules.list', 'rules.evaluate', 'changes.list', 'hr.getSettings',
    ]),
    ...group('self-service', [
        'profile.get', 'profile.upsert', 'privacy.status', 'privacy.accept', 'notifications.list', 'notifications.markRead',
        'acks.mine', 'acks.open', 'acks.readToEnd', 'acks.acknowledge',
        'escalations.list', 'escalations.mine', 'escalations.get', 'escalations.create',
        'exceptions.request', 'exceptions.mine', 'exceptions.cancel',
        'implementation.mine', 'reviews.me', 'reviews.myQueue', 'policies.reviewStatus',
        'translations.forVersion', 'translations.available',
        // Manager views: role 'Manager' (or HR admin) checked inside; data limited to the caller's direct reports.
        'team.overview', 'team.remind', 'team.guide',
    ]),
    ...group('reviewer', [
        'reviews.decide', 'reviews.getRequest', 'reviews.comment', 'reviews.history', 'settings.getPolicyRouting',
        'lifecycle.submit', 'lifecycle.approve', 'lifecycle.reject', 'lifecycle.publish', 'lifecycle.retire',
        'exceptions.get', 'exceptions.queue', 'exceptions.decide', 'exceptions.revoke',
        'implementation.get', 'evidence.addLink', 'evidence.requestUpload', 'evidence.confirmUpload', 'evidence.downloadUrl',
        'policies.attestReview', 'authoring.getTone',
    ]),
    ...group('hr-admin', [
        'profile.adminUpdate', 'escalations.update', 'escalations.auditLog',
        'acks.listCampaigns', 'acks.createCampaign', 'acks.closeCampaign', 'acks.campaignStatus', 'acks.exportCsv', 'acks.sendReminders',
        'hr.saveSettings', 'settings.getQaRetention',
        'team.setClauseAudience', 'team.clauseAudiences',
        'translations.get', 'translations.generate', 'translations.save', 'translations.approve',
        // HR keys need HR admin, all other keys need admin (enforced inside the action).
        'settings.set',
    ]),
    ...group('admin', [
        'overrides.request', 'overrides.decide', 'overrides.cancel', 'overrides.list', 'audit.list', 'audit.verify',
        'authoring.controlFamilies', 'authoring.familyControls', 'authoring.gaps', 'authoring.draft', 'authoring.rewriteClause',
        'authoring.saveDraft', 'authoring.toneCheck', 'authoring.runSweep', 'authoring.listProfiles',
        'authoring.createProfile', 'authoring.activateProfile', 'authoring.deleteProfile', 'authoring.searchClauses',
        'implementation.list', 'implementation.update', 'evidence.remove', 'controlTests.record',
        'controls.importText', 'exceptions.register',
        'governance.mapClause', 'governance.unmapClause', 'governance.listProposedMappings', 'governance.approveMapping',
        'governance.rejectMapping', 'governance.importOscalCatalog',
        'library.importMarkdown', 'library.archiveDocument',
        'lifecycle.createDraft', 'lifecycle.saveDraft', 'lifecycle.detectConflicts', 'lifecycle.listConflicts', 'lifecycle.resolveConflict',
        'policies.setReviewCadence', 'policies.reassignOwners',
        'reviews.listOpen', 'reviews.precheck', 'reviews.overrideChain', 'reviews.workspace', 'reviews.newPolicy',
        'rules.upsert', 'rules.delete', 'scorecard.snapshot', 'scorecard.departments',
        'settings.get', 'settings.upsertArea', 'settings.deleteArea', 'settings.addReviewer', 'settings.removeReviewer',
        'settings.upsertChain', 'settings.setSensitivity', 'settings.setOwner', 'settings.analyze',
        'templates.instantiate',
        'usage.summary', 'usage.setLimits',
    ]),
};

/** Central pre-dispatch check. Throws UserError('Forbidden…') for undeclared actions or missing group. */
export function precheck(action: string, ctx: ActionContext) {
    const cls = Object.prototype.hasOwnProperty.call(ACTION_CLASS, action) ? ACTION_CLASS[action] : undefined;
    if (!cls) throw new UserError('Forbidden: action not classified');
    if (cls === 'admin' && !ctx.isAdmin) throw new UserError('Forbidden: admin only');
    if (cls === 'hr-admin' && !isHrAdmin(ctx)) throw new UserError('Forbidden: HR admin only');
    return cls;
}
