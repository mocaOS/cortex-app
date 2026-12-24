# Workshop showcase — user guide

The workshop showcase is a disposable, local demonstration of Cortex correction
and verification. It answers one question:

> How long can the Trailhead project reserve the Main Hall workshop this week?

A handbook says **2 hours**. Trailhead requests **6 hours**. The authorized
reviewer approves **4 hours** through Friday. Later the reviewer corrects that
exception to **3 hours**. A second project, **Kiln bench**, has the same
question and a complete register with no exception, so it gets **2 hours**.

Everything runs in an isolated temporary directory. No API key, token, identity
file, network or live model provider is required, and **no provider is called
by default**.

## Quick start

```sh
# English, local only, remove only the owned demo directory afterwards
cortex showcase --workshop --cleanup

# German display labels (values, quotes and units stay verbatim)
cortex showcase --workshop --locale de --cleanup

# Machine-readable JSON
cortex showcase --workshop --cleanup --json

# Show what refusal looks like when the decision register is unavailable
cortex showcase --workshop --register-unavailable --cleanup

# Explicit consent for the optional scripted external model
cortex showcase --workshop --consent grant --model external:scripted-model-v1 --cleanup --json
```

Options:

| Option | Effect |
|---|---|
| `--workshop` | Select the workshop scenario |
| `--dir <path>` | Use an empty or already owned disposable directory |
| `--locale en\|de` | Switch display labels only; answers, quotes and units stay verbatim |
| `--register-unavailable` | Archive the decision register, show the refusal, then restore it |
| `--consent grant\|decline\|withdraw` | Set explicit consent for optional external processing |
| `--model <id>` | Run `local-deterministic` or `external:scripted-model-v1` |
| `--cleanup` | Remove only the owned workshop directory after the run |
| `--json` | Print machine-readable output |

Without `--dir`, a fresh `cortex-workshop-*` directory is created under
`TMPDIR`. An existing non-empty directory without the ownership marker is
refused (`workshop.store_not_owned`) and never modified. Cleanup removes only
the marked owned directory: siblings survive, and a second cleanup is
idempotent.

## English journey

1. **Setup.** The output shows the real database path
   (`<dataDir>/cortex.db`), the active scope
   (`scope:workshop-project-a`, Trailhead), three distinct principals (author,
   authorized reviewer, reader), both projects (Trailhead shelter and Kiln
   bench), handbook version `v1`, and the independent projector default
   (`24 hours`). It also states that no external provider is called by default,
   external processing needs explicit consent, and no credentials are required.
2. **Read the handbook and request.** The handbook rule says **2 hours**; its
   exact quote is shown and signature-verified. Trailhead requests **6 hours**
   (a request records intent only, never the answer).
3. **Authorize and approve.** The reviewer is distinct from the author and
   reader and is authorized for the project scopes. The reviewer approves the
   **4 hours** grant; the approval is bound to that exact payload.
4. **Resolve Trailhead.** Result: **Supported — Authorized grant — 4 hours**.
   The answer shows the applicable dates, approval attribution, and the verified
   basis with exact quotes: handbook rule, request, and approved grant.
5. **Switch project.** The active scope switches to Kiln bench; any prior
   selection is cleared.
6. **Resolve Kiln.** Result: **Supported — Applicable default — 2 hours**, with
   the handbook quote as its coverage basis.
7. **Preview a correction.** The preview is read-only: nothing is written. It
   lists affected derivations, page freshness, compiled skill checks, handoffs
   and sync copies; shows verified local changes, acknowledged copies and
   unknown/offline copies separately; preserves the independently supported
   projector section; and states that a local certificate does not prove remote
   erasure.
8. **Cancel or submit.** Cancelling writes nothing. A stale preview (changed
   revision, digest, affected version, or archived register) is rejected with
   **0 writes**. Submitting the current preview as the authorized reviewer
   replaces the earlier grant with the approved **3 hours** correction, with
   governed audit order:
   `evidence.record → belief.retract → belief.assert → belief.approve`.
9. **First read with repair paused.** Even with a warm cache and background
   repair paused, the first read answers **3 hours**. Old **4 hours** derived
   guidance is withheld as stale-pending-repair; the other project is withheld
   as wrong-scope; the independent projector quote **"A project may borrow the
   projector for up to 24 hours."** remains visible. Reading writes nothing.
10. **Verify audit.** The signing chain verifies with zero failures.

### Refusal when the register is unavailable

With `--register-unavailable` (or after the register is archived), Trailhead
returns **Partial — Incomplete coverage** with no personalized value. The
general handbook rule (**2 hours**) and the request remain visible, but no
grant answer is inferred; metadata alone never produces a supported grant. The
register is restored afterwards and **4 hours** returns. Archiving the request
document is reversible: unarchiving recovers the same signed bytes and hash.

### Reversing actions

- **Cancel preview** — 0 writes; a later submit is rejected as cancelled.
- **Stale submit** — 0 writes; reload the preview before confirming.
- **Archiving a request** — reversible local archive; unarchive restores the
  original bytes.
- **Permanent forget** — local erasure only; a local certificate never proves
  remote erasure.
- **Cleanup** — removes only the owned directory; a fresh run is isolated.

## German journey (Deutsch)

Die Anzeigesprache ändert nur Beschriftungen — Antworten, Werte, Einheiten und
Zitate bleiben unverändert. `hours` bleibt also `hours`, und das Zitat bleibt
im Originalwortlaut.

1. **Einrichtung.** Angezeigt werden der echte Datenbankpfad
   (`<dataDir>/cortex.db`), der aktive Bereich (`scope:workshop-project-a`,
   Trailhead), drei verschiedene Principals (Verfasser, berechtigte prüfende
   Person, Leser), beide Projekte (**Trailhead-Unterstand**, **Kiln-Werkbank**),
   Handbuchversion `v1` und die unabhängige Projektor-Standardregel
   (`24 hours`). Standardmäßig wird kein externer Anbieter aufgerufen; externe
   Verarbeitung erfordert ausdrückliche Zustimmung; keine Zugangsdaten nötig.
2. **Handbuch und Anfrage lesen.** Die Handbuchregel nennt **2 hours** mit
   exaktem, signaturgeprüftem Zitat. Trailhead beantragt **6 hours** (eine
   Anfrage ist Absicht, nie die Antwort).
3. **Berechtigen und genehmigen.** Die prüfende Person ist von Verfasser und
   Leser verschieden und für die Projektbereiche berechtigt; sie genehmigt die
   **4 hours**-Ausnahme, gebunden an die exakten Nutzdaten.
4. **Trailhead auflösen.** Ergebnis: **Belegt — Berechtigte Ausnahme — 4 hours**
   mit Gültigkeitsdaten, Genehmigungszuordnung und geprüfter Grundlage
   (Handbuchregel, Anfrage, genehmigte Ausnahme) samt exakter Zitate.
5. **Projekt wechseln.** Der aktive Bereich wechselt zu Kiln; eine frühere
   Auswahl wird geleert.
6. **Kiln auflösen.** Ergebnis: **Belegt — Anwendbare Standardregel — 2 hours**
   mit dem Handbuchzitat als Abdeckungsgrundlage.
7. **Korrektur in der Vorschau prüfen.** Die Vorschau ist schreibgeschützt:
   nichts wird geschrieben. Sie zeigt betroffene Ableitungen,
   Seitenaktualität, kompilierte Fertigkeiten, Übergaben und Sync-Kopien;
   getrennte Listen für bestätigte lokale Änderungen, bestätigte Kopien sowie
   unbekannte/Offline-Kopien; der unabhängig belegte Projektor-Abschnitt bleibt
   erhalten; ein lokales Zertifikat belegt keine Löschung auf Remote-Kopien.
8. **Abbrechen oder übermitteln.** Abbrechen schreibt nichts. Eine veraltete
   Vorschau (geänderte Revision, Prüfsumme, betroffene Version oder archiviertes
   Register) wird mit **0 Schreibvorgängen** abgelehnt. Das Übermitteln der
   aktuellen Vorschau durch die berechtigte prüfende Person ersetzt die frühere
   Ausnahme durch die genehmigte **3 hours**-Korrektur in der geführten
   Auditreihenfolge `evidence.record → belief.retract → belief.assert →
   belief.approve`.
9. **Erster Lesevorgang bei pausierter Reparatur.** Auch mit warmem Cache und
   pausierter Hintergrundreparatur lautet die erste Antwort **3 hours**. Alte
   **4 hours**-Hinweise werden als ausstehende Reparatur zurückgehalten; das
   andere Projekt wird als Bereichsfehler zurückgehalten; das unabhängige
   Projektor-Zitat **„A project may borrow the projector for up to 24 hours."**
   bleibt sichtbar. Lesen schreibt nichts.
10. **Audit prüfen.** Die signierte Kette wird ohne Fehler verifiziert.

### Ablehnung ohne Entscheidungsregister

Ist das Entscheidungsregister nicht verfügbar (z. B. mit
`--register-unavailable`), liefert Trailhead **Teilweise — Unvollständige
Abdeckung** ohne persönlichen Wert (**Kein Ergebnis**). Die allgemeine Regel
(**2 hours**) und die Anfrage bleiben sichtbar; aus Metadaten allein wird keine
belegte Ausnahme abgeleitet. Danach wird das Register wiederhergestellt und
**4 hours** erscheint erneut. Das Archivieren einer Anfrage ist umkehrbar:
Nach dem Wiederherstellen sind dieselben signierten Bytes und dieselbe
Prüfsumme vorhanden.

## Optional external model and consent

The walkthrough itself makes **0 provider calls**. Two optional choices are
offered:

- **`local-deterministic`** — needs no consent, makes **0 provider calls**,
  sends nothing, costs **0.00 USD**.
- **`external:scripted-model-v1`** — requires explicit consent; needs no
  credentials; sends the signed files for the active scope (handbook default,
  request, active grant, with exact quotes and byte counts); storage is the
  local database path; measured cost is **1 scripted call, 0 live provider
  calls, 0.00 USD**; undo is **withdraw consent, then remove only the owned
  workshop directory**.

Consent moves through **pending → granted / declined / withdrawn**. Switching
the display language is **not** consent. An external run while pending,
declined or withdrawn fails with `impact.consent_required` (HTTP 400), and a
withdrawn consent blocks later external runs while local runs still work.
Nothing is sent to a live provider; `external:scripted-model-v1` is a local
scripted double.

German consent labels: **Zustimmung zur externen Verarbeitung**, **Nur lokal**,
**Externe Verarbeitung erlaubt**, **Zustimmung widerrufen**.

## Limits

- The shared `cortex showcase` command wiring for `--workshop` is connected
  separately; until then the flow is available through the standalone showcase
  command handler.
- The optional external model is a scripted local double: **0 live provider
  calls**, **0.00 USD**, no credentials and no network. It is not a live model
  price or quality claim.
- The default showcase answers come only from the exact disposable owned
  workshop fixture (its marked directory, database, signed evidence, signed
  register and authorized approval audits). Additional arbitrary records in the
  store do not change the answer; a different database or fixture is refused.
- English and German labels are tested with values, quotes and units kept
  verbatim. Browser/DOM keyboard flows, screen-reader (NVDA/VoiceOver) review,
  200% zoom, reduced motion and human timing are not yet verified here.
- All checks use isolated temporary directories; no user database, live
  provider, network or credential is touched.
