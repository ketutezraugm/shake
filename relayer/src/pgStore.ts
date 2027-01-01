import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { HttpError } from "./errors.js";
import type { PhotoUpload, SlotRow, Store } from "./store.js";
import type { Category, Listing, ListingStatus, Message, Negotiation, Profile, Question, Receipt } from "./types.js";

const EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
const UNIQUE_VIOLATION = "23505";

type CardRow = {
  id: string;
  seller_account: string;
  seller_handle: string | null;
  title: string;
  description: string;
  category: Category;
  photo_paths: string[];
  max_rounds: number;
  asking_price: number;
  status: ListingStatus;
  reserved_deal_id: number | null;
  created_at: string;
  free_slots: number;
};
type ProfileRow = { account_id: string; handle: string; display_name: string; avatar_url: string | null; bio: string; city: string };
type QuestionRow = { id: number; listing_id: string; question: string; answer: string | null; answered_at: string | null; created_at: string };
type MessageRow = { id: number; deal_id: number; sender_account: string; body: string; created_at: string };
type ReceiptRow = { deal_id: number; kind: Receipt["kind"]; tx_hash: string; signer_account: string; amount_yocto: string; recorded_at: string };

const toProfile = (row: ProfileRow): Profile => ({ handle: row.handle, displayName: row.display_name, avatarUrl: row.avatar_url, bio: row.bio, city: row.city });
const toQuestion = (row: QuestionRow): Question => ({
  id: row.id,
  listingId: row.listing_id,
  question: row.question,
  answer: row.answer,
  answeredAt: row.answered_at,
  createdAt: row.created_at,
});
const toMessage = (row: MessageRow): Message => ({ id: row.id, dealId: row.deal_id, senderAccount: row.sender_account, body: row.body, createdAt: row.created_at });
const toReceipt = (row: ReceiptRow): Receipt => ({
  dealId: row.deal_id,
  kind: row.kind,
  txHash: row.tx_hash,
  signerAccount: row.signer_account,
  amountYocto: row.amount_yocto,
  recordedAt: row.recorded_at,
});

const isUnique = (error: unknown) => (error as { code?: string }).code === UNIQUE_VIOLATION;

/** Runs a write and turns a unique violation into the 409 the route answers. */
async function unique<T>(write: Promise<T>, message: string): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (isUnique(error)) throw new HttpError(409, message);
    throw error;
  }
}

function one<T>(rows: readonly T[], what: string): T {
  const row = rows[0];
  if (row === undefined) throw new Error(`${what}: no row`);
  return row;
}

export function pgStore(databaseUrl: string, publicUrl: string): Store {
  const sql = postgres(databaseUrl, {
    connection: { TimeZone: "UTC" },
    onnotice: () => undefined,
    types: {
      // Deal and row ids fit a JS number; the API sends them as numbers.
      bigint: { to: 20, from: [20], parse: Number, serialize: String },
      // Kept as text in the PostgREST form (2026-12-23T10:00:00.123456+00:00), so microseconds survive the list cursor.
      timestamptz: { to: 1184, from: [1184], parse: (text: string) => text.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"), serialize: String },
    },
  });
  const photoUrl = (path: string) => `${publicUrl}/photos/${path}`;

  const toListing = (row: CardRow): Listing => ({
    id: row.id,
    sellerAccount: row.seller_account,
    sellerHandle: row.seller_handle,
    title: row.title,
    description: row.description,
    category: row.category,
    photoUrls: row.photo_paths.map(photoUrl),
    maxRounds: row.max_rounds,
    askingPrice: String(row.asking_price),
    status: row.status,
    reservedDealId: row.status === "reserved" ? row.reserved_deal_id : null,
    createdAt: row.created_at,
    freeSlots: row.free_slots,
  });

  const card = async (id: string) => (await sql<CardRow[]>`select * from listing_cards where id = ${id}`)[0] ?? null;
  const QUESTION = sql`q.id, q.listing_id, q.question, q.answer, q.answered_at, q.created_at`;
  const PROFILE = sql`account_id, handle, display_name, avatar_url, bio, city`;
  const MESSAGE = sql`id, deal_id, sender_account, body, created_at`;

  return {
    async list({ q, category, before, limit }) {
      // Wildcards in the search are the visitor's text, not patterns.
      const term = q?.replace(/[%_\\]/g, " ").trim();
      const rows = await sql<CardRow[]>`
        select * from listing_cards
        where status = 'open'
          ${category ? sql`and category = ${category}` : sql``}
          ${before ? sql`and created_at < ${before}` : sql``}
          ${term ? sql`and (title ilike ${`%${term}%`} or description ilike ${`%${term}%`})` : sql``}
        order by created_at desc
        limit ${limit}`;
      return rows.map(toListing);
    },

    async get(id) {
      const row = await card(id);
      return row ? toListing(row) : null;
    },

    async listBySeller(seller) {
      const rows = await sql<CardRow[]>`select * from listing_cards where seller_account = ${seller} order by created_at desc`;
      return rows.map(toListing);
    },

    async create(seller, req) {
      const { id } = one(
        await sql<{ id: string }[]>`
          insert into listings (seller_account, title, description, category, max_rounds, asking_price)
          values (${seller}, ${req.title}, ${req.description}, ${req.category}, ${req.maxRounds}, ${req.askingPrice})
          returning id`,
        "create",
      );
      const row = await card(id);
      if (!row) throw new Error("create: no card");
      return toListing(row);
    },

    async addPhoto(id, contentType) {
      const path = `${id}/${randomUUID()}.${EXTENSIONS[contentType]}`;
      const token = randomUUID();
      await sql.begin(async (tx) => {
        await tx`insert into photos (path, listing_id, content_type, upload_token) values (${path}, ${id}, ${contentType}, ${token})`;
        await tx`update listings set photo_paths = array_append(photo_paths, ${path}) where id = ${id}`;
      });
      return { uploadUrl: `${photoUrl(path)}?token=${token}`, photoUrl: photoUrl(path) };
    },

    async putPhoto(path, token, contentType, data): Promise<PhotoUpload> {
      const [photo] = await sql<{ upload_token: string; content_type: string }[]>`
        select upload_token, content_type from photos where path = ${path}`;
      if (!photo) return "missing";
      if (photo.upload_token !== token) return "forbidden";
      if (photo.content_type !== contentType) return "wrong-type";
      // `data is null` makes a second upload match no row instead of replacing the first.
      const stored = await sql`update photos set data = ${Buffer.from(data)} where path = ${path} and data is null returning path`;
      return stored.length === 1 ? "ok" : "taken";
    },

    async photo(path) {
      const [row] = await sql<{ content_type: string; data: Buffer }[]>`
        select content_type, data from photos where path = ${path} and data is not null`;
      return row ? { contentType: row.content_type, data: new Uint8Array(row.data) } : null;
    },

    async addSlots(id, slots) {
      const rows = slots.map((slot) => ({ listing_id: id, deal_id: slot.dealId, link_token: slot.linkToken }));
      await unique(sql`insert into slots ${sql(rows, "listing_id", "deal_id", "link_token")}`, "a deal is already registered");
    },

    async remove(id) {
      // Slots, questions and photos go with the listing.
      one(await sql`delete from listings where id = ${id} returning id`, "remove");
    },

    async slotsOf(id) {
      const rows = await sql<{ deal_id: number; buyer_account: string | null }[]>`
        select deal_id, buyer_account from slots where listing_id = ${id} order by id`;
      return rows.map((row): SlotRow => ({ dealId: row.deal_id, buyerAccount: row.buyer_account }));
    },

    async claim(id, buyer) {
      const [slot] = await sql<{ deal_id: number; link_token: string }[]>`select * from claim_slot(${id}, ${buyer})`;
      return slot ? { dealId: slot.deal_id, linkToken: slot.link_token } : null;
    },

    async retireSlot(dealId) {
      one(await sql`update slots set buyer_account = ${`retired:${dealId}`} where deal_id = ${dealId} returning id`, "retireSlot");
    },

    async hasProfileForUser(supabaseUserId) {
      return (await sql`select 1 from profiles where supabase_user_id = ${supabaseUserId}`).length > 0;
    },

    async handleTaken(handle) {
      return (await sql`select 1 from profiles where handle = ${handle}`).length > 0;
    },

    async createProfile(profile) {
      await unique(
        sql`insert into profiles (account_id, handle, auth, supabase_user_id)
            values (${profile.accountId}, ${profile.handle}, ${profile.auth}, ${profile.supabaseUserId})`,
        "handle or login already has an account",
      );
    },

    async linkLogin(accountId, supabaseUserId) {
      const rows = await unique(
        sql`update profiles set supabase_user_id = ${supabaseUserId} where account_id = ${accountId} returning account_id`,
        "this login is already linked to another account",
      );
      if (rows.length === 0) throw new HttpError(404, "no shop for this account yet");
    },

    async accountOfUser(supabaseUserId) {
      const [row] = await sql<{ account_id: string }[]>`select account_id from profiles where supabase_user_id = ${supabaseUserId}`;
      return row?.account_id ?? null;
    },

    async profileByHandle(handle) {
      const [row] = await sql<ProfileRow[]>`select ${PROFILE} from profiles where handle = ${handle}`;
      return row ? { ...toProfile(row), accountId: row.account_id } : null;
    },

    async profileOf(accountId) {
      const [row] = await sql<ProfileRow[]>`select ${PROFILE} from profiles where account_id = ${accountId}`;
      return row ? toProfile(row) : null;
    },

    async saveProfile(accountId, fields, create) {
      const rows = await unique(
        create
          ? sql<ProfileRow[]>`
              insert into profiles (account_id, handle, auth, display_name, bio, city, avatar_url)
              values (${accountId}, ${create.handle}, 'wallet', ${fields.displayName}, ${fields.bio}, ${fields.city}, ${fields.avatarUrl})
              returning ${PROFILE}`
          : sql<ProfileRow[]>`
              update profiles set display_name = ${fields.displayName}, bio = ${fields.bio}, city = ${fields.city}, avatar_url = ${fields.avatarUrl}
              where account_id = ${accountId}
              returning ${PROFILE}`,
        "handle or login already has an account",
      );
      return toProfile(one(rows, "saveProfile"));
    },

    async addQuestion(listingId, asker, question) {
      const rows = await sql<QuestionRow[]>`
        insert into questions as q (listing_id, asker_account, question) values (${listingId}, ${asker}, ${question})
        returning ${QUESTION}`;
      return toQuestion(one(rows, "addQuestion"));
    },

    async answeredQuestions(listingId) {
      const rows = await sql<QuestionRow[]>`
        select ${QUESTION} from questions q where q.listing_id = ${listingId} and q.answer is not null order by q.id`;
      return rows.map(toQuestion);
    },

    async question(id) {
      const [row] = await sql<QuestionRow[]>`select ${QUESTION} from questions q where q.id = ${id}`;
      return row ? toQuestion(row) : null;
    },

    async answerQuestion(id, answer) {
      // The `answer is null` filter makes a second answer match no row instead of overwriting the first.
      const [row] = await sql<QuestionRow[]>`
        update questions as q set answer = ${answer}, answered_at = now()
        where q.id = ${id} and q.answer is null
        returning ${QUESTION}`;
      return row ? toQuestion(row) : null;
    },

    async unansweredFor(seller) {
      const rows = await sql<(QuestionRow & { title: string })[]>`
        select ${QUESTION}, l.title from questions q join listings l on l.id = q.listing_id
        where l.seller_account = ${seller} and q.answer is null
        order by q.id`;
      return rows.map((row) => ({ ...toQuestion(row), listingTitle: row.title }));
    },

    async askedBy(asker) {
      const rows = await sql<(QuestionRow & { title: string })[]>`
        select ${QUESTION}, l.title from questions q join listings l on l.id = q.listing_id
        where q.asker_account = ${asker}
        order by q.id desc
        limit 50`;
      return rows.map((row) => ({ ...toQuestion(row), listingTitle: row.title }));
    },

    async addMessage(dealId, sender, body) {
      const rows = await sql<MessageRow[]>`
        insert into messages (deal_id, sender_account, body) values (${dealId}, ${sender}, ${body}) returning ${MESSAGE}`;
      return toMessage(one(rows, "addMessage"));
    },

    async messagesOf(dealId, after) {
      const rows = await sql<MessageRow[]>`select ${MESSAGE} from messages where deal_id = ${dealId} and id > ${after} order by id`;
      return rows.map(toMessage);
    },

    async messagesIn(dealIds, after, notFrom) {
      if (dealIds.length === 0) return [];
      const rows = await sql<MessageRow[]>`
        select ${MESSAGE} from messages
        where deal_id in ${sql(dealIds)} and id > ${after} and sender_account <> ${notFrom}
        order by id`;
      return rows.map(toMessage);
    },

    async negotiationsOf(buyer) {
      const rows = await sql<{ deal_id: number; link_token: string; id: string; title: string; seller_account: string }[]>`
        select s.deal_id, s.link_token, l.id, l.title, l.seller_account
        from slots s join listings l on l.id = s.listing_id
        where s.buyer_account = ${buyer}
        order by s.claimed_at desc`;
      return rows.map(
        (row): Negotiation => ({ listingId: row.id, title: row.title, sellerAccount: row.seller_account, dealId: row.deal_id, linkToken: row.link_token }),
      );
    },

    async setStatus(id, status, reservedDeal = null) {
      one(await sql`update listings set status = ${status}, reserved_deal_id = ${reservedDeal} where id = ${id} returning id`, "setStatus");
    },

    async reservedDealOf(id) {
      const rows = await sql<{ reserved_deal_id: number | null }[]>`select reserved_deal_id from listings where id = ${id}`;
      return one(rows, "reservedDealOf").reserved_deal_id;
    },

    async addReceipt(receipt) {
      // The first receipt for a deal and kind wins; a repeat returns the stored one.
      await sql`
        insert into receipts (deal_id, kind, tx_hash, signer_account, amount_yocto, recorded_at)
        values (${receipt.dealId}, ${receipt.kind}, ${receipt.txHash}, ${receipt.signerAccount}, ${receipt.amountYocto}, ${receipt.recordedAt})
        on conflict (deal_id, kind) do nothing`;
      const rows = await sql<ReceiptRow[]>`
        select deal_id, kind, tx_hash, signer_account, amount_yocto::text, recorded_at
        from receipts where deal_id = ${receipt.dealId} and kind = ${receipt.kind}`;
      return toReceipt(one(rows, "addReceipt"));
    },

    async receiptsOf(dealIds) {
      if (dealIds.length === 0) return [];
      const rows = await sql<ReceiptRow[]>`
        select deal_id, kind, tx_hash, signer_account, amount_yocto::text, recorded_at
        from receipts where deal_id in ${sql(dealIds)} order by recorded_at`;
      return rows.map(toReceipt);
    },
  };
}
