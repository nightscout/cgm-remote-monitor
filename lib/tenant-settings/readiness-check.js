'use strict';

// Each invocation checks the current transaction's login: no SUPERUSER or
// BYPASSRLS (contracts C6(1)). Its write scope is the deployment's grants,
// verified once per deployment, not here. The supplied SELECT capability owns
// neither connection nor transaction methods.
module.exports = async function settingsReadinessCheck (query) {
    const role = (await query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    if (!role || Object.values(role).some(Boolean)) throw new Error('unsafe settings identity');
};
