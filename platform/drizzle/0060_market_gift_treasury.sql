INSERT INTO "accounts" ("handle", "display_name", "is_house")
VALUES ('house:treasury', 'Treasury', true)
ON CONFLICT ("handle") DO NOTHING;
