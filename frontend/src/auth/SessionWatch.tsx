import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';

// Keeps the dashboard in step with the server's session limits:
// - Real input (mouse, keyboard, touch) is reported to /auth/activity, at most
//   about once a minute. Background refreshes don't count, so a screen left
//   unattended is signed out after 30 minutes.
// - Shows a warning shortly before either limit is reached.
// - When the server has ended the session, reloads to the sign-in screen with
//   the reason, which also clears any camera feeds or photos still on screen.

export interface SessionTimes {
    idleRemainingMs: number;
    sessionRemainingMs: number;
}

const ACTIVITY_PING_MS = 60_000;     // report input at most this often...
const IDLE_WARNING_MS = 2 * 60_000;  // ...unless the idle warning is showing
const LIMIT_WARNING_MS = 5 * 60_000; // warn this long before the 8-hour limit
const CHECK_MS = 30_000;             // ask the server whether the session is still live

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

export type EndReason = 'idle' | 'max-age';

function formatRemaining(ms: number) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function SessionWatch({ initial, onEnded }: { initial: SessionTimes; onEnded: (reason: EndReason) => void }) {
    const [deadlines, setDeadlines] = useState(() => ({
        idle: Date.now() + initial.idleRemainingMs,
        session: Date.now() + initial.sessionRemainingMs,
    }));
    const [now, setNow] = useState(() => Date.now());
    const lastPing = useRef(0); // first input after load is reported right away
    const pinging = useRef(false);
    const ended = useRef(false);

    const apply = useCallback((t: SessionTimes) => {
        setDeadlines({ idle: Date.now() + t.idleRemainingMs, session: Date.now() + t.sessionRemainingMs });
    }, []);

    const end = useCallback((reason: EndReason) => {
        if (ended.current) return;
        ended.current = true;
        onEnded(reason);
    }, [onEnded]);

    // Read the server's answer. 401 means the session has ended.
    const handle = useCallback(async (res: Response) => {
        if (res.status === 401) {
            const body = await res.json().catch(() => ({}));
            end(body.ended === 'max-age' ? 'max-age' : 'idle');
            return;
        }
        if (res.ok) apply(await res.json());
    }, [apply, end]);

    const check = useCallback(() => {
        fetch('/auth/me').then(handle).catch(() => undefined); // network blips: try again next time
    }, [handle]);

    const warningShown = deadlines.idle - now <= IDLE_WARNING_MS;
    const warningRef = useRef(warningShown);
    useEffect(() => { warningRef.current = warningShown; }, [warningShown]);

    // Report real input.
    useEffect(() => {
        const onInput = () => {
            const t = Date.now();
            if (pinging.current || ended.current) return;
            if (!warningRef.current && t - lastPing.current < ACTIVITY_PING_MS) return;
            pinging.current = true;
            lastPing.current = t;
            fetch('/auth/activity', { method: 'POST' })
                .then(handle)
                .catch(() => undefined)
                .finally(() => { pinging.current = false; });
        };
        for (const e of INPUT_EVENTS) window.addEventListener(e, onInput, { passive: true });
        return () => { for (const e of INPUT_EVENTS) window.removeEventListener(e, onInput); };
    }, [handle]);

    // Check with the server regularly (picks up activity in other tabs, and
    // sign-outs) and immediately when the tab becomes visible again.
    useEffect(() => {
        const t = setInterval(check, CHECK_MS);
        const onVisible = () => { if (document.visibilityState === 'visible') check(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
    }, [check]);

    // Clock for the countdown; once a deadline passes, confirm with the server.
    useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, []);
    const pastDeadline = now >= deadlines.idle || now >= deadlines.session;
    useEffect(() => { if (pastDeadline) check(); }, [pastDeadline, check]);

    const limitLeft = deadlines.session - now;
    const idleLeft = deadlines.idle - now;

    if (limitLeft <= LIMIT_WARNING_MS) {
        return (
            <div className="session-warning" role="alert">
                <Clock size={16} />
                <span>
                    Your session ends in <strong>{formatRemaining(limitLeft)}</strong> (8-hour limit).
                    Finish what you're doing; you'll need to sign in again.
                </span>
            </div>
        );
    }
    if (warningShown) {
        return (
            <div className="session-warning" role="alert">
                <Clock size={16} />
                <span>
                    Still there? You'll be signed out in <strong>{formatRemaining(idleLeft)}</strong> for inactivity.
                    Move the mouse or press a key to stay signed in.
                </span>
            </div>
        );
    }
    return null;
}
