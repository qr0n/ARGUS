// Small in-memory, fixed-window rate limiter keyed by client address.
//
// The socket address is used, and X-Forwarded-For is ignored: it can be forged.
// The one exception: a request from this machine's loopback address comes
// through the local nginx (scripts/init-ec2.sh), which sets X-Real-IP to the
// real client address and overwrites anything the client sent. Clients on the
// network connect from non-loopback addresses, so they can't use the header.

const isLoopback = addr => addr === '::1' || /^(::ffff:)?127\./.test(addr || '');

export function clientAddress(req) {
    const addr = req.socket?.remoteAddress;
    const realIp = req.headers['x-real-ip'];
    if (isLoopback(addr) && typeof realIp === 'string' && realIp) return realIp;
    return addr || 'unknown';
}

export function createRateLimiter({ windowMs, max, name }) {
    const hits = new Map(); // key -> { count, resetAt }

    // Drop expired entries now and then so the map cannot grow without bound.
    const sweep = setInterval(() => {
        const now = Date.now();
        for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }, Math.max(windowMs, 60_000));
    sweep.unref();

    /** Returns true if this key may proceed, false if it is over the limit. */
    function allow(key) {
        const now = Date.now();
        const h = hits.get(key);
        if (!h || h.resetAt <= now) {
            hits.set(key, { count: 1, resetAt: now + windowMs });
            return true;
        }
        h.count += 1;
        return h.count <= max;
    }

    function retryAfterSeconds(key) {
        const h = hits.get(key);
        return h ? Math.max(1, Math.ceil((h.resetAt - Date.now()) / 1000)) : 1;
    }

    function middleware(req, res, next) {
        const key = clientAddress(req);
        if (allow(key)) return next();
        console.warn(`🚦 Rate limit "${name}" hit by ${key}`);
        res.set('Retry-After', String(retryAfterSeconds(key)));
        res.status(429).json({ success: false, error: 'Too many attempts. Wait a few minutes and try again.' });
    }

    return { allow, middleware };
}
