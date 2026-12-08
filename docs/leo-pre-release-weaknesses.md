# LEO — Pre-Release Weaknesses & Fixes Needed

Written right before release, grounded in what's actually in the codebase
and what's actually happened in production this session (real bugs hit,
real logs read) — not generic "AI product checklist" filler. Grouped by
how urgent each one is for a release going out *today*, not by category.

## Release-blocking or should happen within days

1. **No automated tests at all.** Every fix this session was verified by
   hand (`node --check`, `tsc`, a manual Railway probe, a real WhatsApp
   message). That's fine for one session with someone watching closely;
   it's not fine as the ongoing safety net once this is "released" and
   changes keep happening without this much hands-on verification every
   time.
2. **Scoring has no provider fallback at all.** `generateReply()` (normal
   chat) falls through Gemini → OpenRouter → a canned message. Essay
   scoring, speaking scoring, the APEUni flow, and "check my voice" only
   ever call Gemini — if Gemini has an outage, every scoring feature
   breaks with just an error message, while normal chat keeps working.
   Students will notice scoring is the thing that's actually down.
3. **The four TEMPORARY diagnostic `console.log` lines are still in
   production** (`[auth] Ignored DM...`, `[auth] Ignored group
   message...`, `[scoring] Denied...`, the broad `[dispatch]` one). The
   broad one logs the full text of every message, including essay
   content and APEUni links, to Railway's log stream — that's a real
   student-data-in-logs concern for an actual release, not just noise.
   These were marked temporary from the start; remove them now.
4. **No uptime/health alerting.** If the bridge crashes or WhatsApp
   disconnects, the only way anyone finds out right now is a student
   complaining or someone manually checking Railway. For something
   that's "released," that's backwards — you want to know before they
   do.
5. **Gemini rate-limit handling is still the soft, in-memory daily
   counter flagged in the earlier scale-planning doc** — no real
   per-minute throttling, no queued retry on a 429, just whatever the
   concurrency limiter added later smooths out. Worth confirming your
   actual Gemini tier's real rate limits before a release pushes real
   concurrent load at it.
6. **No idempotency on inbound messages.** If WhatsApp redelivers a
   message after a network hiccup (it does this), nothing stops the same
   essay or voice note from being scored twice — two scores, two
   Firestore docs, a confusing double reply.
7. **The APEUni scraper is one DOM change away from silently breaking.**
   `extractAnswerData`'s selectors (`tr[data-row-key=...]`, `span[type]`)
   are the most stable ones available, but if APEUni redesigns that
   page, this breaks with no alert — it'll just start erroring, and
   you'll find out from a student, not a monitor.
8. **No data-retention policy for student audio/essays sent through
   this.** `essaySubmissions`/`speakingSubmissions` grow unbounded, and
   there's no documented policy for how long student voice recordings
   and essays are kept or who can see them. Worth having an actual
   answer before this is a public-facing release, not just "we never
   deleted anything yet."

## Real gaps, not urgent today but should be on the list

9. **In-memory `pendingSpeaking`/`pendingTurns` state is lost on every
   bridge restart.** A student mid-flow ("score this read aloud" → about
   to send the voice note) gets silently dropped if the bridge restarts
   at that exact moment, with no notice that their pending task vanished.
10. **No per-student rate limiting.** One student spamming "check my
    voice" or APEUni links repeatedly can burn a disproportionate share
    of the shared Gemini budget — nothing currently stops that.
11. **`generateApeuniReview`/`assessVoiceRecording` return free text with
    no validation**, unlike the structured JSON-schema scoring calls
    (which get clamped to real ranges). Nothing catches a response that's
    the wrong language, way too short, or off-topic.
12. **No explicit English-output instruction on `assessVoiceRecording`.**
    The trainer persona enforces English in normal chat; this specific
    prompt doesn't say so explicitly, so a weird input could get a
    non-English reply.
13. **No hallucination guard on a garbled/quiet recording.** If Gemini
    genuinely can't make out what was said, nothing in the prompt tells
    it to say so rather than guess.
14. **Headless Chromium cold-starts on every single APEUni link.** No
    caching, no warm pool — each request pays the full headless-browser
    launch cost. Fine at low volume, a real latency/cost line item once
    usage grows.
15. **No caching on repeated APEUni link submissions** — the same link
    sent twice (a retry, a copy-paste accident) re-runs the whole
    scrape + Gemini scoring pipeline from scratch both times.
16. **WhatsApp ban risk has no monitoring.** Jitter was added between
    sends to reduce the chance of WhatsApp flagging the number, but
    there's no metric tracking actual send failures to tell you if it's
    happening anyway.
17. **One phone number, no backup channel.** If this WhatsApp number
    ever gets banned or needs re-linking, there's currently no fallback
    — the whole system is down until someone manually re-links it.
18. **Regex-based command parsing is inherently brittle.** A student
    phrasing a request slightly differently than any pattern expects
    just silently falls through to normal chat — no "did you mean to
    score something?" fallback, so a missed command looks like LEO just
    not noticing, with nothing in the logs flagging it as a possible
    miss.
19. **No opt-out from proactive check-ins.** The 2-day post-score
    check-in is a blanket policy with no per-student control — not a bug,
    but worth a real decision rather than a default before this goes
    out broadly.
20. **No escalation if a student goes quiet after a check-in.** If
    someone stops responding entirely, there's no signal to a human
    teacher that they might be struggling or have disengaged.
21. **Only English/Sinhala/Singlish are handled.** A student writing in
    Tamil or any other language gets no specific handling — not
    necessarily wrong behavior, but an unhandled case worth deciding on
    rather than discovering by accident.
22. **No file-size/duration guard on voice notes before sending to
    Gemini.** An unusually long or large recording could hit a provider
    limit with just a generic failure message, no specific "that
    recording's too long" feedback.
23. **No usage analytics per feature.** There's no way to tell from the
    dashboard how often essay scoring, speaking scoring, APEUni links, or
    "check my voice" actually get used — makes it hard to notice a
    feature silently breaking (usage quietly dropping to zero) versus
    just not being popular.
24. **`normalizeLkPhoneDigits` only handles Sri Lankan local-format
    numbers.** Correct for everyone seen in this system so far, but if
    SmartLabs ever has a non-Sri-Lankan student or admin, the same class
    of silent-mismatch bug could recur for a different country's local
    dialing format.
25. **No content-safety check on student-submitted images/audio** before
    they're sent to Gemini — low risk in this context, but nothing
    currently filters obviously inappropriate uploads before they reach
    a third-party API.

## Smaller, worth a look but genuinely low priority

26. **No visible retry-on-429 backoff anywhere** — a rate-limited call
    just falls through to the next provider/fallback rather than waiting
    and retrying once, which would recover more gracefully from a brief
    spike.
27. **`chatMemory`'s cold cache right after a restart** means the very
    first message after any restart has slightly weaker short-term
    context until `ensureHistoryLoaded()` repopulates it — self-healing,
    but a real (tiny) gap.
28. **No per-request timeout tuning documented for the APEUni route** —
    `maxDuration = 60` is a request to the platform, not a guarantee; worth
    confirming your actual Vercel plan actually grants that, not assuming
    it does.
29. **No admin-facing way to see *why* a student's message was ignored**
    beyond reading raw Railway logs (which is exactly what the temporary
    diagnostics were for) — once those are removed per #3, there should
    be a real, permanent, privacy-conscious way to answer "why didn't
    LEO respond to this person" without turning logs back on.
30. **No visual/brand identity for LEO himself yet** (covered in the
    profile doc) — not a bug, but worth having answered before a public
    release makes first impressions matter more than they did internally.

## Suggested order if you only fix a handful before today

Items 1-8 are the ones I'd actually call release-blocking or
near-blocking given this is going out today. Of those, #3 (remove the
diagnostic logging) and #2 (scoring has zero fallback) are the fastest
to fix and the highest-value — say the word and I can do both right now
before you ship.
