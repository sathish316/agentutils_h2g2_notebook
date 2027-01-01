// Who may talk to this server. It has no sign-in and can run agents, so it follows the AgentApps framework's rules
// (agentapps_framework/backend_framework/ts/runtime/guard.ts, framework 0.8.0) instead of keeping its own:
//   - every request must name this computer (localhost or an IP address), or a name listed in AGENTAPP_ALLOWED_HOSTS,
//     so a website cannot point a name of its own at 127.0.0.1 and read notebooks (DNS rebinding);
//   - the API only takes requests from H2G2's own pages, so a website open in the browser, or a sandboxed `viz`
//     frame inside a chapter, cannot create notebooks or start agents.
// Notebook files stay loadable from a sandboxed `viz` frame (its scripts, styles and data), which the second rule
// would refuse; that is why it is applied to /api only.
import { hostAllowed, requestGuard } from '../../agentapps_framework/backend_framework/ts/runtime/guard.ts';

const allowedHosts = (env) => (env.AGENTAPP_ALLOWED_HOSTS ?? '').split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);

/**
 * Returns null when the request may go on, or { status, error } when it is refused.
 * The framework's guard is Express middleware; this gives it the two Express methods it uses on a plain http request.
 */
export function createGuard(env = process.env) {
  const allowed = allowedHosts(env);
  const apiGuard = requestGuard(env);
  return function guard(req, isApi) {
    if (!isApi) {
      return hostAllowed(req.headers.host, allowed) ? null
        : { status: 403, error: 'H2G2 does not answer to that name. Open it at http://localhost, or add the name to AGENTAPP_ALLOWED_HOSTS.' };
    }
    let refused = null;
    const request = { method: req.method, headers: req.headers, get: (name) => req.headers[name.toLowerCase()] };
    const response = { status: (status) => ({ json: (body) => { refused = { status, error: body.error }; } }) };
    apiGuard(request, response, () => {});
    return refused;
  };
}
