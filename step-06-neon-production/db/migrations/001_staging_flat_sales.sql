create schema if not exists staging;

create table staging.flat_sales (
  line_id          serial primary key,
  order_id         int           not null,
  order_date       date          not null,
  customer_name    text          not null,
  customer_email   text          not null,
  customer_city    text          not null,
  product_name     text          not null,
  product_category text          not null,
  product_price    numeric(10,2) not null,
  quantity         int           not null
);

with c(i, name, email, city) as (values
  (0, 'Karachi Foods',   'orders@karachifoods.example',  'Karachi'),
  (1, 'Lahore Traders',  'buy@lahoretraders.example',    'Lahore'),
  (2, 'Multan Mills',    'sara@multanmills.example',     'Multan'),
  (3, 'Peshawar Stores', 'info@peshawarstores.example',  'Peshawar'),
  (4, 'Quetta Mart',     'hello@quettamart.example',     'Quetta'),
  (5, 'Sialkot Sports',  'team@sialkotsports.example',   'Sialkot'),
  (6, 'Faisalabad Cloth','sales@fsdcloth.example',       'Faisalabad'),
  (7, 'Hyderabad Bakers','bake@hydbakers.example',       'Hyderabad')
), p(i, name, cat, price) as (values
  (0, 'Basmati Rice 5kg',  'Grains',   1850.00),
  (1, 'Green Tea 100 bags','Beverages', 640.00),
  (2, 'Cooking Oil 5L',    'Grocery',  2400.00),
  (3, 'Sugar 10kg',        'Grocery',  1500.00),
  (4, 'Lentils 2kg',       'Grains',    520.00),
  (5, 'Wheat Flour 20kg',  'Grains',   2900.00),
  (6, 'Black Tea 500g',    'Beverages', 950.00),
  (7, 'Salt 1kg',          'Grocery',    90.00)
), o as (
  select n as order_id,
         date '2026-01-02' + ((n * 3) % 330) as order_date,
         (n % 8) as ci
  from generate_series(1, 120) n
), l as (
  select o.order_id, o.order_date, o.ci,
         ((o.order_id + k) % 8) as pi,
         (1 + (o.order_id + k) % 5) as qty
  from o cross join lateral generate_series(0, 1 + (o.order_id % 2)) k
)
insert into staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, product_price, quantity)
select l.order_id, l.order_date, c.name, c.email, c.city,
       p.name, p.cat, p.price, l.qty
from l join c on c.i = l.ci join p on p.i = l.pi;

-- On purpose: the same customer's city is spelled two ways (update anomaly).
update staging.flat_sales set customer_city = 'Karchi'
 where customer_name = 'Karachi Foods' and line_id % 5 = 0;

-- On purpose: several products in one cell (breaks 1NF).
insert into staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, product_price, quantity)
values
  (121, '2026-11-02', 'Quetta Mart',  'hello@quettamart.example', 'Quetta', 'Salt 1kg, Sugar 10kg',           'Grocery', 1590.00, 1),
  (122, '2026-11-09', 'Multan Mills', 'sara@multanmills.example', 'Multan', 'Lentils 2kg, Black Tea 500g',    'Grains',  1470.00, 2),
  (123, '2026-11-16', 'Quetta Mart',  'hello@quettamart.example', 'Quetta', 'Green Tea 100 bags, Salt 1kg',  'Beverages', 730.00, 3);
