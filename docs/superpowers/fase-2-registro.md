# Fase 2 (Motor) — registro de decisões e pendências

Gerado do ledger de execução ao concluir a Fase 2 (merge em main, 2026-12-08). Detalhes técnicos em inglês, como no ledger.

## Decisões (rulings)

- | Pair / task | Shared | Finding | Ruling |
- | T5 x T8 | resumeEnrollment | T5 (accounts) consumes T8 | Ruling: execute T8 before T5 — dependency order — cost: none |
- | T8 x T9 | enqueueStep | T8 enqueues step, T9 defines enqueueStep | Ruling: T8 creates functions/src/jobs/stepQueue.ts with enqueueStep(enrollmentId, stepIndex, at, attempt=0) (injectable enqueuer, writes nextRunAt); T9 consumes it and registers runCadenceStep on the same queue name — avoids circular stub — cost: small file move |
- | T9 x T15 | advancing a step | T15 completeSdrTask must schedule next step / complete | Ruling: T9 exports advanceEnrollment(enrollmentId, now) (schedules next step or completes); T15 consumes |
- | T10 x T11/T12 | handleInbound, onQualifiedEngagement | T10 consumes both | Ruling: execute T12, T11 before T10 |
- | T17 | — | gated on Raquel's answer | Ruling: deferred (not confirmed) — spec §9.1 says accept; Phase 1 skips — cost: LinkedIn-only leads not ingested until she answers |
- Ruling: Enrollment.ownerEmail typed string|null (plan said string) — setCompanyOwner releases to null per Task 1 — cost: consumers must null-check
- Task 2: Ruling: remove single-field composite index interactions(at desc) though plan-mandated — Firestore auto-indexes single fields and CLI rejects it — cost: none
- Ruling: addBusinessHours may return exactly window end (deadline semantics, fine for replyAlert deadlineAt); callers needing an action moment wrap with nextBusinessMoment — cost: none
- Task 4: Ruling: unverified multipart encodings (to/tracking_options JSON strings, attendees_ids) and providerUserId mapping cannot be verified without Unipile credentials — carry into Task 18 as an explicit live smoke-check step (verify against https://{DSN}/api-json + one internal send) — cost if wrong: sends 4xx until PATHS/encoding adjusted in one file
- INCIDENT: running Task 4 fix and Task 6 implementer concurrently made commit 6a8ae5f include Task 6's actionQuota.ts + test. Ruling: no history rewrite (not destructive, both on this branch); Task 6 review diff is built per-path. From now on NO concurrent implementers (skill rule) — only reviewer ∥ implementer.
- Ruling (carry to Task 9): UnipileError code 'bad_response' from a send = the request reached Unipile and likely succeeded → executeStep must treat it as SENT (record SentMessage with null provider id, interaction, advance), never retry — avoids duplicate invites/messages — cost: rare missed send if Unipile actually failed with 2xx-without-id
- Ruling: Task 6 fix round runs concurrently with Task 7 implementer — disjoint files (actionQuota/businessTime vs template/cadences/web), both told to stage explicitly — cost: possible commit mixups, detectable in review diffs
- Ruling (carry to Task 13): enqueue happens after the enroll/resume commit; engineTick adds a sweep: active enrollments with nextRunAt <= now - 30 min and no stepRuns/{id}_{stepIndex} doc → re-enqueue current step at nextBusinessMoment(now) — covers lost enqueues — cost: one query per tick
- Ruling: serialize implementers that run the emulator (port collisions hung a run) — reviewers may run in parallel
- Task 9: implementer DONE_WITH_CONCERNS (commit 61968c7). Rulings on concerns:
- Ruling: running claim <10 min → reschedule same step at claim+10min instead of skip (deviation from carry-ruling B) — avoids false "skipped" while a send is in flight — cost: one extra task per collision
- Ruling: reserveAction gains optional {followUp} skipping spacing for the 2nd action of the same step (profile view → invite) — otherwise always denied — cost: two actions ~seconds apart on LinkedIn
- Ruling: LinkedIn 5xx/network error → release claim + Cloud Tasks retry (accepted) — 5xx usually means not sent — cost: rare duplicate invite
- Ruling: email timeout on last attempt recorded as skipped (accepted, minor) — cost: inaccurate history in rare case
- Ruling: Firestore error before claim on last attempt leaves enrollment active w/o task → covered by Task 13 sweeper (nextRunAt <= now-30min, no stepRun) — cost: up to 30 min + tick delay
- Ruling: requestPhone failure → clear phoneRequestedAt + store phoneRequestError/at, log; next qualified engagement retries — durable record, no silent loss — cost: one extra credit per Apollo failure
- Ruling (plan-mandated): email-only contacts — requestPhone returns Apollo's person id from the sync /people/match response; phone.ts appends it to contact.apolloPersonIds before the webhook can arrive; webhook also falls back to matching by email when the payload carries one — otherwise phones of HubSpot contacts are always dropped — cost: unconfirmed response shape → Task 18
- Ruling (plan-mandated): cap denial must not leave phoneRequestedAt set (clear it in the same flow) so a later engagement retries after the monthly reset; notification already monthly-deduped — cost: repeated reserve attempts while capped
- Ruling: Task 11 returnDate sanity — before today or > 6 months ahead → treated as no date (oooPauseDays) — guards model year guesses — cost: legit long leaves (>6mo) get 7-day pause
- Ruling: Task 11 inbound idempotency via status marker (processing/done) + stored classification/enrollmentId + deterministic interaction/alert ids — cost: more writes per inbound
- Ruling: account-status webhooks bypass webhookEvents dedupe (handleAccountStatus is already transactional/idempotent with deterministic notification ids) — cost: none known
- Ruling: tracking uses the same status-marker pattern as Task 11 (processing/done, deterministic interaction ids, rethrow) so failed onQualifiedEngagement is redelivered without duplicates
- Ruling: sweeper — running claim older than 10 min counts as stale (same as executor); query paginates with a cursor (cap 1000/tick) so non-candidates can't starve it — cost: more reads per tick
- Ruling: answering alert stuck after crash (Minor 1) → engineTick flags answering/reclassifying alerts older than 15 min back to pending with a log; LinkedIn ambiguous resend risk (Minor 2) accepted — cost: rare duplicate manual answer
- Ruling: popup listener includes statuses pending|answering|reclassifying; in-flight statuses render the same modal with actions disabled + "Enviando…"; selected alert id, draft and error live in the parent keyed by alert id — cost: answering alerts stuck after crash show "Enviando…" until Task 13's 15-min release
- Ruling: global errorMessage mapping reverted; only ReplyPopup shows the server message for 'internal' when it isn't "INTERNAL"; server (replyAlerts.ts) user-facing message pt-BR only, raw err logged — server part sent to Task 13 fixer (owns the file)
- Ruling: sweeper treats done+manual run as lost when sdrTasks/{enrollmentId}_{stepIndex}.status != 'open'; executor's done case advances when not manual or task not open (fromStepIndex-guarded) — cost: one extra read per candidate
- Ruling: one fix round on Task 18 implementer covering guide item 14 + gemini catch logs (logger.warn) + seed unipileAccounts for demo alerts + V1/V2 popup fixes (reuse LeadLabel) + cheap guide minors
- Ruling (I-2, provisional, flag to Raquel): inbound is processed as a lead reply only when the contact has an active/paused enrollment or one stopped/finished in the last 90 days; otherwise record a plain "Mensagem recebida" interaction only (no Gemini, phone, pop-up or disqualify) — protects HubSpot customers — cost: a cold lead writing in spontaneously gets no pop-up
- Ruling (I-1): reclassify to automatica reopens the stopped enrollment at its current step (same reopen path as ausencia) — cost: none known
- Ruling (I-3): setCompanyOwner also moves open SdrTasks and pending/escalated replyAlerts of the company's contacts to the new owner and resumes enrollments paused sem_dono; Tarefas gets a master-only "Todos" toggle — cost: more writes per handover
- Ruling (I-4): stop/finish of an enrollment closes its open SdrTask with status 'cancelled' (no history) — cost: none known
- Ruling (Task 17): accept a search hit with hasEmail false only when Apollo's api_search signals a direct phone (has_direct_phone "Yes"); then matchPerson (1 credit, same as e-mail leads — the search result carries no LinkedIn URL/full name/country) and drop if no linkedinUrl or no country; then request the phone right away (phone credit, respects phone cap) since phone is the required second channel — cost: phone credits spent on leads that never engage; if Apollo's field differs, drop (never accept without phone signal)
- Final: parked — N-1 — Ruling: real and worth fixing before merge (small: resume at max(now, original scheduled time)); no second fix wave per process → surfaced to Raquel at finishing with a recommendation to fix — cost if merged unfixed: a lead whose auto-reply is reclassified gets the next step immediately
- Ruling (Task 17 a): any contact created without e-mail requires hit.hasDirectPhone, else not ingested; the phone request fires for every e-mail-less creation
- Ruling (Task 17 b): dry-run check of the phone budget before matchPerson; if full, skip the candidate (no credit spent; a later search finds it again) — cost: candidates deferred while cap is full
- Ruling (Task 17 c): duplicate path re-requests the phone for contacts with email null, phone null and phoneRequestedAt null; no refund on requestPhone failure (Task 12 ruling stands: one extra credit per Apollo failure) — add assertion on phoneSpent

## Pendências menores adiadas

- Task 1: minor (deferred): `void reason` unused param in setCompanyOwner
- Task 1: minor (deferred): CHUNK/commitChunks duplicated companyOwner.ts vs callables.ts
- Task 1: minor (deferred): setCompanyOwner no explicit guard for missing company doc
- Task 1: minor (deferred): test gaps (expired X->Y ingest handover counters; 450 test no counter assert; enrollments >30 IN boundary; disqualified contact enrollment untouched)
- Task 1: minor (deferred): releaseExpiredOwnership one company at a time, pageSize no longer bounds writes
- Task 1: minor (deferred): finishHandover treats any contact/company owner mismatch as interrupted handover (would move company if a per-contact owner path ever exists)
- Task 1: minor (deferred): duplicate hits cost 1-2 extra reads; contact with >CHUNK-2 enrollments loses batch atomicity; contact already owned by new owner not counted (daily recount fixes)
- Task 2: minor (deferred): firestore.indexes.json reformatted existing entries; validation test gaps (limits null/array, non-string start, defaultCadenceId ""); no upper bounds on limits
- Task 2: minor (deferred): firestore.indexes.json formatting drift / stray comma line / no trailing newline (JSON valid, 9 indexes)
- Task 3: minor (deferred): addBusinessHours window-end boundary untested; no DST timezone test; no guard for end<=start / min>max (validated in updateSettingsImpl); ms dropped; negative inputs undocumented
- Task 4: minor (deferred): Retry-After header fallback / DSN with https:// / reconnect expiresOn untested; lead identifiers in error text
- Task 4: minor (deferred): comment block misses api_url/getUserProfile/listUserPosts/commentPost/webhook content-type unconfirmed items; need() hardcodes status 200
- Task 4: minor (deferred): 429 with body-read timeout loses status/retryAfter (becomes timeout)
- Task 6: minor (deferred): weekly doc read for all kinds; maxAttempts 25 needs comment; untyped account snapshot
- Task 6: minor (deferred): concurrency test 20 txns vs maxAttempts 25 — possible flake
- Task 7: minor (deferred): remount clears "Cadência salva" message; setDefaultCadence master gate only tested via unauth wrapper; setDefault vs archive race; hand-written enrollment in test; stray blank lines; no RED for emu test
- Task 7: minor (deferred): editor appends "." to shared errors; fieldset indentation; cadenceName denormalized on enrollments (rename doesn't propagate)
- Task 8: minor (deferred): permission check before tx in enrollContactImpl; resumeAtMs not checked future; ownerless interaction ownerEmail falls back to actor; test gaps (resume permission, auto-enroll counter, trigger wrapper)
- Task 8: minor (deferred): auto-enroll catch-all also swallows transient errors (sweeper in Task 13 covers)
- Task 5: minor (deferred): resumePaused on every ok event / when only one of two channels recovered (engine revalidates at send); providerOf includes("GOOGLE") could misclassify calendar; test gaps (non-master register, non-ok notify ignored, account_status event list, HTTP wrapper); /contas flags via lazy useState (hydration) — Task 9 note: accountForOwner returns only status ok
- Task 5: minor (deferred): hooks.afterStatusWrite test seam in prod signature; malformed WEB_ORIGIN throws raw TypeError; no test for functionUrl throw
- Task 9: minor (deferred): textToHtml URL regex captures trailing punctuation/&quot;; details.suspectedBot overrides field; concurrent test weak asserts; Saturday test doesn't assert no accountUsage; req.data unvalidated; threadWithPrevious with null providerMessageId → Re: without replyTo; sem_dono pause undocumented addition
- Task 12: minor (deferred): hand-rolled phone credit_100 notification duplicates existing path; snap.data() exists guard in webhook tx; 405/500/?token extraction untested; default functionUrl path untested; multi-people & nonexistent contact untested; ownerEmail "" for unowned; no RED run captured
- Task 9: minor (deferred): checkAction/reserveAction separate txns (caps still enforced by reserve)
- Task 12: minor (deferred): notifyPhoneCapReached throw leaves claim set; arrayUnion failure counted as request failure (possible 2nd credit); no RED for wrapper/two-people/unit tests
- Task 11: minor (deferred unless fixed in round 1): today-after-09:00 return → +7d; `process` shadows global; no Gemini timeout; stuck dedupe marker after crash; pause + oooResumes separate writes; doNotContact overwrite; gemini re-reads settings; temperature 0 on Gemini 3; email match limit(1); test gaps (retry, real reply w/o enrollment, OOO while paused)
- Task 10: minor (deferred unless fixed in round 1): TrackingDeps duplicates InboundDeps; extension regex strips .v2; click doc + interaction separate writes; isOwnAddress compares displayName; unknown events not logged; no parallel-delivery test
- Task 11: minor (deferred): ooo_limit notification fires even when enrollment already paused/ended; dangling activeEnrollmentId → loadEnrollment throws; 6-month bound overflow for days 29-31; disqualify-retry test pre-seeds instead of injecting failure
- Task 10: minor (deferred): parallel-duplicate test asserts exactly-once onQualifiedEngagement (possible flake); extension regex strips .v2
- Deferred for final review: phone.ts — throw after claim (e.g. reserveCredits) leaves phoneRequestedAt set → phone request lost on redelivery (Apollo errors already handled)
- Task 13: minor (deferred unless fixed in round 1): escalateAlerts lacks per-alert try/catch; actor "system" vs "sistema"; notifyOverdueTasks limit(1000) truncation; sweeper tests don't run executeStep; weak TDD; accounts.test flake under overlap
- Task 14: minor (deferred): SDR isolation query-level only; fragile error-string compare; no focus trap; scroll state only at mount/scroll; master listener reads all pending; weak TDD
- Task 14: minor (deferred): onRead recreated → ResizeObserver resubscribes; master-opened modal displaced by own alert
- Task 13: minor (deferred): pre-deploy claimed alerts lack claimedAt (n/a — not deployed yet); blocked check outside claim txn (narrow race); releaseStuckAlerts no per-doc try/catch or cursor
- Task 15: minor (deferred): reopen txn failure masks original error; LeadLabel cache never expires (N+1); Tarefas error not cleared on snapshot; no test Todos+channel; no contact link; skipped call no history; JSON formatting
- Task 16: minor (deferred unless fixed in round 1): "em uso" should count non-disconnected accounts; generic refusal says "inscrever" for all actions; no option for archived default cadence; no client validation of spacing/hours ranges; Equipe settings error swallowed; no tests for Equipe/company interactions; per-contact snapshot+getDoc
- Task 16: minor (deferred): cadence-load error shows under Contatos (fine); per-contact history queries (Phase 1) still in core chain; archived default cadence no option; no Equipe columns test; per-contact snapshot+getDoc
- Task 15: minor (deferred): task reopened for an already-passed step if advance fails during a concurrent executor advance (later completion is a noop)
- Task 18: minor (deferred): Get-Random not crypto-secure; webhook secret in notify_url query (existing design); seed not type-checked
- Task 18: minor (deferred): gemini timeout log lacks model id; escalated band shows owner email + domain instead of contact name
- Final: minor (deferred): onContactCreated retry may re-enroll if enrollment ended between commit and retry; deterministic errors retry for the whole window (no event-age check); I-2 window from updatedAt (fragile; endedAt field safer); reopen keeps old owner after handover; reopen loses a prior pause
- Task 17: minor (deferred): import order cosmetic; hasEmail hit w/o match e-mail skips phone dry-run; Apollo outage → one phone credit per re-encounter (bounded by cap)

## Conferência ao vivo

Ver a seção "Conferência ao vivo" em docs/deploy.md.
