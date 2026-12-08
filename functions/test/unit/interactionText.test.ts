import { describe, expect, it } from "vitest";
import { describeInteraction, emailNumber } from "../../src/domain/interactionText";

describe("describeInteraction (§13.1)", () => {
  it("uses the exact pt-BR texts", () => {
    expect(describeInteraction("email_opened", { emailNumber: 3, cadenceName: "Varejo" })).toBe(
      "Abriu o e-mail 3 da cadência Varejo",
    );
    expect(describeInteraction("link_clicked", { link: "case-de-sucesso", emailNumber: 2 })).toBe(
      "Clicou no link case-de-sucesso do e-mail 2",
    );
    expect(
      describeInteraction("link_clicked", { link: "case-de-sucesso", emailNumber: 2, suspectedBot: true }),
    ).toBe("Possível clique automático no link case-de-sucesso do e-mail 2");
    expect(describeInteraction("invite_accepted", {})).toBe("Aceitou o convite de conexão no LinkedIn");
    expect(describeInteraction("linkedin_replied", {})).toBe("Respondeu no LinkedIn");
    expect(describeInteraction("email_replied", {})).toBe("Respondeu por e-mail");
    expect(describeInteraction("message_received", { channel: "email" })).toBe("Mensagem recebida por e-mail");
    expect(describeInteraction("message_received", { channel: "linkedin" })).toBe("Mensagem recebida pelo LinkedIn");
    expect(describeInteraction("phone_found", {})).toBe("Telefone obtido pelo Apollo");
  });

  it("describes the executor's own kinds", () => {
    expect(describeInteraction("email_sent", { emailNumber: 1, cadenceName: "Varejo" })).toBe(
      "Enviou o e-mail 1 da cadência Varejo",
    );
    expect(describeInteraction("invite_sent", {})).toBe("Enviou convite de conexão no LinkedIn");
    expect(describeInteraction("linkedin_message_sent", {})).toBe("Enviou mensagem no LinkedIn");
    expect(describeInteraction("comment_posted", {})).toBe("Comentou um post no LinkedIn");
    expect(describeInteraction("step_skipped", { reason: "Já era conexão" })).toBe("Já era conexão");
    expect(describeInteraction("call_task_created", { taskKind: "call" })).toBe("Tarefa de ligação criada");
    expect(describeInteraction("call_task_created", { taskKind: "task" })).toBe("Tarefa criada");
    expect(describeInteraction("phone_not_found", {})).toBe("Telefone não encontrado pelo Apollo");
    expect(describeInteraction("cadence_paused", { cadenceName: "Varejo" })).toBe("Cadência Varejo pausada");
    expect(describeInteraction("cadence_resumed", { cadenceName: "Varejo" })).toBe("Cadência Varejo retomada");
    expect(describeInteraction("cadence_stopped", { cadenceName: "Varejo" })).toBe("Cadência Varejo encerrada");
  });
});

describe("emailNumber", () => {
  const steps = [
    { channel: "linkedin_invite" },
    { channel: "email" },
    { channel: "call" },
    { channel: "email" },
    { channel: "email" },
  ] as const;
  it("counts only email steps, from 1", () => {
    expect(emailNumber(steps, 1)).toBe(1);
    expect(emailNumber(steps, 3)).toBe(2);
    expect(emailNumber(steps, 4)).toBe(3);
  });
});
