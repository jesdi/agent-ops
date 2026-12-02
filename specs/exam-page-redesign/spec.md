# Exam page redesign — Spec

Changes only how the console's exam page looks and how it keeps unsent answers. Where this spec is
silent, `specs/pr-exam-host` and `specs/pr-exam-host-assist` hold. It adds one detail to
`pr-exam-host` requirement 5: an earlier attempt's explanations may be in a collapsed row
(requirement 8).

Terms:

- **Ready:** a question that is answered or bypassed. What counts as answered does not change: a
  chosen option, or text that isn't empty.
- **Question set:** an open exam's questions, in order, each with its id, type, prompt and options.
  Chat, tips and `assisted` are not part of it.
- **Same exam:** the same repo, PR, attempt, head SHA and question set. The first four are not
  enough: a restarted exam counts its attempts from the start again, so it can have the same four
  and different questions.

## Requirements

### Page and progress

1. **Layout.** The open exam is one scrolling page with a card for each question, in the served
   order, and Submit after the last card.
   - Each question's Tip, Ask and Bypass, and its thread, stay inside its card.
   - Under the title, a line shows the attempt and the short head SHA, where they exist, after
     "Debt exam" for a debt exam.
   - When there is room beside the questions, a sticky outline on the right shows progress, a link
     to each question, and Chat when it is available. It comes after Submit in the Tab order.
     Otherwise, the bottom bar replaces it (requirement 13).
2. **Progress.** It shows "n of m ready", and each question as "Answered", "Not answered" or
   "Bypassed".
   - The operator can go to any question at any time.
   - Next to Submit, "Still to answer:" links to each question that isn't ready. When all are
     ready, it says "Every question is ready."
   - Submit is enabled only when every question is ready and no submission is in flight. There is
     no confirmation. While sending, it says "Submitting…", and a second press sends nothing.
3. **Nothing hints at the answer.** Until an attempt is graded, the page shows none of its concept
   ids, explanations, hunks or points.
   - All cards share one style, and so do all options. Only the operator's own choice changes how
     an option looks.
   - The order of questions and options never changes.
   - A follow-up shows no concept ids from earlier attempts unless the operator opens their row.
4. **Text.** In prompts, explanations and feedback, only `` `inline code` `` and fenced code
   blocks are formatted. Everything else appears exactly as written, including line breaks,
   Markdown symbols, HTML, links and images. A backtick with no pair appears as written. Options
   are plain text.

### Results

5. **Summary.** A graded attempt starts with "Passed" or "Failed", then the attempt number, score
   and any bypassed concepts. The verdict is always the served `passed`, never worked out from the
   score.
   - After a fail, it says "To pass, you need at least 80% and every *why* question right."
   - "To review" links to each question under 1 point, with its concept id and points. It leaves out
     bypassed questions, and doesn't say that these are what the follow-up covers. With nothing
     under 1 point, there is no list.
   - "The exam status is posted as success." still appears after a pass, never for a debt exam.
6. **Questions.** Each question under 1 point, and the bypassed one, is an open card with whatever
   the server sent: explanation, then feedback, then hunk. The rest are short rows under "Full
   marks", with no explanation or hunk. Their threads, and Ask where chat is available, stay
   reachable. Results mark assisted and bypassed questions. They never show the operator's answer or
   label an option as correct. A question with no points that wasn't bypassed is an open card with
   no mark, as full marks weren't served for it.
7. **Diffs.** A hunk appears only in a graded result, with its exact text. Added and removed lines
   are coloured and keep their `+` and `-`. Headers and context lines are not shown as changes.
8. **Earlier attempts.** The latest graded attempt is expanded while its follow-up is generated.
   Once the follow-up opens, the earlier attempt becomes a collapsed row, such as "Attempt 1 ·
   Failed · Score 3 / 5 · Review". It stays collapsed by default while the follow-up is graded and
   after it ends.
   - Any other earlier attempts are collapsed too.
   - One action opens a row, showing the attempt's results and chat. Nothing in it is locked. Only
     that action opens it: a search or a link doesn't. It stays open through a refresh, but starts
     closed in each new state or attempt of the exam.
   - On the open page, earlier attempts come before the follow-up's questions.
9. **Colours.** Full, partial and no marks, and added and removed lines, get their own named
   colours, in light and dark. The page doesn't use the console's status colours for these. Text,
   an icon or a sign also carries each meaning. Selected options and main controls use the
   existing ink colour.

### States

10. **States without questions.** Existing messages don't change, including those for first load,
    errors, generating and grading. These are new:
    - `new`: "Exam requested" and "The server hasn't read the pull request yet."
    - `skipped`: "Exam skipped" and "The owner's skip label is on this pull request."
    - `disabled`: "Exams are off" and "This repository's config turns exams off."
    - generating after a fail adds "This will be a follow-up on the concepts you missed."

    No message promises how long something will take, or that a page that isn't polling will
    update. A state the page doesn't know has no message, and is not announced.
11. **Failed refresh.** If a refresh fails after the exam has loaded, the page stays as it was,
    with its answers, unsent chat text and open threads. It adds "Couldn't refresh." and **Try
    again**. While the exam is open, it also says "Your answers are still here." A successful
    refresh removes the notice, and polling resumes if the exam is generating or being graded.
    - A 404 is not a failed refresh: it means the exam is gone. It shows the existing "debt is
      cleared" or "There is no exam" message.
    - If the first load fails, the page shows the same error as today.
    - If the refresh after a finished chat reply fails, its message and reply stay in the thread,
      once each, until a refresh brings the saved ones. They don't keep the thread busy.
12. **New question set.** Answers never move to a different exam, even when the attempt and SHA
    are the same. If the operator had unsent answers to the old one, in the page or in a draft, the
    new one opens empty with "This is a new exam. Your earlier answers weren't carried over."
    This also applies when the old draft is found on a later visit.
    - If the exam is the same, a refresh keeps the answers, including after a submit gets a 409.
    - A follow-up to a submitted attempt shows no such notice.

### Phones and accessibility

13. **Phones.** One bottom bar holds the progress, which opens the question list, and Chat when it
    is available. No button floats over the questions.
    - Exam controls and answer rows are at least 44 px tall. The existing top navigation doesn't
      change.
    - The bar leaves room for the phone's home indicator. It doesn't cover the focused control, or
      the field being typed in when the on-screen keyboard is open.
    - General chat is still a drawer on the right, and a bottom sheet on narrow screens. Beside an
      open drawer, the top navigation gets narrower and can wrap, so no link is hidden behind it.
    - The page never scrolls sideways. Long code and diffs scroll inside their own box, and long
      words wrap.
14. **Accessibility.**
    - Each question has a heading. Repeated controls tell screen readers which question they belong
      to, without changing their visible names.
    - Screen readers are told about changes of state, notices and errors, but not every streamed
      chunk of a reply.
      Where no text on the page says the state, only they get "The exam is open." and, for a passed
      debt exam, "The results are ready."
    - If Clear or Try again goes away while it has focus, focus moves to the page's heading, or to the
      message if the exam is gone. It also moves to the heading if the open exam goes away while focus
      is on Submit or the area that holds it.
    - If Tip, Send or Submit is disabled while it has focus, focus moves to the area that holds it, so
      Escape still closes chat after Send. If an attempt or question becomes a closed row while focus
      is in it, focus moves to that row, if it can be opened.
    - Keyboard focus is always visible. Opening general chat moves focus into it. Escape or its
      close button closes it and returns focus to the Chat button.
    - Text and its background have at least 4.5:1 contrast. Control borders and other non-text
      marks needed to use the page have at least 3:1. This includes disabled controls.
    - The page follows the system's light or dark setting.

### Drafts

15. **Saving.** Changes to the open exam's answers are saved in this browser's `localStorage`. They
    stay after a reload and after the browser closes.
    - A draft belongs to exactly one exam (see **Same exam**), and each PR has at most one.
    - It holds answers only, not chat. It is never sent anywhere; only Submit, and Tip as today, send
      answers.
    - It includes any answer to the bypassed question. As today, Submit leaves that answer out.
    - If every answer is emptied, the draft is deleted.
    - If two tabs have the same exam open, the latest edit is the one saved. Open tabs don't update
      each other.
16. **Restoring.** A draft is restored only into the same exam, with "Draft restored from this
    browser" and **Clear**. Clear empties every answer and deletes the draft, with no confirmation.
    - Each saved answer is checked before it is restored. A choice must be the number of an
      existing option, and a text answer must be text. Anything else is ignored, as are answers to
      unknown questions. If nothing valid is left, there is no notice.
    - Opening a different exam for the same PR deletes the old draft. Other PRs' drafts are left
      alone.
17. **Deleting after submission.** A draft is deleted once the server accepts its answers. That
    includes when the response was lost, but a later read shows that attempt as submitted. A
    refused or failed submission keeps it while the same exam is open. A read still running when the
    202 arrives is dropped, and a new one takes its place.
18. **No storage.** If `localStorage` can't be read or written, is full, or holds a damaged draft,
    the exam still works, including Submit, with no error. Answers stay in the page until a reload.

### Unchanged behaviour

19. **Exam rules.** Requests and payloads don't change, and neither do the completion rule, polling
    rules, bypass confirmation and Undo, tip cap, use of the draft answer in tips, threads,
    streaming, chat's Retry, text-selection quotes, or `assisted` marks. Tests that find things by
    layout may change how they find them, but not what they check about this behaviour. The one
    exception, approved by the operator, is the finished reply kept in requirement 11.

## Scenarios

Every example is made up.

### Scenario: open exam layout and progress (1, 2)

- **Given** an open exam with 5 questions, where 1, 2 and 5 are answered
- **When** the operator opens the page on a 1280 px screen
- **Then** all 5 cards are there in the served order, each with its own Tip, Ask and Bypass
- **And** the outline says "3 of 5 ready", "Still to answer:" links to 3 and 4, and Submit is
  disabled
- **And** Tab reaches Submit's place in the page before the outline

### Scenario: last question becomes ready (2)

- **Given** an open exam with 5 questions, where only question 3 isn't ready
- **When** the operator bypasses question 3 and confirms
- **Then** the page says "5 of 5 ready" and "Every question is ready.", and Submit is enabled
- **When** they undo the bypass, and question 3 has no answer
- **Then** it says "4 of 5 ready", and Submit is disabled

### Scenario: double submit (2, 19)

- **Given** an open exam where every question is ready
- **When** the operator presses Submit twice before the first response arrives
- **Then** one request is sent, with the attempt, head SHA and answers but not the bypassed
  question's answer, and the button says "Submitting…"

### Scenario: nothing is revealed before grading (3)

- **Given** attempt 1 failed on the concept `retry-backoff`, and its follow-up is open
- **When** the operator opens the page
- **Then** `retry-backoff` and attempt 1's explanations and hunks aren't visible
- **And** every unselected option looks the same

### Scenario: code-only text (4)

- **Given** a prompt with `__init__` as plain text, `` `retry()` ``, `List<int>`, two lines of text
  and a fenced code block, and an option that says `` Call `retry()` ``
- **When** the page shows them
- **Then** `retry()` in the prompt and the fenced block look like code
- **And** `__init__` keeps its underscores, `List<int>` and the line break are kept, and the option
  still shows its backticks

### Scenario: images and links aren't rendered (4)

- **Given** an explanation that contains `![x](https://example.com/x.png)` and
  `[y](https://example.com/y)`
- **When** the page shows it
- **Then** both appear as written, with no image, link or request to `example.com`

### Scenario: fail with 80% (5)

- **Given** a failed attempt with `passed: false`, a score of 4 out of 5, and 0 points on
  question 2 (`store-before-update`)
- **When** the operator opens the results
- **Then** they see "Failed", "Score 4 / 5" and the pass rule, and "To review" lists only
  question 2, with its concept id and points

### Scenario: pass with a partial answer (5, 6)

- **Given** a passed attempt with 0.5 points on question 4, and full marks on the rest
- **When** the operator opens the results
- **Then** "To review" links to question 4, whose card shows its explanation, then its feedback,
  then its hunk
- **And** the other questions are under "Full marks", with no explanation or hunk

### Scenario: bypassed and assisted results (5, 6)

- **Given** a graded attempt with question 3 bypassed, with no points, and question 1 assisted,
  with full marks and a saved thread
- **When** the operator opens the results
- **Then** question 3 is an open card marked as bypassed, with its explanation and hunk, and isn't
  in "To review"
- **And** question 1 is under "Full marks", marked as assisted, and its thread can be opened

### Scenario: passed debt exam (5)

- **Given** a debt exam read as passed, before it is deleted
- **When** the page shows it
- **Then** it doesn't say that a status was posted

### Scenario: coloured diff (7, 9)

- **Given** a graded question whose hunk has a header, a context line, a removed line and an added
  line
- **When** the page shows it in light and dark
- **Then** only the added and removed lines have diff colours, with `+` and `-` visible
- **And** the box contains exactly the hunk's text

### Scenario: named result colours (9)

- **Given** results with full, partial and no marks
- **When** the page shows them in light and dark
- **Then** each mark uses its own named colour, not a status colour, and shows its points as text

### Scenario: earlier attempt collapses (8)

- **Given** attempt 1 failed with a score of 3 out of 5
- **When** its follow-up is being generated
- **Then** attempt 1 is expanded, with its explanations and hunks
- **When** the follow-up opens, is graded and passes
- **Then** at each stage, attempt 1 starts as a collapsed row with its result and score
- **And** Review opens its explanations, hunks, concept ids and chat

### Scenario: states without questions (10)

- **Given** an exam that is `new`, `skipped` or `disabled`
- **When** the operator opens the page
- **Then** it shows that state's heading and sentence from requirement 10

### Scenario: generating a first exam and a follow-up (10)

- **Given** an exam that is generating
- **When** no attempt has been submitted
- **Then** the page says "Generating the exam…" and doesn't mention a follow-up
- **When** the latest attempt failed
- **Then** it also says "This will be a follow-up on the concepts you missed."

### Scenario: failed refresh (11)

- **Given** an open exam with a chosen option, a typed answer and an unsent Ask message
- **When** a background refresh gets a 500 or a network error
- **Then** all three are still there, with "Couldn't refresh. Your answers are still here." and
  **Try again**
- **When** Try again succeeds with the same exam
- **Then** the notice is gone, and all three are still there

### Scenario: failed refresh while grading (11)

- **Given** an exam being graded, and a refresh that gets a 500
- **When** the page shows "Couldn't refresh." and the operator's Try again succeeds
- **Then** the notice is gone, and polling resumes if the exam is still being graded

### Scenario: finished reply, failed refresh (11, 19)

- **Given** a message in a question's thread or the general chat, and its streamed reply
- **When** the reply finishes and the refresh after it gets a 500 or a network error
- **Then** the message and reply are still there, once each, and another message can be sent
- **When** a refresh brings the saved message and reply
- **Then** they replace the kept ones, with no duplicate and no gap

### Scenario: first load fails (11)

- **Given** no exam data has loaded
- **When** the first request gets a 500
- **Then** the page shows "exam unavailable:" and the error, as it does today

### Scenario: exam is gone (11)

- **Given** a loaded exam
- **When** a background refresh gets a 404
- **Then** a debt exam shows "The exam debt for … is cleared. Its learning records are kept.",
  another exam shows "There is no exam for …", and polling stops

### Scenario: same attempt and SHA, different questions (12, 16)

- **Given** unsent answers for attempt 1 at `4f1c2ab`, with option 2 chosen for `q1`, both in the
  page and in a draft
- **When** a refresh returns attempt 1 at `4f1c2ab`, but `q1`'s options are in a different order
- **Then** no answer is selected, the old draft is deleted, and the new-exam notice appears

### Scenario: new head while the page is closed (12, 16)

- **Given** a draft for attempt 1 at `4f1c2ab`
- **When** the operator returns, and the open exam is attempt 1 at `91be07d`
- **Then** every answer is empty, the old draft is deleted, and the new-exam notice appears

### Scenario: refresh of the same exam (12)

- **Given** typed answers
- **When** a refresh returns the same exam with a new tip, chat reply or `assisted` mark
- **Then** the answers are still there, with no new-exam notice

### Scenario: 409 with the same exam (12, 17)

- **Given** an open exam where every question is ready
- **When** Submit gets a 409, and the refresh returns the same exam
- **Then** the page says "The exam has changed; it was reloaded.", and the answers and draft are
  kept

### Scenario: follow-up after a submission (12, 17)

- **Given** attempt 1 was submitted and failed
- **When** attempt 2 opens
- **Then** every answer is empty, there is no draft for attempt 1, and there is no new-exam notice

### Scenario: phone layout (13)

- **Given** an open exam with 8 questions, a long word, a long line of code, and chat available, on
  a 390 px wide screen
- **When** the operator scrolls, opens the question list and goes to question 6
- **Then** the page never scrolls sideways, the code scrolls inside its box, and the long word wraps
- **And** exam controls and answer rows are at least 44 px tall, and the bar doesn't cover
  question 6's heading
- **And** Chat opens as a bottom sheet from the bar

### Scenario: on-screen keyboard (13)

- **Given** a phone with its on-screen keyboard open
- **When** the operator types in an answer
- **Then** the bottom bar doesn't cover the line being typed

### Scenario: general chat by keyboard (14)

- **Given** keyboard focus on the Chat button, on a 1280 px or 390 px wide screen
- **When** the operator opens chat, then presses Escape
- **Then** focus moves into the chat, then back to the visible Chat button

### Scenario: screen reader names and announcements (14)

- **Given** an open exam with 2 questions
- **When** a screen reader reads each Tip button, and then a refresh fails
- **Then** each button is tied to its own question, its visible name is still "Tip 0 / 3", and the
  failed-refresh notice is announced

### Scenario: contrast and theme (14)

- **Given** any state of the page
- **When** the system theme is light, then dark
- **Then** the page follows it, and meets the contrast limits in both

### Scenario: draft restored after a reload (15, 16)

- **Given** the operator chose option 0 for `q1`, typed "It retries once" for `q2`, and typed an
  unsent Ask message
- **When** they reload, and the same exam is open
- **Then** both answers are back, with the draft notice, but the Ask message isn't
- **And** restoring the draft sent no request with the answers
- **When** they press Clear and reload again
- **Then** every answer is empty, and there is no draft notice

### Scenario: emptied draft (15)

- **Given** a draft whose only answer is text
- **When** the operator deletes the text and reloads
- **Then** there is no draft and no draft notice

### Scenario: drafts stay separate (15, 16)

- **Given** drafts for `acme/parcel-tracker` PRs 42 and 43, and for `acme/billing` PR 42
- **When** the operator opens a different exam for `acme/parcel-tracker` PR 42
- **Then** only that PR's old draft is deleted, and no draft appears in another PR's exam

### Scenario: two tabs (15)

- **Given** the same exam open in tabs A and B
- **When** the operator edits an answer in A, then in B, and reloads A
- **Then** A shows the answers saved by B

### Scenario: invalid draft answers (16)

- **Given** a draft for the same exam, where `q1` has 4 options
- **When** its saved answer for `q1` is `4`, `-1`, `1.5` or `"1"`, and its valid answer for `q2` is
  text
- **Then** `q1` is empty, `q2` is restored, and Submit needs an answer for `q1`
- **When** the saved answer for `q1` is `3` instead
- **Then** the last option is selected

### Scenario: submission accepted (17)

- **Given** a draft where every question is ready
- **When** Submit gets a 202
- **Then** the draft is deleted

### Scenario: submission accepted, response lost (17)

- **Given** a draft for attempt 1, where Submit ended in a network error after the server had
  accepted it
- **When** a later read shows attempt 1 as submitted
- **Then** the draft is deleted

### Scenario: submission refused (17)

- **Given** a draft where every question is ready
- **When** Submit gets a 422, a 500 or a network error, and the same exam is still open
- **Then** the answers and draft are kept, and are still there after a reload

### Scenario: storage unavailable or damaged (18)

- **Given** a browser where reading `localStorage` throws, writing to it throws, it is full, or the
  saved draft isn't valid JSON
- **When** the operator opens the exam, answers every question and submits
- **Then** the page loads, shows no storage error, and sends the same request as it would without
  drafts

### Scenario: existing exam behaviour (19)

- **Given** the existing exam unit and browser tests
- **When** they run on the new page
- **Then** their behaviour checks still pass: exact payloads, polling, bypass, tip cap, draft in
  tips, thread targets, streaming, Retry, quotes and `assisted` marks

## Out of scope

- Any change to the API, question schema, generation, grading, retries, chat, tips, `assisted`
  tracking, bypass, auth or SHA checks.
- One-question-at-a-time navigation, or a side panel for question threads.
- The operator's own answers in the results, which would need a separate API change.
- Full Markdown, syntax highlighting, an accent colour, an in-app theme switch, or new
  dependencies.
- Generated diagrams and visual questions.
- A confirmation step before submitting.
- Saving unsent chat messages, encrypting drafts, or syncing them between devices or open tabs.
- Recovering answers typed on the old page when this one is deployed.
- Fixing existing chat bugs.
