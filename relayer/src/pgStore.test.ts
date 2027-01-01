import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { pgStore } from "./pgStore.js";

// Runs against a real Neon branch only when DATABASE_URL_DEV is set (relayer/.env); each test removes what it made.
const url = process.env.DATABASE_URL_DEV;
const PUBLIC = "http://relayer.test";

describe.skipIf(!url)("pgStore on Postgres", { timeout: 30_000 }, () => {
  const store = pgStore(url ?? "", PUBLIC);
  const seller = `pgstore-${Date.now()}.testnet`;
  const created: string[] = [];
  const dealId = 900_000_000 + Math.floor(Math.random() * 1_000_000);

  afterAll(async () => {
    // A receipt pins its slot (no cascade, as in production), so the test's own receipt goes first.
    const sql = postgres(url ?? "", { onnotice: () => undefined });
    await sql`delete from receipts where deal_id = ${dealId}`;
    await sql.end();
    for (const id of created) await store.remove(id).catch(() => undefined);
  });

  async function listing() {
    const made = await store.create(seller, { title: "Pg bike", description: "Test row", category: "vehicles", maxRounds: 2, askingPrice: "1500000" });
    created.push(made.id);
    return made;
  }

  it("returns listings in the API's shapes", async () => {
    const made = await listing();
    expect(made.askingPrice).toBe("1500000");
    expect(made.freeSlots).toBe(0);
    expect(made.photoUrls).toEqual([]);
    expect(made.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/);
    expect((await store.listBySeller(seller)).map((l) => l.id)).toContain(made.id);
  });

  it("lists open listings by keyword and category, newest first, paged by created_at", async () => {
    const word = `zq${Date.now()}`;
    const make = async (title: string, category: "vehicles" | "fashion") => {
      const made = await store.create(seller, { title, description: "Test row", category, maxRounds: 2, askingPrice: "1000" });
      created.push(made.id);
      return made;
    };
    const older = await make(`Old ${word} bike`, "vehicles");
    const newer = await make(`New ${word} coat`, "fashion");

    expect((await store.list({ q: word, limit: 20 })).map((l) => l.id)).toEqual([newer.id, older.id]);
    expect((await store.list({ q: `${word}%`, limit: 20 })).map((l) => l.id)).toEqual([newer.id, older.id]);
    expect((await store.list({ q: word, category: "vehicles", limit: 20 })).map((l) => l.id)).toEqual([older.id]);
    expect((await store.list({ q: word, before: newer.createdAt, limit: 20 })).map((l) => l.id)).toEqual([older.id]);
    expect((await store.list({ q: word, limit: 1 })).map((l) => l.id)).toEqual([newer.id]);
  });

  it("stores a photo once, for its token and type, and drops it with the listing", async () => {
    const made = await listing();
    const { uploadUrl, photoUrl } = await store.addPhoto(made.id, "image/png");
    const path = new URL(photoUrl).pathname.replace(/^\/photos\//, "");
    const token = new URL(uploadUrl).searchParams.get("token") ?? "";
    const bytes = new Uint8Array([137, 80, 78, 71, 0, 255]);

    expect(photoUrl.startsWith(`${PUBLIC}/photos/${made.id}/`)).toBe(true);
    expect((await store.get(made.id))?.photoUrls).toEqual([photoUrl]);
    expect(await store.photo(path)).toBeNull();
    expect(await store.putPhoto(path, "wrong", "image/png", bytes)).toBe("forbidden");
    expect(await store.putPhoto(path, token, "image/jpeg", bytes)).toBe("wrong-type");
    expect(await store.putPhoto(path, token, "image/png", bytes)).toBe("ok");
    expect(await store.putPhoto(path, token, "image/png", bytes)).toBe("taken");
    const stored = await store.photo(path);
    expect(stored?.contentType).toBe("image/png");
    expect(new Uint8Array(stored?.data ?? [])).toEqual(bytes);

    await store.remove(made.id);
    expect(await store.photo(path)).toBeNull();
    expect(await store.putPhoto(path, token, "image/png", bytes)).toBe("missing");
  });

  it("claims slots with numeric deal ids and keeps yocto amounts exact", async () => {
    const made = await listing();
    await store.addSlots(made.id, [{ dealId, linkToken: "tok" }]);
    await expect(store.addSlots(made.id, [{ dealId, linkToken: "tok" }])).rejects.toMatchObject({ status: 409 });
    expect(await store.claim(made.id, "buyer.testnet")).toEqual({ dealId, linkToken: "tok" });
    expect(await store.claim(made.id, "other.testnet")).toBeNull();
    expect(await store.slotsOf(made.id)).toEqual([{ dealId, buyerAccount: "buyer.testnet" }]);

    const amountYocto = "12345678901234567890123";
    const receipt = { dealId, kind: "deposit" as const, txHash: `tx-${dealId}`, signerAccount: "buyer.testnet", amountYocto, recordedAt: new Date().toISOString() };
    expect((await store.addReceipt(receipt)).amountYocto).toBe(amountYocto);
    expect((await store.addReceipt({ ...receipt, amountYocto: "1" })).amountYocto).toBe(amountYocto);
    const [stored] = await store.receiptsOf([dealId]);
    expect(stored?.dealId).toBe(dealId);
  });

  it("keeps a question's first answer and lists it for the seller until then", async () => {
    const made = await listing();
    const asked = await store.addQuestion(made.id, "asker.testnet", "Is it red?");
    expect((await store.unansweredFor(seller)).map((q) => q.listingTitle)).toEqual(["Pg bike"]);
    expect((await store.answerQuestion(asked.id, "Yes"))?.answer).toBe("Yes");
    expect(await store.answerQuestion(asked.id, "No")).toBeNull();
    expect((await store.answeredQuestions(made.id)).map((q) => q.answer)).toEqual(["Yes"]);
  });
});
