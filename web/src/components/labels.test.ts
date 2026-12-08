import { describe, expect, it } from "vitest";
import { errorMessage } from "./labels";

describe("errorMessage", () => {
  it("shows the server message for invalid-argument and failed-precondition, without the prefix", () => {
    expect(
      errorMessage({ code: "functions/invalid-argument", message: "FirebaseError: phoneReserve não pode exceder monthlyCreditCap" }),
    ).toBe("phoneReserve não pode exceder monthlyCreditCap");
    expect(errorMessage({ code: "functions/failed-precondition", message: "Já existe uma importação em andamento" })).toBe(
      "Já existe uma importação em andamento",
    );
  });
  it("falls back to generic pt-BR text", () => {
    expect(errorMessage({ code: "functions/invalid-argument", message: "" })).toBe("Dados inválidos.");
    expect(errorMessage({ code: "functions/internal" })).toBe("Ocorreu um erro. Tente novamente.");
    expect(errorMessage({ code: "functions/internal", message: "INTERNAL" })).toBe("Ocorreu um erro. Tente novamente.");
  });
});
