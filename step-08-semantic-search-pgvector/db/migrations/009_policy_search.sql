-- 009: search by meaning with pgvector (step 8; book lessons 19.13 to 19.16).
--
-- Policy documents are split into passages, ONE RULE PER PASSAGE, each stored with its document
-- and line so every answer can cite exactly where it came from. Each passage carries its
-- embedding: 1,024 numbers from bge-m3 on Workers AI (@cf/baai/bge-m3). Products get a one-line
-- description and an embedding of it, for find_products.
--
-- Same rules as every other business table (migrations 006 to 008):
--   - org_id on every row and in every key, never empty;
--   - row-level security ENABLED and FORCED, with the tenant_isolation policy (USING and WITH
--     CHECK, nullif(..., '') so a pooled connection with no company set sees nothing);
--   - the connector gets rows only, and nobody gets TRUNCATE (RLS does not cover it).
--
-- embedding_model: vectors from different models can't be compared, even at the same length.
-- Every vector records the model that made it, and the search only compares vectors made by the
-- model that embedded the question.
--
-- Run by scripts/migrate-all.ts on EVERY tenant database (the shared one and stockroom_dedicated).
-- An extension belongs to one database, so each database gets its own.

create extension if not exists vector;

-- ---------- policy_documents: one row per document, per company ----------
create table policy_documents (
  org_id      text        not null,
  document_id text        not null,
  title       text        not null,
  version     int         not null default 1,
  updated_by  text,
  updated_at  timestamptz not null default now(),
  primary key (org_id, document_id),
  constraint policy_documents_org_id_not_empty check (org_id <> ''),
  constraint policy_documents_id_format check (document_id ~ '^[a-z0-9-]{1,64}$'),
  constraint policy_documents_title_length check (length(title) between 1 and 120),
  constraint policy_documents_version_positive check (version > 0)
);

-- ---------- policy_passages: one row per rule ----------
-- No ON DELETE CASCADE: replacing a document deletes its passages explicitly, in the same
-- transaction, so every delete is a statement row-level security sees.
create table policy_passages (
  org_id          text         not null,
  document_id     text         not null,
  line            int          not null,
  content         text         not null,
  embedding       vector(1024) not null,
  embedding_model text         not null,
  primary key (org_id, document_id, line),
  foreign key (org_id, document_id) references policy_documents (org_id, document_id),
  constraint policy_passages_org_id_not_empty check (org_id <> ''),
  constraint policy_passages_line_positive check (line > 0),
  constraint policy_passages_content_length check (length(content) between 1 and 1000),
  constraint policy_passages_model_not_empty check (embedding_model <> '')
);

-- ---------- products: a description and its embedding ----------
-- Both nullable: a product without a description (or not embedded yet) is simply not found by
-- find_products. The model column is set together with the embedding, or not at all.
alter table products
  add column description                 text,
  add column description_embedding       vector(1024),
  add column description_embedding_model text,
  add constraint products_description_length check (description is null or length(description) between 1 and 500),
  add constraint products_embedding_with_model
    check ((description_embedding is null) = (description_embedding_model is null));

-- One plain sentence per sample product (the step 5 catalogue). Matched by name, so it also
-- fills every company that was copied from the demo company (scripts/seed.mjs). The owner runs
-- this and has BYPASSRLS, so it reaches every company's rows; it changes only descriptions.
update products set description = 'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday cooking.'
 where name = 'Basmati Rice 5kg';
update products set description = 'A box of 100 green tea bags, a light caffeinated drink brewed with hot water.'
 where name = 'Green Tea 100 bags';
update products set description = 'Refined vegetable cooking oil in a 5 litre can, for frying and baking.'
 where name = 'Cooking Oil 5L';
update products set description = 'White granulated sugar in a 10 kg sack, for sweetening tea, desserts and baking.'
 where name = 'Sugar 10kg';
update products set description = 'Dried red lentils (masoor daal) in a 2 kg pack, a protein-rich staple for daal.'
 where name = 'Lentils 2kg';
update products set description = 'Whole wheat flour (atta) in a 20 kg bag, for making roti and chapati.'
 where name = 'Wheat Flour 20kg';
update products set description = 'Strong loose black tea leaves in a 500 g pack, for doodh patti and kadak chai.'
 where name = 'Black Tea 500g';
update products set description = 'Fine iodised table salt in a 1 kg pack, for cooking and seasoning.'
 where name = 'Salt 1kg';

-- ---------- Row-level security, exactly as 007 and 008 ----------
alter table policy_documents enable row level security;
alter table policy_documents force row level security;
create policy tenant_isolation on policy_documents
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

alter table policy_passages enable row level security;
alter table policy_passages force row level security;
create policy tenant_isolation on policy_passages
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

-- products already has RLS forced (007) and connector grants (006): new columns are covered.

grant select, insert, update, delete on policy_documents, policy_passages to stockroom_connector;

revoke truncate on policy_documents, policy_passages from public, current_user;
