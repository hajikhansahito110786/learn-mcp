-- 3NF: no column depends on another non-key column. Every row belongs to a company (org_id),
-- and every foreign key includes org_id, so a row can never point at another company's row.

create table customers (
  org_id      text not null,
  customer_id int  not null,
  name        text not null,
  email       text not null check (email like '%@%'),
  city        text not null,
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table categories (
  org_id      text not null,
  category_id int  not null,
  name        text not null,
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table products (
  org_id      text not null,
  product_id  int  not null,
  category_id int  not null,
  name        text not null,
  list_price  numeric(10,2) not null check (list_price >= 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references categories (org_id, category_id)
);

create table orders (
  org_id      text not null,
  order_id    int  not null,
  customer_id int  not null,
  order_date  date not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id) references customers (org_id, customer_id)
);

-- unit_price is a copy on purpose: the price at the time of sale must not change
-- when the catalog price does.
create table order_items (
  org_id     text not null,
  order_id   int  not null,
  product_id int  not null,
  quantity   int  not null check (quantity > 0),
  unit_price numeric(10,2) not null check (unit_price >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id)   references orders   (org_id, order_id),
  foreign key (org_id, product_id) references products (org_id, product_id)
);
