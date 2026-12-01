/**
 * The AI character's state: idle, listening, thinking or speaking.
 *
 * The page already marks what the AI is doing with classes (the narrator and the
 * reply voice get `is-speaking`/`is-voicing`, a mic gets `is-listening`); this
 * module watches those, adds what the chat reports through aiState.set(), and
 * publishes the strongest one as `data-ai-state` on the stage:
 * listening > speaking > thinking > idle.
 *
 * It then moves the whole character picture to match: a slow breath while idle,
 * a small lean towards the guest while listening, a slight tilt while thinking
 * and a livelier rhythm while speaking. Only `scale` and `rotate` are animated,
 * so the page's own `translate` (parallax) and `transform` (arrive/leave)
 * animations keep working. This is body motion, not lip-sync.
 *
 * Safety: every source expires (a stuck class or a lost request cannot freeze the
 * character), animations pause while the tab is hidden, and nothing moves for
 * guests who prefer reduced motion. Same file in every project; a project that
 * names things differently sets data attributes on the stage element:
 *   data-ai-character="<selector>"         what to move (default .stage-character)
 *   data-ai-motion="avatar"                small avatars (scale only, no lean)
 *   data-ai-watch-speaking="<selector>"    extra/other speaking markers
 *   data-ai-watch-listening="<selector>"   extra/other listening markers
 * aiState.track('thinking') starts one activity and returns its end function;
 * overlapping activities each count, so the state ends only when the last does.
 * A voice that is still talking (speechSynthesis, or audio still playing) never expires.
 */
const PRIORITY = ['listening', 'speaking', 'thinking'];
const MAX_MS = { listening: 30000, thinking: 120000, speaking: 300000 };
const IDLE_GRACE_MS = 350;

const WATCH = {
    speaking: '[data-narrator].is-speaking, .is-voicing, [data-chat-voice].is-speaking',
    listening: '[data-chat-mic].is-listening, [data-nav-mic].is-listening, [data-showcase-mic].is-listening',
};

/** Pose (held) and rhythm (looped) per state. Scale values are tiny on purpose. */
const MOTION = {
    idle: { lean: 0, rhythm: [[1, 1.006, 1], 5600, 'ease-in-out'] },
    listening: { lean: 0.55, rhythm: [[1, 1.004, 1], 3200, 'ease-in-out'] },
    thinking: { lean: -0.35, rhythm: [[1, 1.005, 1], 3800, 'ease-in-out'] },
    speaking: { lean: 0.2, rhythm: [[1, 1.008, 1.003, 1.01, 1.002, 1], 1700, 'ease-in-out'] },
};

function createAiState() {
    const reported = new Map();
    const seenSince = new Map();
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let current = null;
    let stage = null;
    let character = [];
    let pose = null;
    let rhythm = null;
    let settle = null;
    let scheduled = false;
    let idleTimer = null;

    const now = () => Date.now();

    // Server voices play through `new Audio()`, which is not in the DOM and whose events do not
    // bubble to the document; note every element that starts playing so a long answer is never
    // mistaken for a stuck state. The device voice can be asked directly.
    const playing = new Set();
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function play(...args) {
        playing.add(new WeakRef(this));
        return nativePlay.apply(this, args);
    };
    const audible = () => [...playing].some((ref) => {
        const media = ref.deref();
        if (!media || media.paused || media.ended) {
            playing.delete(ref);
            return false;
        }
        return true;
    });
    const stillTalking = () => !!window.speechSynthesis?.speaking || audible();

    /** States the DOM shows right now, each dropped once it has lasted longer than it ever should. */
    function watchedStates() {
        const states = new Set();
        for (const [state, selector] of Object.entries(WATCH)) {
            const extra = stage?.dataset[`aiWatch${state[0].toUpperCase()}${state.slice(1)}`];
            const on = !!document.querySelector(extra ? `${selector}, ${extra}` : selector);
            if (!on) {
                seenSince.delete(state);
                continue;
            }

            // A voice that is really still talking keeps the state alive however long it lasts.
            if (!seenSince.has(state) || (state === 'speaking' && stillTalking())) seenSince.set(state, now());
            if (now() - seenSince.get(state) <= MAX_MS[state]) states.add(state);
        }

        return states;
    }

    function resolve() {
        for (const [name, entry] of reported) {
            if (now() - entry.since > MAX_MS[entry.state]) reported.delete(name);
        }

        const active = watchedStates();
        reported.forEach((entry) => active.add(entry.state));

        return PRIORITY.find((state) => active.has(state)) ?? 'idle';
    }

    function publish() {
        scheduled = false;
        stage ??= document.querySelector('[data-ai-stage]') ?? document.querySelector('.stage');
        if (!stage) return;

        const next = resolve();
        window.clearTimeout(idleTimer);
        if (next === current) {
            if (current && !reducedMotion.matches && targetsChanged()) move(current);
            return;
        }

        // Hand-overs (reply received → voice starts, voice ends → mic reopens) leave a gap of a few
        // milliseconds with nothing active; wait a moment before falling back to idle so the
        // character does not twitch between two states.
        if (next === 'idle' && current !== null) {
            idleTimer = window.setTimeout(() => {
                if (resolve() === 'idle') apply('idle');
            }, IDLE_GRACE_MS);
            return;
        }

        apply(next);
    }

    function apply(next) {
        if (next === current) return;

        current = next;
        stage.dataset.aiState = next;
        move(next);
        window.dispatchEvent(new CustomEvent('ai-state:change', { detail: { state: next } }));
    }

    function schedule() {
        if (scheduled) return;
        scheduled = true;
        window.requestAnimationFrame(publish);
    }

    // --- motion -------------------------------------------------------------

    /** Laid out and actually seen: a closed panel (hidden, or faded to 0) does not count. */
    const shown = (element) => element.getClientRects().length > 0
        && (typeof element.checkVisibility !== 'function'
            || element.checkVisibility({ visibilityProperty: true, opacityProperty: true }));

    /** What moves: the visible character picture, or every matching avatar that is seen. */
    function targets() {
        const selector = stage?.dataset.aiCharacter || '.stage-character';
        return [...document.querySelectorAll(selector)].filter((element) => typeof element.animate === 'function' && shown(element));
    }

    /** A panel opened or closed: what is seen is no longer what moves. */
    function targetsChanged() {
        const next = targets();
        return next.length !== character.length || next.some((element, index) => element !== character[index]);
    }

    const avatarMode = () => stage?.dataset.aiMotion === 'avatar';

    /** Lean towards the middle of the screen, where the guest and the chat are. */
    function leanSign(element) {
        const box = element.getBoundingClientRect();
        return box.left + box.width / 2 < window.innerWidth / 2 ? 1 : -1;
    }

    let animations = [];

    function stopMotion() {
        animations.forEach((animation) => animation.cancel());
        animations = [];
    }

    function move(state) {
        if (reducedMotion.matches) {
            stopMotion();
            return;
        }

        const elements = targets();
        character = elements;
        const { lean, rhythm: [values, duration, easing] } = MOTION[state];
        const avatar = avatarMode();
        const next = [];

        elements.forEach((element) => {
            element.style.transformOrigin = avatar ? '50% 50%' : '50% 100%';
            const style = getComputedStyle(element);
            const fromRotate = style.rotate === 'none' ? '0deg' : style.rotate;
            const fromScale = style.scale === 'none' ? '1' : style.scale;

            // The pose eases from wherever the character is now, so a change mid-way never jumps.
            // Small avatars do not lean: on 30-60 px a tilt reads as a glitch, not a gesture.
            next.push(element.animate(
                [{ rotate: fromRotate }, { rotate: avatar ? '0deg' : `${(lean * leanSign(element)).toFixed(3)}deg` }],
                { duration: 650, easing: 'cubic-bezier(.22, .8, .24, 1)', fill: 'forwards' },
            ));

            // The rhythm first settles back to 1 from its current value, then loops the new one.
            // Avatars use a slightly larger beat so it is visible at their size.
            const beat = avatar ? values.map((value) => 1 + (value - 1) * 3) : values;
            const settle = element.animate([{ scale: fromScale }, { scale: '1' }], { duration: 260, easing: 'ease-out', fill: 'forwards' });
            next.push(settle);
            settle.finished.then(() => {
                if (!animations.includes(settle)) return;
                const rhythm = element.animate(beat.map((value) => ({ scale: String(value) })), { duration, easing, iterations: Infinity });
                animations.push(rhythm);
                if (document.hidden) rhythm.pause();
            }).catch(() => {});
        });

        stopMotion();
        animations = next;
        if (document.hidden) animations.forEach((animation) => animation.pause());
    }

    function syncVisibility() {
        stage?.toggleAttribute('data-ai-paused', document.hidden);
        animations.forEach((animation) => {
            if (document.hidden) animation.pause();
            else animation.play();
        });
    }

    reducedMotion.addEventListener?.('change', () => {
        stopMotion();
        if (current) move(current);
    });

    // --- wiring -------------------------------------------------------------

    /**
     * @param {string} source who reports it, e.g. 'chat'
     * @param {'listening'|'thinking'|'speaking'} state
     * @param {boolean} on
     */
    function set(source, state, on) {
        if (on) reported.set(source, { state, since: now() });
        else if (reported.get(source)?.state === state) reported.delete(source);
        schedule();
    }

    /** Ends everything one source reported. */
    function clear(source) {
        reported.delete(source);
        schedule();
    }

    let sequence = 0;

    /**
     * Starts one activity and returns the function that ends it. Each call is its own source,
     * so overlapping requests keep the state until the last of them ends.
     *
     * @param {'listening'|'thinking'|'speaking'} state
     */
    function track(state) {
        const source = `#${(sequence += 1)}`;
        set(source, state, true);
        return () => set(source, state, false);
    }

    function start() {
        new MutationObserver(schedule).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
        // Panels fade in and out; look again once they have finished.
        ['transitionend', 'animationend'].forEach((type) => document.addEventListener(type, schedule, true));
        document.addEventListener('visibilitychange', syncVisibility);
        window.addEventListener('pageshow', (event) => {
            if (!event.persisted) return;
            reported.clear();
            current = null;
            schedule();
        });
        let resizeTimer = null;
        window.addEventListener('resize', () => {
            window.clearTimeout(resizeTimer);
            resizeTimer = window.setTimeout(() => current && move(current), 250);
        });
        // Expiry has to happen even when nothing on the page changes.
        window.setInterval(() => (reported.size || seenSince.size) && schedule(), 4000);
        syncVisibility();
        publish();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();

    return { set, clear, track, get state() { return current ?? 'idle'; } };
}

export const aiState = window.aiState ?? createAiState();
window.aiState = aiState;
