import type { Rpc } from "./rpc.ts";

/** The models codex offers, by the name `-c model=` takes, and the one it uses when none is pinned. */
export type Catalog = { models: string[]; defaultModel: string | null };

type ModelPage = { data: { model: string; hidden: boolean; isDefault: boolean }[]; nextCursor: string | null };

/** Every page of `model/list`, hidden models left out. */
export async function listModels(rpc: Rpc): Promise<Catalog> {
  const models: string[] = [];
  let defaultModel: string | null = null;
  let cursor: string | null = null;
  do {
    const page: ModelPage = await rpc.request<ModelPage>("model/list", cursor === null ? {} : { cursor });
    for (const m of page.data) {
      if (m.hidden) continue;
      models.push(m.model);
      if (m.isDefault) defaultModel ??= m.model;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { models, defaultModel };
}
