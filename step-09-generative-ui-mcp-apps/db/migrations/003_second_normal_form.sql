-- 2NF: every fact must depend on the whole key.
-- Order facts depend only on order_id; product facts only on product_name.
-- An order can have one city only, so the "Karchi" typo is fixed to "Karachi" here.
create table staging.orders_2nf as
select distinct order_id, order_date, customer_name, customer_email,
       replace(customer_city, 'Karchi', 'Karachi') as customer_city
from staging.sales_1nf;
alter table staging.orders_2nf add primary key (order_id);

create table staging.products_2nf as
select distinct product_name, product_category, product_price
from staging.sales_1nf;
alter table staging.products_2nf add primary key (product_name);

create table staging.order_items_2nf as
select order_id, product_name, quantity
from staging.sales_1nf;
alter table staging.order_items_2nf add primary key (order_id, product_name);
alter table staging.order_items_2nf
  add foreign key (order_id) references staging.orders_2nf (order_id),
  add foreign key (product_name) references staging.products_2nf (product_name);
