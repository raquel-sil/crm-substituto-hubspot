# CRM StartRH — Fase 2 (Motor) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fazer as cadências andarem sozinhas pelo Unipile. Os SDRs conectam LinkedIn e e-mail, e cadências de modelo fixo (sem IA) disparam e-mail, convite, mensagem e comentário no LinkedIn, respeitando limites e horário comercial. Tarefas manuais vão para a lista do SDR. Aberturas, cliques, aceites e respostas viram eventos em Interações. Cada resposta é classificada pelo Gemini e segue a regra da sua classe: negativa desqualifica, ausência pausa, e resposta real abre o pop-up bloqueante. O telefone só é pedido ao Apollo depois de um engajamento qualificado.

**Architecture:** Mantém a Fase 1:
- **Pastas:** `web/` (Next.js na Vercel) só lê o Firestore; toda escrita passa por Cloud Functions em `functions/`; a regra de negócio pura fica em `functions/src/domain/`; adaptadores com `fetch` injetável ficam em `functions/src/integrations/`.
- **Cadência:** a cadência é versionada. Cada lead inscrito tem um `enrollments/{id}`, e cada etapa é uma tarefa do Cloud Tasks agendada para o horário exato.
- **Execução de uma etapa:** a execução revalida tudo numa transação antes de enviar, reserva cota da conta no Firestore e grava o envio.
- **Entrada de eventos:** webhooks do Unipile e do Apollo entram por endpoints HTTP com segredo, são deduplicados e despachados para manipuladores.

**Tech Stack:** como na Fase 1 (TypeScript 5, Node 22, Next.js 16.5, Firebase Functions v2 com `onTaskDispatched`/`onRequest`/`onSchedule`/`onDocumentCreated`, Firestore, Vitest, emuladores), mais `@google/genai` (Gemini pela Vertex AI, sem chave de API) e a API REST v1 do Unipile.

**Spec:** `docs/superpowers/specs/2026-12-03-crm-startrh-design.md` (fase 2 = §9.1 leads só-LinkedIn, §9.3, §9.4, §10, §11.1, §11.3, §13, §17 item 2).
**Fatos das APIs (ler antes das Tasks 4, 10, 11 e 12):** `docs/superpowers/research/2026-12-07-unipile-apollo-gemini.md`. Os nomes de campos vieram de páginas resumidas: quem implementa confere no OpenAPI do Unipile (`https://{DSN}/api-json`) e marca no relatório o que não conseguiu confirmar.
**Decisões e pendências da Fase 1:** `docs/superpowers/fase-1-registro.md`.

## Global Constraints

- Todas as da Fase 1 continuam: login só `@startrh.io`; master em `config/settings.masterEmails`; só leads do Brasil; clientes não escrevem no Firestore; região `southamerica-east1`; fuso `America/Sao_Paulo`; identificadores em inglês e textos de interface em pt-BR; segredos via `defineSecret`, nunca no repositório nem em log.
- **Envio exclusivamente via Unipile**, sempre pela conta do SDR **dono** do contato (§10). Sem SMTP.
- Convite do LinkedIn vai **sem nota** (contas gratuitas).
- Limites por conta (configuráveis pelo master): convites 15/dia e 80/semana, mensagens 40/dia, comentários 15/dia, visualizações de perfil 80/dia, e-mails 100/dia **(decisão do plano: e-mail e perfil)**. Entre duas ações da mesma conta, espera aleatória de 2 a 8 minutos.
- Ações só em **dias úteis, das 09:00 às 18:00 em America/Sao_Paulo** **(decisão do plano)**. Feriados ficam para depois.
- Nada é enviado para contato com `status: 'desqualificado'`, com `cadenceBlocked` ou com chave em `doNotContact`. Isso é revalidado na hora de cada envio, não só na inscrição.
- Webhooks: o Unipile não assina as requisições, então todo webhook dele traz o header `Unipile-Auth` com o segredo `UNIPILE_WEBHOOK_SECRET` (comparação em tempo constante). O Apollo recebe o segredo `APOLLO_WEBHOOK_TOKEN` na query `?token=`. Em ambos, a resposta é 200 em menos de 30 s e o evento é deduplicado.
- Gemini pela Vertex AI com `@google/genai` (`vertexai: true`, `location: 'global'`), usando a conta de serviço das functions (papel `roles/aiplatform.user`). O modelo fica em `settings.geminiModel` (padrão `gemini-3.8-flash`). Na Fase 2 a IA **só classifica respostas**; mensagens são modelos fixos.
- A Raquel não tem acesso de administrador no computador: nenhum passo de deploy pode exigir instalação no sistema.

## Review Focus

1. **Resposta chega enquanto a próxima etapa já está agendada ou executando**: nada pode sair depois da resposta. Teste na Task 9: `step queued before a reply does not send after the reply`.
2. **O Unipile reentrega o mesmo webhook** (até 5 vezes): um único evento em Interações, um único alerta e um único pedido de telefone. Testes nas Tasks 10 e 11: `duplicate webhook delivery is processed once`.
3. **Cota da conta esgotada ou fora do horário comercial**: a etapa é reagendada para a próxima janela, sem se perder e sem disparar tudo de uma vez quando a janela abre. Testes nas Tasks 6 e 9.
4. **Contato entra na lista de não contatar, ou a empresa troca de dono, no meio da cadência**: a próxima etapa não sai para quem pediu para sair, e sai pela conta do novo dono. Testes nas Tasks 1 e 9.
5. **Mensagem enviada pelo próprio SDR ecoa como `message_received`/`mail_received`** (Unipile envia os dois sentidos): não pode virar "resposta do lead". Teste na Task 11: `own outbound echo is not treated as a reply`.

---

## Pré-requisitos (ação da Raquel, antes da Task 18)

- [ ] No painel do Unipile: anotar o **DSN** (`apiXXX.unipile.com:XXXXX`) e gerar um **token de acesso**.
- [ ] No Google Cloud do projeto: ativar a **Vertex AI API** (no navegador).
- [ ] Confirmar com o Unipile o plano de 10 contas: cada LinkedIn e cada caixa de e-mail contam como uma conta.

---

### Task 1: Contatos acompanham o dono da empresa (pendência I15 da Fase 1)

**Files:**
- Create: `functions/src/services/companyOwner.ts`
- Modify: `functions/src/admin/callables.ts` (`reassignCompanyImpl`), `functions/src/jobs/releaseOwnership.ts`, `functions/src/services/ingest.ts`
- Test: `functions/test/emu/companyOwner.test.ts`

**Interfaces:**
- Produces: `setCompanyOwner(domain: string, newOwner: string | null, now: Date, reason: 'reassign' | 'release' | 'ingest'): Promise<void>`. Esse é o único caminho que troca o dono de uma empresa:
  - grava `ownerEmail` e `ownershipAnchorAt = now`;
  - move para o novo dono os contatos não desqualificados, inclusive os importados do HubSpot (`null` em liberação), em lotes de 400;
  - move o `ownerEmail` das inscrições `active`/`paused` desses contatos (coleção da Task 2);
  - na liberação (`null`), pausa as inscrições ativas com `pauseReason: 'sem_dono'`;
  - ajusta `activeLeadCount` com `countsAsActiveLead`.

A Task 1 roda antes da Task 2: ela consulta `enrollments` pelos campos `contactId`, `status` e `ownerEmail` sem importar o tipo (a coleção ainda vazia devolve zero documentos). A Task 2 depois tipa esse acesso.

Os três chamadores passam a usar `setCompanyOwner`. Na ingestão, a empresa sem dono que recebe um dono move os contatos antigos dela para esse dono.

- [ ] **Step 1: Testes no emulador**:
  - Reatribuir de a para b: todos os contatos não desqualificados ficam com `ownerEmail` b; os desqualificados continuam com a; os contadores ficam `a -= n` e `b += n`.
  - Liberar (`null`) com uma inscrição ativa: o contato fica com `ownerEmail: null` e a inscrição fica `paused` com `pauseReason: 'sem_dono'`.
  - Ingestão em empresa sem dono que já tem contatos importados do HubSpot: esses contatos passam a ter o dono novo.
  - Empresa com 450 contatos: todos movidos, sem estourar o lote.
- [ ] **Step 2:** Run `npm run test:emu` → FAIL.
- [ ] **Step 3:** Implementar e trocar os três chamadores.
- [ ] **Step 4:** Run `npm run test:emu` → PASS (inclusive os testes antigos de reassign, release e ingest).
- [ ] **Step 5:** Commit `feat(ownership): contacts and enrollments follow the company owner`.

---

### Task 2: Tipos, configurações e regras da Fase 2

**Files:**
- Modify: `shared/src/types.ts`, `shared/src/settings.ts`, `firestore.rules`, `firestore.indexes.json`, `functions/src/config.ts`, `functions/src/admin/callables.ts` (validação dos campos novos em `updateSettingsImpl`)
- Test: `functions/test/emu/rules.test.ts`, `functions/test/unit/settings.test.ts`

**Interfaces — Produces (em `shared/src/types.ts`):**
- `UnipileAccount` em `unipileAccounts/{accountId}`: `{ accountId, ownerEmail, provider: 'LINKEDIN' | 'GOOGLE' | 'OUTLOOK' | 'MAIL', status: 'ok' | 'disconnected' | 'connecting', providerUserId: string | null, displayName, nextActionAt: Timestamp | null, updatedAt }`.
- `CadenceChannel = 'email' | 'linkedin_invite' | 'linkedin_message' | 'linkedin_comment' | 'call' | 'task'`.
- `CadenceStep`: `{ channel, delayBusinessDays: number, subject?: string, body: string, threadWithPrevious?: boolean }`. Em `call`/`task`, `body` são as orientações para o SDR.
- `Cadence` em `cadences/{id}`: `{ name, createdBy, status: 'active' | 'archived', currentVersion: number, createdAt, updatedAt }`.
- `CadenceVersion` em `cadences/{id}/versions/{n}`: `{ version: n, steps: CadenceStep[], createdAt }`.
- `Enrollment` em `enrollments/{id}`: `{ contactId, companyDomain, ownerEmail, cadenceId, cadenceName, version, stepIndex, status: 'active' | 'paused' | 'completed' | 'stopped', pauseReason: null | 'ausencia' | 'manual' | 'sem_dono' | 'conta_desconectada' | 'ausencia_limite', resumeAt: Timestamp | null, oooResumes: number, nextRunAt: Timestamp | null, endReason: null | 'concluida' | 'resposta' | 'negativa' | 'manual' | 'nao_contatar', enrolledBy, createdAt, updatedAt }`.
- `Contact` ganha: `linkedinProviderId: string | null`, `activeEnrollmentId: string | null`, `phone: string | null`, `phoneRequestedAt: Timestamp | null`.
- `SentMessage` em `sentMessages/{id}`: `{ channel, accountId, ownerEmail, contactId, enrollmentId, stepIndex, providerMessageId: string | null, trackingId: string | null, chatId: string | null, subject: string | null, sentAt }`.
- `Interaction` em `interactions/{id}`: `{ at, kind: InteractionKind, channel: 'email' | 'linkedin' | 'phone' | 'system', contactId, companyDomain, ownerEmail, enrollmentId: string | null, description, weak: boolean, suspectedBot: boolean }`.
- `InteractionKind = 'email_sent' | 'email_opened' | 'link_clicked' | 'email_replied' | 'invite_sent' | 'invite_accepted' | 'linkedin_message_sent' | 'linkedin_replied' | 'comment_posted' | 'step_skipped' | 'call_task_created' | 'phone_found' | 'phone_not_found' | 'cadence_paused' | 'cadence_resumed' | 'cadence_stopped'`.
- `SdrTask` em `sdrTasks/{id}`: `{ ownerEmail, contactId, companyDomain, enrollmentId, stepIndex, kind: 'call' | 'task', instructions, dueAt, status: 'open' | 'done' | 'skipped', note: string | null, doneAt: Timestamp | null }`.
- `ReplyCategory = 'negativa' | 'ausencia' | 'real' | 'incerta'`.
- `ReplyAlert` em `replyAlerts/{id}`: `{ ownerEmail, contactId, companyDomain, enrollmentId: string | null, channel: 'email' | 'linkedin', accountId, text, subject: string | null, inboundId, chatId: string | null, category: ReplyCategory, status: 'pending' | 'answered' | 'reclassified' | 'phone', deadlineAt, escalatedAt: Timestamp | null, handledBy: string | null, handledAt: Timestamp | null, createdAt }`.
- `Notification.kind` ganha `'account_disconnected' | 'ooo_limit' | 'reply_escalated' | 'reply_received'`.

**`Settings` ganha (com padrões em `DEFAULT_SETTINGS`):**
- `limits: { invitesPerDay: 15, invitesPerWeek: 80, messagesPerDay: 40, commentsPerDay: 15, profileViewsPerDay: 80, emailsPerDay: 100, minSpacingSeconds: 120, maxSpacingSeconds: 480 }`
- `businessHours: { start: '09:00', end: '18:00' }`
- `defaultCadenceId: string | null` (padrão `null`)
- `connectionWaitBusinessDays: 10`
- `oooPauseDays: 7`
- `oooMaxResumes: 2`
- `replyEscalationBusinessHours: 4`
- `botClickMinSeconds: 30`
- `unipileAccountCap: 10`
- `geminiModel: 'gemini-3.8-flash'`

`updateSettingsImpl` valida todos esses campos: inteiros ≥ 1 nos limites, `min ≤ max` no espaçamento, `HH:MM` com `start < end`. `limits` e `businessHours` são substituídos inteiros.

**`firestore.rules` (leitura; escrita continua negada):**
- `cadences/**`, `enrollments`, `interactions`, `sdrTasks`, `replyAlerts`, `sentMessages`: qualquer usuário logado (o time vê tudo, §8).
- `unipileAccounts`: o próprio dono (`resource.data.ownerEmail == email()`) ou o master.
- `accountUsage`, `webhookEvents`: só o master.

**Índices:** `enrollments (ownerEmail, status)`, `interactions (ownerEmail, at desc)`, `interactions (at desc)`, `sdrTasks (ownerEmail, status, dueAt)`, `replyAlerts (ownerEmail, status, createdAt)`, `replyAlerts (status, deadlineAt)`.

**Segredos em `config.ts`:** `UNIPILE_API_KEY`, `UNIPILE_DSN`, `UNIPILE_WEBHOOK_SECRET`, `APOLLO_WEBHOOK_TOKEN`.

- [ ] **Step 1: Testes**:
  - Regras: SDR lê `interactions` e `replyAlerts` de outro SDR; SDR não lê `unipileAccounts` de outro SDR; master lê; ninguém escreve em nenhuma das coleções novas.
  - Unidade: `updateSettingsImpl` rejeita `limits.invitesPerDay: 0` e `businessHours: { start: '18:00', end: '09:00' }`.
- [ ] **Step 2:** Run `npm test` e `npm run test:emu` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS; `npx tsc --noEmit -p functions` e `-p web` limpos.
- [ ] **Step 5:** Commit `feat(shared): phase 2 types, settings and rules`.

---

### Task 3: Calendário de dias úteis

**Files:**
- Create: `functions/src/domain/businessTime.ts`
- Test: `functions/test/unit/businessTime.test.ts`

**Interfaces — Produces** (tudo puro, com o fuso de `settings.timezone` e o horário de `settings.businessHours`):
- `nextBusinessMoment(from: Date, s: Settings): Date`: o próprio `from`, se já estiver dentro da janela; senão, a próxima abertura de janela.
- `addBusinessDays(from: Date, days: number, s: Settings): Date`: soma dias úteis mantendo a hora local e depois aplica `nextBusinessMoment`.
- `addBusinessHours(from: Date, hours: number, s: Settings): Date`: soma horas contando só o tempo dentro da janela.
- `randomSpacingSeconds(s: Settings, rnd?: () => number): number`: valor entre `minSpacingSeconds` e `maxSpacingSeconds`.

- [ ] **Step 1: Testes**:
  - Sexta 17:30 SP + 1 dia útil → segunda 17:30 SP.
  - Sábado 10:00 → `nextBusinessMoment` = segunda 09:00.
  - Quarta 20:00 → quinta 09:00.
  - Terça 16:00 + 4 horas úteis → quarta 11:00.
  - `randomSpacingSeconds` com `rnd = () => 0` → 120; com `() => 0.999` → 480 ou menos.
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar com `Intl.DateTimeFormat`, sem biblioteca nova.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(domain): business-hours calendar`.

---

### Task 4: Adaptador do Unipile

**Files:**
- Create: `functions/src/integrations/unipile.ts`
- Test: `functions/test/unit/unipile.test.ts`

**Interfaces — Produces:**
- `createUnipileClient(dsn: string, apiKey: string, fetchFn?: typeof fetch)`, que devolve:
  - `createHostedAuthLink({ type: 'create' | 'reconnect', providers: string[], name: string, notifyUrl: string, successRedirectUrl: string, failureRedirectUrl: string, reconnectAccount?: string, expiresOn: Date }) → { url }`
  - `getAccount(accountId) → { id, type, status, providerUserId: string | null, name }`
  - `sendEmail({ accountId, to: { identifier, displayName }, subject, bodyHtml, replyTo?: string, trackingLabel: string, idempotencyKey: string }) → { providerMessageId, trackingId }`
  - `getUserProfile(accountId, identifier) → { providerId, publicIdentifier, isRelationship: boolean }`
  - `sendInvitation(accountId, providerId) → { invitationId }`
  - `startChat(accountId, attendeeProviderId, text) → { chatId }`
  - `sendChatMessage(chatId, text) → { messageId }`
  - `listUserPosts(accountId, providerId, limit) → Array<{ socialId, date }>`
  - `commentPost(accountId, socialId, text) → void`
  - `listWebhooks()` e `createWebhook({ name, source, requestUrl, headers: Array<{ key, value }> })`
- `class UnipileError extends Error { status: number; retryAfterSeconds: number | null; code: string | null }`. Rede, não-JSON e HTTP ≠ 2xx viram `UnipileError`. Um 429 lê `retry_after`; um 422 `cannot_resend_yet` vira `code`.
- `type UnipileClient = ReturnType<typeof createUnipileClient>`

O header é `X-API-KEY`, a base é `https://{dsn}/api/v1`, e endpoints e corpos seguem o arquivo de pesquisa. `sendEmail` e `startChat` vão como `multipart/form-data` (`FormData` do Node 22). `tracking_options` leva `{ opens: true, links: true, label }`, e o `Idempotency-Key` vai no header. A chave nunca aparece em mensagens de erro.

- [ ] **Step 1: Testes** com `fetch` falso:
  - cada método monta URL, método, header e corpo esperados;
  - `sendEmail` com `replyTo` manda o campo `reply_to`;
  - 429 com `retry_after: 60` vira `UnipileError` com `retryAfterSeconds: 60`;
  - erro de rede vira `UnipileError` sem a chave na mensagem.
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(unipile): REST client`.

---

### Task 5: Conexão das contas dos SDRs e registro dos webhooks

**Files:**
- Create: `functions/src/services/accounts.ts`, `functions/src/http/unipileAccountNotify.ts`, `web/src/app/(app)/contas/page.tsx`
- Modify: `functions/src/index.ts`, `web/src/components/Nav.tsx` (item "Minhas contas" para todos)
- Test: `functions/test/emu/accounts.test.ts`

**Interfaces — Produces:**
- Callable `createConnectLink({ provider: 'LINKEDIN' | 'EMAIL', reconnectAccountId?: string })`:
  - qualquer usuário logado;
  - `name = <email do SDR>`;
  - EMAIL usa `providers: ['GOOGLE']`;
  - o link vale 1 hora;
  - devolve `{ url }`.
- `onRequest` `unipileAccountNotify` (o `notify_url`, com `?token=UNIPILE_WEBHOOK_SECRET`):
  - recebe `{ status, account_id, name }`;
  - grava `unipileAccounts/{account_id}` com `ownerEmail = name` (só se `name` for um `users/{email}` existente) e `status: 'ok'`;
  - completa `providerUserId` via `getAccount`.
- `handleAccountStatus(accountId: string, rawStatus: string, now: Date): Promise<void>`, chamado pela Task 10:
  - `CREDENTIALS | ERROR | STOPPED | DELETED` → `disconnected`;
  - `OK | RECONNECTED | CREATION_SUCCESS | SYNC_SUCCESS` → `ok`;
  - `CONNECTING` → `connecting`.
  - Ao virar `disconnected`: notifica o dono e os masters com `account_disconnected` ("Sua conta do LinkedIn desconectou; reconecte em Minhas contas").
  - Ao voltar para `ok`: retoma as inscrições do dono pausadas com `pauseReason: 'conta_desconectada'`, via `resumeEnrollment` da Task 8.
- `recomputeChannelsConnected(ownerEmail)`: `users.channelsConnected = existe conta LINKEDIN ok && existe conta de e-mail ok`.
- `accountForOwner(ownerEmail, kind: 'email' | 'linkedin'): Promise<UnipileAccount | null>`.
- Callable `registerUnipileWebhooks()`, só master:
  - cria, se ainda não existirem (pelo `name`), os webhooks `crm-messaging`, `crm-users`, `crm-account-status`, `crm-email` e `crm-email-tracking`;
  - todos apontam para a URL de `unipileWebhook` (Task 10);
  - headers: `Content-Type: application/json` e `Unipile-Auth: <segredo>`;
  - eventos: `email` → `mail_received`, `mail_sent`; `email_tracking` → `mail_opened`, `mail_link_clicked`; `users` → `new_relation`; `messaging` → `message_received`; `account_status` → todos.
- Tela **Minhas contas**: botões "Conectar LinkedIn" e "Conectar e-mail", status de cada conta e "Reconectar" quando desconectada.

- [ ] **Step 1: Testes no emulador** (Unipile falso):
  - O notify cria a conta para o SDR certo e põe `channelsConnected` em true quando há LinkedIn e e-mail `ok`.
  - Notify com `name` desconhecido não grava nada; notify sem token devolve 403.
  - `handleAccountStatus('acc1', 'CREDENTIALS')` marca `disconnected`, notifica dono e master, e `channelsConnected` vira false.
  - `registerUnipileWebhooks` chamado duas vezes cria 5 webhooks, não 10.
- [ ] **Step 2:** Run `npm run test:emu` → FAIL.
- [ ] **Step 3:** Implementar (a tela não tem teste automatizado; `npm run build -w web` precisa passar).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(accounts): connect Unipile accounts and register webhooks`.

---

### Task 6: Cota e espaçamento por conta

**Files:**
- Create: `functions/src/services/actionQuota.ts`
- Test: `functions/test/emu/actionQuota.test.ts`

**Interfaces — Produces:**
- `type ActionKind = 'invite' | 'message' | 'comment' | 'profile_view' | 'email'`
- `reserveAction(accountId: string, kind: ActionKind, now: Date): Promise<{ allowed: true } | { allowed: false; retryAt: Date }>`. Faz tudo numa transação sobre `accountUsage/{accountId}_{YYYY-MM-DD}` e `accountUsage/{accountId}_{YYYY-Www}` (semana ISO, só para convites) e sobre `unipileAccounts/{accountId}.nextActionAt`:
  - Se `now < nextActionAt`, nega com `retryAt = nextActionAt`.
  - Se a cota do dia estourou, nega com `retryAt` = abertura da janela do próximo dia útil.
  - Se a cota da semana estourou, nega com `retryAt` = segunda seguinte na abertura.
  - Se permite, incrementa o contador e grava `nextActionAt = now + randomSpacingSeconds`.
- E-mail usa o próprio contador, mas também respeita o espaçamento.

- [ ] **Step 1: Testes no emulador**:
  - O 16º convite do dia é negado com `retryAt` no próximo dia útil às 09:00.
  - O 81º convite da semana é negado com `retryAt` na segunda às 09:00.
  - Duas reservas em `Promise.all` na mesma conta: uma passa e a outra é negada pelo espaçamento.
  - `concurrent reservations never exceed the daily cap`: 20 reservas concorrentes de convite com espaçamento zerado → no máximo 15 permitidas.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(quota): per-account LinkedIn and email quotas with spacing`.

---

### Task 7: Cadências (modelos fixos) e editor

**Files:**
- Create: `functions/src/domain/template.ts`, `functions/src/services/cadences.ts`, `web/src/app/(app)/cadencias/page.tsx`, `web/src/app/(app)/cadencias/[id]/page.tsx`, `web/src/components/CadenceEditor.tsx`
- Modify: `functions/src/index.ts`, `web/src/components/Nav.tsx` (item "Cadências")
- Test: `functions/test/unit/template.test.ts`, `functions/test/emu/cadences.test.ts`, `web/src/components/CadenceEditor.test.tsx`

**Interfaces — Produces:**
- `renderTemplate(text: string, vars: TemplateVars): string`.
  - `TemplateVars = { primeiro_nome, nome, empresa, cargo, sdr_nome }`.
  - Sintaxe: `{{primeiro_nome}}`.
  - Variável vazia vira `''`.
  - Variável desconhecida faz `validateTemplate(text)` lançar o erro `Variável desconhecida: {{x}}`.
- Callable `createCadence({ name, steps })`: qualquer SDR; cria a versão 1.
- Callable `updateCadence({ cadenceId, name?, steps? })`: só o criador ou o master. `steps` novos criam a versão `currentVersion + 1`; inscrições existentes ficam na versão delas.
- Callable `archiveCadence({ cadenceId })`: criador ou master.
- Callable `setDefaultCadence({ cadenceId | null })`: master; grava `settings.defaultCadenceId`.
- Validação dos passos:
  - entre 1 e 12 passos;
  - `delayBusinessDays` inteiro de 0 a 30;
  - `email` exige `subject` e `body`;
  - `linkedin_invite` ignora `body`, porque o convite vai sem nota;
  - `linkedin_message` e `linkedin_comment` exigem `body` (comentário com até 1250 caracteres);
  - `threadWithPrevious` só vale em `email` que tenha algum `email` antes.
- Telas:
  - Lista de cadências, com marca "Padrão do rodízio".
  - Editor com passos em ordem: canal, atraso em dias úteis, assunto, corpo e "Responder na mesma conversa do e-mail anterior".
  - O editor mostra as variáveis disponíveis e uma prévia renderizada com dados de exemplo.

- [ ] **Step 1: Testes**:
  - `renderTemplate('Oi {{primeiro_nome}}, tudo bem na {{empresa}}?', …)` dá o texto esperado.
  - Variável desconhecida lança o erro em pt-BR.
  - Editar os passos cria a versão 2 e uma inscrição na versão 1 continua apontando para ela.
  - SDR que não é o criador recebe `permission-denied` ao editar.
  - O editor (web) manda só passos válidos e mostra o erro do servidor.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS; `npm run build -w web` OK.
- [ ] **Step 5:** Commit `feat(cadences): versioned fixed-template cadences and editor`.

---

### Task 8: Inscrição em cadência

**Files:**
- Create: `functions/src/services/enrollment.ts`, `functions/src/triggers/onContactCreated.ts`
- Modify: `functions/src/index.ts`
- Test: `functions/test/emu/enrollment.test.ts`

**Interfaces — Produces:**
- `type EnrollRefusal = 'blocked' | 'disqualified' | 'dnc' | 'no_owner' | 'already_enrolled' | 'no_channel_for_cadence' | 'archived_cadence'`
- `enrollContact(contactId, cadenceId, actorEmail, now): Promise<{ enrollmentId } | { refused: EnrollRefusal }>`, numa transação:
  - Recusa contato com `cadenceBlocked`, desqualificado, em `doNotContact`, sem dono ou com `activeEnrollmentId`.
  - Recusa cadência cujos passos de envio são todos de canais que o contato não tem: só e-mail e o contato sem e-mail, ou só LinkedIn e o contato sem LinkedIn.
  - Cria a inscrição em `stepIndex: 0`, com `nextRunAt = addBusinessDays(now, steps[0].delayBusinessDays)`.
  - Grava `contact.activeEnrollmentId`, incrementa `company.activeCadenceCount` e enfileira o passo (Task 9).
- `pauseEnrollment(id, reason, actorEmail, now, resumeAt?)`, `resumeEnrollment(id, actorEmail, now)` e `stopEnrollment(id, endReason, actorEmail, now)`. Toda saída de `active`, e toda volta para `active`, grava uma interação `cadence_*`. Ao terminar:
  - limpa `activeEnrollmentId`;
  - decrementa `activeCadenceCount`;
  - grava `company.ownershipAnchorAt = now`, para os 90 dias de posse contarem a partir do fim da última cadência **(decisão do plano)**.
- Callables `enrollContactCallable`, `pauseEnrollmentCallable`, `resumeEnrollmentCallable` e `stopEnrollmentCallable`: só o dono do contato ou o master (§8).
- `onDocumentCreated('contacts/{id}')`: se `source !== 'hubspot'` e `settings.defaultCadenceId` existe, chama `enrollContact` com `actorEmail: 'sistema'`. Recusas não lançam erro e ficam registradas em log.

- [ ] **Step 1: Testes no emulador**:
  - Contato novo do Apollo com cadência padrão → inscrição `active` e `activeCadenceCount` 1.
  - Contato `exterior` → `blocked`; contato em `doNotContact` → `dnc`.
  - Segunda inscrição → `already_enrolled`.
  - Contato sem e-mail em cadência só de e-mail → `no_channel_for_cadence`.
  - SDR que não é dono chamando o callable → `permission-denied`; master pode.
  - `stopEnrollment` zera `activeEnrollmentId`, decrementa o contador e atualiza a âncora.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar. O enfileiramento é injetável nos testes, como `domainJobs` faz.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(enrollment): enroll, pause, resume and stop with auto-enroll`.

---

### Task 9: Execução das etapas

**Files:**
- Create: `functions/src/jobs/cadenceStep.ts`, `functions/src/services/stepActions.ts`, `functions/src/services/sdrTasks.ts`, `functions/src/services/interactions.ts`, `functions/src/domain/interactionText.ts`
- Modify: `functions/src/index.ts`
- Test: `functions/test/emu/cadenceStep.test.ts`, `functions/test/unit/interactionText.test.ts`

**Interfaces — Produces:**
- `onTaskDispatched` `runCadenceStep`, com payload `{ enrollmentId, stepIndex, attempt }`, `retryConfig.maxAttempts: 3` e `timeoutSeconds: 120`.
- `enqueueStep(enrollmentId, stepIndex, at: Date, attempt = 0)`: enfileira com `scheduleTime` e grava `enrollment.nextRunAt`.
- `executeStep(payload, unipile: UnipileClient, now): Promise<'sent' | 'skipped' | 'rescheduled' | 'waiting' | 'manual' | 'noop'>`, nesta ordem:
  1. Lê inscrição, contato, versão e passo. Se a inscrição não está `active` ou `stepIndex` é diferente → `noop`.
  2. Revalida desqualificado, `cadenceBlocked` e `doNotContact`. Se algum vale → `stopEnrollment(…, 'nao_contatar')` → `noop`.
  3. Fora do horário comercial → reagenda para `nextBusinessMoment` → `rescheduled`.
  4. Pega a conta do dono para o canal (`accountForOwner`). Sem conta ok → `pauseEnrollment(…, 'conta_desconectada')` → `waiting`.
  5. Trava de idempotência: `stepRuns/{enrollmentId}_{stepIndex}` criado com `create()`; se já existe como `done`, só avança.
  6. Executa a ação por canal:
     - **email:** se o contato não tem e-mail → `skipped`. Senão `reserveAction('email')` → `sendEmail` com `trackingLabel = enrollmentId:stepIndex` e `idempotencyKey = enrollmentId:stepIndex`. Com `threadWithPrevious`, usa `replyTo` do último `SentMessage` de e-mail dessa inscrição e assunto `Re: <assunto anterior>`.
     - **linkedin_invite:** sem LinkedIn → `skipped`. Resolve `linkedinProviderId` uma vez (com `reserveAction('profile_view')`) e guarda no contato. Se já há relação → `skipped` com interação "Já era conexão". Senão `reserveAction('invite')` → `sendInvitation`.
     - **linkedin_message:** exige relação, por `getUserProfile` ou pelo `invite_accepted` registrado.
       - Sem relação e dentro de `connectionWaitBusinessDays` desde o convite → reagenda +1 dia útil → `waiting`.
       - Sem relação depois desse prazo → `skipped`.
       - Com relação: `reserveAction('message')` → `startChat`.
     - **linkedin_comment:** `listUserPosts(…, 5)`. Sem post nos últimos 30 dias → `skipped`. Senão `reserveAction('comment')` → `commentPost` no mais recente.
     - **call / task:** cria um `SdrTask` com `dueAt = now` → `manual`. A cadência só avança quando o SDR conclui ou pula (Task 15).
  7. Cota negada → reagenda para `retryAt` → `rescheduled`, sem marcar o passo.
  8. Depois de enviar: grava o `SentMessage` e a interação (`email_sent`, `invite_sent`, `linkedin_message_sent` ou `comment_posted`), marca `stepRuns` como `done` e agenda o próximo passo com `addBusinessDays(now, next.delayBusinessDays)`. Se não há próximo → `stopEnrollment(…, 'concluida')`, status `completed`.
  9. Todo texto passa por `renderTemplate`, com `sdr_nome` vindo de `users/{owner}.name`.
- `UnipileError` 429 ou `cannot_resend_yet` → reagenda para `retryAfter` ou +1 hora útil. Outros erros relançam para a retentativa do Cloud Tasks. Na última tentativa: interação `step_skipped` com o motivo, e segue para o próximo passo.
- `recordInteraction(input: Omit<Interaction, 'at' | 'description'> & { at: Date; details: InteractionDetails }): Promise<string>`. A descrição vem de `describeInteraction(kind, details)`.
- `describeInteraction`: textos exatos em pt-BR, com os exemplos do §13.1:
  - `email_opened` (nº 3, cadência "Varejo") → `Abriu o e-mail 3 da cadência Varejo`
  - `link_clicked` (link `case-de-sucesso`, nº 2) → `Clicou no link case-de-sucesso do e-mail 2`
  - `link_clicked` com `suspectedBot` → `Possível clique automático no link case-de-sucesso do e-mail 2`
  - `invite_accepted` → `Aceitou o convite de conexão no LinkedIn`
  - `linkedin_replied` → `Respondeu no LinkedIn`
  - `email_replied` → `Respondeu por e-mail`
  - `phone_found` → `Telefone obtido pelo Apollo`
  - O "nº do e-mail" conta só os passos de e-mail da cadência, a partir de 1.

- [ ] **Step 1: Testes** (Unipile falso, enfileiramento injetado, relógio fixo numa terça às 10:00 SP):
  - E-mail sai com `trackingLabel` e grava `SentMessage`, interação e próximo passo agendado.
  - `step queued before a reply does not send after the reply`: a inscrição vira `stopped` entre o enfileiramento e a execução → `noop`, nenhuma chamada ao Unipile.
  - Contato posto em `doNotContact` depois da inscrição → nada enviado, inscrição `stopped` com `nao_contatar`.
  - Empresa reatribuída de a para b no meio → o passo seguinte usa a conta de b.
  - Sábado → `rescheduled` para segunda 09:00.
  - Cota de convites esgotada → `rescheduled` para o `retryAt`, passo não marcado.
  - Mesmo payload executado duas vezes → um único envio.
  - Convite para quem já é conexão → `skipped` e o próximo passo agendado.
  - Mensagem sem relação no 3º dia útil → `waiting`; no 11º → `skipped`.
  - Comentário sem post recente → `skipped`.
  - Passo `call` → `SdrTask` aberto e nenhum próximo passo agendado.
  - Último passo → inscrição `completed` e `activeCadenceCount` decrementado.
  - Os textos de `describeInteraction` acima, exatamente.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(engine): cadence step executor`.

---

### Task 10: Recepção dos webhooks do Unipile e rastreamento

**Files:**
- Create: `functions/src/http/unipileWebhook.ts`, `functions/src/services/tracking.ts`, `functions/src/domain/clickFilter.ts`
- Modify: `functions/src/index.ts`
- Test: `functions/test/emu/unipileWebhook.test.ts`, `functions/test/unit/clickFilter.test.ts`

**Interfaces — Produces:**
- `onRequest` `unipileWebhook`:
  - `Unipile-Auth` diferente do segredo → 401.
  - Dedupe com `webhookEvents/{chave}` via `create()`. A chave vem de `event_id`; sem ele, do hash de `source + event + email_id/message_id/account_id + date`. Evento repetido → 200 sem efeito.
  - Despacha pelo campo do corpo (`event`, ou o objeto `AccountStatus`) e responde 200.
- Roteamento:
  - `mail_opened` → `onEmailOpened`: interação `email_opened`, `weak: true`. Acha a inscrição e o passo pelo `label`.
  - `mail_link_clicked` → `onLinkClicked`: interação `link_clicked`. O rótulo do link é o último segmento do caminho da URL, sem extensão, ou o domínio se não houver caminho. `suspectedBot` vem de `isLikelyBotClick`. Clique não suspeito chama `onQualifiedEngagement(contactId, 'link_click')` (Task 12).
  - `new_relation` → `onInvitationAccepted`: acha o contato por `linkedinProviderId`, ou por `linkedinSlug == user_public_identifier`, entre os contatos de um dono cuja conta é `account_id`. Grava a interação `invite_accepted` e chama `onQualifiedEngagement(…, 'invite_accepted')`.
  - `mail_received` e `message_received` → `handleInbound` (Task 11).
  - `mail_sent` → ignorado (os envios já são gravados na Task 9).
  - account status → `handleAccountStatus` (Task 5).
- `isLikelyBotClick({ clickAt, sentAt, recentClicks: Array<{ url, at }> }, s): boolean`. É robô quando:
  - `clickAt - sentAt < botClickMinSeconds`; ou
  - houve 2 ou mais URLs diferentes clicadas em até 5 s no mesmo e-mail.
  - Cliques ficam em `sentMessages/{id}/clicks/{autoId}`.

- [ ] **Step 1: Testes**:
  - Sem header ou com header errado → 401.
  - `duplicate webhook delivery is processed once`: o mesmo `mail_opened` duas vezes → uma interação.
  - Abertura → interação `weak: true` com o texto exato.
  - Clique 10 s após o envio → `suspectedBot: true`, sem pedido de telefone.
  - Clique 5 minutos após o envio → pedido de telefone chamado uma vez.
  - Dois links diferentes em 2 s → o segundo é `suspectedBot`.
  - `new_relation` → `invite_accepted` no contato certo.
  - Payload de status com `{ AccountStatus: { account_id, message: 'CREDENTIALS' } }` → `handleAccountStatus` chamado.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(webhooks): Unipile webhook receiver and engagement tracking`.

---

### Task 11: Classificação de respostas e regras de cada classe

**Files:**
- Create: `functions/src/integrations/gemini.ts`, `functions/src/services/inbound.ts`, `functions/src/domain/replyRules.ts`
- Modify: `functions/package.json` (`@google/genai`), `functions/build.mjs` (externo, se preciso)
- Test: `functions/test/unit/replyRules.test.ts`, `functions/test/unit/gemini.test.ts`, `functions/test/emu/inbound.test.ts`

**Interfaces — Produces:**
- `createReplyClassifier(generate?: (prompt: string, schema: object) => Promise<string>)` → `classify({ text, subject }): Promise<{ category: ReplyCategory; returnDate: string | null }>`.
  - Por padrão usa `@google/genai` com `vertexai: true`, `location: 'global'`, o modelo `settings.geminiModel`, `responseMimeType: 'application/json'` e `responseSchema` `{ category: enum, returnDate: 'YYYY-MM-DD' | null }`.
  - O prompt (pt-BR) define:
    - **negativa:** "não tenho interesse", "me remova", "pare de enviar";
    - **ausência:** férias, fora do escritório, licença, resposta automática de ausência; extrai a data de retorno se houver;
    - **real:** qualquer outra coisa, inclusive pergunta, "fale com fulano" ou só "ok";
    - **incerta:** quando não dá para saber.
  - JSON inválido ou erro do modelo → `{ category: 'incerta', returnDate: null }`.
- `decideReplyAction(category, enrollment: Enrollment | null, now, s): ReplyDecision`. É pura e retorna um destes:
  - `{ kind: 'disqualify' }` para `negativa`.
  - `{ kind: 'pause_ooo'; resumeAt }`:
    - `resumeAt` = `returnDate` às 09:00, ou `addBusinessDays(now, s.oooPauseDays)` se não houver data;
    - só quando `enrollment.oooResumes < s.oooMaxResumes`.
  - `{ kind: 'pause_ooo_limit' }` na 3ª ausência: a cadência pausa sem data e o SDR é notificado.
  - `{ kind: 'real' }` para `real` e `incerta` (incerta é tratada como real, §13.2).
- `handleInbound(evt: { channel: 'email' | 'linkedin'; accountId; inboundId; fromIdentifier; text; subject?; chatId?; inReplyTo?; senderIsAccountOwner: boolean }, deps, now)`:
  1. Ignora se `senderIsAccountOwner` (eco do próprio SDR).
     - E-mail: o remetente é o e-mail da própria conta.
     - LinkedIn: `account_info.user_id === sender.attendee_provider_id`.
  2. Acha o contato pelo e-mail do remetente em minúsculas, ou pelo `linkedinProviderId`. Sem contato → ignora e registra em log.
  3. Dedupe `inbound/{channel}_{inboundId}` via `create()`.
  4. Classifica e aplica a decisão:
     - **disqualify:** `stopEnrollment(…, 'negativa')`; contato `desqualificado` e `cadenceBlocked: 'nao_contatar'`; chaves em `doNotContact` com `reason: 'negativa'`; `recomputeCompanyFlags`; interação "Respondeu …" e "Desqualificado por resposta negativa".
     - **pause_ooo:** `pauseEnrollment(…, 'ausencia', resumeAt)` e `oooResumes + 1`. O agendado da Task 13 retoma.
     - **pause_ooo_limit:** pausa com `ausencia_limite` e notifica o dono com `ooo_limit`.
     - **real:** `stopEnrollment(…, 'resposta')`; interação `email_replied` ou `linkedin_replied`; `onQualifiedEngagement(…, 'reply')`; cria o `ReplyAlert` `pending` com `deadlineAt = addBusinessHours(now, s.replyEscalationBusinessHours)`; notifica o dono com `reply_received`.
- O pedido de telefone (§9.4) acontece também em resposta negativa? **Não** **(decisão do plano)**: só em `real`/`incerta`.

- [ ] **Step 1: Testes**:
  - Unidade `decideReplyAction`: todas as classes; a 3ª ausência → `pause_ooo_limit`; ausência sem data → +7 dias úteis.
  - Unidade do classificador: a resposta do modelo `{"category":"ausencia","returnDate":"2027-01-12"}` é repassada; texto não-JSON → `incerta`.
  - Emulador:
    - Resposta negativa por e-mail → inscrição `stopped`, contato desqualificado, `doNotContact/email:…` criado, nenhum alerta.
    - Resposta real no LinkedIn → alerta `pending` com `deadlineAt` e inscrição `stopped`.
    - `own outbound echo is not treated as a reply`: `senderIsAccountOwner` → nada muda.
    - O mesmo `inboundId` duas vezes → um alerta.
    - Ausência com retorno em 12/01 → `paused` com `resumeAt` 12/01 09:00.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar. A Task 10 passa a chamar `handleInbound` com os campos mapeados de `mail_received` e `message_received`.
- [ ] **Step 4:** Run → PASS; `npm run build -w functions` gera o bundle com `@google/genai`.
- [ ] **Step 5:** Commit `feat(replies): Gemini reply classification and class rules`.

---

### Task 12: Telefone sob engajamento

**Files:**
- Create: `functions/src/services/phone.ts`, `functions/src/http/apolloPhoneWebhook.ts`
- Modify: `functions/src/integrations/apollo.ts` (`requestPhone`), `functions/src/index.ts`
- Test: `functions/test/emu/phone.test.ts`, `functions/test/unit/apollo.test.ts`

**Interfaces — Produces:**
- `apollo.requestPhone({ apolloPersonId?: string; email?: string }, webhookUrl): Promise<void>`. Chama `POST /people/match` com `reveal_phone_number=true` e `webhook_url`. A resposta síncrona não traz telefone.
- `onQualifiedEngagement(contactId, reason: 'link_click' | 'invite_accepted' | 'reply', now)`:
  - Numa transação, só segue se `phoneRequestedAt == null && phone == null`; grava `phoneRequestedAt`.
  - Depois chama `reserveCredits('phone')`. Se negado, registra em log e notifica os masters (`credit_100`, já existente).
  - Depois chama `requestPhone` com `webhookUrl = <URL de apolloPhoneWebhook>?token=<segredo>`.
  - Sem `apolloPersonId`, usa o e-mail. Sem nenhum dos dois, não faz nada.
- `onRequest` `apolloPhoneWebhook`:
  - Token errado → 403.
  - Para cada `people[]`, acha o contato pelo `apolloPersonIds` contendo `id`.
  - Grava `phone` com o primeiro `sanitized_number` (prefere celular) e a interação `phone_found`. Sem número → `phone_not_found`.
  - É idempotente: não sobrescreve um telefone já gravado.

- [ ] **Step 1: Testes**:
  - Dois engajamentos seguidos → `requestPhone` chamado uma vez e um crédito de telefone reservado.
  - O webhook grava o telefone e a interação "Telefone obtido pelo Apollo".
  - Token errado → 403.
  - O mesmo webhook duas vezes → uma interação.
  - Contato da HubSpot sem `apolloPersonId`, com e-mail → `requestPhone` recebe o e-mail.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(phone): request phone on qualified engagement`.

---

### Task 13: Ações do pop-up, repasse ao master e retomada de pausas

**Files:**
- Create: `functions/src/services/replyAlerts.ts`, `functions/src/jobs/engineSchedules.ts`
- Modify: `functions/src/index.ts`
- Test: `functions/test/emu/replyAlerts.test.ts`

**Interfaces — Produces** (callables; todas só para o dono do alerta ou o master; alerta que não está `pending` → `failed-precondition` "Este alerta já foi tratado"):
- `answerReplyAlert({ alertId, text })`:
  - E-mail: `sendEmail` com `replyTo: inboundId` e assunto `Re: <assunto>`.
  - LinkedIn: `sendChatMessage(chatId, text)`.
  - Usa a conta `accountId` do alerta. Isso vale mesmo para o master, porque a resposta sai pelo mesmo canal e conta do SDR.
  - Texto vazio → `invalid-argument`.
  - Grava `SentMessage`, `status: 'answered'`, `handledBy` e `handledAt`.
- `reclassifyReplyAlert({ alertId, category: 'negativa' | 'ausencia' | 'automatica' })`:
  - `automatica` = resposta automática sem conteúdo, que só fecha o alerta sem pausar.
  - Aplica a regra da classe pelo `decideReplyAction`.
  - Grava `replyCorrections/{autoId}` com `{ text, from: category, to }` para aprendizado futuro.
  - `status: 'reclassified'`.
- `handleReplyByPhone({ alertId, note })`: `note` vazio → `invalid-argument`; grava a nota em `contacts/{id}/history/{autoId}` com `type: 'call'`; `status: 'phone'`.
- `onSchedule('every 15 minutes')` `engineTick`, que faz três coisas:
  - **(a) Escala alertas:** alertas `pending` com `deadlineAt <= now` e `escalatedAt == null` → `escalatedAt = now` e notificação `reply_escalated` para os masters ("Resposta de X sem retorno há 4 horas úteis").
  - **(b) Retoma ausências:** inscrições `paused` com `pauseReason: 'ausencia'` e `resumeAt <= now` → `resumeEnrollment`, que reagenda o passo atual para `nextBusinessMoment`.
  - **(c) Avisa sobre tarefas manuais atrasadas:** notificação diária ao dono das `SdrTask` em aberto há mais de 1 dia útil, uma vez por dia por SDR.

- [ ] **Step 1: Testes**:
  - Responder por e-mail chama `sendEmail` com `replyTo` e marca `answered`.
  - Outro SDR → `permission-denied`; master → permitido.
  - Reclassificar como negativa → contato desqualificado e correção gravada.
  - "Tratei por telefone" sem nota → `invalid-argument`; com nota → histórico gravado.
  - Alerta vencido → escalado uma vez só, mesmo com dois ticks.
  - Ausência vencida → inscrição volta para `active` e passo enfileirado.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(replies): reply alert actions, escalation and resume ticks`.

---

### Task 14: Pop-up bloqueante de resposta (web)

**Files:**
- Create: `web/src/components/ReplyPopup.tsx`
- Modify: `web/src/app/(app)/layout.tsx`
- Test: `web/src/components/ReplyPopup.test.tsx`

**Comportamento:**
- Escuta em tempo real `replyAlerts` com `ownerEmail == user.email` e `status == 'pending'`, ordenados por `createdAt`. Mostra o primeiro em modal sobre qualquer tela e "1 de N" quando há fila.
- Mostra contato, empresa, canal e a mensagem completa numa área com rolagem. Os botões de ação ficam desabilitados até a rolagem chegar ao fim (`scrollTop + clientHeight >= scrollHeight - 4`). Uma mensagem curta, sem rolagem, já conta como lida.
- Ações:
  - "Responder": campo de texto + enviar → `answerReplyAlert`.
  - "Reclassificar": negativa, ausência ou resposta automática.
  - "Tratei por telefone": nota obrigatória.
- O modal não fecha por Esc, clique fora ou botão de fechar. Ele só some quando o alerta deixa de ser `pending`.
- O master vê, além dos próprios, os alertas com `escalatedAt` preenchido, numa faixa "Respostas sem retorno" no topo, que abre o mesmo modal.

- [ ] **Step 1: Testes** (Firestore mockado):
  - Com um alerta pendente, o modal aparece e "Responder" fica desabilitado até rolar até o fim.
  - Esc não fecha.
  - Enviar resposta vazia mostra "Escreva a resposta".
  - "Tratei por telefone" exige nota.
  - O SDR não vê alertas de outro SDR.
- [ ] **Step 2:** Run `npm test -w web` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS; `npm run build -w web` e `npm run lint -w web` OK.
- [ ] **Step 5:** Commit `feat(web): blocking reply popup`.

---

### Task 15: Telas Interações e Tarefas

**Files:**
- Create: `web/src/app/(app)/interacoes/page.tsx`, `web/src/app/(app)/tarefas/page.tsx`, `functions/src/services/sdrTaskCallables.ts`
- Modify: `web/src/components/Nav.tsx`, `functions/src/index.ts`
- Test: `web/src/app/(app)/interacoes/interacoes.test.tsx`, `functions/test/emu/sdrTasks.test.ts`

**Interfaces — Produces:**
- Callable `completeSdrTask({ taskId, note?, outcome: 'done' | 'skipped' })`:
  - só o dono ou o master;
  - grava `status`, `note` e `doneAt`;
  - ligação concluída grava a nota no histórico do contato;
  - agenda o próximo passo da inscrição pelo atraso dele, ou conclui a cadência.
- **Interações:**
  - lista em tempo real, mais recentes primeiro, 50 por página;
  - filtro "Meus leads" (padrão) / "Todos" e filtro por canal;
  - cada linha traz horário, contato, empresa e descrição;
  - sinal fraco e "possível clique automático" aparecem em cinza.
- **Tarefas:** as tarefas abertas do SDR, por prazo, com as atrasadas destacadas. Botões "Concluir" (nota opcional; obrigatória para ligação) e "Pular".

- [ ] **Step 1: Testes**:
  - Concluir uma tarefa agenda o próximo passo; pular também.
  - Ligação sem nota → `invalid-argument`.
  - Outro SDR → `permission-denied`.
  - Web: "Meus leads" vem marcado e consulta com `ownerEmail`; trocar para "Todos" tira o filtro.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS; build e lint do web OK.
- [ ] **Step 5:** Commit `feat(web): interactions feed and SDR task list`.

---

### Task 16: Cadência na tela da empresa, configurações e equipe

**Files:**
- Create: `web/src/components/EnrollmentPanel.tsx`
- Modify: `web/src/app/(app)/empresas/[domain]/page.tsx`, `web/src/app/(app)/configuracoes/page.tsx`, `web/src/app/(app)/equipe/page.tsx`
- Test: `web/src/components/EnrollmentPanel.test.tsx`, `web/src/app/(app)/configuracoes/configuracoes.test.tsx`

**Comportamento:**
- **Contatos na tela da empresa:**
  - Cada contato mostra a cadência atual, o passo "3 de 8", o status e o motivo da pausa, em pt-BR.
  - Para o dono ou o master: "Inscrever" (escolhe a cadência), "Pausar", "Retomar" e "Encerrar".
  - Recusas de inscrição aparecem em pt-BR. Por exemplo, `no_channel_for_cadence` → "Este contato não tem e-mail nem LinkedIn para os passos dessa cadência".
  - Contato com telefone mostra o número.
  - A seção "Interações" da empresa lista as últimas 20.
- **Configurações** (master) ganha a seção "Motor de cadências":
  - limites por conta e espaçamento;
  - horário comercial;
  - cadência padrão do rodízio;
  - dias de espera por conexão;
  - pausa e retomadas por ausência;
  - horas úteis para repasse ao master;
  - segundos do filtro de robô;
  - modelo do Gemini;
  - botão "Registrar webhooks do Unipile" (`registerUnipileWebhooks`).
- **Equipe:** colunas "LinkedIn" e "E-mail" com o status das contas, e o total "Contas Unipile em uso: N de 10" usando `unipileAccountCap`.

- [ ] **Step 1: Testes**:
  - O painel mostra "Inscrever" só para o dono e o master.
  - A recusa `dnc` mostra a mensagem em pt-BR.
  - Configurações envia só `limits` quando só um limite mudou, e o objeto vai inteiro.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS; build e lint OK.
- [ ] **Step 5:** Commit `feat(web): enrollment controls, engine settings and account status`.

---

### Task 17: Leads só com LinkedIn (§9.1)

**Files:**
- Modify: `functions/src/jobs/apolloAutoSearch.ts`, `functions/src/jobs/domainJobs.ts`, `functions/src/services/ingest.ts`
- Test: `functions/test/emu/ingest.test.ts`, `functions/test/emu/apolloAutoSearch.test.ts`

Hoje um resultado sem `hasEmail` é descartado antes da ingestão (decisão da Task 10 da Fase 1). O §9.1 do design manda aceitar quem tem LinkedIn. **Esta task só roda depois da confirmação da Raquel** (pergunta em aberto). Sem confirmação, o executor registra o adiamento no ledger e segue.

- Resultado com `hasEmail: false` e `linkedinUrl` não vazio → entra sem `matchPerson` e sem gastar crédito.
  - Dados que vêm do próprio resultado da busca: nome, cargo, empresa, LinkedIn e país.
  - O país não vem no resultado? Então o resultado é descartado: a regra de "localização desconhecida fica de fora" (§5) vale aqui também.
- Resultado sem e-mail e sem LinkedIn → continua descartado.

- [ ] **Step 1: Testes**:
  - Resultado sem e-mail, com LinkedIn e país Brasil → contato criado com `email: null` e zero crédito gasto.
  - Sem país → não entra.
  - Na lista de não contatar pelo LinkedIn → `dnc`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar (conferir se a busca do Apollo devolve o país no resultado; se não devolver, registrar e não aceitar).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(ingest): accept LinkedIn-only leads`.

---

### Task 18: Guia de deploy, dados de exemplo e roteiro de teste

**Files:**
- Modify: `docs/deploy.md`, `functions/scripts/seed.ts`

- `docs/deploy.md` (pt-BR, sem admin), com estes passos:
  - novos segredos `UNIPILE_API_KEY`, `UNIPILE_DSN` (sem `https://`), `UNIPILE_WEBHOOK_SECRET` (gerar uma senha longa) e `APOLLO_WEBHOOK_TOKEN`;
  - ativar a Vertex AI API e dar `Vertex AI User` à conta de serviço das functions;
  - depois do deploy, entrar como master e clicar "Registrar webhooks do Unipile";
  - cada SDR conecta LinkedIn e e-mail em "Minhas contas";
  - criar a primeira cadência e marcá-la como padrão;
  - **roteiro de teste com uma conta interna:** inscrever um contato que é um e-mail e LinkedIn de alguém do time, e conferir envio, abertura, clique, aceite, resposta, pop-up e telefone.
  - Explicar que nada sai antes de haver cadência padrão ou inscrição manual.
- `seed.ts` ganha uma cadência de exemplo com 7 passos, uma inscrição, interações, uma `SdrTask` aberta e um `ReplyAlert` pendente para o master. Assim o roteiro no navegador com emuladores mostra Cadências, Interações, Tarefas e o pop-up.

- [ ] **Step 1:** Atualizar o guia e o seed.
- [ ] **Step 2:** Rodar emuladores + seed + `npm run dev -w web` e verificar no navegador que Cadências, Interações, Tarefas e o pop-up aparecem para o master.
- [ ] **Step 3:** Rodar todas as suítes, os dois `tsc`, o lint e os dois builds.
- [ ] **Step 4:** Commit `docs: phase 2 deploy guide and seed`.
