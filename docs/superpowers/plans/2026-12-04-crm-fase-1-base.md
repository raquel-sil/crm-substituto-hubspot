# CRM StartRH — Fase 1 (Base) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Entregar a base do CRM: login restrito a `@startrh.io` com papéis SDR/master, empresas e contatos, entrada de leads do Brasil pelo Apollo (busca automática e gerador por domínio) com rodízio, trava e fim de posse por empresa, controle de créditos, lista de não contatar e migração do HubSpot.

**Architecture:** Monorepo com npm workspaces. `web/` é Next.js (App Router) na Vercel e só lê o Firestore pelo SDK cliente; toda escrita passa por Cloud Functions (callables, agendadas e task queues) em `functions/`, que guardam a lógica de negócio em funções puras (`functions/src/domain/`) e falam com Apollo e HubSpot por adaptadores com `fetch` injetável (`functions/src/integrations/`). Tipos compartilhados ficam em `shared/`.

**Tech Stack:** TypeScript 5, Node 20, Next.js 15 (App Router), Firebase (Auth com Identity Platform, Firestore, Cloud Functions v2, Cloud Tasks via `onTaskDispatched`), Vitest, `@firebase/rules-unit-testing`, Firebase Emulator Suite, Tailwind CSS.

**Spec:** `docs/superpowers/specs/2026-12-03-crm-startrh-design.md` (fase 1 = §5, §8, §9.1–9.2.1, §16.1, §17 item 1).

## Global Constraints

- Login: somente contas Google `@startrh.io`, validado no cliente, nas regras do Firestore e no backend.
- Master: `comercial@startrh.io`, guardado em `config/settings.masterEmails`, nunca fixo no código.
- Só leads do Brasil: o **contato** precisa estar localizado no Brasil; localização desconhecida fica de fora; o filtro de Brasil na busca do Apollo é fixo e não aparece como opção editável.
- Contatos de fora do Brasil vindos do HubSpot entram só como histórico (`cadenceBlocked: 'exterior'`; desconhecido: `'localizacao_desconhecida'`).
- Créditos Apollo: teto mensal padrão 1000; aviso ao master em 80%; em 100% a entrada automática para; telefones usam a reserva. A busca de pessoas não gasta crédito.
- Fim de posse: 90 dias sem cadência ativa e sem negócio aberto, ou todos os contatos desqualificados.
- Empresa identificada pelo domínio normalizado (minúsculo, sem protocolo, sem `www.`, sem caminho); `apolloOrgId` e `hubspotId` são chaves secundárias.
- Clientes **não escrevem** no Firestore; toda mutação é via Cloud Function.
- Região das functions: `southamerica-east1`. Fuso de negócio: `America/Sao_Paulo`.
- Identificadores de código em inglês; textos da interface em português do Brasil.
- Segredos (`APOLLO_API_KEY`, `HUBSPOT_TOKEN`) via `defineSecret`, nunca no repositório.

## Review Focus

1. **Duas entradas simultâneas para a mesma empresa** (busca automática e lista de domínios ao mesmo tempo): espera-se um único dono. Teste na Task 9: `concurrent ingest of two contacts of the same new company yields one owner`.
2. **Lista de domínios bagunçada** (URLs completas, e-mails, `WWW.`, linhas vazias, repetidos): espera-se normalizar, deduplicar e listar os inválidos sem travar o job. Testes na Task 3 (`normalizeDomain`) e Task 11 (`parseDomainList`).
3. **Teto de créditos atingido no meio de uma execução**: a execução para limpa, nenhuma reserva passa do teto mesmo com chamadas concorrentes. Teste na Task 6: `concurrent reservations never exceed cap`.
4. **Pessoa que reaparece** (mesmo e-mail com caixa diferente, mesmo LinkedIn com URL diferente, alguém já na lista de não contatar): não cria duplicado nem gasta crédito. Testes na Task 9.
5. **SDR desativado ainda dono de empresas** (saiu do time): novos contatos dessas empresas vão para o rodízio e ele não recebe leads. Testes nas Tasks 4 e 5.

---

## Pré-requisitos (ação da Raquel, antes da Task 1)

- [ ] Projeto Firebase criado no plano **Blaze**, com **Identity Platform** ativado (necessário para a blocking function de login) e provedor Google ligado.
- [ ] App web registrado no projeto; credenciais do cliente anotadas para `web/.env.local`.
- [ ] Chave de API do Apollo e token de app privado do HubSpot (escopos de leitura: companies, contacts, deals, owners, notes, engagements) disponíveis para `firebase functions:secrets:set`.
- [ ] Projeto na Vercel ligado ao repositório.
- [ ] Pasta definitiva do código escolhida (esta pasta de sessão é temporária).

---

### Task 1: Esqueleto do monorepo, Firebase e emuladores

**Files:**
- Create: `package.json` (workspaces `shared`, `functions`, `web`; scripts `test`, `test:emu`, `lint`)
- Create: `firebase.json`, `.firebaserc`, `firestore.rules` (tudo negado), `firestore.indexes.json`
- Create: `shared/package.json`, `shared/tsconfig.json`, `shared/src/index.ts`
- Create: `functions/package.json`, `functions/tsconfig.json`, `functions/vitest.config.ts`, `functions/src/index.ts`
- Create: `web/` via `create-next-app` (TypeScript, App Router, Tailwind, ESLint, `src/`)
- Create: `.gitignore` (inclui `.env*`, `*.local`, `node_modules`, `.next`, `lib/`)
- Test: `functions/test/unit/smoke.test.ts`

**Interfaces:**
- Produces: `npm test` roda Vitest unitário em `functions/test/unit`; `npm run test:emu` roda `firebase emulators:exec --only auth,firestore,functions "vitest run --dir functions/test/emu"`.

- [ ] **Step 1:** `git init` e criar a estrutura acima; emuladores: auth 9099, firestore 8080, functions 5001, ui ligada.
- [ ] **Step 2:** Escrever `smoke.test.ts` com `expect(1 + 1).toBe(2)`.
- [ ] **Step 3:** Run `npm test` → Expected: 1 passed.
- [ ] **Step 4:** Run `npm run build -w web` → Expected: build ok.
- [ ] **Step 5:** Commit `chore: scaffold monorepo with firebase and next`.

---

### Task 2: Tipos compartilhados e configuração padrão

**Files:**
- Create: `shared/src/types.ts`, `shared/src/settings.ts`
- Test: `functions/test/unit/settings.test.ts`

**Interfaces:**
- Produces (em `shared/src/types.ts`):
  - `type Role = 'sdr' | 'master'`
  - `interface UserDoc { email: string; uid: string | null; name: string; active: boolean; inRotation: boolean; rotationWeight: number; maxActiveLeads: number; activeLeadCount: number; channelsConnected: boolean; createdAt: Timestamp }` — documento em `users/{emailMinúsculo}`
  - `interface Company { domain: string; name: string; nameLower: string; apolloOrgId: string | null; hubspotId: string | null; ownerEmail: string | null; ownershipAnchorAt: Timestamp | null; activeCadenceCount: number; openDealCount: number; allContactsDisqualified: boolean; source: IngestSourceType; createdAt: Timestamp; updatedAt: Timestamp }` — em `companies/{domain}`
  - `interface Contact { companyDomain: string; firstName: string; lastName: string; title: string; email: string | null; emailStatus: string | null; linkedinSlug: string | null; country: string | null; apolloPersonId: string | null; hubspotId: string | null; ownerEmail: string; status: 'novo' | 'desqualificado'; cadenceBlocked: null | 'exterior' | 'localizacao_desconhecida' | 'hubspot_sequence' | 'nao_contatar'; source: IngestSourceType; notes: string; createdAt: Timestamp }` — em `contacts/{autoId}`
  - `type IngestSourceType = 'apollo_auto' | 'domain_list' | 'hubspot'`
  - `interface DncEntry { key: string; reason: 'negativa' | 'descadastro' | 'hubspot'; createdAt: Timestamp }` — em `doNotContact/{key}`
  - `interface CreditUsage { month: string; emailSpent: number; phoneSpent: number; warned80: boolean; warned100: boolean }` — em `creditUsage/{YYYY-MM}`
  - `interface RotationState { current: Record<string, number> }` — em `system/rotation`
  - `interface Notification { to: string; kind: 'credit_80' | 'credit_100' | 'import_done' | 'import_failed' | 'domain_job_done'; message: string; read: boolean; createdAt: Timestamp }` — em `notifications/{autoId}`
  - `interface Settings` com os campos de `DEFAULT_SETTINGS`.
- Produces (em `shared/src/settings.ts`): `DEFAULT_SETTINGS: Settings` com exatamente:
  - `allowedDomain: 'startrh.io'`, `masterEmails: ['comercial@startrh.io']`
  - `ownershipDays: 90`, `timezone: 'America/Sao_Paulo'`
  - `monthlyCreditCap: 1000`, `creditWarnRatio: 0.8`, `phoneReserve: 150`, `creditCost: { email: 1, phone: 8 }`
  - `dailyLeadTarget: 30`
  - `apolloCriteria: { personTitles: ['Diretor de RH','Gerente de RH','Head de RH','Head de Pessoas','Gerente de Recursos Humanos','Diretor de Pessoas','HRBP','Business Partner de RH','Coordenador de RH','CHRO'], employeeRanges: ['51,200','201,500','501,1000','1001,5000','5001,10000'], industries: [] }`
  - `defaultRotationWeight: 1`, `defaultMaxActiveLeads: 200`, `requireConnectedChannels: false`
  - `hubspotSyncEnabled: true`, `hubspotDncLeadStatuses: ['UNQUALIFIED']`
  - `mergeSettings(stored: Partial<Settings> | undefined): Settings` — mescla raso sobre os padrões.

`phoneReserve: 150`, `creditCost.phone: 8`, a lista de cargos e as faixas de funcionários são decisões do construtor; o master ajusta pela tela de configuração. `requireConnectedChannels` fica `false` até a fase 2 ligar o Unipile.

- [ ] **Step 1:** Teste `mergeSettings(undefined)` igual a `DEFAULT_SETTINGS`; `mergeSettings({ monthlyCreditCap: 500 }).monthlyCreditCap === 500` e `masterEmails` continua `['comercial@startrh.io']`.
- [ ] **Step 2:** Run `npm test` → FAIL (módulo inexistente).
- [ ] **Step 3:** Implementar tipos e `mergeSettings`.
- [ ] **Step 4:** Run `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(shared): domain types and default settings`.

---

### Task 3: Normalizadores (domínio, LinkedIn, Brasil, chaves de não contatar)

**Files:**
- Create: `functions/src/domain/normalize.ts`
- Test: `functions/test/unit/normalize.test.ts`

**Interfaces:**
- Produces:
  - `normalizeDomain(input: string): string | null`
  - `linkedinSlug(url: string | null | undefined): string | null`
  - `isBrazilLocation(country: string | null | undefined): boolean`
  - `dncKeys(c: { email?: string | null; linkedinSlug?: string | null }): string[]` → `['email:<minúsculo>', 'linkedin:<slug>']`, só os que existirem

- [ ] **Step 1: Testes**
  - `normalizeDomain('https://WWW.Acme.com.br/sobre?x=1') === 'acme.com.br'`
  - `normalizeDomain('rh@acme.com.br') === 'acme.com.br'`
  - `normalizeDomain('  acme.com  ') === 'acme.com'`
  - `normalizeDomain('')`, `normalizeDomain('acme')`, `normalizeDomain('http://')` → `null`
  - `linkedinSlug('https://www.linkedin.com/in/Maria-Silva-123/?trk=x') === 'maria-silva-123'`; `linkedinSlug('linkedin.com/in/maria-silva-123') === 'maria-silva-123'`; `linkedinSlug('https://linkedin.com/company/acme') === null`
  - `isBrazilLocation('Brazil')`, `('Brasil')`, `('BR')`, `(' brazil ')` → `true`; `('Portugal')`, `(null)`, `('')` → `false`
  - `dncKeys({ email: 'Ana@Acme.com', linkedinSlug: 'ana' })` deep-equals `['email:ana@acme.com','linkedin:ana']`; `dncKeys({})` deep-equals `[]`
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar. Domínio válido = pelo menos um ponto e TLD alfabético com 2+ letras.
- [ ] **Step 4:** Run `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(domain): normalizers for domain, linkedin, country, dnc keys`.

---

### Task 4: Rodízio ponderado

**Files:**
- Create: `functions/src/domain/rotation.ts`
- Test: `functions/test/unit/rotation.test.ts`

**Interfaces:**
- Consumes: `UserDoc`, `RotationState`, `Settings`.
- Produces:
  - `isEligible(u: UserDoc, s: Settings): boolean` — `active && inRotation && activeLeadCount < maxActiveLeads && (!s.requireConnectedChannels || channelsConnected)`
  - `pickNextSdr(users: UserDoc[], state: RotationState, s: Settings): { email: string; next: RotationState } | null`

Algoritmo (round-robin ponderado suave): para cada elegível, `current[email] += rotationWeight`; escolher o maior `current` (empate → menor `email` em ordem alfabética); subtrair do escolhido a soma dos pesos dos elegíveis. Inelegíveis não mudam. Nenhum elegível → `null`.

- [ ] **Step 1: Testes**
  - pesos 1 e 1, estado vazio, 4 escolhas seguidas → `['a@startrh.io','b@startrh.io','a@startrh.io','b@startrh.io']`
  - pesos a=2, b=1, 3 escolhas → a aparece 2 vezes, b 1 vez
  - `active: false` nunca é escolhido; `inRotation: false` nunca é escolhido; `activeLeadCount === maxActiveLeads` nunca é escolhido
  - `channelsConnected: false` com `requireConnectedChannels: true` → inelegível; com `false` → elegível
  - lista sem elegíveis → `null`
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(domain): weighted round-robin rotation`.

---

### Task 5: Posse da empresa

**Files:**
- Create: `functions/src/domain/ownership.ts`
- Test: `functions/test/unit/ownership.test.ts`

**Interfaces:**
- Consumes: `Company`, `UserDoc`, `Settings`.
- Produces:
  - `isOwnershipExpired(c: Pick<Company,'ownerEmail'|'ownershipAnchorAt'|'activeCadenceCount'|'openDealCount'|'allContactsDisqualified'>, now: Date, s: Settings): boolean`
  - `resolveOwner(input: { company: Company | null; owner: UserDoc | null; source: IngestSourceType; uploaderEmail?: string; now: Date; settings: Settings }): { kind: 'keep'; email: string } | { kind: 'assign'; email: string } | { kind: 'rotate' }`

Regras: posse expirada se `ownerEmail` é nulo; ou `allContactsDisqualified`; ou `activeCadenceCount === 0 && openDealCount === 0 && now - ownershipAnchorAt >= ownershipDays`. `resolveOwner`: empresa com dono não expirado **e** dono `active` → `keep`; senão `source === 'domain_list'` → `assign` ao `uploaderEmail`; senão `rotate`.

- [ ] **Step 1: Testes**
  - âncora há 89 dias, sem cadência/negócio → não expirada; 90 dias → expirada
  - âncora há 200 dias, `activeCadenceCount: 1` → não expirada; `openDealCount: 1` → não expirada
  - `allContactsDisqualified: true` com âncora de ontem → expirada
  - empresa com dono válido + fonte `domain_list` de outro SDR → `{ kind: 'keep', email: dono }`
  - empresa com dono `active: false` + fonte `apollo_auto` → `{ kind: 'rotate' }`
  - empresa nova + `domain_list` → `{ kind: 'assign', email: uploader }`; empresa nova + `apollo_auto` → `{ kind: 'rotate' }`
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(domain): company ownership rules`.

---

### Task 6: Orçamento de créditos

**Files:**
- Create: `functions/src/domain/credits.ts` (regra pura), `functions/src/services/creditLedger.ts` (transação Firestore)
- Create: `functions/src/services/firestore.ts` (instância `db` do Admin SDK, compartilhada)
- Test: `functions/test/unit/credits.test.ts`, `functions/test/emu/creditLedger.test.ts`

**Interfaces:**
- Produces:
  - `monthKey(now: Date, tz: string): string` → `'YYYY-MM'` no fuso informado
  - `evaluateSpend(kind: 'email' | 'phone', usage: CreditUsage, s: Settings): { allowed: boolean; crossed80: boolean; reached100: boolean }`
  - `reserveCredits(kind: 'email' | 'phone', now: Date): Promise<{ allowed: boolean }>` — transação em `creditUsage/{monthKey}`; ao cruzar 80% pela primeira vez (`warned80` falso) grava `warned80: true` e cria `Notification` `credit_80` para cada `masterEmails`; quando um e-mail é negado por teto, cria `credit_100` uma vez por mês (campo `warned100`).

Regra: `total = emailSpent + phoneSpent`. E-mail permitido se `emailSpent + cost.email <= monthlyCreditCap - phoneReserve`. Telefone permitido se `total + cost.phone <= monthlyCreditCap`. `crossed80` quando `total` antes < `cap*0.8` e depois ≥. `reached100` quando o e-mail é negado.

- [ ] **Step 1: Testes unitários**
  - `monthKey(new Date('2026-12-01T02:00:00Z'), 'America/Sao_Paulo') === '2026-11'`
  - `emailSpent: 849`, cap 1000, reserva 150 → e-mail permitido; `emailSpent: 850` → negado, `reached100: true`
  - `emailSpent: 850, phoneSpent: 142` → telefone permitido (992 + 8 = 1000); `phoneSpent: 143` → negado
  - `emailSpent: 799` → próximo e-mail tem `crossed80: true`
- [ ] **Step 2: Teste no emulador** `concurrent reservations never exceed cap`: cap 20, reserva 0, `Promise.all` com 30 `reserveCredits('email')` → exatamente 20 `allowed: true`, documento com `emailSpent: 20`, e uma única notificação `credit_80`.
- [ ] **Step 3:** Run `npm test && npm run test:emu` → FAIL.
- [ ] **Step 4:** Implementar.
- [ ] **Step 5:** Run `npm test && npm run test:emu` → PASS.
- [ ] **Step 6:** Commit `feat(credits): monthly apollo credit budget with reserve and alerts`.

---

### Task 7: Login restrito, papéis e regras do Firestore

**Files:**
- Create: `functions/src/auth/blocking.ts` (`beforeUserCreated`, `beforeUserSignedIn`)
- Create: `functions/src/auth/roles.ts`
- Modify: `firestore.rules`, `functions/src/index.ts`
- Test: `functions/test/unit/roles.test.ts`, `functions/test/emu/rules.test.ts`

**Interfaces:**
- Produces:
  - `roleFor(email: string, s: Settings): Role`
  - `assertAllowedEmail(email: string | undefined, emailVerified: boolean, s: Settings): void` — lança `HttpsError('permission-denied', 'Use sua conta @startrh.io')`
  - `beforeUserSignedIn` devolve `{ sessionClaims: { role } }` e faz upsert de `users/{email}` (mantém campos existentes; preenche `uid`, `name`; novos usuários recebem `active: true`, `inRotation: true`, `rotationWeight` e `maxActiveLeads` padrão, `channelsConnected: false`, `activeLeadCount: 0`)
  - `requireUser(req: CallableRequest): { email: string; role: Role }` e `requireMaster(req)` em `functions/src/auth/roles.ts`, usados por todas as callables
- Regras (todas exigem `request.auth.token.email_verified == true` e e-mail terminando em `@startrh.io`):
  - `companies`, `contacts`, `config/settings`, `notifications` onde `to == email` → leitura permitida
  - `users/{email}` → leitura do próprio; master lê todos
  - `creditUsage`, `domainJobs` (próprios para SDR, todos para master), `hubspotImports` (só master), `system`, `doNotContact` → conforme indicado; `doNotContact` e `system` só master
  - qualquer escrita → negada

Master nas regras: `request.auth.token.role == 'master'`.

- [ ] **Step 1: Testes unitários**
  - `roleFor('comercial@startrh.io', DEFAULT_SETTINGS) === 'master'`; `roleFor('ana@startrh.io', …) === 'sdr'`; `roleFor('Comercial@StartRH.io', …) === 'master'`
  - `assertAllowedEmail('ana@gmail.com', true, …)` lança; `('ana@startrh.io', false, …)` lança; `('ana@startrh.io.evil.com', true, …)` lança
- [ ] **Step 2: Testes de regras** (`rules.test.ts`): SDR lê `companies/x`; SDR não escreve em `companies/x`; SDR não lê `users/outro@startrh.io`; master lê; `ana@gmail.com` autenticado não lê nada; SDR não lê `creditUsage/2026-12`; master lê.
- [ ] **Step 3:** Run `npm test && npm run test:emu` → FAIL.
- [ ] **Step 4:** Implementar funções, blocking functions e regras.
- [ ] **Step 5:** Run → PASS.
- [ ] **Step 6:** Commit `feat(auth): startrh.io-only login, roles and firestore rules`.

---

### Task 8: Adaptador do Apollo

**Files:**
- Create: `functions/src/integrations/apollo.ts`
- Create: `functions/test/fixtures/apollo-search.json`, `functions/test/fixtures/apollo-match.json`
- Test: `functions/test/unit/apollo.test.ts`

**Interfaces:**
- Produces:
  - `interface ApolloPersonHit { id: string; firstName: string; title: string; organizationName: string; organizationDomain: string | null; apolloOrgId: string | null; hasEmail: boolean }`
  - `interface ApolloPersonFull { id: string; firstName: string; lastName: string; title: string; email: string | null; emailStatus: string | null; linkedinUrl: string | null; country: string | null; organizationName: string; organizationDomain: string | null; apolloOrgId: string | null }`
  - `createApolloClient(apiKey: string, fetchFn?: typeof fetch): { searchPeople(q: { personTitles: string[]; employeeRanges: string[]; industries: string[]; domains?: string[]; page: number; perPage: number }): Promise<{ hits: ApolloPersonHit[]; totalPages: number }>; matchPerson(id: string): Promise<ApolloPersonFull | null> }`

`searchPeople` sempre envia `person_locations: ['Brazil']`, sem parâmetro para desligar. `matchPerson` revela só e-mail de trabalho (`reveal_personal_emails: false`, sem telefone). Antes de codificar, confirmar nos docs atuais do Apollo os nomes de endpoint e campos (busca de pessoas sem crédito e people match) e gravar fixtures com o formato real. HTTP 429 → uma nova tentativa após o `retry-after`; outros erros → `ApolloError` com status.

- [ ] **Step 1: Testes** com `fetchFn` falso:
  - o corpo de `searchPeople` contém `person_locations: ['Brazil']` mesmo quando `domains` é passado; `domains` vira o filtro de domínios da organização
  - a fixture de busca é mapeada para `ApolloPersonHit[]` com `organizationDomain` normalizado
  - a fixture de match é mapeada; `linkedinUrl` e `country` preenchidos
  - 429 seguido de 200 → resolve; 500 → rejeita com `ApolloError` status 500
  - o cabeçalho `x-api-key` é enviado e a chave nunca aparece na URL
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(apollo): search and match client with brazil-only filter`.

---

### Task 9: Pipeline de ingestão de pessoa

**Files:**
- Create: `functions/src/services/ingest.ts`
- Test: `functions/test/emu/ingest.test.ts`

**Interfaces:**
- Consumes: Tasks 3–8.
- Produces:
  - `type IngestOutcome = 'created' | 'duplicate' | 'dnc' | 'not_brazil' | 'no_channel' | 'budget_exhausted' | 'no_owner_available'`
  - `ingestPerson(hit: ApolloPersonHit, ctx: { source: 'apollo_auto' | 'domain_list'; uploaderEmail?: string; apollo: ApolloClient; now: Date }): Promise<{ outcome: IngestOutcome; contactId?: string; ownerEmail?: string; previousOwnerEmail?: string }>`

Ordem:
1. Duplicado por `apolloPersonId` → `duplicate`, sem crédito.
2. `reserveCredits('email')`; negado → `budget_exhausted`.
3. `matchPerson`; se `!isBrazilLocation(country)` → `not_brazil` (o crédito já gasto fica registrado; a busca já filtra Brasil, então é raro).
4. Duplicado por e-mail minúsculo ou `linkedinSlug` → `duplicate`.
5. Alguma de `dncKeys` em `doNotContact` → `dnc`.
6. Sem e-mail e sem LinkedIn → `no_channel`, sem contato.
7. Transação em `companies/{domain}`: cria se não existir; `resolveOwner`; em `rotate`, ler `users` e `system/rotation` na mesma transação e aplicar `pickNextSdr` (null → `no_owner_available`, sem criar contato); gravar `ownerEmail` e `ownershipAnchorAt = now` quando o dono muda; criar contato com `status: 'novo'`, `cadenceBlocked: null`; incrementar `activeLeadCount` do dono.
8. `previousOwnerEmail` vem preenchido quando a fonte é `domain_list` e a empresa já era de outro SDR.

Domínio ausente (`organizationDomain` nulo) → empresa chaveada por `apollo-org-<apolloOrgId>`.

- [ ] **Step 1: Testes no emulador** (Apollo falso):
  - pessoa nova de empresa nova via `apollo_auto` com SDRs a e b → `created`, dono `a@startrh.io`; segunda pessoa de **outra** empresa → dono `b@startrh.io`
  - segunda pessoa da **mesma** empresa → mesmo dono da primeira, estado do rodízio não avança
  - `concurrent ingest of two contacts of the same new company yields one owner`: `Promise.all` de duas pessoas da mesma empresa nova → os dois contatos com o mesmo `ownerEmail`
  - mesma pessoa com e-mail `Ana@Acme.com` já existente como `ana@acme.com` → `duplicate`
  - `doNotContact/linkedin:ana-silva` existente → `dnc`, nenhum contato criado
  - `matchPerson` devolve `country: 'Portugal'` → `not_brazil`, nenhum contato
  - sem e-mail e sem LinkedIn → `no_channel`
  - teto esgotado → `budget_exhausted`, `matchPerson` não chamado
  - empresa cujo dono tem `active: false` → contato vai para o rodízio
  - `domain_list` por `c@startrh.io` em empresa de `a@startrh.io` → dono continua `a`, `previousOwnerEmail: 'a@startrh.io'`
- [ ] **Step 2:** Run `npm run test:emu` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run `npm run test:emu` → PASS.
- [ ] **Step 5:** Commit `feat(ingest): transactional person ingestion with rotation and dnc`.

---

### Task 10: Busca automática no Apollo

**Files:**
- Create: `functions/src/jobs/apolloAutoSearch.ts`
- Modify: `functions/src/index.ts`
- Test: `functions/test/emu/apolloAutoSearch.test.ts`

**Interfaces:**
- Produces:
  - `runAutoSearch(now: Date, apollo: ApolloClient): Promise<{ created: number; stoppedBy: 'target' | 'budget' | 'no_owner' | 'exhausted' }>`
  - Agendada `apolloAutoSearch`: `onSchedule({ schedule: '0 8 * * 1-5', timeZone: 'America/Sao_Paulo', secrets: [APOLLO_API_KEY] })`
  - Callable `runApolloSearchNow` (master) → mesmo retorno

Percorre páginas (`perPage: 100`) e pula resultados com `hasEmail === false`, sem chamar `matchPerson`, para não gastar crédito em quem não tem e-mail. Contatos só-LinkedIn continuam entrando pela importação do HubSpot e pelas fases seguintes. Para em `dailyLeadTarget` criados, em `budget_exhausted`, em `no_owner_available` ou quando acabam as páginas. Guarda a última página lida em `system/apolloCursor` (por hash dos critérios) para o dia seguinte continuar de onde parou.

- [ ] **Step 1: Testes**: com `dailyLeadTarget: 3` e 10 resultados → `created: 3, stoppedBy: 'target'`; teto esgotado no 2º → `stoppedBy: 'budget'`; segunda execução começa na página seguinte; resultado com `hasEmail: false` não chama `matchPerson`.
- [ ] **Step 2:** Run `npm run test:emu` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(apollo): scheduled auto search with daily target and cursor`.

---

### Task 11: Gerador por domínio

**Files:**
- Create: `shared/src/domainList.ts` (usado também pela tela da Task 17), `functions/src/jobs/domainJobs.ts`
- Move: `normalizeDomain` de `functions/src/domain/normalize.ts` para `shared/src/normalize.ts`, reexportado no arquivo antigo
- Modify: `functions/src/index.ts`, `shared/src/types.ts` (`DomainJob`)
- Test: `functions/test/unit/domainList.test.ts`, `functions/test/emu/domainJobs.test.ts`

**Interfaces:**
- Produces:
  - `parseDomainList(raw: string): { domains: string[]; invalid: string[] }` — separa por quebra de linha, vírgula ou ponto e vírgula; usa `normalizeDomain`; dedup preservando ordem
  - `interface DomainJob { uploaderEmail: string; domains: string[]; invalid: string[]; status: 'queued' | 'running' | 'done' | 'stopped_budget'; results: Record<string, { created: number; skipped: number; previousOwnerEmail: string | null; error: string | null }>; createdAt: Timestamp }` em `domainJobs/{id}`
  - Callable `submitDomainList({ raw: string })` (qualquer usuário; máx. 200 domínios por lista) → `{ jobId }`; enfileira uma tarefa por domínio na task queue `processDomain`
  - `onTaskDispatched` `processDomain({ jobId, domain })` com `retryConfig: { maxAttempts: 3 }`, `rateLimits: { maxConcurrentDispatches: 2 }`: `searchPeople({ ...criteria, domains: [domain] })` (até 10 pessoas por domínio) → `ingestPerson` com `source: 'domain_list'`; atualiza `results[domain]`; ao terminar todos, `status: 'done'` e notificação `domain_job_done` para o uploader; `budget_exhausted` → `status: 'stopped_budget'`

- [ ] **Step 1: Testes unitários** `parseDomainList('https://www.Acme.com\nacme.com; rh@beta.com.br,\n\nxx')` → `domains: ['acme.com','beta.com.br']`, `invalid: ['xx']`.
- [ ] **Step 2: Testes no emulador**: job com 2 domínios conclui com `status: 'done'` e `results` dos dois; domínio de empresa já de outro SDR registra `previousOwnerEmail`; lista com 201 domínios é recusada com `invalid-argument`.
- [ ] **Step 3:** Run → FAIL.
- [ ] **Step 4:** Implementar.
- [ ] **Step 5:** Run → PASS.
- [ ] **Step 6:** Commit `feat(domain-list): domain list generator via task queue`.

---

### Task 12: Administração do master e liberação de posse

**Files:**
- Create: `functions/src/admin/callables.ts`, `functions/src/jobs/releaseOwnership.ts`
- Modify: `functions/src/index.ts`
- Test: `functions/test/emu/admin.test.ts`, `functions/test/emu/releaseOwnership.test.ts`

**Interfaces:**
- Produces (todas `requireMaster`):
  - `updateSettings(patch: Partial<Settings>)` — rejeita chaves desconhecidas; rejeita qualquer tentativa de mudar `allowedDomain`; `masterEmails` não pode ficar vazio
  - `updateSdr({ email, active?, inRotation?, rotationWeight?, maxActiveLeads? })` — peso inteiro 1–10
  - `reassignCompany({ domain, newOwnerEmail: string | null })` — `null` libera para o rodízio; atualiza `ownerEmail` da empresa e dos contatos, `ownershipAnchorAt = now`, ajusta `activeLeadCount`
  - `addDoNotContact({ email?: string; linkedinUrl?: string; reason })` — grava `doNotContact` e marca contatos correspondentes com `cadenceBlocked: 'nao_contatar'`
  - Agendada `releaseExpiredOwnership` diária às 03:30 SP: para empresas com `isOwnershipExpired` → `ownerEmail: null`

- [ ] **Step 1: Testes**: SDR chamando `updateSettings` → `permission-denied`; master muda `dailyLeadTarget`; `updateSettings({ allowedDomain: 'x.com' })` → `invalid-argument`; `reassignCompany` move empresa e contatos e ajusta contadores; `releaseExpiredOwnership` libera empresa com âncora de 91 dias e mantém a de 10 dias; `addDoNotContact` bloqueia contato existente.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(admin): master callables and ownership release job`.

---

### Task 13: Adaptador e mapeamento do HubSpot

**Files:**
- Create: `functions/src/integrations/hubspot.ts`, `functions/src/domain/hubspotMap.ts`
- Create: `functions/test/fixtures/hubspot-*.json`
- Test: `functions/test/unit/hubspot.test.ts`, `functions/test/unit/hubspotMap.test.ts`

**Interfaces:**
- Produces:
  - `createHubspotClient(token: string, fetchFn?: typeof fetch)` com geradores paginados `listOwners()`, `listCompanies(since?: Date)`, `listContacts(since?: Date)`, `listDeals(since?: Date)`, `listEngagements(contactId: string)` (notas, e-mails, ligações e reuniões), usando a API CRM v3 com `after` e filtro `hs_lastmodifieddate >= since`
  - Propriedades de contato lidas: `email, firstname, lastname, jobtitle, country, hs_linkedin_url (ou equivalente da conta), hs_lead_status, hs_email_optout, hs_sequences_is_enrolled, hubspot_owner_id, associatedcompanyid`
  - `mapCompany(raw, ownersById: Map<string,string>): Partial<Company> | null` — `null` sem domínio válido
  - `mapContact(raw, ownersById, s: Settings): { contact: Partial<Contact>; dnc: DncEntry['key'][] }`
  - `mapDeal(raw, ownersById): { hubspotId; name; amount; hubspotStage; ownerEmail; companyHubspotId; contactHubspotIds }`

Regras do `mapContact`: `country` fora do Brasil → `cadenceBlocked: 'exterior'`; vazio → `'localizacao_desconhecida'`; `hs_sequences_is_enrolled === 'true'` → `'hubspot_sequence'`; `hs_email_optout === 'true'` ou `hs_lead_status` em `hubspotDncLeadStatuses` → chaves DNC, `status: 'desqualificado'`, `cadenceBlocked: 'nao_contatar'` (prioridade: `nao_contatar` > `exterior` > `localizacao_desconhecida` > `hubspot_sequence`). Dono traduzido para e-mail minúsculo pelo mapa de owners.

- [ ] **Step 1: Testes** de mapeamento cobrindo cada regra acima e a prioridade; paginação do cliente seguindo `paging.next.after` até acabar; token enviado como `Authorization: Bearer`.
- [ ] **Step 2:** Run `npm test` → FAIL.
- [ ] **Step 3:** Implementar. Confirmar nos docs do HubSpot o nome da propriedade de LinkedIn da conta e de `hs_sequences_is_enrolled`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hubspot): read client and record mapping`.

---

### Task 14: Importação e sincronização diária do HubSpot

**Files:**
- Create: `functions/src/jobs/hubspotImport.ts`
- Modify: `functions/src/index.ts`, `shared/src/types.ts` (`Deal`, `ActivityHistory`, `HubspotImport`)
- Test: `functions/test/emu/hubspotImport.test.ts`

**Interfaces:**
- Produces:
  - `runHubspotImport(mode: 'full' | 'incremental', client, now: Date): Promise<{ companies: number; contacts: number; deals: number; dnc: number; skipped: number }>`
  - Callable `startHubspotImport()` (master) → enfileira `runHubspotImportTask` (`onTaskDispatched`, timeout 3600 s) e cria `hubspotImports/{id}` com status
  - Agendada `hubspotDailySync` às 03:00 SP, só se `settings.hubspotSyncEnabled`; incremental desde `system/hubspotSync.lastSyncAt`
  - Coleções: `deals/{autoId}` (`Deal { hubspotId, name, amount, hubspotStage, ownerEmail, companyDomain, contactIds, source: 'hubspot' }`), `contacts/{id}/history/{autoId}` (`ActivityHistory { type: 'note'|'email'|'call'|'meeting', occurredAt, body, hubspotId }`, só leitura)

Upsert idempotente por `hubspotId`; se não existir, casar com contato existente por e-mail minúsculo e com empresa por domínio. Dono do HubSpot que ainda não logou → cria `users/{email}` com `uid: null`, `active: true`. A empresa recebe o dono do HubSpot e `ownershipAnchorAt = now` só se ainda não tiver dono no CRM. `openDealCount` é recalculado pelos negócios em estágio aberto (estágios fechados são os de `closedwon`/`closedlost` da pipeline). Ao final, notificação `import_done` ou `import_failed` para os masters. Contato que sai de sequência no HubSpot (`hs_sequences_is_enrolled` passa a falso) tem `cadenceBlocked` limpo na sincronização incremental.

- [ ] **Step 1: Testes** com cliente falso: importação completa cria empresas, contatos, negócios e histórico; rodar de novo não duplica nada; contato com opt-out gera `doNotContact`; contato do HubSpot com mesmo e-mail de contato já vindo do Apollo é mesclado (preenche `hubspotId`); empresa que já tinha dono no CRM mantém o dono; incremental limpa `hubspot_sequence` quando a sequência termina; `hubspotSyncEnabled: false` → a agendada não faz nada.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(hubspot): full import and daily incremental sync`.

---

### Task 15: Web — login, sessão e papéis

**Files:**
- Create: `web/src/lib/firebase.ts`, `web/src/lib/auth-context.tsx`, `web/src/app/login/page.tsx`, `web/src/app/(app)/layout.tsx`, `web/src/components/Nav.tsx`, `web/src/components/NotificationsBell.tsx`
- Test: `web/src/lib/auth-context.test.tsx` (Vitest + Testing Library)

**Interfaces:**
- Produces: `useAuth(): { user: { email: string; name: string; role: Role } | null; loading: boolean; signIn(): Promise<void>; signOut(): Promise<void> }`; `<RequireMaster>` que mostra "Acesso restrito ao master" para SDR.

Login com `GoogleAuthProvider` e `setCustomParameters({ hd: 'startrh.io' })`; papel lido de `getIdTokenResult().claims.role`. Rotas em `(app)` redirecionam para `/login` sem sessão. Menu: Empresas, Listas de domínios; para master também Configurações, Equipe, Créditos, Migração HubSpot. O sino lê `notifications` do usuário em tempo real.

- [ ] **Step 1: Testes**: sem usuário → redireciona para `/login`; claim `sdr` → menu sem "Configurações"; claim `master` → menu com "Configurações"; `<RequireMaster>` bloqueia SDR.
- [ ] **Step 2:** Run `npm test -w web` → FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(web): auth shell with role-aware navigation`.

---

### Task 16: Web — Empresas e contatos

**Files:**
- Create: `web/src/app/(app)/empresas/page.tsx`, `web/src/app/(app)/empresas/[domain]/page.tsx`, `web/src/lib/queries.ts`
- Test: `web/src/lib/queries.test.ts`

**Interfaces:**
- Produces: `companiesQuery(filter: { owner: 'mine' | 'all' | string; search: string })` — busca por prefixo do domínio ou de `nameLower` (preenchido na ingestão e na importação).

Lista com filtro "Minhas empresas" (padrão) / "Todas" / por SDR, busca, colunas: empresa, domínio, dono, nº de contatos, origem. Detalhe: dados da empresa, contatos (nome, cargo, e-mail, LinkedIn, situação, motivo de bloqueio em português: "Exterior", "Localização desconhecida", "Em sequência no HubSpot", "Não contatar"), negócios importados e histórico do HubSpot. Master vê "Reatribuir" e "Liberar para o rodízio" (chamam `reassignCompany`) e "Não contatar" por contato.

- [ ] **Step 1: Testes** de `companiesQuery`: `owner: 'mine'` filtra por `ownerEmail` do usuário; busca com maiúsculas usa `nameLower`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar telas e consultas; criar índices compostos necessários em `firestore.indexes.json`.
- [ ] **Step 4:** Run → PASS; verificar no navegador contra os emuladores com dados de exemplo (`functions/scripts/seed.ts`, criar).
- [ ] **Step 5:** Commit `feat(web): companies and contacts screens`.

---

### Task 17: Web — Listas de domínios e telas do master

**Files:**
- Create: `web/src/app/(app)/listas/page.tsx`, `web/src/app/(app)/listas/[jobId]/page.tsx`
- Create: `web/src/app/(app)/config/page.tsx`, `web/src/app/(app)/equipe/page.tsx`, `web/src/app/(app)/creditos/page.tsx`, `web/src/app/(app)/migracao/page.tsx`
- Test: `web/src/app/(app)/config/config.test.tsx`

**Interfaces:**
- Consumes: callables das Tasks 10–14.

- **Listas:** área para colar domínios ou subir `.csv`/`.txt`; prévia com válidos e inválidos (`parseDomainList` de `shared/src/domainList.ts`); envio; página do job em tempo real mostrando por domínio: criados, ignorados e "Já era de <SDR>".
- **Configurações:** critérios do Apollo (cargos, faixas de funcionários, setores), meta diária, teto mensal, reserva de telefone, custo por crédito, prazo de posse, e-mails master, liga/desliga sincronização do HubSpot. Mostra o texto fixo "Localização: Brasil (fixo)" sem controle. Botão "Rodar busca agora".
- **Equipe:** SDRs com ativo, no rodízio, peso, limite de leads ativos e leads ativos.
- **Créditos:** gasto do mês (e-mail, telefone, total) contra teto e reserva, com barra e marca de 80%; custo médio por lead criado no mês.
- **Migração:** botão "Importar do HubSpot", histórico de importações com contagens, última sincronização, quantos contatos ainda estão em sequência no HubSpot (para decidir o desligamento).

- [ ] **Step 1: Teste**: a tela de Configurações renderiza "Localização: Brasil (fixo)" sem input editável e envia só os campos alterados para `updateSettings`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implementar as telas.
- [ ] **Step 4:** Run → PASS; percorrer as telas no navegador com os emuladores.
- [ ] **Step 5:** Commit `feat(web): domain lists and master admin screens`.

---

### Task 18: Publicação e teste de fumaça

**Files:**
- Create: `docs/deploy.md` (passo a passo: segredos, deploy, variáveis da Vercel)
- Modify: `web/next.config.ts` se necessário

- [ ] **Step 1:** `firebase functions:secrets:set APOLLO_API_KEY` e `HUBSPOT_TOKEN` (a Raquel digita os valores).
- [ ] **Step 2:** Run `firebase deploy --only firestore:rules,firestore:indexes,functions` → Expected: deploy sem erros.
- [ ] **Step 3:** Criar `config/settings` com `DEFAULT_SETTINGS` (script `functions/scripts/initSettings.ts`).
- [ ] **Step 4:** Configurar variáveis `NEXT_PUBLIC_FIREBASE_*` na Vercel e publicar `web/`; adicionar o domínio da Vercel aos domínios autorizados do Firebase Auth.
- [ ] **Step 5: Fumaça** (com a Raquel):
  - login com conta `@gmail.com` é recusado; com `@startrh.io` entra como SDR; `comercial@startrh.io` entra como master
  - importação do HubSpot termina e a contagem bate com o HubSpot
  - "Rodar busca agora" com meta 5 cria até 5 contatos do Brasil, distribuídos em rodízio, e a tela de créditos mostra o gasto
  - lista com 3 domínios conclui e mostra o resultado por domínio
- [ ] **Step 6:** Commit `docs: deploy guide`.

---

## Fora desta fase (vai para os próximos planos)

Unipile e conexão de contas, cadências e inscrição (§9.3), telefone por engajamento (§9.4), Interações, pop-up, IA, painéis, pipeline de negócios e proposta/contrato, resumo de reuniões.
