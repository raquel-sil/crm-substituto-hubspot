# CRM StartRH — Documento de design

Data: 2026-12-03
Status: rascunho para aprovação

Legenda: itens marcados **(decisão do Claude)** foram propostos por mim durante a conversa ou ao escrever este documento; o resto foi decidido pela Raquel.

---

## 1. Intenção e porquê

A StartRH prospecta decisores de RH. Hoje isso funciona com peças soltas:

- Uma ferramenta que recebe domínios de empresas, gera leads (empresa + contatos de RH) e envia o primeiro e-mail por SMTP.
- Uma ferramenta que varre contatos que estão no Apollo e não estão no HubSpot, insere no HubSpot e associa a uma empresa.
- Em ambos os casos, o HubSpot gera uma cadência de atividades.

Unificar Apollo, HubSpot, SMTP e LinkedIn só por API virou fonte constante de problemas. A decisão é **construir um CRM próprio que substitui o HubSpot**, onde a prospecção roda de forma autônoma (buscar → enriquecer → inscrever em cadência → disparar), com IA personalizando mensagens, e com o time de SDRs supervisionando o que importa.

**Sucesso**: os SDRs trabalham só dentro desse CRM; leads entram sozinhos, as cadências andam sozinhas (depois de ganharem confiança), nenhuma resposta de cliente passa despercebida, e o master enxerga o desempenho de cada SDR.

## 2. Objetivos

1. Busca automática de leads no Apollo por critérios centrais, com distribuição em rodízio entre SDRs.
2. Enriquecimento com e-mail na entrada; telefone só após engajamento.
3. Cadências multicanal (e-mail, convite LinkedIn, mensagem LinkedIn, comentário em post LinkedIn, ligação manual) com envio **exclusivamente via Unipile**.
4. Rastreamento de engajamento e aba **Interações** com eventos detalhados.
5. Classificação de respostas por IA, com regras de desqualificação, pausa por ausência e alerta bloqueante para respostas reais.
6. IA (Gemini) que escreve mensagens personalizadas, começa supervisionada e ganha autonomia por etapa com aprovação do master.
7. IA que gera cadências sob pedido do SDR, sempre com aprovação do SDR.
8. Painéis de desempenho: SDR vê o seu; master vê todos.
9. Aba **Negócios** com pipeline, geração de proposta e contrato pelas automações existentes, envio só com aprovação de SDR.
10. Resumo automático das reuniões (transcrição do Gemini no Meet) nas observações do cliente.

## 3. Não-objetivos

- Envio por SMTP próprio (sai de cena; tudo via Unipile).
- Discador/telefonia integrada: ligação é tarefa manual registrada pelo SDR.
- Marketing (newsletters, landing pages, campanhas em massa).
- App mobile nativo (a web deve funcionar razoavelmente no celular, mas não é foco).
- Cadência 100% automática gerada pela IA sem pedido do SDR.

## 4. Anti-objetivos (falha mesmo que "funcione")

- Conta de LinkedIn de um SDR restrita/banida por excesso de ações.
- Lead respondeu e ninguém viu, ou a cadência continuou disparando depois de uma resposta.
- Dois SDRs abordando a mesma empresa.
- Proposta ou contrato enviado sem um SDR aprovar.
- Créditos do Apollo queimados por cliques de robô/antivírus.
- Contato que disse "não" recebendo nova mensagem.
- SDR vendo o painel de desempenho de colega.
- Um lead do exterior entrar em cadência.

## 5. Restrições

- **Ferramentas disponíveis**: Unipile, Apollo, Firebase/Firestore, Vercel, Gemini (via Firebase). Google Workspace no domínio startrh.io (Meet com anotações do Gemini).
- **Só leads do Brasil** (decisão da Raquel). A regra é que o **contato** precisa estar localizado no Brasil **(decisão do Claude sobre o critério)**. O RH de uma multinacional que trabalha no Brasil entra. O RH de uma empresa brasileira que trabalha fora do país fica de fora.
  - **Busca automática no Apollo**: o filtro "localização: Brasil" é fixo, e o master não consegue removê-lo.
  - **Gerador por domínio**: contatos de fora do Brasil são descartados antes de revelar o e-mail, sem gastar crédito.
  - **Importação do HubSpot**: contatos de fora entram só como histórico e não podem ser inscritos em cadência.
  - **Contato sem localização conhecida**: fica de fora, para não arriscar **(decisão do Claude)**.
- **Login**: somente contas Google `@startrh.io`, validado no cliente, nas regras de segurança do Firestore e no backend.
- **Master**: `comercial@startrh.io`. Guardado como configuração (papel no banco), não fixo no código **(decisão do Claude)**.
- **Contas do LinkedIn**: os SDRs usam contas **gratuitas**. Por isso:
  - só é possível mandar mensagem para conexões (sem InMail);
  - a conta gratuita permite poucos convites com nota personalizada por mês, então o convite padrão vai sem nota **(decisão do Claude)**;
  - os limites diários e semanais são mais baixos.
- **Limites do LinkedIn** por conta, respeitados pelo sistema (valores iniciais conservadores, configuráveis pelo master). Ponto de partida **(decisão do Claude)**:
  - convites: ~15 por dia e ~80 por semana;
  - mensagens: ~40 por dia;
  - comentários: ~15 por dia;
  - só em horário comercial, com espaçamento aleatório entre ações.
- **Unipile**: contratado para **10 contas conectadas**. Cada LinkedIn e cada caixa de e-mail conta como uma conta, então isso cobre até 5 SDRs com LinkedIn + e-mail **(a confirmar no contrato do Unipile)**. O sistema mostra ao master quantas contas estão em uso.
- **Créditos do Apollo**: **1.000 créditos pela API**, de um total de 5.000, considerados como mensais **(decisão do Claude: confirmar se o limite é mensal)**. O sistema controla o gasto:
  - o master define o teto mensal e uma reserva para telefones;
  - a busca de pessoas não gasta crédito, só a revelação de e-mail e de telefone;
  - ao chegar a 80% do teto, o master é avisado;
  - ao chegar a 100%, a entrada automática de leads para, mas os pedidos de telefone continuam usando a reserva.
  - Na prática, isso dá ordem de ~25–35 leads novos por dia útil para o time todo. Uma estimativa melhor sai na fase 1, medindo o custo real por lead.
- **Firebase no plano Blaze** (necessário para Cloud Functions e Cloud Tasks).
- **LGPD** **(decisão do Claude)**: resposta negativa ou pedido de descadastro coloca o contato numa lista de "não contatar", que bloqueia qualquer envio futuro para ele, inclusive se ele reaparecer numa busca do Apollo.

## 6. Abordagens consideradas

| Abordagem | Como | Trade-off |
|---|---|---|
| 1. Tudo na Vercel | Next.js + Firestore; cron da Vercel a cada minuto processa tarefas vencidas | Um só deploy, mas fila, retentativas e limites por conta feitos à mão; cron por minuto exige plano Pro; limite de tempo das funções |
| **2. Telas na Vercel, motor no Firebase (escolhida)** | Next.js na Vercel; Cloud Functions + Cloud Tasks + gatilhos do Firestore no Firebase; Gemini via Firebase | Dois deploys e plano Blaze; em troca, agendamento preciso, retentativas e controle de taxa prontos, motor colado aos dados e ao Gemini |
| 3. Vercel + Inngest/Trigger.dev | Cadências como fluxos duráveis | Elegante, mas mais um serviço pago e externo, contra o objetivo de reduzir integrações |

**Escolhida: 2**, porque o núcleo do sistema é executar a ação certa na hora certa, sem estourar limites, reagindo a eventos — exatamente o que Cloud Tasks + gatilhos do Firestore fazem bem.

## 7. Arquitetura

```
[Vercel: Next.js (telas)]  ──Firebase Auth / Firestore SDK──►  [Firestore]
         │                                                        ▲  │ gatilhos
         └── chamadas autenticadas ──►  [Cloud Functions] ◄───────┘  │
                                         │  ▲                        ▼
                     Cloud Tasks (agenda cada ação) ─┘  │   [Gemini via Firebase]
                                                        │
          Webhooks: Unipile (e-mail, tracking, LinkedIn), Apollo (telefone)
```

- **Vercel / Next.js**: todas as telas. Leitura em tempo real do Firestore (para Interações e pop-up de resposta).
- **Cloud Functions**: busca no Apollo, rodízio, motor de cadência, envio via Unipile, recepção de webhooks, classificação de respostas, IA, geração de documentos, ingestão de transcrições.
- **Cloud Tasks**: cada ação de cadência vira uma tarefa agendada para o horário exato, com retentativa. Controle de taxa por conta de LinkedIn/e-mail do SDR (implementação fica com o construtor: fila por SDR ou contador no Firestore).
- **Firestore**: fonte única de verdade.
- **Gemini via Firebase**: toda a IA do projeto (mensagens, gerador de cadências, classificação de respostas, resumo de reuniões) **(decisão do Claude, alinhada à preferência da Raquel por Gemini)**.

## 8. Usuários, papéis e visibilidade

| Papel | Quem | Vê | Faz |
|---|---|---|---|
| SDR | qualquer conta `@startrh.io` | todas as empresas, contatos, cadências, Interações e negócios do time; **apenas o próprio** painel de desempenho | age (aprovar, disparar, pausar, responder) só sobre leads e negócios **dos quais é dono** |
| Master | `comercial@startrh.io` | tudo, inclusive painéis de todos e visão consolidada | tudo que o SDR faz em qualquer lead; reatribuir donos; configurar critérios do Apollo, rodízio, limites; liberar autonomia de etapas |

**(decisão do Claude)**: "colegas veem, só o dono age" e "master pode reatribuir".

## 9. Entrada de leads

### 9.1 Busca no Apollo
- O master define **critérios centrais** (cargos de RH, setor, tamanho, região etc.) e um volume diário/semanal.
- Uma função agendada busca pessoas no Apollo pelos critérios, descarta quem já existe no CRM ou está na lista de "não contatar", e enriquece com **e-mail** (Apollo people match / reveal).
- Contatos sem e-mail válido entram mesmo assim se houver LinkedIn, para cadências só-LinkedIn **(decisão do Claude)**.

### 9.2 Rodízio
- Leads novos são distribuídos entre SDRs em rodízio.
- **Trava por empresa (decisão do Claude)**: se a empresa já tem dono, o contato vai para esse dono, fora do rodízio.
- **Identidade da empresa (decisão do Claude)**: a empresa é identificada pelo domínio principal normalizado (sem `www`, minúsculo). O ID de organização do Apollo fica guardado como chave secundária para casar registros.
- **Fim da posse (decisão do Claude)**: o SDR perde a posse da empresa quando ela passa 90 dias sem cadência ativa e sem negócio aberto. Isso também acontece se todos os contatos forem desqualificados. A partir daí, a empresa volta para o rodízio. O master pode liberar ou reatribuir a empresa a qualquer momento.
- **Elegibilidade (decisão do Claude)**: pula SDR sem LinkedIn/e-mail conectado no Unipile, SDR acima do limite de leads ativos, SDR marcado como fora do rodízio pelo master. Master pode ajustar peso por SDR.

### 9.2.1 Gerador por domínio (segunda porta de entrada)
- Continua existindo, para quando o time montar listas. Ele vira uma tela do CRM: o SDR cola ou sobe uma lista de domínios, e o sistema busca no Apollo os decisores de RH de cada empresa **(decisão do Claude: reconstruir dentro do CRM, sem o envio por SMTP)**.
- Os leads passam pelo mesmo caminho da busca automática: tira duplicados, consulta a lista de não contatar, revela e-mail (gastando créditos do mesmo teto) e inscreve em cadência.
- **Dono (decisão do Claude)**: quem subiu a lista fica dono das empresas da lista, sem rodízio. A exceção é a empresa que já tem dono, que continua com ele. O SDR vê quais empresas da lista já pertenciam a outro SDR.

### 9.3 Inscrição em cadência
- Após atribuído, o lead é inscrito na cadência padrão definida pelo master para leads do rodízio, ou o SDR escolhe outra **(decisão do Claude: definir regra exata é do construtor/configuração)**.

### 9.4 Telefone
- Solicitado ao Apollo (assíncrono, via webhook) **somente** quando houver engajamento qualificado: clique em link (filtrado), resposta por e-mail, aceite de convite no LinkedIn ou resposta no LinkedIn **(decisão do Claude: incluir sinais do LinkedIn; abertura de e-mail NÃO conta)**.
- **Filtro de robô (decisão do Claude)**: cliques ocorridos poucos segundos após a entrega, ou vários links clicados ao mesmo tempo, são marcados como prováveis robôs e não disparam telefone (mas aparecem em Interações marcados como "possível clique automático").

## 10. Contas dos SDRs no Unipile

- Cada SDR conecta o **próprio** LinkedIn e a **própria** caixa de e-mail (Google Workspace) ao Unipile por uma tela do CRM (fluxo de autenticação hospedado do Unipile).
- Todas as ações de um lead saem das contas do SDR dono.
- Se uma conta desconectar, as tarefas daquele SDR pausam e ele e o master são notificados.

## 11. Cadências

### 11.1 Estrutura
- Uma cadência tem 7–8 tarefas (pode variar). Cada tarefa: canal (e-mail, convite LinkedIn, mensagem LinkedIn, comentário em post LinkedIn, ligação manual, tarefa manual genérica), atraso desde a anterior, orientações de conteúdo/modelo.
- Ações só em dias úteis e horário comercial do fuso do lead (padrão: America/Sao_Paulo) **(decisão do Claude)**.
- Comentário em post: a IA busca um post recente do lead via Unipile; se não houver post recente, a tarefa é pulada **(decisão do Claude)**.
- Convite LinkedIn: se já são conexões, pula; mensagem LinkedIn exige conexão aceita — se ainda não aceitou, a tarefa espera até um prazo e então é pulada **(decisão do Claude)**.
- **Versionamento (decisão do Claude)**: editar uma cadência cria nova versão; leads já inscritos seguem a versão em que entraram.

### 11.2 Cadências geradas por IA
- Só quando o SDR pede, descrevendo em texto livre o que considerar.
- A IA propõe a cadência completa como **rascunho**; o SDR edita qualquer coisa e aprova. **Nunca fica automático.**
- Edições feitas pelos SDRs viram referência para as próximas gerações.
- Depois de aprovada, fica disponível para todo o time; só criador e master editam/arquivam **(decisão do Claude)**.

### 11.3 Execução
- Ao inscrever um lead, a próxima tarefa é agendada no Cloud Tasks. Ao executar: gera conteúdo (IA) → se a etapa é supervisionada, vai para a fila de aprovação do SDR dono; se autônoma, envia (respeitando limites) → agenda a próxima.
- Tarefas manuais (ligação) aparecem na lista de tarefas do SDR com prazo; contam para o painel.
- Qualquer resposta real, negativa ou ausência interrompe/pausa a cadência imediatamente (ver §13).

## 12. Supervisão e autonomia das mensagens

- **Início: tudo supervisionado.** A IA rascunha cada mensagem (personalizada pelo perfil do lead e da empresa); o SDR aprova, edita ou rejeita com motivo.
- O sistema guarda rascunho original × versão enviada.
- **Aprendizado**: aprovadas/editadas viram exemplos consultados pela IA; padrões recorrentes de correção viram regras no guia de estilo da cadência. Não há fine-tuning.
- **Autonomia por etapa** (etapa = tarefa N de uma cadência):
  - Métrica: taxa de aprovação sem edição.
  - Patamar **(decisão do Claude)**: ≥ 90% nos últimos ≥ 30 envios.
  - Ao atingir: o sistema **avisa o master, que confirma** a liberação (decisão da Raquel).
  - Mesmo liberada: ~10% das mensagens continuam indo para revisão **(decisão do Claude)**.
  - Reversão automática para supervisionado se a taxa de respostas negativas ou de edições na amostra subir acima de um limite configurável **(decisão do Claude)**.
- **Fila de aprovação**: SDR vê seus rascunhos pendentes; rascunho pendente por muito tempo não dispara sozinho — a tarefa espera (com alerta ao SDR após um prazo) **(decisão do Claude)**.
- Proposta, contrato e cadências geradas por IA **sempre** supervisionados.

## 13. Rastreamento, respostas e aba Interações

### 13.1 Eventos registrados em Interações
Cada evento descreve exatamente a ação, o canal, o lead, a empresa, a cadência/etapa e o horário. Exemplos:
- "Abriu o e-mail 3 da cadência Varejo" (abertura é registrada, mas marcada como sinal fraco)
- "Clicou no link *case-de-sucesso* do e-mail 2" / "Possível clique automático"
- "Aceitou o convite de conexão no LinkedIn"
- "Respondeu no LinkedIn" / "Respondeu por e-mail"
- "Telefone obtido pelo Apollo"

Visível para todo o time; filtro "meus leads" como padrão **(decisão do Claude)**.

### 13.2 Classificação de respostas (Gemini)
| Classe | Ação |
|---|---|
| Negativa ("não tenho interesse", "me remova") | Remove da cadência, marca contato como **desqualificado**, adiciona à lista de não contatar, registra em Interações |
| Férias / fora do escritório | Pausa a cadência até a data de retorno informada na mensagem; se não houver data, **7 dias**. Retoma no máximo **2 vezes**; numa 3ª ausência, a cadência fica pausada e o SDR é notificado para decidir **(decisão do Claude sobre o que fazer na 3ª)** |
| Resposta real (positiva, neutra, pergunta, "fale com fulano") | Para a cadência, pede telefone, registra em Interações e abre o **pop-up de alerta** para o SDR dono |
| Classificação incerta | Tratada como resposta real (mais seguro) **(decisão do Claude)** |

Vale para respostas por e-mail e por LinkedIn **(decisão do Claude)**.

### 13.3 Pop-up de resposta
- Aparece para o SDR dono em qualquer tela do CRM, em tempo real.
- Mostra a mensagem completa do cliente.
- **Só pode ser fechado depois de rolar até o fim E enviar um retorno ao cliente** pelo próprio pop-up (sai via Unipile, pelo mesmo canal da resposta) **(decisão do Claude sobre o que significa "dar um retorno")**.
- **Saídas além de responder** (aprovadas pela Raquel):
  - **Reclassificar**: o SDR indica que é resposta automática, negativa ou ausência, e o sistema aplica a regra daquela classe. A correção também serve de aprendizado para o classificador.
  - **Tratei por telefone**: o SDR escreve uma nota obrigatória, que fica no histórico do contato.
  - **Repasse ao master**: se o pop-up ficar sem retorno por 4 horas úteis **(decisão do Claude sobre o prazo, configurável)**, o master é avisado e pode assumir ou reatribuir.
- Se o SDR estiver offline, o pop-up aparece no próximo acesso; vários pendentes formam uma fila **(decisão do Claude)**.
- A partir da resposta, o SDR pode converter o lead em **negócio** (§15).

## 14. Painéis de desempenho

- **SDR**: só o próprio. **Master**: cada SDR e o time consolidado.
- Métricas mínimas **(decisão do Claude)**: tarefas concluídas / atrasadas / puladas; mensagens enviadas por canal; taxa de aceite de convite; taxa de resposta (total e positiva); tempo até responder um lead que respondeu; rascunhos aprovados × editados × rejeitados; reuniões marcadas; negócios criados e avançados; leads ativos.
- Período selecionável (semana, mês, personalizado).

## 15. Negócios

- Pipeline com etapas iniciais **(decisão do Claude, configurável)**: Reunião marcada → Reunião realizada → Proposta → Contrato → Ganho / Perdido.
- Criado pelo SDR a partir de uma resposta real ou manualmente.
- **Proposta**: automação existente em HTML (montada pelo Claude). **Contrato**: código do head da Raquel (zip pendente). O CRM passa os dados do negócio para essas automações, gera o documento como **rascunho**, o SDR revisa/ajusta e só então envia. Registro de quem aprovou e quando.
- Envio ao cliente: pelo e-mail do SDR via Unipile **(decisão do Claude, a confirmar ao ver o código do contrato)**.

## 16. Resumo das reuniões

- As anotações/transcrição do Gemini no Meet ficam como Google Doc no Drive do organizador, ligadas ao evento da agenda.
- **(decisão do Claude)**: o CRM obtém permissão de leitura de Agenda e Drive do SDR (ou delegação no domínio pelo admin do Workspace — escolha do construtor), localiza após a reunião o documento do evento cujos convidados incluem o e-mail do lead, e o Gemini gera um resumo com pontos principais, dores, próximos passos e objeções, salvo nas **observações do cliente**.
- Alternativa manual: SDR cola o link do documento.

## 16.1 Migração do HubSpot

- Objetivo: deixar de usar o HubSpot. Os dois rodam juntos por um tempo e depois o HubSpot é desligado.
- **O que vem do HubSpot (decisão do Claude)**:
  - empresas, contatos e donos (casados com os SDRs pelo e-mail);
  - negócios e suas etapas;
  - notas e o histórico de atividades (e-mails, ligações, reuniões), em modo só leitura no histórico do contato;
  - contatos desqualificados ou que pediram para sair, que vão para a lista de não contatar.
- **Posse**: empresa com dono no HubSpot chega ao CRM já com esse dono, e a regra de fim de posse (§9.2) vale a partir da importação.
- **Período em paralelo (decisão do Claude)**:
  - contatos que estão numa sequência ativa do HubSpot no momento da importação ficam marcados como "em cadência no HubSpot" e o CRM não os inscreve até a sequência terminar;
  - leads novos entram só pelo CRM;
  - a importação roda de novo diariamente (só leitura do HubSpot) até o desligamento, para pegar atualizações feitas lá.
- **Desligamento**: decidido pelo master, depois que nenhum contato estiver mais em sequência ativa no HubSpot.
- A importação usa a API do HubSpot com um token de app privado.

## 17. Fases de entrega

1. **Base**: projeto Next.js + Firebase, login `@startrh.io`, papéis, empresas/contatos, busca Apollo, rodízio, gerador por domínio, controle de créditos, lista de não contatar, **migração do HubSpot** (+3–4 dias, entra antes da primeira busca automática para não abordar empresas que já têm dono).
2. **Motor**: conexão de contas Unipile, cadências (sem IA, modelos fixos), Cloud Tasks, limites, webhooks, rastreamento, Interações, classificação de respostas, pop-up, pausa por ausência, telefone sob engajamento.
3. **IA**: mensagens personalizadas, fila de aprovação, aprendizado, autonomia por etapa, gerador de cadências.
4. **Painéis**: SDR e master.
5. **Negócios**: pipeline, proposta e contrato com aprovação, resumo de reuniões.

O fluxo ponta a ponta das fases 1 e 2, com mensagens de modelo, fica pronto para testes por volta da semana 3–4. Com a migração do HubSpot, o sistema inteiro fica pronto para testes em ~5–6 semanas.

Cada fase terá seu próprio plano de implementação.

**Quem constrói e linha de corte (decisão do Claude)**: o Claude constrói com agentes do Superpowers. A Raquel fornece contas e chaves e faz os testes. As fases seguem em ordem. Se o prazo apertar, as fases 1 e 2 são o mínimo para começar os testes. Da fase 3, a fila de aprovação com mensagens da IA entra primeiro. A autonomia por etapa e o gerador de cadências vêm depois. As fases 4 e 5 podem deslizar sem bloquear os testes.

## 18. Deixado para o construtor

- Modelo de dados exato do Firestore e índices.
- Estrutura das filas do Cloud Tasks e mecanismo de limite por conta.
- Biblioteca de UI e design visual (a definir na fase 1).
- Endpoints específicos do Unipile e do Apollo; formato dos webhooks.
- Prompts do Gemini.
- Estratégia de testes (com Unipile e Apollo simulados em testes automatizados).

## 19. Pendências conhecidas

- Código do contrato (zip do head) e HTML da proposta: necessários para a fase 5.
- Confirmar se os 1.000 créditos do Apollo pela API são mensais.
- Confirmar no contrato do Unipile que cada LinkedIn e cada e-mail contam como uma conta.
