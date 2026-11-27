/**
 * Cedar schema and baseline ABAC policies for clause-level read access.
 * Kept as TS string constants so esbuild bundles them into the Lambda.
 *
 * Normalisation (done in authz/index.ts before evaluation):
 *  - role / department lower-cased.
 *  - principal.jurisdictions is the prefix-closure of the profile jurisdiction,
 *    e.g. "US-CA" -> {"US", "US-CA"}, so a clause scoped to "US" applies to a
 *    California employee but a clause scoped to "US-CA" does not apply to "US-NY".
 *  - resource attributes: clause.applicability wins per-attribute; falls back to
 *    policy_document.jurisdictions / audience. Empty set = unrestricted.
 */
export const CEDAR_SCHEMA = `
namespace PolicyPal {
  entity User = {
    role: String,
    department: String,
    jurisdictions: Set<String>,
    tenureMonths: Long,
  };
  entity Clause = {
    jurisdictions: Set<String>,
    roles: Set<String>,
    departments: Set<String>,
    minTenureMonths: Long,
  };
  action "read" appliesTo {
    principal: [User],
    resource: [Clause],
  };
}
`;

export const CEDAR_POLICIES = `
// Baseline: anyone may read a clause whose applicability they satisfy.
// Unrestricted clauses (all sets empty, minTenureMonths 0) are readable by everyone.
@id("applicable-clause")
permit (
  principal is PolicyPal::User,
  action == PolicyPal::Action::"read",
  resource is PolicyPal::Clause
) when {
  (resource.jurisdictions.isEmpty() || resource.jurisdictions.containsAny(principal.jurisdictions)) &&
  (resource.roles.isEmpty() || resource.roles.contains(principal.role)) &&
  (resource.departments.isEmpty() || resource.departments.contains(principal.department)) &&
  principal.tenureMonths >= resource.minTenureMonths
};

// HR and Admin can read every clause (needed to answer escalations).
@id("hr-admin-read-all")
permit (
  principal is PolicyPal::User,
  action == PolicyPal::Action::"read",
  resource is PolicyPal::Clause
) when {
  principal.role == "hr" || principal.role == "admin"
};
`;
