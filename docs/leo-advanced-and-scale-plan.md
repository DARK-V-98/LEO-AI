# Making LEO More Advanced + Ready for 50+ Concurrent Students

**Status: planning only — nothing in this doc is built yet.** Two
separate goals bundled into one request: (1) make LEO feel more like a
real, capable human trainer, and (2) confirm/harden the system so at
least 50 students messaging at once doesn't cause problems. Written
after actually reading the current code (not guessing) — see §1 and §3
for what's really there today.

## 1. What's already real (don't re-build this)

- **Access control**: students/admins/class-groups allowlist, silent
  rejection of anyone else, per-student expiry with a one-time notice.
- **Persona**: a from-scratch trainer system prompt (Pearson-trained
  backstory, English-only replies, no "as an AI" phrasing, multi-line
  formatting for lists/feedback).
- **Knowledge**: 101 hand-written `pteKnowledge` entries, tag-retrieved
  per message (not full-dump), plus a verbatim-delivery path for things
  like the predictions list that must never be paraphrased.
- **Reliability**: reminders survive a restart, retry/failure tracking,
  restart-always policy, 30-day chat retention, "sleep when idle"
  correctly disabled (a real bug this session fixed — see git log).
- **Scoring**: real rubric-based LLM scoring via `/api/essay-score` and
  `/api/score-speaking`, works from both class groups and student DMs.

## 2. Making LEO feel more human/advanced

Concrete, buildable ideas, roughly in order of impact for effort spent:

### 2.1 Memory that actually gets used, not just stored
`chatMemory`/`ensureHistoryLoaded()` already keep the last 20 messages
per chat and survive a restart. The persona prompt *says* "refer back
to things this student told you earlier" but nothing enforces it. Two
cheap upgrades:
- **A standing student profile**, not just raw message history: name,
  which PTE tasks they've asked about before, weak areas noticed across
  sessions (e.g. "keeps forgetting articles in Fill in the Blanks").
  One Firestore doc per student (`studentProfiles/{phone}`), updated
  opportunistically after a scoring call or a few turns of chat — this
  is what lets LEO say "last time you practiced Describe Image, want to
  try another chart?" for real, not as a scripted line.
- **A short running summary** instead of raw history once a
  conversation gets long — right now `HISTORY_FOR_AI = 20` just drops
  older messages. A one-line rolling summary ("been working on essay
  structure and grammar this week") costs one extra small LLM call
  occasionally, not every message.

### 2.2 Proactive check-ins (what a real trainer actually does)
A human tutor doesn't only reply when messaged — they follow up. Given
the reminders infrastructure already exists (Firestore-backed scheduled
messages, survives restarts), this is mostly reuse, not new
infrastructure:
- After scoring an essay, schedule a check-in 2-3 days later ("did you
  get a chance to redo that intro paragraph?") — same `scheduleMessage()`
  call already used for reminders, just triggered automatically instead
  of by a user command.
- A weekly "you haven't practiced in N days" nudge for students who've
  gone quiet — opt-in by default off, since this is the kind of thing
  that needs the developer's sign-off before it ships (sending
  unsolicited messages to real people is a real decision, not a
  technical one).

### 2.3 Voice, not just text
The bridge already does voice replies (`synthesizeVoiceReply`,
triggered when the inbound message was itself a voice note, or
explicitly asked for) and voice *input* transcription for speaking
scoring. Two gaps:
- LEO never *initiates* with voice for things that are inherently
  spoken (e.g. a Read Aloud worked example) — always worth doing when
  the content is a pronunciation example, regardless of how the student
  asked.
- No voice option for the trainer persona's own "thinking out loud"
  moments (e.g. a quick encouraging voice note after a good score) —
  low priority, nice-to-have.

### 2.4 Small persona gaps worth closing
- The persona never acknowledges *progress* across sessions ("your
  grammar score's gone up the last two essays") — needs 2.1's profile
  data to be true rather than invented.
- No explicit instruction yet for handling a frustrated/discouraged
  student (a real trainer dials up encouragement; right now the prompt
  has no guidance for this specific tone shift). Cheap to add as one
  more rule in `TRAINER_SYSTEM_PROMPT`.

## 3. Can it actually handle 50 concurrent students?

Audited the real code (not assumed) — here's where the actual limits
are, not the ones that sound scary but aren't.

### 3.1 NOT a bottleneck (already fine)

- **The bridge's own concurrency model.** `pendingTurns`/`chatMemory`
  are keyed per chat (`remoteJid:senderJid` / `jid`), and
  `TURN_DEBOUNCE_MS` (3s) timers are independent per key. Node's event
  loop handles many simultaneous in-flight `fetch()` calls to
  `/api/chat` without blocking each other — 50 students typing at once
  is not "50x the work serialized," it's 50 independent async flows.
- **Vercel (`/api/chat` etc.)** auto-scales per-request; it isn't a
  single process that queues requests behind each other the way the
  bridge is.
- **Firestore** — reads/writes at this scale (dozens of users, a few
  messages each) are nowhere near its quotas.

### 3.2 The REAL bottleneck: the Gemini API key itself

`withinGeminiBudget()`'s own comment says it plainly: *"not a hard
metering system... a real one would need a shared store this app
doesn't have write access to."* It's an **in-memory daily counter**,
reset per process — it does nothing to smooth out a burst of
simultaneous requests, and every one of those 50 students' messages
(trainer mode, scoring, everything) hits the same single
`GEMINI_API_KEY`. Two concrete risks, both external to this codebase:
- **Per-minute rate limits** on whatever Gemini tier this key is on —
  if 50 messages land within the same ~10-20 second window (realistic
  for 50 people in a class WhatsApp group all asking something at once),
  that's a real burst against one API key. I'm not going to quote a
  specific RPM number here — tier limits change and I'd rather you pull
  the actual current limit for this exact key from Google AI Studio's
  dashboard than trust a number from training data that might be stale.
- **No queueing/backoff on 429.** Right now a rate-limited Gemini call
  just falls through to the OpenRouter free-model fallback, which has
  its own (separate, also-shared, also-unknown-to-me-right-now) rate
  limits. Under real concurrent load, a burst could exhaust *both*
  fallbacks before reaching the final canned "I'm having trouble
  reaching my model providers" message — technically "handled", but not
  what anyone means by "handles 50 users without any problem."

**What closes this gap**: a real request queue with concurrency limiting
in front of the Gemini call (e.g. a simple in-memory semaphore capping
concurrent outbound LLM calls to N at a time, queueing the rest with a
short wait rather than firing all 50 at once) — plus checking your
actual Gemini tier's real RPM/RPD limits and deciding whether the $5
Railway-hosted free-tier key is enough for 50 concurrent students or
whether this is the point to move to a paid Gemini tier (cheap per-call,
but a real decision with a cost attached — not mine to make for you).

### 3.3 Secondary risk: WhatsApp's own anti-spam behavior

Baileys sends through one real linked WhatsApp number. WhatsApp itself
(not this code) can rate-limit or flag a number that sends many messages
in a short burst — 50 students getting replies within the same few
seconds is a realistic trigger for this, independent of how fast our
own code can generate those replies. `sendAsMessages()` already adds a
small randomized delay between a message's own multi-part chunks, but
there's no delay/jitter *between different students'* outbound
messages. Worth adding a small randomized stagger (e.g. 200-800ms)
before every outbound `sock.sendMessage()` call, not just within one
reply's own chunks — cheap, and meaningfully reduces burst-pattern risk.

### 3.4 Railway resource sizing

Haven't seen you hit a resource (CPU/memory) ceiling in the logs so
far — the restart-loop issue earlier this session was the "sleep when
idle" setting, not a resource limit. Node's event loop handles this kind
of I/O-bound (not CPU-bound) workload well on modest resources; 50
concurrent *waiting-on-an-API-response* students is a very different,
much lighter load than 50 concurrent CPU-heavy computations. Worth
glancing at Railway's metrics tab during a real burst test, but I don't
expect this to be the actual limiting factor — the Gemini key is.

## 4. Recommended order

1. **Confirm the real Gemini/OpenRouter rate limits** for your actual
   keys (Google AI Studio / OpenRouter dashboard) — everything else in
   §3.2 depends on knowing the real number, not a guessed one.
2. **Add a concurrency-limiting queue** in front of outbound LLM calls
   in the bridge (and/or `/api/chat`) — bounded concurrency + a short
   wait queue, not unlimited parallel fire-and-hope.
3. **Add jitter between different students' outbound WhatsApp sends**
   (§3.3) — small, cheap, meaningfully lowers anti-spam risk at scale.
4. **Student profile doc** (§2.1) — unlocks genuine cross-session
   continuity, which is most of what "feels human" actually comes down
   to.
5. **Proactive check-ins** (§2.2) — real value, but needs your explicit
   go-ahead before LEO starts messaging students unprompted; flag which
   triggers (post-score follow-up? inactivity nudge? both?) you actually
   want.
6. Voice-initiative and frustration-handling persona tweaks (§2.3-2.4) —
   lowest effort, do opportunistically alongside the above.

## 5. What I need from you before building further

- Do you want proactive check-ins at all (§2.2), and if so which kind?
  This is the one item here that changes LEO from "replies when asked"
  to "initiates contact" — a real behavior change, not just a quality
  improvement.
- Can you pull your Gemini key's actual current rate limit (RPM/RPD) so
  §3.2's queue is sized against a real number instead of a guess?
- Priority order: scale-readiness first (so 50 real students doesn't
  break mid-use), or persona/memory depth first (so the experience is
  better per-student even at current, smaller usage)? Both matter, but
  worth sequencing deliberately rather than doing a bit of everything
  at once.
