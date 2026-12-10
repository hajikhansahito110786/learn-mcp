-- Load the cleaned staging data into the normalized tables, for a demo company.
insert into customers (org_id, customer_id, name, email, city)
select 'demo', row_number() over (order by customer_name), customer_name, customer_email, customer_city
from (select distinct customer_name, customer_email, customer_city from staging.orders_2nf) x;

insert into categories (org_id, category_id, name)
select 'demo', row_number() over (order by product_category), product_category
from (select distinct product_category from staging.products_2nf) x;

insert into products (org_id, product_id, category_id, name, list_price)
select 'demo', row_number() over (order by p.product_name), c.category_id, p.product_name, p.product_price
from staging.products_2nf p
join categories c on c.org_id = 'demo' and c.name = p.product_category;

insert into orders (org_id, order_id, customer_id, order_date)
select 'demo', o.order_id, c.customer_id, o.order_date
from staging.orders_2nf o
join customers c on c.org_id = 'demo' and c.name = o.customer_name;

insert into order_items (org_id, order_id, product_id, quantity, unit_price)
select 'demo', i.order_id, p.product_id, i.quantity, p.list_price
from staging.order_items_2nf i
join products p on p.org_id = 'demo' and p.name = i.product_name;
