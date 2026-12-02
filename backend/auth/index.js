// Authentication and authorization for the ARGUS backend.
//
// - The server runs the OIDC login itself; the browser only ever holds an
//   httpOnly session cookie, never an access or ID token.
// - Roles are resolved from ARGUS's own roles file on every request.
// - State-changing requests and WebSocket upgrades must come from an allowed
//   Origin (protects cookie-based auth against cross-site requests).

import path from 'path';
import session from 'express-session';
import { RedisStore } from 'connect-redis';
import { createClient } from 'redis';
import * as client from 'openid-client';
import { loadProviders, isLoopbackHost } from './providers.js';
import { createRoleStore, roleAtLeast } from './roles.js';
import { createRateLimiter } from '../security/rateLimit.js';

const SESSION_COOKIE = 'argus.sid';
const SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000; // absolute lifetime: one working shift
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;        // signed out after 30 minutes without mouse, keyboard or touch input
const LOGIN_PENDING_MAX_AGE_MS = 10 * 60 * 1000;

// Local testing only: shorten a session limit (in minutes) to try the sign-out
// warnings without waiting. Refused in production, where the limits are fixed.
function devLimitMs(name, defaultMs) {
    const value = process.env[name];
    if (!value) return defaultMs;
    if (process.env.NODE_ENV === 'production') {
        throw new Error(`${name} is for local testing only and must not be set in production.`);
    }
    const minutes = Number(value);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`${name} must be a positive number of minutes.`);
    console.warn(`⚠️  ${name}=${minutes}: session limit shortened for local testing.`);
    return minutes * 60 * 1000;
}

function normalizeOrigin(value) {
    try {
        const u = new URL(value);
        return `${u.protocol}//${u.host}`;
    } catch {
        return null;
    }
}

// Only allow same-site relative paths as post-login destinations (no open redirect).
function safeReturnTo(value) {
    if (typeof value !== 'string') return '/';
    if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
    if (/[\r\n]/.test(value)) return '/';
    return value;
}

// Sessions live in Redis when ARGUS_REDIS_URL is set, so they survive restarts
// and deploys. Production requires it. Local development falls back to memory
// (everyone is signed out when the server restarts).
async function createSessionStore(sessionMaxAgeMs) {
    const url = process.env.ARGUS_REDIS_URL;
    if (!url) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('ARGUS_REDIS_URL must be set in production (sessions must survive restarts). See backend/.env.example.');
        }
        console.warn('⚠️  ARGUS_REDIS_URL not set: sessions are kept in memory and end when the server restarts.');
        return new session.MemoryStore();
    }
    // At startup, give up after a few tries so a wrong URL fails fast with a
    // clear message. Once connected, keep reconnecting (up to every 5 s);
    // requests that need a session fail with 500 until it is back.
    let connectedOnce = false;
    const redis = createClient({
        url,
        socket: {
            reconnectStrategy: (retries, cause) =>
                !connectedOnce && retries >= 3 ? cause : Math.min(250 * 2 ** retries, 5000),
        },
    });
    redis.on('ready', () => { connectedOnce = true; });
    // Without a listener, a connection error would crash the server.
    redis.on('error', e => console.error(`Session store (Redis) error: ${e.message}`));
    try {
        await redis.connect();
    } catch (e) {
        throw new Error(`Could not connect to the session store at ARGUS_REDIS_URL: ${e.message}`);
    }
    return new RedisStore({
        client: redis,
        prefix: 'argus:sess:',
        // Expire the key when the session's 8-hour limit is reached (not 8 hours
        // after the latest request). Sessions still signing in get 10 minutes.
        ttl: sess => Math.ceil((sess.signedInAt
            ? sess.signedInAt + sessionMaxAgeMs - Date.now()
            : LOGIN_PENDING_MAX_AGE_MS) / 1000),
    });
}

/**
 * @param onSecurityEvent  called with { type, identity?, role?, sessionId?, detail? } for
 *                         sign-in, sign-in failure, sign-out and idle expiry (for the audit
 *                         log and to drop live connections).
 */
export async function createAuth({ port, extraOrigins = [], onSecurityEvent = () => {} }) {
    const emit = event => {
        try { onSecurityEvent(event); } catch (e) { console.error('Security event handler failed:', e.message); }
    };
    const sessionSecret = process.env.SESSION_SECRET || '';
    if (sessionSecret.length < 32) {
        throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters (see backend/.env.example).');
    }

    const publicUrl = process.env.ARGUS_PUBLIC_URL;
    if (!publicUrl || !normalizeOrigin(publicUrl)) {
        throw new Error('ARGUS_PUBLIC_URL must be set to the URL users open the dashboard at, e.g. http://localhost:5173');
    }
    const redirectUri = new URL('/auth/callback', publicUrl).toString();
    const sessionMaxAgeMs = devLimitMs('ARGUS_DEV_SESSION_MAX_AGE_MINUTES', SESSION_MAX_AGE_MS);
    const idleTimeoutMs = devLimitMs('ARGUS_DEV_IDLE_TIMEOUT_MINUTES', IDLE_TIMEOUT_MS);

    const allowedOrigins = new Set(
        [publicUrl, `https://localhost:${port}`, ...extraOrigins, ...(process.env.ARGUS_ALLOWED_ORIGINS || '').split(',')]
            .map(s => s && normalizeOrigin(s.trim()))
            .filter(Boolean)
    );

    const providers = await loadProviders();
    if (providers.has('dev') && !isLoopbackHost(new URL(publicUrl).hostname)) {
        console.warn(`⚠️  ARGUS_PUBLIC_URL is ${publicUrl}, but the "dev" sign-in only works in a browser on this machine ` +
            '(its login server listens on localhost only, by design). Use google or entra for sign-in from other machines.');
    }
    const roles = createRoleStore(
        path.resolve(process.env.ARGUS_ROLES_FILE || path.join(process.cwd(), 'config', 'roles.json'))
    );

    const store = await createSessionStore(sessionMaxAgeMs);
    const sessionMiddleware = session({
        name: SESSION_COOKIE,
        secret: sessionSecret,
        store,
        resave: false,
        saveUninitialized: false,
        rolling: false,
        cookie: {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            maxAge: sessionMaxAgeMs,
            path: '/',
        },
    });

    function currentIdentity(req) {
        const user = req.session?.user;
        if (!user) return null;
        if (!providers.has(user.provider)) return null; // provider since disabled
        return user;
    }

    function isAllowedOrigin(origin) {
        const o = origin && normalizeOrigin(origin);
        return !!o && allowedOrigins.has(o);
    }

    // Reject state-changing requests that don't come from an allowed origin.
    function originCheck(req, res, next) {
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
        if (!isAllowedOrigin(req.headers.origin)) {
            return res.status(403).json({ success: false, error: 'Request origin not allowed' });
        }
        next();
    }

    function requireRole(minRole) {
        return (req, res, next) => {
            const identity = currentIdentity(req);
            if (!identity) {
                return res.status(401).json({ success: false, error: 'Sign-in required' });
            }
            const role = roles.roleFor(identity);
            if (!roleAtLeast(role, minRole)) {
                return res.status(403).json({ success: false, error: 'Insufficient permissions' });
            }
            req.user = { ...identity, role };
            next();
        };
    }

    // Why a signed-in session must end now ('max-age' or 'idle'), or null.
    // Both limits are measured from times stored in the session, not from the
    // cookie: express-session pushes the cookie's expiry forward on every request.
    function endReason(sess) {
        if (!sess?.user) return null;
        const now = Date.now();
        if (!sess.signedInAt || now - sess.signedInAt > sessionMaxAgeMs) return 'max-age';
        if (!sess.lastSeenAt || now - sess.lastSeenAt > idleTimeoutMs) return 'idle';
        return null;
    }

    function remainingTimes(sess) {
        const now = Date.now();
        return {
            idleRemainingMs: Math.max(0, sess.lastSeenAt + idleTimeoutMs - now),
            sessionRemainingMs: Math.max(0, sess.signedInAt + sessionMaxAgeMs - now),
        };
    }

    // End sessions that reached either limit. regenerate() deletes the old
    // session and leaves an empty one in its place, so later handlers (such as
    // starting a new sign-in) still have a session to write to.
    function enforceSessionLimits(req, res, next) {
        const reason = endReason(req.session);
        if (!reason) return next();
        const identity = req.session.user, sessionId = req.sessionID;
        req.session.regenerate(err => {
            emit({ type: 'session-expired', reason, identity, sessionId });
            req.sessionEndReason = reason;
            next(err);
        });
    }

    const loginLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20, name: 'sign-in' });

    function install(app) {
        app.use(sessionMiddleware);
        app.use(enforceSessionLimits);
        app.use(originCheck);

        app.get('/auth/providers', (req, res) => {
            res.json([...providers.values()].map(p => ({ id: p.id, label: p.label })));
        });

        app.use(['/auth/login', '/auth/callback'], loginLimiter.middleware);

        app.get('/auth/login', async (req, res, next) => {
            try {
                const providerId = String(req.query.provider || (providers.size === 1 ? [...providers.keys()][0] : ''));
                const provider = providers.get(providerId);
                if (!provider) return res.status(400).send('Unknown sign-in provider');

                const codeVerifier = client.randomPKCECodeVerifier();
                const state = client.randomState();
                const nonce = client.randomNonce();
                req.session.loginPending = {
                    provider: provider.id,
                    codeVerifier,
                    state,
                    nonce,
                    returnTo: safeReturnTo(req.query.returnTo),
                    createdAt: Date.now(),
                };

                const params = {
                    redirect_uri: redirectUri,
                    scope: 'openid email profile',
                    code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
                    code_challenge_method: 'S256',
                    state,
                    nonce,
                };
                if (provider.id === 'google') params.prompt = 'select_account';
                if (provider.allowedHostedDomain) params.hd = provider.allowedHostedDomain;

                const url = client.buildAuthorizationUrl(provider.config, params);
                req.session.save(err => (err ? next(err) : res.redirect(url.href)));
            } catch (e) {
                next(e);
            }
        });

        app.get('/auth/callback', async (req, res) => {
            const pending = req.session?.loginPending;
            if (req.session) delete req.session.loginPending;

            if (!pending || Date.now() - pending.createdAt > LOGIN_PENDING_MAX_AGE_MS) {
                return res.redirect('/?signin=expired');
            }
            const provider = providers.get(pending.provider);
            if (!provider) return res.redirect('/?signin=failed');

            let claims;
            try {
                // Rebuild the URL the provider redirected to, on our configured public origin.
                const currentUrl = new URL(req.originalUrl, publicUrl);
                const tokens = await client.authorizationCodeGrant(provider.config, currentUrl, {
                    pkceCodeVerifier: pending.codeVerifier,
                    expectedState: pending.state,
                    expectedNonce: pending.nonce,
                    idTokenExpected: true,
                });
                claims = tokens.claims();
            } catch (e) {
                console.warn(`🔐 Sign-in failed (${pending.provider}): ${e.message}`);
                emit({ type: 'login-failed', detail: `${pending.provider}: token validation failed` });
                return res.redirect('/?signin=failed');
            }

            if (!claims?.sub) return res.redirect('/?signin=failed');
            if (provider.allowedHostedDomain && claims.hd !== provider.allowedHostedDomain) {
                emit({ type: 'login-failed', detail: `${provider.id}: account outside allowed domain` });
                return res.redirect('/?signin=domain');
            }

            const identity = {
                provider: provider.id,
                sub: String(claims.sub),
                email: typeof claims.email === 'string' ? claims.email : null,
                emailVerified: claims.email_verified === true,
                name: typeof claims.name === 'string' ? claims.name : null,
            };

            // New session ID on login prevents session fixation.
            req.session.regenerate(err => {
                if (err) return res.status(500).send('Could not start session');
                req.session.user = identity;
                req.session.signedInAt = req.session.lastSeenAt = Date.now();
                req.session.save(err2 => {
                    if (err2) return res.status(500).send('Could not start session');
                    const role = roles.roleFor(identity);
                    console.log(`🔐 Signed in: ${identity.provider} sub=${identity.sub} email=${identity.email || '-'} role=${role || 'NONE'}`);
                    emit({ type: role ? 'login' : 'login-no-access', identity, role, sessionId: req.sessionID });
                    res.redirect(pending.returnTo);
                });
            });
        });

        app.post('/auth/logout', (req, res) => {
            const identity = currentIdentity(req), sessionId = req.sessionID;
            const done = () => {
                if (identity) emit({ type: 'logout', identity, sessionId });
                res.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, secure: true, sameSite: 'lax' });
                res.json({ success: true });
            };
            if (!req.session) return done();
            req.session.destroy(() => done());
        });

        // Who am I? 401 = not signed in. role: null = signed in but not granted access.
        // On a 401, `ended` says why a session just ended ('idle' or 'max-age').
        // Calling this does not count as activity (the dashboard checks it in the background).
        app.get('/auth/me', (req, res) => {
            res.set('Cache-Control', 'no-store');
            const identity = currentIdentity(req);
            if (!identity) {
                return res.status(401).json({ success: false, error: 'Sign-in required', ended: req.sessionEndReason });
            }
            res.json({
                provider: identity.provider,
                sub: identity.sub,
                email: identity.email,
                name: identity.name,
                role: roles.roleFor(identity),
                ...remainingTimes(req.session),
            });
        });

        // The dashboard calls this when the person actually uses it (mouse,
        // keyboard, touch), at most about once a minute. Only this resets the idle
        // timer: background refreshes don't, so an unattended screen signs out.
        app.post('/auth/activity', (req, res) => {
            res.set('Cache-Control', 'no-store');
            if (!currentIdentity(req)) {
                return res.status(401).json({ success: false, error: 'Sign-in required', ended: req.sessionEndReason });
            }
            req.session.lastSeenAt = Date.now();
            res.json(remainingTimes(req.session));
        });
    }

    /**
     * Authenticate a WebSocket upgrade request before the handshake completes.
     * Resolves to { identity, role, sessionId } or null.
     */
    function authenticateUpgrade(req) {
        return new Promise(resolve => {
            if (!isAllowedOrigin(req.headers.origin)) return resolve(null);
            // express-session only needs the request (cookies) here; the stub
            // response object is never written to.
            sessionMiddleware(req, {}, () => {
                const identity = currentIdentity(req);
                if (!identity || endReason(req.session)) return resolve(null);
                resolve({ identity, role: roles.roleFor(identity), sessionId: req.sessionID });
            });
        });
    }

    /**
     * Re-check an open connection: is its session still live (not signed out,
     * not expired, not idle) and does the person still hold at least `minRole`?
     */
    function stillAuthorized(sessionId, identity, minRole) {
        return new Promise(resolve => {
            store.get(sessionId, (err, sess) => {
                if (err || !sess?.user || endReason(sess)) return resolve(false);
                resolve(roleAtLeast(roles.roleFor(identity), minRole));
            });
        });
    }

    return { install, requireRole, authenticateUpgrade, stillAuthorized, isAllowedOrigin, roleAtLeast, providers };
}
