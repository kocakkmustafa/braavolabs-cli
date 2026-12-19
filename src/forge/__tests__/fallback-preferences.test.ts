import { expect, it, vi } from "vitest";
import { parseRank, preferences } from "../fallback-preferences";

const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
it.each(["2", "off"])("sends only the chosen backup rank and verifies %s", async value => {
  const providers = [
    { provider: "OLLAMA", isDefault: true, fallbackOrder: null, keyMasked: "hidden" },
    { provider: "LMSTUDIO", isDefault: false, fallbackOrder: 1 },
  ];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (init.method === "PUT") {
      expect(url).toBe(cfg.apiUrl + "/settings/ai-config");
      const body = JSON.parse(init.body);
      expect(body).toEqual({ provider: "LMSTUDIO", fallbackOrder: value === "off" ? null : 2 });
      Object.assign(providers[1]!, body);
      return Response.json({ success: true, ...body });
    }
    expect(url).toBe(cfg.apiUrl + "/settings/ai-config/providers");
    return Response.json({ providers });
  });
  const result = await preferences({ cfg, fetchImpl }, parseRank("lmstudio", value));
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(result[0]).not.toHaveProperty("keyMasked");
  expect(result[1]?.fallbackOrder).toBe(value === "off" ? null : 2);
});
it.each(["OLLAMA", "OPENAI"])("does not write default or hidden %s", async provider => {
  const fetchImpl = vi.fn(async () => Response.json({ providers: [
    { provider: "OLLAMA", isDefault: true, fallbackOrder: null },
  ] }));
  await expect(preferences({ cfg, fetchImpl }, parseRank(provider, "1"))).rejects.toThrow("listed backup");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
it("rejects unconfirmed persistence", async () => {
  const fetchImpl = async () => Response.json({ success: true, providers: [
    { provider: "GROQ", isDefault: false, fallbackOrder: null },
  ] });
  await expect(preferences({ cfg, fetchImpl }, parseRank("GROQ", "1"))).rejects.toThrow("verify");
});
