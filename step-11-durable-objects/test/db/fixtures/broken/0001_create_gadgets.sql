create table gadgets (
  id integer primary key,
  note text not null
);

insert into gadgets (id, note) values (1, 'first');

-- Deliberately wrong: no such column, so this statement fails and the
-- whole file (including the CREATE TABLE above) must roll back, since
-- Postgres DDL is transactional. This is exactly the kind of bug a mocked
-- pg.Client can't catch.
insert into gadgets (id, nonexistent_column) values (2, 'oops');
