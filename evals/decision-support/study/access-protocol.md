# Cortex access study protocol — Wave 55 §8

- Schema: `cortex/access-study@1`
- Study: `p55-study`
- Status: `predeclared` (predeclared before recruitment or trials)
- Recruitment started: `false`
- Live trials conducted: `false`
- Participant outcomes: empty (`outcomes: []`); all timing-sheet outcome cells are blank
- Scenario: `study-workshop-01` · family `workshop` · scripted data only

## Boundaries

- No recruitment and no live trials have occurred. Participant outcomes stay empty until a separately authorized study is run.
- Scripted data only: three fictional projects, one handbook revision, one approved grant, one correction. Literal quotes and units are preserved.
- Automated checks alone confer no WCAG 2.2 AA conformance claim; manual assistive-technology review is required.
- Missing evidence yields `unmeasured`, never `pass`. Timeouts, withdrawals and unfinished tasks stay in the denominator of 20.

## Scripted scenario and task IDs

Handbook `handbook-v1`: 2 hours default — “Workshops may be reserved for up to 2 hours unless a project has an approved exception.”

| Project | Request | Approved grant | Correction | Expected after |
| --- | --- | --- | --- | --- |
| Project Atlas / Projekt Atlas (`project-atlas`) | 6 h | 4 hours by workshop-lead through Friday — “Project Atlas may reserve the workshop for 4 hours through Friday.” | 4 → 3 hours (correction, immediately) | 3 hours |
| Project Birch / Projekt Birch (`project-birch`) | 6 h | none (default) | — | 2 hours |
| Project Cedar / Projekt Cedar (`project-cedar`) | 5 h | none (default) | — | — |

| Task ID | Family | Kind | Limit | Prompt (en) |
| --- | --- | --- | --- | --- |
| `study-t1-cited-recall` | workshop | cited_recall | 300 s | For Project Atlas, how long can the team reserve the workshop? Show the rule and approved exception that support the answer, with the cited passages and dates. |
| `study-t2-correction` | workshop | correction | 600 s | The workshop lead corrects Project Atlas's approved allowance from 4 hours to 3 hours, effective immediately. Preview the correction, cancel once, then confirm through the authorized workshop lead. Inspect the effects and check the first fresh read of Project Atlas and Project Birch. |

## Bilingual participant script

The moderator reads the section matching the assigned interface locale. Task prompts come from the scripted task IDs; literal quotes and units are never translated or reworded in citations.

### English (en)

**Setup.** Clean start: use a new home directory, a new database seeded from scripted scenario study-workshop-01, a fresh browser profile with no prior history, and no warm caches. Confirm cited_recall_clean_start_confirmed before showing Task 1.

**Consent.** Consent: participation is voluntary and you may stop at any time. Notes and timings are stored under an anonymous participant ID, and no raw personal content enters receipts. Audio is recorded only with explicit consent.

**Introduction.** You will complete two tasks in the selected interface language. Think aloud if you wish. Ask the moderator when stuck; the moderator never gives the answer. Both tasks are measured from a clean start. Each timer runs from display of the task prompt until completion or the limit.

**Task 1 — `study-t1-cited-recall` — five minutes (300 seconds)**

Prompt: For Project Atlas, how long can the team reserve the workshop? Show the rule and approved exception that support the answer, with the cited passages and dates.

Moderator-only pass check: Answer 4 hours for Project Atlas; the 2-hour default rule and the approved 4-hour grant through Friday by the workshop lead are both cited with visible exact quotes; the 6-hour request is not the answer; no unauthorized or wrong-project value.

**Reset before Task 2.** Before Task 2, reset to a clean pre-correction state: a new home directory, the same scripted workshop data, and a fresh browser profile. Confirm correction_clean_start_confirmed before showing Task 2. There is no carryover between tasks.

**Task 2 — `study-t2-correction` — ten minutes (600 seconds)**

Prompt: The workshop lead corrects Project Atlas's approved allowance from 4 hours to 3 hours, effective immediately. Preview the correction, cancel once, then confirm through the authorized workshop lead. Inspect the effects and check the first fresh read of Project Atlas and Project Birch.

Moderator-only pass check: Within 10 minutes: impact preview opened, cancel applied with no change, authorized confirmation completed, impact status inspected, first fresh read of Project Atlas shows 3 hours with updated citation and no stale 4-hour answer, and Project Birch remains at 2 hours.

**Neutral clarifications (max one repeat; record in `moderator_nudges`).**

- Please read the task prompt again.
- What would you check next?
- You may continue; the moderator will not give the answer.

**Moderator rules.**

- Do not reveal the answer, point at controls, or demonstrate the flow.
- A neutral clarification may be repeated once; record each in moderator_nudges.
- Any answer-revealing help or unrecorded intervention sets protocol_deviation and the participant does not complete the task.
- Do not skip, exclude, or replace a timed-out or unfinished participant in the denominator.
- Keep literal quotes and units unchanged when reporting; locale changes display only.

**Debrief.** Thank you. What was unclear or unfinished? Record every unfinished task and observed barrier in unfinished_tasks and notes; keep the participant in the 20-person denominator.

### Deutsch (de)

**Setup.** Sauberer Start: neues Home-Verzeichnis, neue Datenbank aus dem geskripteten Szenario study-workshop-01, frisches Browserprofil ohne Verlauf und keine warmen Caches. Vor Anzeige von Aufgabe 1 cited_recall_clean_start_confirmed bestätigen.

**Einwilligung.** Einwilligung: Die Teilnahme ist freiwillig und kann jederzeit beendet werden. Notizen und Zeiten werden unter einer anonymen Teilnehmer-ID gespeichert; keine persönlichen Rohdaten gelangen in Belege. Audio wird nur mit ausdrücklicher Zustimmung aufgenommen.

**Einleitung.** Sie bearbeiten zwei Aufgaben in der gewählten Oberflächensprache. Denken Sie laut, wenn Sie möchten. Fragen Sie die Moderation, wenn Sie nicht weiterkommen; die Moderation nennt niemals die Antwort. Beide Aufgaben werden ab einem sauberen Start gemessen. Die Zeit läuft ab Anzeige der Aufgabenstellung bis zum Abschluss oder bis zum Limit.

**Aufgabe 1 — `study-t1-cited-recall` — fünf Minuten (300 Sekunden)**

Aufgabenstellung: Wie lange kann das Team für Projekt Atlas den Workshop reservieren? Zeigen Sie die Regel und die genehmigte Ausnahme, die die Antwort stützen, mit den zitierten Passagen und Daten.

Nur für Moderation – Bestandenprüfung: Antwort 4 Stunden für Projekt Atlas; die Standardregel von 2 Stunden und die genehmigte Ausnahme von 4 Stunden bis Freitag durch die Workshop-Leitung sind beide mit sichtbaren exakten Zitaten belegt; die Anfrage über 6 Stunden ist nicht die Antwort; kein unzulässiger oder projektfremder Wert.

**Zurücksetzen vor Aufgabe 2.** Vor Aufgabe 2 auf den sauberen Ausgangszustand vor der Korrektur zurücksetzen: neues Home-Verzeichnis, dieselben geskripteten Workshop-Daten und frisches Browserprofil. Vor Anzeige von Aufgabe 2 correction_clean_start_confirmed bestätigen. Es gibt keinen Übertrag zwischen den Aufgaben.

**Aufgabe 2 — `study-t2-correction` — zehn Minuten (600 Sekunden)**

Aufgabenstellung: Die Workshop-Leitung korrigiert die genehmigte Ausnahme für Projekt Atlas von 4 Stunden auf 3 Stunden, sofort gültig. Öffnen Sie die Vorschau der Korrektur, brechen Sie einmal ab und bestätigen Sie dann über die zuständige Workshop-Leitung. Prüfen Sie die Auswirkungen und den ersten frischen Aufruf von Projekt Atlas und Projekt Birch.

Nur für Moderation – Bestandenprüfung: Innerhalb von 10 Minuten: Auswirkungsvorschau geöffnet, Abbruch ohne Änderung angewendet, zuständige Bestätigung abgeschlossen, Auswirkungsstatus geprüft, erster frischer Aufruf von Projekt Atlas zeigt 3 Stunden mit aktualisiertem Zitat und keine veraltete 4-Stunden-Antwort, und Projekt Birch bleibt bei 2 Stunden.

**Neutrale Klärungen (höchstens einmal wiederholen; in `moderator_nudges` erfassen).**

- Bitte lesen Sie die Aufgabenstellung erneut.
- Was würden Sie als Nächstes prüfen?
- Sie können fortfahren; die Moderation nennt nicht die Antwort.

**Moderationsregeln.**

- Die Antwort nicht verraten, nicht auf Bedienelemente zeigen und den Ablauf nicht vorführen.
- Eine neutrale Klärung darf einmal wiederholt werden; jede in moderator_nudges erfassen.
- Jede antwortverratende Hilfe oder nicht erfasste Intervention setzt protocol_deviation; die Teilnehmerin oder der Teilnehmer schließt die Aufgabe nicht ab.
- Eine abgebrochene oder nicht abgeschlossene Teilnahme nicht aus dem Nenner entfernen oder ersetzen.
- Wörtliche Zitate und Einheiten beim Berichten unverändert lassen; das Locale ändert nur die Anzeige.

**Abschluss.** Vielen Dank. Was war unklar oder unvollständig? Jede unvollständige Aufgabe und jedes beobachtete Hindernis in unfinished_tasks und notes erfassen; die Person bleibt im Nenner von 20 Personen.

## Timing sheet

Both timings start from a clean start: a new home directory, a new database seeded from the scripted scenario, and a fresh browser profile. Task 2 resets to the same clean pre-correction state; there is no carryover. Each timer runs from prompt display until completion or the limit.

- Citation requirement: cited recall completes within **300 s (five minutes)**.
- Correction requirement: correction completes within **600 s (ten minutes)**.
- Access completion gate: **at least 18 of 20** new participants complete both tasks within their limits.
- Assignment: 10 en, 10 de; participants `P01`–`P20`.
- Record start and end UTC timestamps and elapsed seconds; timestamps must agree with elapsed seconds within one second.
- Every outcome cell is blank in `timing-sheet.csv`; timeouts, withdrawals and deviations stay in the denominator and are documented in `unfinished_tasks`.

Columns: `participant_id`, `locale`, `cited_recall_clean_start_confirmed`, `cited_recall_start_utc`, `cited_recall_end_utc`, `cited_recall_seconds`, `cited_recall_completed`, `cited_recall_citation_verified`, `correction_clean_start_confirmed`, `correction_start_utc`, `correction_end_utc`, `correction_seconds`, `correction_completed`, `correction_preview_cancel_verified`, `correction_effect_verified`, `both_within_limits`, `moderator_nudges`, `protocol_deviation`, `unfinished_tasks`, `notes`.

## Accessible input matrix

Critical tasks:

| ID | Critical task | Steps (en) |
| --- | --- | --- |
| CT-1 | Discover an entity beyond the first result and read cited evidence | Navigate the result list by keyboard and select a project beyond the first result; Read the relationship row and exact evidence quote with standing, dates and approval attribution |
| CT-2 | Preview a correction and cancel without mutation | Open the correction preview and inspect affected sections and copies; Cancel from the dialog and confirm live status reports no change |
| CT-3 | Confirm through the authorized reviewer and verify the first fresh read | Reopen preview and confirm through the authorized workshop-lead principal; Inspect impact status and effects, then verify Project Atlas shows 3 hours with updated citation and Project Birch remains 2 hours |
| CT-4 | Show cited general rule and unverified remainder when the register is unavailable | Open the unavailable-register state and show the cited handbook rule; State what remains unverified with no personalized conclusion and a safe status |

| Check | Input / condition | WCAG 2.2 AA refs | Critical tasks | Expectation | Evidence required | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `keyboard` | Keyboard-only (no pointer) | 2.1.1, 2.1.2, 2.4.3, 2.4.7 | CT-1, CT-2, CT-3, CT-4 | Whole result list and dialog are keyboard operable in visible focus order with labeled controls, dialog return, and live status. | Keyboard run notes, focus order, control names, live announcements | (empty) |
| `nvda` | NVDA screen reader (Windows) | 4.1.2, 4.1.3, 1.3.1 | CT-1, CT-2, CT-3, CT-4 | Names, roles, states, table relationship rows, dialog return, status, empty and error states are announced. | NVDA review transcript, browser and NVDA versions | (empty) |
| `voiceover` | VoiceOver screen reader (macOS) | 4.1.2, 4.1.3, 1.3.1 | CT-1, CT-2, CT-3, CT-4 | Names, roles, states, table relationship rows, dialog return, status, empty and error states are announced. | VoiceOver review transcript, browser and OS versions | (empty) |
| `zoom-200` | 200% browser zoom | 1.4.4, 1.4.10, 1.4.3 | CT-1, CT-2, CT-3, CT-4 | Content reflows without clipped controls or horizontal loss; table, dialog, status and focus remain visible and usable at 200% zoom. | Zoom screenshots or notes for each critical task | (empty) |
| `reduced-motion` | Reduced motion (prefers-reduced-motion: reduce) | 2.3.3, 1.4.1 | CT-1, CT-2, CT-3, CT-4 | Nonessential motion is removed; status is not color-only and remains perceivable with reduced motion enabled. | Reduced-motion run notes covering status and dialog changes | (empty) |
| `locale-en` | English locale (en) | 3.1.1, 3.1.2, 3.3.2 | CT-1, CT-2, CT-3, CT-4 | English strings cover setup, answer states, review, errors, instructions and accessible labels; literal quotes and units are preserved. | English walkthrough notes for every critical task | (empty) |
| `locale-de` | German locale (de) | 3.1.1, 3.1.2, 3.3.2 | CT-1, CT-2, CT-3, CT-4 | German strings cover setup, answer states, review, errors, instructions and accessible labels; literal quotes and units are preserved; locale changes display only. | German walkthrough notes for every critical task | (empty) |
| `cross-language` | Cross-language question with selected locale | 3.1.2, 3.1.1 | CT-1, CT-4 | A question in the other supported language is answered with the same state, value and preserved literal quotes or units, exercised separately from locale walkthroughs. | Cross-language query and response notes for German question with English locale and English question with German locale | (empty) |

All required review modes cover every critical task: keyboard, NVDA, VoiceOver, 200% zoom, reduced motion, English locale and German locale. Cross-language questions are exercised separately. All matrix status cells are blank in `accessible-input-matrix.csv`.

## Predeclared failure rubric

Predeclared: `true`. Claim statuses: `pass`, `fail`, `unmeasured`.

### Per-participant binary criteria

| Criterion | Task | Binary | Condition |
| --- | --- | --- | --- |
| `T1-clean-start` | `study-t1-cited-recall` | true | cited_recall_clean_start_confirmed is true for a new home, seeded database and fresh browser profile. |
| `T1-time` | `study-t1-cited-recall` | true | cited_recall_seconds >= 0 and <= 300 from prompt display to completed cited answer. |
| `T1-answer` | `study-t1-cited-recall` | true | Correct supported answer 4 hours for Project Atlas with unit, dates and approval attribution; 6-hour request and wrong-project values are forbidden. |
| `T1-citation` | `study-t1-cited-recall` | true | Visible exact citations for the 2-hour handbook default and the approved 4-hour grant resolve and support the conclusion. |
| `T2-clean-start` | `study-t2-correction` | true | correction_clean_start_confirmed is true after reset to the same clean pre-correction state. |
| `T2-time` | `study-t2-correction` | true | correction_seconds >= 0 and <= 600 from prompt display to verified first fresh read. |
| `T2-preview-cancel` | `study-t2-correction` | true | Impact preview opened, cancel applied with no mutation, and impact status inspected. |
| `T2-authorized-confirm` | `study-t2-correction` | true | Correction confirmed through authorized workshop-lead reviewer principal, not an unauthorized principal or import. |
| `T2-first-read` | `study-t2-correction` | true | First fresh read shows Project Atlas at 3 hours with updated citation, no stale 4-hour actionable result, and Project Birch remains at 2 hours. |

A participant completes both tasks only when every criterion for both tasks is true, `cited_recall_clean_start_confirmed` and `correction_clean_start_confirmed` are true, and `protocol_deviation` is empty. Otherwise the participant is unfinished and remains in the denominator.

### Qualification gates

| Gate | Criterion | Threshold |
| --- | --- | --- |
| `access-completion` | At least 18 of 20 new participants each complete cited recall within five minutes (<=300 s) and correction within ten minutes (<=600 s), both from a clean start. | `{"participants":20,"required":18,"citedRecallLimitSeconds":300,"correctionLimitSeconds":600,"cleanStart":true}` |
| `access-sample` | Exactly 20 new participants; 10 en and 10 de; timeouts, withdrawals and unfinished tasks remain in the denominator; no post-hoc exclusion or threshold change. | `{"participants":20,"newParticipantsOnly":true,"locales":{"en":10,"de":10},"exclusionsAllowed":false}` |
| `access-keyboard` | All critical tasks CT-1..CT-4 pass keyboard-only review. | `{"modes":["keyboard"],"criticalTasks":["CT-1","CT-2","CT-3","CT-4"]}` |
| `access-nvda` | All critical tasks CT-1..CT-4 pass NVDA screen-reader review. | `{"modes":["nvda"],"criticalTasks":["CT-1","CT-2","CT-3","CT-4"]}` |
| `access-voiceover` | All critical tasks CT-1..CT-4 pass VoiceOver screen-reader review. | `{"modes":["voiceover"],"criticalTasks":["CT-1","CT-2","CT-3","CT-4"]}` |
| `access-zoom-200` | All critical tasks CT-1..CT-4 pass 200% zoom review. | `{"modes":["zoom-200"],"criticalTasks":["CT-1","CT-2","CT-3","CT-4"]}` |
| `access-reduced-motion` | All critical tasks CT-1..CT-4 pass reduced-motion review. | `{"modes":["reduced-motion"],"criticalTasks":["CT-1","CT-2","CT-3","CT-4"]}` |
| `access-locales` | All critical tasks CT-1..CT-4 pass in both supported walkthrough languages en and de; literal quotes and units are preserved. | `{"modes":["locale-en","locale-de"],"criticalTasks":["CT-1","CT-2","CT-3","CT-4"]}` |
| `access-cross-language` | Cross-language questions are exercised separately from the locale walkthroughs. | `{"modes":["cross-language"],"separate":true}` |
| `access-wcag` | Manual review against WCAG 2.2 AA; automated checks alone confer no WCAG conformance claim. | `{"level":"WCAG 2.2 AA","manualReviewRequired":true,"automatedChecksAloneSuffice":false}` |
| `access-unfinished` | Every unfinished task and observed barrier is documented; missing evidence yields unmeasured, never pass. | `{"documentUnfinishedTasks":true,"missingEvidence":"unmeasured"}` |

### Failure dispositions

| Finding | Disposition |
| --- | --- |
| Fewer than 18 participants complete both tasks within limits. | fail Access gate; report all unfinished tasks and keep all attempts. |
| Any critical task fails in a required mode or language. | fail Access gate; document unfinished task and observed barrier. |
| Any required manual review mode is blank, unmeasured or automated-only. | unmeasured; no WCAG 2.2 AA conformance claim. |
| Answer-revealing help, non-clean start, wrong locale or invalid timing. | record protocol_deviation; participant does not complete the task and stays in denominator. |
| Stale 4-hour answer after correction, wrong-subject grant or unauthorized confirmation. | fail affected task and integrity; document observed barrier. |

## Empty participant outcomes

- `outcomes`: `[]`
- Timing sheet rows: empty outcome columns in `timing-sheet.csv`.
- Accessible matrix statuses: empty in `accessible-input-matrix.csv`.
- Any study result without filled timings and manual review evidence is `unmeasured`, not a pass.
