'use strict';

// Each invocation checks the current transaction's login: no SUPERUSER or
// BYPASSRLS (contracts C6(1)). Its write scope is the deployment's grants,
// verified once per deployment, not here. The supplied SELECT capability owns
// neither connection nor transaction methods.
// memberless: also require that the login is a member of no role.
module.exports = async function settingsReadinessCheck (query, { memberless = false } = {}) {
    const role = (await query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    if (!role || Object.values(role).some(Boolean)) throw new Error('unsafe settings identity');
    if (memberless && (await query('SELECT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=quote_ident(current_user)::regrole) AS member'))
      .rows[0]?.member !== false) throw new Error('unsafe settings membership');
};
