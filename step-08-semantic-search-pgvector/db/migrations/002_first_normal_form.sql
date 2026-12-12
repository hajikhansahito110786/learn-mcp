-- 1NF: one value per cell. Split "Salt 1kg, Sugar 10kg" into two rows,
-- looking up each product's category and price from the single-product rows.
create table staging.sales_1nf as
with prod as (
  select distinct product_name, product_category, product_price
  from staging.flat_sales
  where product_name not like '%,%'
), split as (
  select f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city,
         trim(x.name) as product_name, f.quantity
  from staging.flat_sales f
  cross join lateral unnest(string_to_array(f.product_name, ',')) as x(name)
)
select s.order_id, s.order_date, s.customer_name, s.customer_email, s.customer_city,
       s.product_name, p.product_category, p.product_price, s.quantity
from split s
join prod p on p.product_name = s.product_name;

-- The key of this table is the pair (order_id, product_name).
alter table staging.sales_1nf add primary key (order_id, product_name);
