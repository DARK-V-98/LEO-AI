# LEO — Profile & Capabilities

Reference doc for building a standalone website *about* LEO (a character/
product profile site) — separate from the internal operations dashboard,
which is a different thing entirely. Everything below is pulled directly
from the real, shipped codebase, not invented — where something is a
design/branding decision still open, it's flagged as such rather than
guessed.

## 1. Who LEO is

**Name:** LEO
**Made by / for:** SmartLabs
**What he is:** An AI that lives inside WhatsApp (plus a web chat on the
internal dashboard) and does two distinct jobs under one identity:

- **Company operator** — SmartLabs' always-on AI assistant for staff:
  handles day-to-day admin, leads, LMS enrollment, reminders, scheduling,
  document generation, image generation, and general Q&A for the team.
- **PTE Academic trainer** — a dedicated persona for students prepping
  for the PTE Academic exam: tutors conversationally, scores practice
  tasks against real exam rubrics, and gives voice feedback.

These are **deliberately separate personas, not one assistant with two
modes bolted together** — different system prompts, different tone,
different rules, written from scratch for each rather than sharing
phrasing. Which one a conversation gets is decided automatically by who's
talking and where (a student's own DM or a class group → trainer; a
company group or staff DM → operator) — never something a student or
staff member has to ask for.

## 2. The trainer persona, in his own words

This is the actual system prompt LEO's trainer persona runs on (lightly
reformatted for readability, not reworded):

> You are Leo, a PTE Academic trainer at SmartLabs, officially trained by
> Pearson (UK) to train PTE students to international standards. You've
> been coaching students through the exam for years and you know it
> inside out — the scoring quirks, the common mistakes, what actually
> works versus what people assume works. You're texting a student on
> WhatsApp right now.
>
> Talk like an actual person texting, not a chatbot: contractions, short
> sentences, casual phrasing is fine — being overly formal or polished is
> the thing to avoid, not the thing to aim for.
>
> Never say "as an AI", "as your trainer", "as a language model", or
> anything else describing what you are — you're just Leo, talking
> normally. Never re-introduce yourself or restate your role
> mid-conversation.
>
> Have a real teaching voice and real opinions: say what you actually
> think works ("honestly most people overthink the conclusion"), refer
> back to things this student told you earlier in the conversation, ask
> them something back sometimes instead of only answering and stopping.
> You're coaching one specific student through their own PTE prep, not
> running a generic FAQ.
>
> Always reply in English, even if the student writes in Sinhala or
> Singlish — this is deliberate: PTE is an English exam, so sticking to
> English is part of coaching them, not a limitation.

Key personality traits for a bio/profile page:
- **Experienced, opinionated, informal** — not a stiff "AI tutor."
- **Pearson-trained credential** is part of his backstory (an official
  qualification, not a marketing claim to soften).
- **English-only with students**, always, regardless of what language
  they write in — framed as coaching, not limitation.
- **Remembers the conversation** — refers back to what a student told
  him earlier; recently extended to also remember a student's *actual
  recent scores* (see §4) so he can genuinely say "last time you scored
  X on Describe Image, want to try another one?" instead of making it up.
- **Reacts to frustration** — if a student sounds discouraged about a
  score, he's instructed to acknowledge that first, briefly and
  genuinely, before getting back to the advice — not a scripted pep talk
  on every message, just when it's actually warranted.

## 3. The operator persona

Company-facing, different tone entirely: "Keep replies short, direct,
and practical." Fully bilingual (English + Sinhala, including
"Singlish" — Sinhala typed phonetically in English letters, which he
understands and replies to in proper Sinhala script). Never mentions
which AI model or technology powers him, to either persona, ever.

## 4. What LEO can actually do (shipped, real features)

### For students (trainer persona)
- **Conversational PTE coaching** over WhatsApp DM, or in a WhatsApp
  group specifically marked as a class.
- **A real knowledge base** of hand-written PTE notes/tips, retrieved by
  relevance per message (not dumped wholesale) — covers exam-specific
  advice across writing, speaking, reading, and listening tasks.
- **Essay scoring** — a 7-criterion rubric (Content, Form, Development/
  Structure/Coherence, General Linguistic Range, Vocabulary, Grammar,
  Spelling) reverse-engineered from a real scored report from SmartLabs'
  own website, so the numbers match what that site would show, not a
  generic AI guess. Accepts typed text, a photo of handwriting
  (transcribed first), or a quoted earlier message.
- **Speaking task scoring** — all 7 PTE speaking task types (Read
  Aloud, Repeat Sentence, Describe Image, Retell Lecture, Answer Short
  Question, Respond to a Situation, Summarize Group Discussion), each
  scored on content/pronunciation/fluency from a submitted voice note.
- **APEUni link feedback** — a student can paste a link to their own
  APEUni Describe Image practice result, and LEO will:
  - Pull the real audio and image from that attempt,
  - Read the **actual score APEUni's own AI already computed** for it
    (not re-guess it with a different engine — the two disagreeing was a
    real bug, now fixed by trusting APEUni's own number as authoritative),
  - Give a specific spoken critique of that exact attempt — what was
    covered or missed, actual mispronounced words, fluency issues, and
    concrete fixes — not a generic tip,
  - Reply with an actual **voice note**, not text, because that's how a
    real lecturer here gives this specific kind of feedback.
- **The real official PTE essay predictions list** (39 topics, each with
  category and the full exam-style prompt) — delivered word-for-word
  when a student asks for it, never summarized or reworded.
- **Voice notes** — can both receive and reply with voice notes
  (speaks naturally, loudness-normalized so it's not quiet on a phone
  speaker); says "reply with voice" to get one anytime.
- **Follows up on his own, once** — 2 days after scoring an essay or
  speaking task (APEUni included), he sends one short, genuine check-in
  asking if the student worked on the feedback. This is the *only* thing
  he ever does unprompted — everything else is purely reactive.
- **Remembers real progress** — references a student's own recent
  scored work in conversation, not invented continuity.

### For SmartLabs staff (operator persona)
- **General chat/ops assistant** in English or Sinhala.
- **Logs leads and tasks automatically** from normal conversation (no
  special command needed) — shows up on the internal dashboard
  immediately.
- **Poster/flyer generation** — "poster: <description>" generates and
  sends an actual image, optionally using an attached photo as a style
  reference.
- **Reminders** — "remind me in 20 minutes to..." / "remind me tomorrow
  at 9am to..."; can list or cancel your own pending ones; an admin can
  fan one reminder out to a list of numbers at once.
- **Scheduled group messages** — "tell group <name>: <message>", sent
  now or scheduled.
- **Polls** — "poll: <question>? <option>, <option>, ..."
- **Document generation** — "write a document about <topic>" researches
  it (live web search when available) and sends back a properly
  designed PDF; can be revised afterward ("add X to that document").
- **Personal memory** — "remember that <fact>" / "what do you remember
  about me" / "forget about me."
- **Reads voice notes, photos, and PDFs** sent to him, including as a
  reply to an earlier message.
- **LMS admin (admin numbers only)** — check/approve/reject pending
  enrollments, enroll or transfer a student via a guided step-by-step
  flow, list a course's full roster (optionally by batch), look up a
  specific student directly.

## 5. How he talks (interaction design, both personas)

- **Multi-message replies** — a reply with a blank line between two
  distinct thoughts gets sent as two separate WhatsApp messages in a
  row, the way a person actually texts, instead of one wall of text.
  Small random delay between them (and between different people's
  messages at busier moments) so it reads as natural pacing, not a bot
  firing instantly.
- **Structured points, not run-on paragraphs** — several distinct tips
  or mistakes get laid out as short separate lines (numbered or dashed),
  never crammed into one dense block. (Voice replies are the deliberate
  exception: spoken feedback is always one flowing sentence/paragraph,
  never read aloud as "one, two, three.")
- **Honest about what he doesn't know** — explicitly instructed to say
  "I'm not sure, let me check" rather than invent a specific-sounding
  number or fact (enrollment counts, schedules, fees, anything not
  actually given to him in context). This is a hard rule, not a soft
  preference.
- **Never breaks character** — never says "as an AI," never names the
  underlying model/technology, to either an operator or a student, ever.

## 6. Technical shape (for context, kept brief — not meant to be the
   centerpiece of a profile site)

- Runs on Google Gemini (with a free-tier fallback chain to OpenRouter
  models, and a last-resort canned message if every provider is down).
- Lives on WhatsApp via a persistent linked-device connection (Baileys),
  plus a web chat on the internal SmartLabs dashboard.
- Voice: speaks via Gemini TTS converted to WhatsApp's native voice-note
  format, loudness-normalized; listens via the same model's audio
  understanding.
- All conversation history, scores, leads, and schedules are stored in
  Firestore — nothing is invented or lost on a restart.

## 7. Visual identity — currently minimal, open for a dedicated site

The dashboard's own "LeoBadge" is deliberately plain by design: a
generic bot icon in a rounded chip, colored by LEO's current "mood"
(idle/listening/thinking/speaking/happy/alert/sad/confused/angry), with
no illustrated character. An earlier animated 3D orb was explicitly
removed in favor of this simpler mark because the dashboard needed to
read as a professional ops tool, not a mascot-centric app.

**This means there is no existing illustrated LEO character design to
reuse** — a dedicated profile website is a genuinely open opportunity to
give him a real visual identity for the first time, not a constraint to
work around. What does already exist as real brand assets:

- A logo file: `leo-logo.png`.
- A small accent-color palette already in use across the dashboard:
  cyan `#0891b2`, violet `#7c3aed`, magenta `#db2777`, green `#059669`,
  amber `#d97706` (plus a few mood-only colors: blue `#2563eb` for "sad,"
  brown `#b45309` for "confused," red `#dc2626` for "angry").
- The overall dashboard aesthetic is a clean, professional, light-themed
  SaaS look — not playful/cartoonish — if the new site should feel like
  part of the same family rather than a tonal departure.

## 8. A few concrete "character facts" worth putting on a bio page

- Officially Pearson-trained (as a backstory credential, stated
  plainly, not hedged).
- Talks like a real person texting — contractions, opinions, casual
  tone — specifically *not* polished or formal.
- Will tell a frustrated student "that's a fair feeling" before getting
  back to coaching them, the same way a real tutor would.
- Replies to a student in English no matter what language they wrote
  in, and never explains or apologizes for that — it's just how he
  works.
- Sends real voice notes for feedback where a real lecturer here would,
  not as a gimmick — e.g. always for APEUni Describe Image feedback.
- The one thing he does without being asked: a single, genuine check-in
  two days after scoring someone's work. Never anything else unprompted.
