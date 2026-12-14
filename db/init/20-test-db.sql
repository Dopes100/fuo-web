-- Runs once, when the Postgres container is first created.
-- The automated tests use their own database so they never touch your data.
CREATE DATABASE fuo_test OWNER fuo;
