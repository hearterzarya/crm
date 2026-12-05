-- Rollback for the initial migration: drops every application object. Only for an empty or disposable database.
DROP SCHEMA public CASCADE;
CREATE SCHEMA public;
