# Guia de deploy (Fases 1 e 2)

Guia para publicar o CRM. Tudo neste guia foi escolhido para funcionar **sem acesso de administrador** no Windows: nada é instalado no sistema (o Node 22 e o Java 21 já estão na sua pasta de usuário, `%LOCALAPPDATA%\Programs`), a Firebase CLI roda via `npx`, e Vercel e consoles Firebase/Google Cloud são apenas passos no navegador. Os comandos são para o **PowerShell**, executados na pasta raiz do projeto (a que contém `firebase.json`). Você digita os segredos e senhas; nada disso vai para o repositório.

## 1. Pré-requisitos

1. **Projeto Firebase no plano Blaze** (pago por uso). Cloud Functions e agendamentos exigem o Blaze.
2. **Identity Platform ativado** (Console Firebase > Authentication > Configurações > "Fazer upgrade" / ativar Identity Platform). As funções de bloqueio (`beforeUserCreated`, `beforeUserSignedIn`) só funcionam com ele.
3. **Provedor Google** ativado em Authentication > Método de login.
4. **App web registrado** (Configurações do projeto > Seus apps > Web). Guarde os valores de configuração (usados na Vercel, seção 6).
5. **Domínio da Vercel autorizado**: Authentication > Configurações > Domínios autorizados > adicionar o domínio do site (ex.: `meu-crm.vercel.app` e o domínio próprio, se houver).
6. **Firebase CLI**: já vem instalado no projeto (`firebase-tools`), sem instalação global. Use sempre `npx firebase ...`. Faça login:
   ```powershell
   npx firebase login
   ```
7. **Trocar o projeto de demonstração pelo real.** O arquivo `.firebaserc` aponta para `demo-startrh`. Rode:
   ```powershell
   npx firebase use --add
   ```
   Escolha o projeto real e dê um apelido (ex.: `producao`). Depois `npx firebase use producao`.
8. Instale as dependências do projeto (sem administrador): `npm install`.
9. **Crie o banco do Firestore antes do primeiro deploy**: Console Firebase > Firestore Database > "Criar banco de dados" > modo **Nativo** (Native mode), local **`southamerica-east1` (São Paulo)**. O local não pode ser trocado depois; se o banco for criado em outra região, o deploy das regras e dos índices falha ou fica longe das funções.

## 2. Segredos

Os valores são digitados por você no terminal quando o comando pedir. Nunca os coloque em arquivos do repositório.

```powershell
npx firebase functions:secrets:set APOLLO_API_KEY
npx firebase functions:secrets:set HUBSPOT_TOKEN
```

- `APOLLO_API_KEY`: chave de API do Apollo.
- `HUBSPOT_TOKEN`: token de um **app privado** do HubSpot (Configurações > Integrações > Aplicativos privados). Na aba **Escopos** do app privado, marque **somente leitura** ("Read") para os objetos abaixo. Os nomes exatos dos escopos mudam de tempos em tempos: confira na própria tela do app privado e marque o escopo de leitura de cada objeto da lista.
  - Empresas (companies), por exemplo `crm.objects.companies.read`
  - Contatos (contacts), por exemplo `crm.objects.contacts.read`
  - Negócios (deals), incluindo os pipelines de negócios, por exemplo `crm.objects.deals.read`
  - Proprietários/usuários (owners), por exemplo `crm.objects.owners.read`
  - Notas, e-mails, ligações e reuniões ligados aos contatos (engajamentos/atividades). Procure na tela os escopos de leitura desses objetos (podem aparecer como "notes", "emails", "calls", "meetings" ou como e-mails de vendas, por exemplo `sales-email-read`).
  - Se depois da importação faltar algum tipo de dado, o erro mostra "HTTP 403": volte ao app privado, marque o escopo de leitura que faltou e gere o token de novo (e rode `npx firebase functions:secrets:set HUBSPOT_TOKEN` outra vez).

## 3. Deploy

```powershell
npx firebase deploy --only firestore:rules,firestore:indexes,functions
```

O deploy de `functions` executa antes `npm --prefix functions run build` (type check + empacotamento com esbuild, que embute o pacote `@crm/shared`); o comando funciona no PowerShell e no Prompt de Comando. Se o build falhar, nada é publicado.

**Primeiro deploy: APIs do Google Cloud.** O primeiro deploy ativa várias APIs do projeto (Cloud Functions, Cloud Build, Artifact Registry, Cloud Run, Eventarc, Cloud Scheduler, Cloud Tasks, Secret Manager). Isso pode levar alguns minutos e o terminal pode perguntar se deseja ativá-las: responda que sim (`Y`). Se o deploy falhar dizendo que uma API acabou de ser ativada, espere 2 a 5 minutos e rode o mesmo comando de novo.

**Permissões (IAM) das filas de tarefas.** Se a importação do HubSpot ou as listas de domínios falharem ao enfileirar tarefas (erro de permissão citando Cloud Tasks ou `iam.serviceAccounts.actAs`), dê as permissões pelo navegador: Console Google Cloud > **IAM e administrador > IAM** > na linha da conta de serviço padrão do Compute (`<número-do-projeto>-compute@developer.gserviceaccount.com`; o número do projeto aparece na página inicial do console) clique no lápis > **Adicionar outro papel** e adicione **"Enfileirador do Cloud Tasks" (Cloud Tasks Enqueuer)** e **"Usuário da conta de serviço" (Service Account User)** > Salvar. Depois tente a ação de novo.

**Projeto de produção: `start-hub-2fa8a`.** O `.firebaserc` aponta para `demo-startrh` (emuladores), então em produção use sempre `--project start-hub-2fa8a`. Banco Firestore em `southamerica-east1`. O build também precisa do papel **"Conta de serviço do Cloud Build"** na conta `...-compute@developer.gserviceaccount.com`.

**Política da organização (startrh.io) e acesso às funções.** A organização bloqueia acesso público (`iam.allowedPolicyMemberDomains`), então o deploy termina com "Failed to set invoker" e a política continua como está. Em vez de abrir exceção, o acesso foi liberado desligando a checagem de IAM só nas funções chamadas de fora: as da tela, os webhooks (`unipileWebhook`, `unipileAccountNotify`, `apolloPhoneWebhook`) e as de login. As agendadas, as filas e `onContactCreated` continuam fechadas. Cada função chamada de fora faz a própria checagem (login @startrh.io ou segredo do webhook). **Depois de cada deploy**, confira se essas funções ainda respondem. Se alguma parar, quem tem acesso ao `gcloud` roda, para cada uma:

```
gcloud run services update NOME --region southamerica-east1 --no-invoker-iam-check
```

Teste rápido: uma chamada sem login para `getCreditSummary` deve responder `401` com "Login necessário" (não um erro 403 do Google).

O deploy também publica as funções da Fase 2 (motor de cadências); veja a seção 8.

Funções publicadas na Fase 1 (região `southamerica-east1`): `beforeUserCreated`, `beforeUserSignedIn`, `apolloAutoSearch`, `runApolloSearchNow`, `submitDomainList`, `processDomainTask`, `updateSettings`, `updateSdr`, `reassignCompany`, `addDoNotContact`, `getCreditSummary`, `releaseExpiredOwnership`, `startHubspotImport`, `runHubspotImportTask`, `hubspotDailySync`.

### Funções de bloqueio (login)

As funções `beforeUserCreated` e `beforeUserSignedIn` normalmente são registradas sozinhas no Identity Platform pelo deploy. **Confira**: Console Google Cloud > Identity Platform > Configurações > aba **Triggers** (Gatilhos de bloqueio). Devem aparecer "Before account creation" (`beforeUserCreated`) e "Before sign in" (`beforeUserSignedIn`). Se estiverem vazios, selecione a função correspondente em cada gatilho e salve.

Sem elas ativas, qualquer conta Google conseguiria entrar; confirme antes de divulgar o endereço.

## 4. Primeiro acesso

- O documento `config/settings` **não é criado automaticamente**. Enquanto ele não existir, o sistema usa os valores padrão do código (o `getSettings` mescla o que estiver salvo sobre os padrões). O documento só passa a existir na primeira vez que um administrador salvar as configurações na tela de Configurações (função `updateSettings`).
- Padrões: domínio permitido `startrh.io`, master `comercial@startrh.io`, posse de 90 dias, fuso `America/Sao_Paulo`, teto mensal de 1000 créditos, meta diária de 30 leads.
- Entre com a conta `comercial@startrh.io` (conta Google do domínio `startrh.io`): ela recebe o papel de master. Os demais usuários são criados no primeiro login. Contas master ficam **fora do rodízio** de leads por padrão; para incluir uma, use a tela Equipe.

## 5. Migração do HubSpot: checklist antes de importar

1. No HubSpot, em **Configurações > Propriedades**, confirme que existem estes nomes internos:
   - Contatos: `hs_linkedin_url`, `hs_sequences_is_enrolled`, `lastmodifieddate`
   - Empresas e negócios: `hs_lastmodifieddate`
2. A importação completa roda em etapas: cada execução trabalha até ~25 minutos, salva onde parou e agenda a próxima sozinha, até terminar (você recebe uma notificação no fim). Se falhar com "tempo esgotado", avise o time técnico (não repita várias vezes).
3. A sincronização diária (`hubspotDailySync`) roda às 03:00 (horário de São Paulo) e depende da opção `hubspotSyncEnabled` nas configurações (padrão: ligada).

## 6. Vercel (site)

1. Importe o repositório na Vercel e defina **Root Directory = `web`** (framework Next.js).
2. Em Settings > Environment Variables, cadastre (valores do app web do Firebase):
   - `NEXT_PUBLIC_FIREBASE_API_KEY`
   - `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`
   - `NEXT_PUBLIC_FIREBASE_PROJECT_ID`
   - `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`
   - `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`
   - `NEXT_PUBLIC_FIREBASE_APP_ID`
3. **Não** defina `NEXT_PUBLIC_USE_EMULATORS` em produção (ele aponta o site para os emuladores locais e quebraria o login).
4. Depois do primeiro deploy, adicione o domínio da Vercel em Authentication > Domínios autorizados (item 1.5).

## 7. Rodar localmente com emuladores

Usa o Java 21 que já está na sua pasta de usuário (os emuladores precisam dele); não instale nada.

1. Crie `functions/.secret.local` (já ignorado pelo git) com valores falsos:
   ```
   APOLLO_API_KEY=dummy
   HUBSPOT_TOKEN=dummy
   ```
2. Gere o build das funções e inicie os emuladores (terminal 1):
   ```powershell
   npm run build -w functions
   npx firebase emulators:start --only auth,firestore,functions
   ```
   (Para usar os emuladores sem tocar no projeto real, use `--project demo-startrh`.)
3. Em `web/.env.local`, copie `web/.env.local.example` e defina `NEXT_PUBLIC_USE_EMULATORS=1` (os demais valores `NEXT_PUBLIC_FIREBASE_*` podem ficar com qualquer texto; use o projeto `demo-startrh` em `NEXT_PUBLIC_FIREBASE_PROJECT_ID`).
4. Site (terminal 2):
   ```powershell
   npm run dev -w web
   ```
   Abra `http://localhost:3000` (use `localhost`, não `127.0.0.1`). Com os emuladores o login usa redirecionamento para a tela de contas de teste do emulador, em vez de janela pop-up.
5. Dados de exemplo (terminal 3, com os emuladores rodando; o seed usa `127.0.0.1:8080` e o projeto `demo-startrh` por padrão):
   ```powershell
   npx -y tsx functions/scripts/seed.ts
   ```

## 8. Fase 2: motor de cadências (Unipile, Apollo e Gemini)

Tudo aqui também funciona sem administrador: `npx firebase ...`, consoles no navegador e segredos digitados por você.

**Importante: nada sai antes de existir uma cadência padrão ou uma inscrição manual.** Contatos novos só entram numa cadência sozinhos se o master definir uma cadência como **padrão do rodízio**; fora isso, só sai mensagem para quem um SDR inscrever manualmente. Mesmo assim, as ações só acontecem em dias úteis, das 09:00 às 18:00 (horário de São Paulo), respeitando os limites diários de cada conta.

### 8.1 Novos segredos

Rode cada comando e **digite o valor quando o terminal pedir** (nunca coloque valores em arquivos do repositório):

```powershell
npx firebase functions:secrets:set UNIPILE_API_KEY
npx firebase functions:secrets:set UNIPILE_DSN
npx firebase functions:secrets:set UNIPILE_WEBHOOK_SECRET
npx firebase functions:secrets:set APOLLO_WEBHOOK_TOKEN
```

- `UNIPILE_API_KEY`: chave de API do painel do Unipile (Access tokens).
- `UNIPILE_DSN`: o endereço da sua instância **sem `https://`**, por exemplo `api12.unipile.com:14234`. É o mesmo host usado na conferência `https://{DSN}/api-json` (seção 9).
- `UNIPILE_WEBHOOK_SECRET`: uma senha longa que você inventa (40 caracteres ou mais, letras e números aleatórios). O Unipile envia esse valor no cabeçalho `Unipile-Auth` de todo webhook, e a função recusa o que não vier com ele. No PowerShell, para gerar uma:
  ```powershell
  -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 48 | ForEach-Object {[char]$_})
  ```
- `APOLLO_WEBHOOK_TOKEN`: outra senha longa, gerada do mesmo jeito. O Apollo a devolve na URL `?token=` quando entrega o telefone.

`APOLLO_API_KEY` e `HUBSPOT_TOKEN` (seção 2) continuam os mesmos.

### 8.2 Vertex AI (Gemini)

A IA só classifica respostas de leads (negativa, ausência, real, incerta); as mensagens enviadas são modelos fixos. O Gemini roda pela Vertex AI usando a conta de serviço das functions, sem chave de API.

1. Console Google Cloud > **APIs e serviços > Biblioteca** > procure **Vertex AI API** > **Ativar**.
2. Console Google Cloud > **IAM e administrador > IAM**. Na linha da conta de serviço das functions (por padrão, a conta padrão do Compute: `<número-do-projeto>-compute@developer.gserviceaccount.com`) clique no lápis > **Adicionar outro papel** > **"Usuário da Vertex AI" (Vertex AI User)** > Salvar.
   - Se as functions usarem outra conta de serviço, confira em Console Google Cloud > Cloud Run > a função (ex.: `unipileWebhook`) > aba **Segurança** > "Conta de serviço".
3. O modelo fica em Configurações > "Modelo do Gemini" (padrão `gemini-3.8-flash`). A chamada usa `location: global` (não depende da região das functions). Se o nome do modelo não existir, troque-o aqui, sem novo deploy.

### 8.3 Deploy (regras, índices e functions)

```powershell
npx firebase deploy --only firestore:rules,firestore:indexes,functions
```

- A Fase 2 **adicionou vários índices** em `firestore.indexes.json` (inscrições, interações, tarefas e alertas de resposta). Eles são criados pelo mesmo comando e levam alguns minutos para ficar prontos: Console Firebase > Firestore > **Índices**; espere todos ficarem com status "Ativado". Enquanto algum estiver "Criando", telas como Interações, Tarefas ou o pop-up de respostas podem mostrar erro de "índice necessário".
- As regras do Firestore (`firestore.rules`) também foram atualizadas para as novas coleções (somente leitura para os clientes) e vão no mesmo comando.
- Se aparecer um aviso de que há índices no projeto que não estão no arquivo, responda `N` (não apagar), a menos que saiba que eles são antigos.
- Novas funções da Fase 2: `createCadence`, `updateCadence`, `archiveCadence`, `setDefaultCadence`, `createConnectLink`, `registerUnipileWebhooks`, `unipileAccountNotify`, `unipileWebhook`, `apolloPhoneWebhook`, `runCadenceStep`, `answerReplyAlert`, `reclassifyReplyAlert`, `handleReplyByPhone`, `completeSdrTask`, `engineTick`, entre outras (inscrição, pausa e encerramento). Se o deploy listar mais funções, é normal.
- Se alguma função nova falhar ao enfileirar tarefas por permissão, veja o parágrafo de IAM do Cloud Tasks na seção 3.

### 8.4 Depois do deploy

1. **Webhooks do Unipile.** Entre no site como master (`comercial@startrh.io`), abra **Configurações** e clique em **"Registrar webhooks do Unipile"**. O botão cria os cinco webhooks do CRM no Unipile (mensagens, relações, status de conta, e-mail, rastreio de e-mail), todos apontando para a função `unipileWebhook` e com o cabeçalho `Unipile-Auth`. Pode clicar de novo sem problema: os que já existem são mantidos. Se mudar o `UNIPILE_WEBHOOK_SECRET`, apague os webhooks `crm-*` no painel do Unipile e clique outra vez.
2. **Contas dos SDRs.** Cada SDR entra no site, abre **Minhas contas** e clica **"Conectar LinkedIn"** e **"Conectar e-mail"** (Google). O Unipile abre uma janela própria de autorização. A conta aparece como conectada em poucos segundos. Sem as duas contas, o SDR não recebe leads novos (só vale se a regra `requireConnectedChannels` estiver ligada; ela vem desligada por padrão e não aparece na tela Configurações).
3. **Primeira cadência.** Menu **Cadências > Nova cadência**: dê um nome, monte os passos (e-mail, convite do LinkedIn sem nota, mensagem, comentário, ligação, tarefa) e salve. Para que ela seja usada automaticamente em contatos novos, clique em **"Definir como padrão"** na lista de cadências (ou escolha em Configurações > cadência padrão). Sem padrão, ninguém é inscrito sozinho.
4. **Inscrição manual.** Na página de uma empresa, o dono do contato escolhe a cadência e clica **"Inscrever"**.

## 9. Roteiro de teste com uma conta interna

Faça isto **antes** de ligar a cadência padrão para o time. Use uma pessoa do time como "lead de mentira" (com a autorização dela): precisa ter e-mail e LinkedIn, e não ser o SDR dono do contato.

1. Crie uma cadência curta de teste (ex.: passo 1 e-mail com 0 dias, passo 2 convite do LinkedIn com 0 dias, passo 3 mensagem do LinkedIn, passo 4 ligação), **sem** marcá-la como padrão. Coloque um link no corpo do e-mail (para testar o clique).
2. Crie (ou use) um contato da empresa com o e-mail e o LinkedIn dessa pessoa. O contato precisa ter dono (um SDR com as duas contas conectadas), país Brasil e nenhum bloqueio.
3. Inscreva o contato manualmente e confira, nesta ordem (só roda em dia útil, das 09:00 às 18:00; fora disso a etapa fica para a próxima janela):
   - **Envio:** o e-mail chega à caixa da pessoa **vindo da conta do SDR dono**; em Interações aparece "Enviou o e-mail 1 da cadência ...".
   - **Abertura:** a pessoa abre o e-mail; aparece "Abriu o e-mail 1 ...". Aberturas contam como sinal fraco.
   - **Clique:** a pessoa clica no link; aparece "Clicou no link ...". Cliques logo depois do envio (abaixo de "Segundos do filtro de robô") aparecem como "Possível clique automático".
   - **Aceite:** a pessoa aceita o convite do LinkedIn; aparece "Aceitou o convite de conexão no LinkedIn" e a próxima etapa é agendada.
   - **Resposta:** a pessoa responde ao e-mail (ou à mensagem do LinkedIn) com um texto real; a cadência é encerrada ("resposta") e o **pop-up de resposta** aparece para o SDR dono, com o texto recebido. Teste também responder pelo pop-up, reclassificar (negativa, ausência, resposta automática) e a opção de telefone. Se o SDR ignorar, passado o prazo em horas úteis o alerta aparece também para o master.
   - **Telefone:** depois de uma resposta real, o CRM pede o telefone ao Apollo (gasta crédito de telefone). Em poucos minutos o contato recebe o telefone e aparece "Telefone obtido pelo Apollo" (ou "Telefone não encontrado pelo Apollo"). Um passo de **ligação** cria uma tarefa em **Tarefas** para o SDR.
4. Teste a segurança: em outra inscrição de teste, coloque o contato em "não contatar" no meio da cadência e confirme que a próxima etapa **não** sai.
5. Ao terminar, encerre a inscrição de teste e, se quiser, apague o contato de teste.

### Conferência ao vivo

Estes pontos **não puderam ser verificados sem credenciais reais**: o código foi escrito a partir da documentação. Faça esta conferência no primeiro dia, com o roteiro acima, e **antes** de liberar para o time. Para cada item: o que olhar e onde ajustar se falhar. Os logs ficam em Console Firebase > Functions > Registros (ou `npx firebase functions:log`). A referência do Unipile é a especificação OpenAPI da sua própria instância: `https://{DSN}/api-json` (abra no navegador, com o `{DSN}` do segredo `UNIPILE_DSN`).

**Unipile**

1. **Envio de e-mail (multipart).** O corpo é `multipart/form-data` com `to` e `tracking_options` como **textos JSON** (`[{"identifier":"...","display_name":"..."}]` e `{"opens":true,"links":true,"label":"..."}`).
   - Conferir: em `/api-json`, procure `POST /emails` e veja os tipos de `to` e `tracking_options`. No teste, o e-mail deve chegar; a resposta traz `provider_id` e `tracking_id`.
   - Se falhar: erro 400/422 nos registros da etapa de e-mail (depois de 3 falhas a etapa é pulada, com a mensagem "falha no envio após 3 tentativas" em Interações). Ajuste `sendEmail` em `functions/src/integrations/unipile.ts`.
2. **Início de conversa no LinkedIn (`attendees_ids`).** A primeira mensagem usa `POST /chats` com `attendees_ids` como **um único campo de formulário**.
   - Conferir: em `/api-json`, `POST /chats`: veja se `attendees_ids` aceita um valor simples ou exige lista/campo repetido. No teste, a mensagem aparece na conversa do LinkedIn do lead e a resposta traz `chat_id`.
   - Se falhar: erro 400/422 nos registros e nenhuma linha "Enviou mensagem no LinkedIn" em Interações. Ajuste `startChat` em `functions/src/integrations/unipile.ts` (por exemplo, repetir o campo).
3. **`providerUserId` da conta.** O CRM lê o identificador do dono da conta em `connection_params.im.id` (ou `im.user_id`); contas de e-mail ficam sem ele. Só é usado para reconhecer o e-mail do próprio SDR (junto com o endereço da conta); o eco do LinkedIn é detectado por `account_info.user_id` (item 8).
   - Conferir: depois de conectar, em Firestore > `unipileAccounts/{accountId}` o campo `providerUserId` da conta do LinkedIn deve estar preenchido (compare com `GET https://{DSN}/api/v1/accounts/{id}` com o cabeçalho `X-API-KEY`).
   - Se estiver vazio: ajuste `getAccount` em `functions/src/integrations/unipile.ts`. Sintoma: o endereço da conta não é reconhecido como "do próprio SDR" em e-mails recebidos.
4. **Mapeamento do `type` da conta para o provider.** `LINKEDIN` vira LinkedIn; tipo que contém `GOOGLE` vira Google; que contém `OUTLOOK` vira Outlook; `MAIL`, `IMAP` e `ICLOUD` viram e-mail genérico.
   - Conferir: o `type` devolvido por `GET /accounts/{id}` para uma conta Google (esperado algo como `GOOGLE_OAUTH`) e para LinkedIn (`LINKEDIN`); em Firestore o `provider` salvo deve ser `GOOGLE` / `LINKEDIN`. Contas Microsoft: confira se o `type` contém `OUTLOOK`.
   - Se falhar: a conta some de Minhas contas ou o SDR continua "sem e-mail conectado". Ajuste `providerOf` em `functions/src/services/accounts.ts`.
5. **Rótulo do rastreio (`label`).** O rótulo enviado é `enrollmentId:stepIndex`; os webhooks `mail_opened` e `mail_link_clicked` devem devolvê-lo no campo `label`.
   - Conferir: depois de abrir e clicar, os eventos aparecem em Interações. Se não aparecerem, veja nos registros de `unipileWebhook` o corpo recebido: `label` e `tracking_id` precisam estar presentes.
   - Se falhar: ajuste o roteamento em `functions/src/http/unipileWebhook.ts` e a leitura do rótulo em `functions/src/services/tracking.ts` (há um fallback por `tracking_id`).
6. **Eco do próprio e-mail (`mail_received`).** O Unipile também entrega o que o próprio SDR envia. O CRM detecta pelo endereço do remetente (`from_attendee.identifier`) comparado ao e-mail da conta.
   - Conferir: ao enviar o e-mail do teste, **não** pode aparecer "Respondeu por e-mail" nem pop-up. Confirme que `from_attendee.identifier` e `email_id` existem no corpo do webhook.
   - Se falhar (pop-up falso logo após o envio): ajuste `isOwnAddress` e a leitura dos campos em `functions/src/http/unipileWebhook.ts`.
7. **`new_relation` (aceite do convite).** O CRM usa `user_provider_id` e `user_public_identifier` para achar o contato.
   - Conferir: ao aceitar o convite, o corpo do webhook traz esses campos e Interações mostra "Aceitou o convite...".
   - Se falhar: ajuste a leitura em `functions/src/http/unipileWebhook.ts` e a busca do contato (`onInvitationAccepted`) em `functions/src/services/tracking.ts`.
8. **`message_received` (LinkedIn).** O CRM usa `sender.attendee_provider_id`, `message_id`, `chat_id`, `message` e `account_info.user_id` (para detectar o eco do próprio SDR).
   - Conferir: ao o lead responder pelo LinkedIn, o pop-up aparece; ao o SDR enviar uma mensagem, não aparece.
   - Se falhar: ajuste o caso `message_received` em `functions/src/http/unipileWebhook.ts`.
9. **Status da conta (`{AccountStatus:{...}}`).** O corpo vem aninhado: `AccountStatus.account_id` e `AccountStatus.message` (ex.: `OK`, `CREDENTIALS`).
   - Conferir: desconecte a conta no painel do Unipile e veja `status` virar `disconnected` em `unipileAccounts` e a notificação "desconectou". Reconecte e confira que volta a `ok`.
   - Se falhar: ajuste `parseStatus` em `functions/src/http/unipileWebhook.ts` e o mapa `STATUS_MAP` em `functions/src/services/accounts.ts`.
10. **URL de notificação do link hospedado (`notifyUrl`).** O link de conexão envia `notify_url` = URL da função `unipileAccountNotify` com `?token=` (`functionUrl`; formato `https://southamerica-east1-<projeto>.cloudfunctions.net/unipileAccountNotify`).
    - Conferir: depois de conectar uma conta em Minhas contas, o documento `unipileAccounts/{accountId}` aparece sozinho. O `name` do link é o e-mail do SDR; a notificação deve trazer `status`, `account_id` e `name`.
    - Se a conta não aparecer: veja os registros de `unipileAccountNotify` (403 = token errado). Ajuste `processAccountNotify` em `functions/src/services/accounts.ts` e `functionUrl` em `functions/src/http/urls.ts`.

**Apollo**

11. **`/people/match` síncrono traz `person.id`.** O pedido de telefone chama `POST /people/match` com `reveal_phone_number=true` e `webhook_url`, e usa `person.id` da resposta.
    - Conferir: após uma resposta real, o contato fica com `phoneRequestedAt` preenchido e **sem** `phoneRequestError`.
    - Se falhar: veja `requestPhone` em `functions/src/integrations/apollo.ts` (o formato da resposta não foi confirmado).
12. **Formato do webhook de telefone.** Esperado: `people[].id` (ou `people[].email`, usado para achar o contato) e `people[].phone_numbers[].sanitized_number` (e `type_cd`). Sem `id` nem `email` o telefone é descartado como "pessoa desconhecida".
    - Conferir: em poucos minutos o contato recebe `phone` e aparece "Telefone obtido pelo Apollo". Se não, veja nos registros de `apolloPhoneWebhook` o corpo recebido.
    - Se falhar: ajuste `pickPhone` e o tipo `PhoneWebhookBody` em `functions/src/services/phone.ts`.
13. **Query `?token=` preservada.** A URL do webhook enviada ao Apollo termina em `?token=<APOLLO_WEBHOOK_TOKEN>`.
    - Conferir: o Apollo chama a URL com o `token` (sem ele a função responde 403). Se o telefone nunca chega e os registros mostram 403, o Apollo pode estar removendo a query.
    - Se falhar: ajuste a montagem da URL em `functions/src/services/phone.ts` e a validação em `functions/src/http/apolloPhoneWebhook.ts`.

14. **`has_direct_phone` na busca (leads só com LinkedIn).** A busca `/mixed_people/api_search` devolve `has_direct_phone` como texto (`"Yes"` ou `"Maybe: please request ..."`); o CRM só aceita `"Yes"` (ou `true`) para um resultado sem e-mail e, nesse caso, gasta 1 crédito de match e pede o telefone logo após criar o contato.
    - Conferir: rode uma busca real e veja, nos registros do Apollo ou numa chamada manual, os valores que `has_direct_phone` assume. Depois de rodar a busca automática, contatos sem e-mail devem aparecer com `email` vazio e, em poucos minutos, `phone` preenchido.
    - Se falhar: ajuste `isDefiniteYes` e a leitura de `has_direct_phone` em `functions/src/integrations/apollo.ts`. Se o Apollo nunca devolver "Yes", nenhum lead sem e-mail entra (sem custo).

**Gemini (Vertex AI)**

15. **Chamada com o modelo configurado.** Responda ao e-mail de teste com "Estou de férias até 20/01/2027" e confira que a categoria sai como **ausência**, com data de retorno.
    - Conferir também: o `responseSchema` com `returnDate` aceitando `null` (`nullable`) e o nível de raciocínio baixo (`thinkingLevel`) são aceitos pelo modelo.
    - Se falhar: **todas as respostas saem como "incerta"** (o CRM trata como resposta real, então o pop-up aparece mesmo assim) e os registros de `unipileWebhook` trazem o aviso `gemini classification failed; using incerta`, com o id do modelo e a causa (404 = nome do modelo errado; 403 = papel `Vertex AI User` ou API não ativada). O aviso não inclui o texto da resposta. Ajuste o nome do modelo em Configurações, ou o código em `functions/src/integrations/gemini.ts` (`responseSchema`, `thinkingConfig`).

## 10. Demonstração local da Fase 2

O seed (`functions/scripts/seed.ts`) cria uma cadência de exemplo ("Prospecção RH (exemplo)", 7 passos), inscrições, interações, uma tarefa de ligação aberta e alertas de resposta. Para ver Cadências, Interações, Tarefas e o pop-up:

1. Na seção 7, inclua também no `functions/.secret.local` os valores falsos `UNIPILE_API_KEY=dummy`, `UNIPILE_DSN=dummy`, `UNIPILE_WEBHOOK_SECRET=dummy` e `APOLLO_WEBHOOK_TOKEN=dummy`.
2. Rode emuladores, seed e site como na seção 7.
3. No site, entre com a conta de teste **`comercial@startrh.io`** (master) na tela do emulador. O master vê a cadência em **Cadências**, as interações de todos em **Interações** (alternando o filtro), a tarefa de ligação para Rui Martins em **Tarefas**, o pop-up da resposta de Sofia Prado e a faixa de respostas repassadas (a de Pedro Nunes, da Ana). Entrando como `ana@startrh.io`, o alerta do Pedro aparece como dela.
4. O seed também cria contas do Unipile de mentira (status `ok`) para o master e a Ana, para que os alertas encontrem a conta. **Responder pelo pop-up vai falhar no envio**, porque os segredos locais são falsos e a chamada ao Unipile não passa: o pop-up deve mostrar a mensagem de erro em português e manter o alerta aberto. Isso é o esperado na demonstração.
