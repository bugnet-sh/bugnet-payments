-- the paid minutes of a start window, null for the package's own minutes (pay windows 2.1)
alter table orders add column minutes integer
    constraint orders_minutes_check
    check (minutes is null or (kind = 'start' and minutes between 10 and 1440));
