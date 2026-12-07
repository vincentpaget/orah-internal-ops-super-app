import { Connection } from 'jsforce'

/**
 * Server-to-server ("integration user") access to Salesforce.
 *
 * Uses the OAuth 2.0 Client Credentials flow against the org's My Domain. Salesforce stopped
 * accepting the old SOAP username/password/security-token login for this org in Dec 2026
 * ("SOAP Login requires the Use Any API Auth user permission"), so that path is gone.
 *
 * Setup (one-time, in Salesforce): on the Connected App, tick "Enable Client Credentials Flow"
 * and set its "Run As" user. The app runs every integration query as that user.
 *
 * Env vars:
 *   SF_MY_DOMAIN                       e.g. orah.my.salesforce.com (required for this flow)
 *   SF_INTEGRATION_CLIENT_ID/SECRET    optional; default to SF_OAUTH_CLIENT_ID/SECRET
 *   SF_ACCESS_TOKEN + SF_INSTANCE_URL  optional static token override (local debugging)
 */

interface TokenInfo {
  accessToken: string
  instanceUrl: string
  fetchedAt: number
}

// Salesforce does not return expires_in for this flow; the token lives as long as the org's
// session timeout (2h minimum). Refresh well before that; jsforce also refreshes on a 401.
const TOKEN_TTL_MS = 60 * 60 * 1000

let _token: TokenInfo | null = null
let _pending: Promise<TokenInfo> | null = null
let _conn: Connection | null = null

function clientCreds() {
  return {
    clientId: process.env.SF_INTEGRATION_CLIENT_ID || process.env.SF_OAUTH_CLIENT_ID || '',
    clientSecret: process.env.SF_INTEGRATION_CLIENT_SECRET || process.env.SF_OAUTH_CLIENT_SECRET || '',
  }
}

/** True when the app has what it needs to reach Salesforce as the integration user. */
export function isSalesforceConfigured(): boolean {
  if (process.env.SF_ACCESS_TOKEN && process.env.SF_INSTANCE_URL) return true
  const { clientId, clientSecret } = clientCreds()
  return Boolean(process.env.SF_MY_DOMAIN && clientId && clientSecret)
}

async function requestToken(): Promise<TokenInfo> {
  const domain = process.env.SF_MY_DOMAIN
  const { clientId, clientSecret } = clientCreds()
  if (!domain || !clientId || !clientSecret) {
    throw new Error('Salesforce integration login is not configured (SF_MY_DOMAIN / client ID / client secret missing)')
  }
  const res = await fetch(`https://${domain}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
    cache: 'no-store',
  })
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string
    instance_url?: string
    error?: string
    error_description?: string
  }
  if (!res.ok || !body.access_token || !body.instance_url) {
    const detail = body.error_description || body.error || `HTTP ${res.status}`
    throw new Error(`Salesforce client-credentials login failed: ${detail}`)
  }
  return { accessToken: body.access_token, instanceUrl: body.instance_url, fetchedAt: Date.now() }
}

/** Returns a cached integration-user access token, fetching a new one when stale or forced. */
export async function getIntegrationToken(force = false): Promise<{ accessToken: string; instanceUrl: string }> {
  if (process.env.SF_ACCESS_TOKEN && process.env.SF_INSTANCE_URL) {
    return { accessToken: process.env.SF_ACCESS_TOKEN, instanceUrl: process.env.SF_INSTANCE_URL }
  }
  if (!force && _token && Date.now() - _token.fetchedAt < TOKEN_TTL_MS) return _token
  if (!_pending) {
    _pending = requestToken().finally(() => { _pending = null })
  }
  _token = await _pending
  return _token
}

/** A jsforce Connection authenticated as the integration user; re-authenticates on expiry. */
export async function getIntegrationConn(): Promise<Connection> {
  const token = await getIntegrationToken()
  if (_conn && _conn.accessToken === token.accessToken) return _conn

  const isStatic = Boolean(process.env.SF_ACCESS_TOKEN && process.env.SF_INSTANCE_URL)
  _conn = new Connection({
    accessToken: token.accessToken,
    instanceUrl: token.instanceUrl,
    ...(isStatic
      ? {}
      : {
          refreshFn: (_c, callback) => {
            getIntegrationToken(true)
              .then(t => callback(null, t.accessToken))
              .catch(err => callback(err as Error))
          },
        }),
  })
  return _conn
}
